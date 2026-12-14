import type { ImageConfiguration } from './imagePolicy.ts';

const KEY_PREFIX = '{02231:images:v1}';
export const IMAGE_LOCK_SECONDS = 300;
export const IMAGE_REQUEST_RETENTION_SECONDS = 7 * 24 * 60 * 60;
const REDIS_TIMEOUT_MS = 5_000;

// All decisions and writes happen in ONE EVAL, across all server instances.
// Use Redis's clock for the JST day: no browser/server clocks or midnight race.
// The request marker survives success, failure and process restarts for 7 days.
// Attempts are deliberately never refunded once reserved.
export const RESERVE_IMAGE_SCRIPT = `
local previous = redis.call('GET', KEYS[2])
if previous then
  if previous == ARGV[1] then return {'duplicate'} end
  return {'conflict'}
end
if redis.call('EXISTS', KEYS[3]) == 1 then
  return {'busy', math.max(1, redis.call('TTL', KEYS[3]))}
end
local timestamp = tonumber(redis.call('TIME')[1])
local today = math.floor((timestamp + 32400) / 86400)
local storedDay = redis.call('HGET', KEYS[1], 'day')
local storedCount = redis.call('HGET', KEYS[1], 'count')
local used = 0
if storedDay or storedCount then
  local day = tonumber(storedDay)
  local count = tonumber(storedCount)
  if not day or not count or day < 0 or day ~= math.floor(day) or count < 0 or count ~= math.floor(count) then
    return {'invalid'}
  end
  if day > today then return {'invalid'} end
  if day == today then used = count end
end
local limit = tonumber(ARGV[3])
if used >= limit then
  return {'limited', math.max(1, (today + 1) * 86400 - 32400 - timestamp)}
end
redis.call('HSET', KEYS[1], 'day', today, 'count', used + 1)
redis.call('EXPIRE', KEYS[1], 172800)
redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[4])
redis.call('SET', KEYS[3], ARGV[2], 'EX', ARGV[5])
return {'reserved', used + 1}
`;

export const RELEASE_IMAGE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

export type ImageReservation =
  | { kind: 'reserved' }
  | { kind: 'duplicate' | 'conflict' }
  | { kind: 'busy' | 'limited'; retryAfter: number };

export interface ImageLimitStore {
  reserve(requestId: string, recipeFingerprint: string): Promise<ImageReservation>;
  release(requestId: string, recipeFingerprint: string): Promise<void>;
}

export type RedisFetch = (input: string, init: RequestInit) => Promise<Response>;

export function createImageLimitStore(
  config: Pick<ImageConfiguration, 'redisUrl' | 'redisToken' | 'dailyLimit'>,
  fetchRedis: RedisFetch = fetch,
): ImageLimitStore {
  async function evaluate(script: string, keys: string[], args: (string | number)[]): Promise<unknown> {
    // Never retry an uncertain reservation: it may already have been committed.
    const response = await fetchRedis(config.redisUrl, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${config.redisToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(['EVAL', script, keys.length, ...keys, ...args]),
      signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error('Image limit store unavailable');
    const data: unknown = await response.json();
    if (
      typeof data !== 'object' || data === null || Array.isArray(data) ||
      !Object.hasOwn(data, 'result') || Object.hasOwn(data, 'error')
    ) {
      throw new Error('Invalid image limit store response');
    }
    return (data as { result: unknown }).result;
  }

  return {
    async reserve(requestId, recipeFingerprint) {
      const result = await evaluate(RESERVE_IMAGE_SCRIPT, [
        `${KEY_PREFIX}:daily`,
        `${KEY_PREFIX}:request:${requestId}`,
        `${KEY_PREFIX}:lock:${recipeFingerprint}`,
      ], [recipeFingerprint, requestId, config.dailyLimit, IMAGE_REQUEST_RETENTION_SECONDS, IMAGE_LOCK_SECONDS]);

      if (!Array.isArray(result)) throw new Error('Invalid image reservation');
      const [kind, value] = result;
      if (kind === 'reserved' && Number.isSafeInteger(value) && value > 0 && value <= config.dailyLimit) {
        return { kind };
      }
      if (kind === 'duplicate' || kind === 'conflict') return { kind };
      if ((kind === 'busy' || kind === 'limited') && Number.isSafeInteger(value) && value > 0 && value <= 86_400) {
        return { kind, retryAfter: value };
      }
      throw new Error('Invalid image reservation');
    },

    async release(requestId, recipeFingerprint) {
      const result = await evaluate(RELEASE_IMAGE_SCRIPT, [`${KEY_PREFIX}:lock:${recipeFingerprint}`], [requestId]);
      if (result !== 0 && result !== 1) throw new Error('Invalid image lock response');
    },
  };
}
