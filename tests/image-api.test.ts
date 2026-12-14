import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import { createImageHandler } from '../api/generate-recipe-image.ts';
import { createImageLimitStore, RELEASE_IMAGE_SCRIPT, RESERVE_IMAGE_SCRIPT } from '../server/imageLimits.ts';
import type { ImageLimitStore, ImageReservation } from '../server/imageLimits.ts';
import { imageRecipeFingerprint, parseImageRequest, readImageConfiguration } from '../server/imagePolicy.ts';

const ENV = {
  IMAGE_GENERATION_ENABLED: 'true',
  GEMINI_API_KEY: 'mock-only-key-never-sent',
  UPSTASH_REDIS_REST_URL: 'https://mock-only.upstash.io',
  UPSTASH_REDIS_REST_TOKEN: 'mock-only-token-never-sent',
  IMAGE_DAILY_LIMIT: '30',
};
const RECIPE = {
  id: 'example-1',
  title: 'トマトのサラダ',
  ingredients: ['トマト 2個', '塩 少々'],
  instructions: ['トマトを切る。', '塩で和える。'],
  visualDescription: 'Sliced tomato salad in a white bowl.',
};
const IMAGE = { candidates: [{ content: { parts: [{ inlineData: { data: 'aW1hZ2U=', mimeType: 'image/png' } }] } }] };
const body = () => ({ recipe: { ...RECIPE }, requestId: randomUUID() });
type Handler = ReturnType<typeof createImageHandler>;

async function invoke(handler: Handler, payload: unknown = body(), method = 'POST') {
  const headers: Record<string, string> = {};
  let text = '';
  const response = {
    statusCode: 0,
    setHeader: (key: string, value: string) => { headers[key.toLowerCase()] = value; },
    end: (value: string) => { text = value; },
  };
  await handler({ method, headers: {}, body: payload } as IncomingMessage & { body: unknown }, response as unknown as ServerResponse);
  return { status: response.statusCode, headers, data: JSON.parse(text) as Record<string, unknown> };
}

function harness(options: {
  env?: Record<string, string | undefined>;
  reservation?: ImageReservation;
  reserveFailure?: boolean;
  releaseFailure?: boolean;
  provider?: () => Promise<unknown>;
} = {}) {
  const events: string[] = [];
  const store: ImageLimitStore = {
    async reserve() {
      events.push('reserve');
      if (options.reserveFailure) throw new Error('mock store unavailable');
      return options.reservation ?? { kind: 'reserved' };
    },
    async release() {
      events.push('release');
      if (options.releaseFailure) throw new Error('mock cleanup failure');
    },
  };
  const handler = createImageHandler({
    environment: () => options.env ?? ENV,
    limitStore: () => store,
    generate: async () => {
      events.push('generate');
      return options.provider ? options.provider() : IMAGE;
    },
  });
  return { handler, events };
}

test('image API is disabled by default, even with a text-generation key', async () => {
  for (const enabled of [undefined, 'false', 'TRUE', '1']) {
    const { handler, events } = harness({ env: { ...ENV, IMAGE_GENERATION_ENABLED: enabled } });
    const response = await invoke(handler);
    assert.equal(response.status, 503);
    assert.equal(response.data.code, 'IMAGE_DISABLED');
    assert.equal(response.data.dispatched, false);
    assert.deepEqual(events, []);
  }
});

test('invalid shared-store configuration stops before reservation and provider', async () => {
  const overrides = [
    { GEMINI_API_KEY: '' },
    { UPSTASH_REDIS_REST_TOKEN: '' },
    { UPSTASH_REDIS_REST_URL: '' },
    { UPSTASH_REDIS_REST_URL: 'http://mock-only.upstash.io' },
    { UPSTASH_REDIS_REST_URL: 'https://mock-only.upstash.io/?token=bad' },
    { UPSTASH_REDIS_REST_URL: 'https://unrelated.example' },
    ...['-1', '1.5', 'NaN', '9007199254740992', ''].map(IMAGE_DAILY_LIMIT => ({ IMAGE_DAILY_LIMIT })),
  ];
  for (const override of overrides) {
    const { handler, events } = harness({ env: { ...ENV, ...override } });
    const response = await invoke(handler);
    assert.equal(response.status, 503);
    assert.equal(response.data.code, 'IMAGE_CONFIG_REQUIRED');
    assert.equal(response.data.dispatched, false);
    assert.deepEqual(events, []);
  }
  assert.equal(readImageConfiguration({ ...ENV, IMAGE_DAILY_LIMIT: undefined }).dailyLimit, 30);
  assert.equal(readImageConfiguration({ ...ENV, IMAGE_DAILY_LIMIT: '0' }).dailyLimit, 0);
});

