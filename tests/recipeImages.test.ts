import assert from 'node:assert/strict';
import test from 'node:test';
import type { Recipe } from '../src/types.ts';
import {
  createRecipeImageManager,
  getImageUsageDay,
  getRecipeImageKey,
  IMAGE_DAILY_LIMIT,
  isFarmerRecipe,
  RecipeImageError,
} from '../src/services/recipeImages.ts';
import type { RecipeImageStore } from '../src/services/recipeImages.ts';
import { IMAGE_LEASE_MS, IndexedDbRecipeImageStore } from '../src/services/imageStore.ts';

const IMAGE = 'data:image/png;base64,aW1hZ2U=';
const NOW = Date.parse('2026-12-15T01:00:00Z');
const dish = (id = 'test-1'): Recipe => ({
  id, title: `トマトのスープ ${id}`, ingredients: ['トマト 2個', '塩 少々'],
  instructions: ['材料を切る。', '鍋で煮る。'], visualDescription: '白い器に入った赤いスープ',
});

class MemoryStore implements RecipeImageStore {
  images = new Map<string, string>();
  used = 0;
  day = getImageUsageDay(NOW);
  active?: { requestId: string; day: string; expiresAt: number };
  failReads = false;
  failWrites = false;
  reserveHook?: () => void;

