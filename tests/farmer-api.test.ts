import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IncomingMessage, ServerResponse } from 'node:http';
import handler from '../api/generate-recipes.ts';

test('farmer endpoint returns static recipes with no API key and no network', async (t) => {
  const key = process.env.GEMINI_API_KEY;
  const fallback = process.env.API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.API_KEY;
  t.after(() => {
    if (key !== undefined) process.env.GEMINI_API_KEY = key;
    if (fallback !== undefined) process.env.API_KEY = fallback;
  });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('Network forbidden in tests'); });
  let result: unknown;
  const res = {
    statusCode: 0,
    setHeader() {},
    end(json: string) { result = JSON.parse(json); },
  };
  const req = { method: 'POST', body: { vegetables: ['トマト'], mood: '農家直伝' } };
  await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  assert.equal(res.statusCode, 200);
  assert.ok(Array.isArray(result) && result.length > 0);
  assert.ok((result as { source: string }[]).every(recipe => recipe.source === 'farmer'));
  assert.equal(calls, 0);
});