test('only POST can request image generation', async () => {
  const { handler, events } = harness();
  for (const method of ['GET', 'PUT', 'OPTIONS']) {
    const response = await invoke(handler, body(), method);
    assert.equal(response.status, 405);
    assert.equal(response.headers.allow, 'POST');
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  assert.deepEqual(events, []);
});

test('farmer recipes cannot enter the image quota or provider through source or legacy ID', async () => {
  for (const marker of [{ source: 'farmer' }, { id: 'farmer-003' }]) {
    const { handler, events } = harness();
    const response = await invoke(handler, { ...body(), recipe: { ...RECIPE, ...marker } });
    assert.equal(response.status, 403);
    assert.equal(response.data.code, 'FARMER_IMAGE_DISABLED');
    assert.equal(response.data.dispatched, false);
    assert.deepEqual(events, []);
  }
});

test('malformed and oversized requests cannot spend quota', async () => {
  const invalid = [
    null,
    '{broken json',
    { ...body(), requestId: 'not-a-uuid' },
    { ...body(), recipe: { ...RECIPE, title: '  ' } },
    { ...body(), recipe: { ...RECIPE, ingredients: [] } },
    { ...body(), recipe: { ...RECIPE, instructions: [3] } },
    { ...body(), recipe: { ...RECIPE, visualDescription: 'x'.repeat(1_201) } },
    { ...body(), recipe: { ...RECIPE, imageBase64: 'x'.repeat(33_000) } },
  ];
  for (const payload of invalid) {
    const { handler, events } = harness();
    const response = await invoke(handler, payload);
    assert.ok(response.status === 400 || response.status === 413);
    assert.equal(response.data.dispatched, false);
    assert.deepEqual(events, []);
  }
});

test('recipe fingerprint ignores IDs and timestamps but includes all visual recipe content', () => {
  const fingerprint = (recipe: unknown) => imageRecipeFingerprint(parseImageRequest({ recipe, requestId: randomUUID() }).recipe);
  const original = fingerprint(RECIPE);
  assert.equal(fingerprint({ ...RECIPE, id: 'different', createdAt: 'tomorrow', imageBase64: 'existing' }), original);
  assert.equal(fingerprint({ ...RECIPE, title: '  トマトのサラダ\n ', ingredients: ['トマト　２個', '塩 少々'] }), original);
  assert.equal(fingerprint({ ...RECIPE, ingredients: [...RECIPE.ingredients].reverse() }), original);
  for (const change of [
    { title: 'トマトのスープ' },
    { ingredients: ['トマト 2個', '砂糖 大さじ1'] },
    { instructions: ['トマトを煮る。'] },
    { visualDescription: 'Tomato soup in a pot.' },
  ]) assert.notEqual(fingerprint({ ...RECIPE, ...change }), original);
});

test('reservation commits before one provider call; successful response is never HTTP-cached', async () => {
  const { handler, events } = harness();
  const response = await invoke(handler);
  assert.equal(response.status, 200);
  assert.equal(response.data.imageBase64, 'data:image/png;base64,aW1hZ2U=');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(events, ['reserve', 'generate', 'release']);
});

test('an unavailable limit store fails closed before the provider', async () => {
  const { handler, events } = harness({ reserveFailure: true });
  const response = await invoke(handler);
  assert.equal(response.status, 503);
  assert.equal(response.data.code, 'IMAGE_LIMIT_UNAVAILABLE');
  assert.equal(response.data.dispatched, false);
  assert.deepEqual(events, ['reserve']);
});

test('global limit and concurrent recipe lock reject before a new provider call', async () => {
  for (const kind of ['busy', 'limited'] as const) {
    const { handler, events } = harness({ reservation: { kind, retryAfter: 120 } });
    const response = await invoke(handler);
    assert.equal(response.status, kind === 'limited' ? 429 : 409);
    assert.equal(response.data.dispatched, false);
    assert.equal(response.headers['retry-after'], '120');
    assert.deepEqual(events, ['reserve']);
  }
});

test('duplicate IDs never dispatch again and never claim the original request was not dispatched', async () => {
  for (const kind of ['duplicate', 'conflict'] as const) {
    const { handler, events } = harness({ reservation: { kind } });
    const response = await invoke(handler);
    assert.equal(response.status, 409);
    assert.equal(Object.hasOwn(response.data, 'dispatched'), false);
    assert.deepEqual(events, ['reserve']);
  }
});

test('provider failure is counted, never automatically retried, and retains the lock until expiry', async () => {
  const { handler, events } = harness({ provider: async () => { throw new Error('mock timeout'); } });
  const response = await invoke(handler);
  assert.equal(response.status, 502);
  assert.equal(response.data.dispatched, true);
  assert.equal(response.data.code, 'IMAGE_GENERATION_FAILED');
  assert.deepEqual(events, ['reserve', 'generate']);
});

test('empty, thought-only, invalid, and non-raster provider results are not accepted as images', async () => {
  for (const output of [
    {},
    { parts: [{ thought: true, inlineData: { data: 'aW1hZ2U=', mimeType: 'image/png' } }] },
    { parts: [{ inlineData: { data: 'not base64', mimeType: 'image/png' } }] },
    { parts: [{ inlineData: { data: 'aW1hZ2U=', mimeType: 'image/svg+xml' } }] },
  ]) {
    const { handler, events } = harness({ provider: async () => output });
    const response = await invoke(handler);
    assert.equal(response.status, 502);
    assert.equal(response.data.code, 'IMAGE_EMPTY_RESPONSE');
    assert.equal(response.data.dispatched, true);
    assert.deepEqual(events, ['reserve', 'generate', 'release']);
  }
});

test('completed images still reach the browser when shared-lock cleanup fails', async () => {
  const { handler, events } = harness({ releaseFailure: true });
  const response = await invoke(handler);
  assert.equal(response.status, 200);
  assert.equal(typeof response.data.imageBase64, 'string');
  assert.deepEqual(events, ['reserve', 'generate', 'release']);
});

test('REST limiter sends one atomic EVAL with all keys and no token in its URL', async () => {
  const requests: { url: string; init: RequestInit }[] = [];
  const store = createImageLimitStore(readImageConfiguration(ENV), async (url, init) => {
    requests.push({ url, init });
    return Response.json({ result: requests.length === 1 ? ['reserved', 1] : 1 });
  });
  const requestId = randomUUID();
  const fingerprint = 'recipe-fingerprint';
  assert.deepEqual(await store.reserve(requestId, fingerprint), { kind: 'reserved' });
  await store.release(requestId, fingerprint);
  assert.equal(requests.length, 2);
  const command = JSON.parse(String(requests[0].init.body));
  assert.equal(requests[0].url, ENV.UPSTASH_REDIS_REST_URL);
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.redirect, 'error');
  assert.equal((requests[0].init.headers as Record<string, string>).Authorization, `Bearer ${ENV.UPSTASH_REDIS_REST_TOKEN}`);
  assert.equal(command[0], 'EVAL');
  assert.equal(command[1], RESERVE_IMAGE_SCRIPT);
  assert.equal(command[2], 3);
  assert.ok(command[3].endsWith(':daily'));
  assert.ok(command[4].endsWith(`:request:${requestId}`));
  assert.ok(command[5].endsWith(`:lock:${fingerprint}`));
  assert.deepEqual(command.slice(6), [fingerprint, requestId, 30, 604_800, 300]);
  const release = JSON.parse(String(requests[1].init.body));
  assert.equal(release[1], RELEASE_IMAGE_SCRIPT);
  assert.equal(release[2], 1);
  assert.equal(release[4], requestId);
});