  async read(key: string) {
    if (this.failReads) throw new Error('storage inaccessible');
    return this.images.get(key);
  }
  async write(key: string, image: string) {
    if (this.failWrites) throw new Error('quota exceeded');
    this.images.set(key, image);
  }
  async readUsage(day: string) {
    if (this.failReads) throw new Error('storage inaccessible');
    return this.day === day ? this.used : 0;
  }
  async reserve(day: string, requestId: string, now: number, limit: number) {
    if (this.failReads) throw new Error('storage inaccessible');
    if (this.active && this.active.expiresAt > now) throw new RecipeImageError('IMAGE_BUSY', 'busy');
    if (day !== this.day) { this.day = day; this.used = 0; }
    if (this.used >= limit) throw new RecipeImageError('BROWSER_DAILY_LIMIT', 'limit');
    this.used += 1;
    this.active = { requestId, day, expiresAt: now + IMAGE_LEASE_MS };
    this.reserveHook?.();
  }
  async release(day: string, requestId: string, refund: boolean) {
    if (this.active?.requestId === requestId) {
      if (refund && day === this.day) this.used -= 1;
      this.active = undefined;
    }
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const hasCode = (code: string) => (error: unknown) => error instanceof RecipeImageError && error.code === code;

test('reading nine dishes and the daily allowance never calls the image API', async () => {
  let calls = 0;
  const manager = createRecipeImageManager({ store: new MemoryStore(), now: () => NOW, generate: async () => { calls++; return IMAGE; } });
  assert.deepEqual(await Promise.all(Array.from({ length: 9 }, (_, index) => manager.getCached(dish(String(index))))), Array(9).fill(undefined));
  assert.deepEqual(await manager.getUsage(), { used: 0, limit: 3, remaining: 3 });
  assert.equal(calls, 0);
});

test('cache identity ignores IDs, dates and ingredient order but includes recipe content', () => {
  const original = dish();
  const same = { ...original, id: 'new-id', createdAt: '2026-12-16', title: `  ${original.title}  `, ingredients: [...original.ingredients].reverse() };
  assert.equal(getRecipeImageKey(original), getRecipeImageKey(same));
  for (const changed of [
    { ...original, ingredients: ['トマト', '牛乳'] },
    { ...original, instructions: ['揚げる。'] },
    { ...original, visualDescription: '別の盛り付け' },
  ]) assert.notEqual(getRecipeImageKey(original), getRecipeImageKey(changed));
});

test('rapid duplicate clicks share one in-flight promise and consume one attempt', async () => {
  const store = new MemoryStore();
  const response = deferred<string>();
  let calls = 0;
  const ids: string[] = [];
  const manager = createRecipeImageManager({ store, now: () => NOW, generate: async (_recipe, requestId) => {
    calls++; ids.push(requestId); return response.promise;
  } });
  const first = manager.generate(dish());
  assert.equal(manager.generate({ ...dish(), id: 'another-id' }), first);
  await tick();
  assert.equal(calls, 1);
  assert.equal(store.used, 1);
  assert.match(ids[0], /^[0-9a-f-]{36}$/i);
  response.resolve(IMAGE);
  assert.equal(await first, IMAGE);
  assert.equal(store.active, undefined);
});

test('only the chosen dishes generate, and persistent cache is reused after reload', async () => {
  const store = new MemoryStore();
  let calls = 0;
  const generate = async () => { calls++; return IMAGE; };
  const manager = createRecipeImageManager({ store, now: () => NOW, generate });
  await manager.generate(dish('chosen-a'));
  await manager.generate(dish('chosen-b'));
  const reloaded = createRecipeImageManager({ store, now: () => NOW, generate });
  assert.equal(await reloaded.generate({ ...dish('chosen-a'), id: 'new-id' }), IMAGE);
  assert.equal(calls, 2);
  assert.deepEqual(await reloaded.getUsage(), { used: 2, limit: 3, remaining: 1 });
});

test('a different dish cannot start while another one is generating', async () => {
  const response = deferred<string>();
  const store = new MemoryStore();
  let calls = 0;
  const manager = createRecipeImageManager({ store, now: () => NOW, generate: async () => { calls++; return response.promise; } });
  const first = manager.generate(dish('first'));
  await tick();
  await assert.rejects(manager.generate(dish('second')), hasCode('IMAGE_BUSY'));
  assert.equal(calls, 1);
  response.resolve(IMAGE);
  await first;
});

test('two browser managers sharing the final quota slot cannot both dispatch', async () => {
  const store = new MemoryStore();
  store.used = IMAGE_DAILY_LIMIT - 1;
  const response = deferred<string>();
  let calls = 0;
  const generate = async () => { calls++; return response.promise; };
  const firstTab = createRecipeImageManager({ store, now: () => NOW, generate });
  const secondTab = createRecipeImageManager({ store, now: () => NOW, generate });
  const first = firstTab.generate(dish('first'));
  await tick();
  await assert.rejects(secondTab.generate(dish('second')), hasCode('IMAGE_BUSY'));
  response.resolve(IMAGE);
  await first;
  await assert.rejects(secondTab.generate(dish('second')), hasCode('BROWSER_DAILY_LIMIT'));
  assert.equal(calls, 1);
  assert.equal(store.used, IMAGE_DAILY_LIMIT);
});

test('the daily cap blocks new images, while cached images remain available', async () => {
  const store = new MemoryStore();
  let calls = 0;
  const manager = createRecipeImageManager({ store, now: () => NOW, generate: async () => { calls++; return IMAGE; } });
  for (const id of ['a', 'b', 'c']) await manager.generate(dish(id));
  await assert.rejects(manager.generate(dish('d')), hasCode('BROWSER_DAILY_LIMIT'));
  assert.equal(await manager.generate(dish('a')), IMAGE);
  assert.equal(calls, 3);
  assert.equal((await manager.getUsage()).remaining, 0);
});

test('unknown network/provider failures count and are never automatically retried', async () => {
  const store = new MemoryStore();
  let calls = 0;
  const manager = createRecipeImageManager({ store, now: () => NOW, generate: async () => { calls++; throw new Error('network lost after dispatch'); } });
  await assert.rejects(manager.generate(dish()), /network lost/);
  await tick();
  assert.equal(calls, 1);
  assert.equal(store.used, 1);
  assert.equal(store.active, undefined);
  await assert.rejects(manager.generate(dish()), /network lost/);
  assert.equal(calls, 2);
  assert.equal(store.used, 2);
});

test('a proven pre-provider rejection refunds the reserved local attempt', async () => {
  const store = new MemoryStore();
  const manager = createRecipeImageManager({ store, now: () => NOW, generate: async () => {
    throw Object.assign(new Error('server image generation disabled'), { dispatched: false });
  } });
  await assert.rejects(manager.generate(dish()), /disabled/);
  assert.equal(store.used, 0);
  assert.equal(store.active, undefined);
});

test('a cache fill between first read and quota reservation prevents a duplicate call', async () => {
  const store = new MemoryStore();
  store.reserveHook = () => store.images.set(getRecipeImageKey(dish()), IMAGE);
  let calls = 0;
  const manager = createRecipeImageManager({ store, now: () => NOW, generate: async () => { calls++; return IMAGE; } });
  assert.equal(await manager.generate(dish()), IMAGE);
  assert.equal(calls, 0);
  assert.equal(store.used, 0);
});

test('empty or non-image provider data counts once and leaves no cached failure', async () => {
  const store = new MemoryStore();
  let calls = 0;
  const manager = createRecipeImageManager({ store, now: () => NOW, generate: async () => { calls++; return ''; } });
  await assert.rejects(manager.generate(dish()), hasCode('IMAGE_INVALID_DATA'));
  assert.equal(calls, 1);
  assert.equal(store.used, 1);
  assert.equal(await manager.getCached(dish()), undefined);
});

test('storage unavailable stops before dispatch; existing legacy images still work', async () => {
  const store = new MemoryStore();
  store.failReads = true;
  let calls = 0;
  const manager = createRecipeImageManager({ store, now: () => NOW, generate: async () => { calls++; return IMAGE; } });
  await assert.rejects(manager.generate(dish()), hasCode('IMAGE_STORAGE_UNAVAILABLE'));
  assert.equal(calls, 0);
  assert.match(manager.getStorageWarning() ?? '', /保存先/);
  assert.equal(await manager.getCached({ ...dish(), imageBase64: IMAGE }), IMAGE);
  assert.equal(await manager.generate(dish()), IMAGE);
  assert.equal(calls, 0);
});

test('failed cache writes keep the successful image in memory and expose a warning', async () => {
  const store = new MemoryStore();
  store.failWrites = true;
  let calls = 0;
  const manager = createRecipeImageManager({ store, now: () => NOW, generate: async () => { calls++; return IMAGE; } });
  assert.equal(await manager.generate(dish()), IMAGE);
  assert.match(manager.getStorageWarning() ?? '', /保存できませんでした/);
  assert.equal(await manager.generate({ ...dish(), id: 'another-id' }), IMAGE);
  assert.equal(calls, 1);
  assert.equal(store.used, 1);
});

test('farmer recipes are recognized by source and legacy ID, with no API or storage dependency', async () => {
  const store = new MemoryStore();
  store.failReads = true;
  let calls = 0;
  const manager = createRecipeImageManager({ store, now: () => NOW, generate: async () => { calls++; return IMAGE; } });
  const byId = { ...dish(), id: 'farmer-tomato' };
  const bySource = { ...dish(), source: 'farmer' as const };
  assert.equal(isFarmerRecipe(byId), true);
  assert.equal(isFarmerRecipe(bySource), true);
  assert.equal(isFarmerRecipe(dish()), false);
  for (const recipe of [byId, bySource]) await assert.rejects(manager.generate(recipe), hasCode('FARMER_FREE'));
  assert.equal(calls, 0);
  assert.equal(store.used, 0);
});

test('daily allowance resets at midnight in Japan, not at the browser timezone midnight', async () => {
  let clock = Date.parse('2026-12-14T14:59:59Z');
  const store = new MemoryStore();
  store.day = '2026-12-14';
  store.used = IMAGE_DAILY_LIMIT;
  let calls = 0;
  const manager = createRecipeImageManager({ store, now: () => clock, generate: async () => { calls++; return IMAGE; } });
  assert.equal(getImageUsageDay(clock), '2026-12-14');
  await assert.rejects(manager.generate(dish()), hasCode('BROWSER_DAILY_LIMIT'));
  clock += 1000;
  assert.equal(getImageUsageDay(clock), '2026-12-15');
  assert.equal((await manager.getUsage()).remaining, 3);
  await manager.generate(dish());
  assert.equal(calls, 1);
  assert.equal(store.used, 1);
});

test('a persisted active lease survives a manager reload and eventually expires', async () => {
  const store = new MemoryStore();
  store.used = 1;
  store.active = { requestId: 'crashed-tab', day: store.day, expiresAt: NOW + IMAGE_LEASE_MS };
  let clock = NOW;
  let calls = 0;
  const manager = createRecipeImageManager({ store, now: () => clock, generate: async () => { calls++; return IMAGE; } });
  await assert.rejects(manager.generate(dish()), hasCode('IMAGE_BUSY'));
  clock += IMAGE_LEASE_MS;
  await manager.generate(dish());
  assert.equal(calls, 1);
  assert.equal(store.used, 2);
});

test('default persistent store fails closed when IndexedDB is unavailable', async () => {
  assert.equal(typeof globalThis.indexedDB, 'undefined');
  const store = new IndexedDbRecipeImageStore();
  await assert.rejects(store.reserve('2026-12-15', 'request', NOW, 3), hasCode('IMAGE_STORAGE_UNAVAILABLE'));
});
