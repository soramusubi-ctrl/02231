import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, generateRecipeImage } from '../src/services/geminiService.ts';

const recipe = {
  id: 'mock-1', title: '架空のトマトスープ', ingredients: ['トマト 1個'],
  instructions: ['煮る'], visualDescription: 'A fictional soup.',
  imageBase64: 'large-existing-image-must-not-be-sent',
};

test('image request sends only dish content and idempotency id; no retry on failure', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    calls++;
    const body = JSON.parse(options.body as string);
    assert.equal(body.requestId, 'test-request');
    assert.equal(body.recipe.title, recipe.title);
    assert.equal(body.recipe.imageBase64, undefined);
    assert.ok(options.signal);
    return new Response(JSON.stringify({ error: '本日の全体上限です', dispatched: false }), {
      status: 429, headers: { 'Content-Type': 'application/json' },
    });
  });
  await assert.rejects(generateRecipeImage(recipe, 'test-request'), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 429);
    assert.equal(error.dispatched, false);
    return true;
  });
  assert.equal(calls, 1);
});

test('empty image response is surfaced as an error without automatic retries', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response(JSON.stringify({ imageBase64: '' }), { headers: { 'Content-Type': 'application/json' } });
  });
  await assert.rejects(generateRecipeImage(recipe, 'test-request'), /画像データ/);
  assert.equal(calls, 1);
});