test('REST limiter interprets non-success decisions without additional writes or retries', async () => {
  for (const result of [['duplicate'], ['conflict'], ['busy', 10], ['limited', 86_400]]) {
    let calls = 0;
    const store = createImageLimitStore(readImageConfiguration(ENV), async () => {
      calls += 1;
      return Response.json({ result });
    });
    const reservation = await store.reserve(randomUUID(), 'fingerprint');
    assert.equal(reservation.kind, result[0]);
    assert.equal(calls, 1);
  }
});

test('REST failures, malformed responses and invalid reservations never authorize a call', async () => {
  const responses = [
    () => new Response('unavailable', { status: 503 }),
    () => new Response('not JSON', { status: 200 }),
    () => Response.json(null),
    () => Response.json({ error: 'ERR' }),
    () => Response.json({ result: ['invalid'] }),
    () => Response.json({ result: ['reserved', 31] }),
    () => Response.json({ result: ['reserved', '1'] }),
    () => Response.json({ result: ['busy', -1] }),
    () => { throw new Error('mock network failure'); },
  ];
  for (const response of responses) {
    let fetches = 0;
    const store = createImageLimitStore(readImageConfiguration(ENV), async () => {
      fetches += 1;
      return response();
    });
    await assert.rejects(store.reserve(randomUUID(), 'fingerprint'));
    assert.equal(fetches, 1);
  }
});

test('real SDK adapter has no hidden HTTP retry on a mocked retryable response', async (t) => {
  let providerRequests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    providerRequests += 1;
    return Response.json({ error: { code: 429, message: 'Mock only', status: 'RESOURCE_EXHAUSTED' } }, { status: 429 });
  });
  const handler = createImageHandler({
    environment: () => ENV,
    limitStore: () => ({ reserve: async () => ({ kind: 'reserved' }), release: async () => {} }),
  });
  const response = await invoke(handler);
  assert.equal(response.status, 502);
  assert.equal(response.data.dispatched, true);
  assert.equal(providerRequests, 1);
});
