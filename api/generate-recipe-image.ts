import { GoogleGenAI } from '@google/genai';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildImagePrompt,
  IMAGE_MODEL,
  IMAGE_PROVIDER_TIMEOUT_MS,
  ImageRequestError,
  imageRecipeFingerprint,
  MAX_IMAGE_REQUEST_BYTES,
  parseImageRequest,
  readImageConfiguration,
} from '../server/imagePolicy.ts';
import type { ImageConfiguration, ImageRecipe } from '../server/imagePolicy.ts';
import { createImageLimitStore } from '../server/imageLimits.ts';
import type { ImageLimitStore } from '../server/imageLimits.ts';

type JsonRequest = IncomingMessage & { body?: unknown };

type ImageHandlerDependencies = {
  environment?: () => Record<string, string | undefined>;
  limitStore?: (config: ImageConfiguration) => ImageLimitStore;
  generate?: (recipe: ImageRecipe, config: ImageConfiguration) => Promise<unknown>;
};

async function readJsonBody(req: JsonRequest): Promise<unknown> {
  const advertisedLength = Number(req.headers?.['content-length']);
  if (advertisedLength > MAX_IMAGE_REQUEST_BYTES) {
    throw new ImageRequestError(413, 'IMAGE_REQUEST_TOO_LARGE', '画像生成のリクエストが大きすぎます。');
  }

  if (req.body !== undefined) {
    const serialized = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > MAX_IMAGE_REQUEST_BYTES) {
      throw new ImageRequestError(413, 'IMAGE_REQUEST_TOO_LARGE', '画像生成のリクエストが大きすぎます。');
    }
    return JSON.parse(serialized) as unknown;
  }

  const chunks: Buffer[] = [];
  let byteLength = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    byteLength += buffer.byteLength;
    if (byteLength > MAX_IMAGE_REQUEST_BYTES) {
      throw new ImageRequestError(413, 'IMAGE_REQUEST_TOO_LARGE', '画像生成のリクエストが大きすぎます。');
    }
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function imageData(response: unknown): string | null {
  if (typeof response !== 'object' || response === null) return null;
  const result = response as { parts?: unknown; candidates?: unknown };
  const parts: unknown[] = Array.isArray(result.parts) ? [...result.parts] : [];
  if (Array.isArray(result.candidates)) {
    for (const candidate of result.candidates) {
      if (Array.isArray(candidate?.content?.parts)) parts.push(...candidate.content.parts);
    }
  }
  for (const part of parts) {
    if (typeof part !== 'object' || part === null) continue;
    const candidate = part as { thought?: unknown; inlineData?: { data?: unknown; mimeType?: unknown } };
    const data = candidate.inlineData?.data;
    const mime = candidate.inlineData?.mimeType ?? 'image/png';
    if (
      !candidate.thought && typeof data === 'string' && data.length > 0 &&
      data.length <= 4_000_000 && data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(data) &&
      (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp')
    ) {
      return `data:${mime};base64,${data}`;
    }
  }
  return null;
}

async function generateImage(recipe: ImageRecipe, config: ImageConfiguration): Promise<unknown> {
  const ai = new GoogleGenAI({
    apiKey: config.apiKey,
    httpOptions: {
      timeout: IMAGE_PROVIDER_TIMEOUT_MS,
      // @google/genai counts the original request as attempt 1. No hidden retries.
      retryOptions: { attempts: 1 },
    },
  });
  return ai.models.generateContent({
    model: IMAGE_MODEL,
    contents: buildImagePrompt(recipe),
    config: {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { aspectRatio: '4:3', imageSize: '1K' },
    },
  });
}

// Dependencies are injected only by code-level tests. Requests and environment
// variables cannot select a mock provider or bypass the production limits.
export function createImageHandler(dependencies: ImageHandlerDependencies = {}) {
  const environment = dependencies.environment ?? (() => process.env);
  const makeLimitStore = dependencies.limitStore ?? createImageLimitStore;
  const generate = dependencies.generate ?? generateImage;

  return async function handler(req: JsonRequest, res: ServerResponse) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED', dispatched: false });
      return;
    }

    let dispatched = false;
    try {
      const config = readImageConfiguration(environment());
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        if (error instanceof ImageRequestError) throw error;
        throw new ImageRequestError(400, 'INVALID_IMAGE_REQUEST', 'リクエストの形式が正しくありません。');
      }
      const { recipe, requestId } = parseImageRequest(body);
      const fingerprint = imageRecipeFingerprint(recipe);
      const store = makeLimitStore(config);
      let reservation;
      try {
        reservation = await store.reserve(requestId, fingerprint);
      } catch {
        // An unknown reservation outcome never authorizes a provider request.
        throw new ImageRequestError(503, 'IMAGE_LIMIT_UNAVAILABLE', '画像生成の利用上限を確認できません。時間をおいてお試しください。');
      }

      if (reservation.kind === 'duplicate' || reservation.kind === 'conflict') {
        // A previous request with this ID may already have reached the provider.
        // Do not tell the browser it is safe to refund/retry that attempt.
        sendJson(res, 409, {
          error: 'この画像生成リクエストは受付済みです。再送による重複生成を停止しました。',
          code: reservation.kind === 'conflict' ? 'IMAGE_REQUEST_CONFLICT' : 'IMAGE_REQUEST_ALREADY_USED',
        });
        return;
      }
      if (reservation.kind === 'busy' || reservation.kind === 'limited') {
        res.setHeader('Retry-After', String(reservation.retryAfter));
        sendJson(res, reservation.kind === 'limited' ? 429 : 409, {
          error: reservation.kind === 'limited'
            ? '本日のアプリ全体の画像生成上限に達しました。日本時間の翌日0時以降にお試しください。'
            : 'この料理の画像は処理中です。しばらくお待ちください。',
          code: reservation.kind === 'limited' ? 'IMAGE_DAILY_LIMIT' : 'IMAGE_IN_PROGRESS',
          dispatched: false,
        });
        return;
      }

      // The shared counter and request marker are committed BEFORE dispatch.
      // Even an error/timeout can be billable, so this reservation is not refunded.
      dispatched = true;
      const response = await generate(recipe, config);
      const imageBase64 = imageData(response);
      try {
        await store.release(requestId, fingerprint);
      } catch {
        // Return a completed image even when cleanup fails. The lock expires,
        // while the attempt and idempotency marker remain in the shared store.
      }
      if (!imageBase64) {
        throw new ImageRequestError(502, 'IMAGE_EMPTY_RESPONSE', '画像データが返りませんでした。この生成試行は利用回数に含まれます。');
      }
      sendJson(res, 200, { imageBase64 });
    } catch (error) {
      if (error instanceof ImageRequestError) {
        sendJson(res, error.status, { error: error.message, code: error.code, dispatched });
        return;
      }
      // Do not release a lock after an ambiguous provider failure: work may still
      // be running upstream. Its 5-minute TTL exceeds the provider's timeout.
      sendJson(res, 502, {
        error: '画像生成に失敗しました。この生成試行は利用回数に含まれます。自動再試行は行いません。',
        code: 'IMAGE_GENERATION_FAILED',
        dispatched,
      });
    }
  };
}

export default createImageHandler();
