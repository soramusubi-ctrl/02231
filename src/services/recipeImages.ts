import type { Recipe } from '../types.ts';
import {
  IMAGE_CACHE_MAX_BYTES,
  IMAGE_CACHE_MAX_ENTRIES,
  IndexedDbRecipeImageStore,
  RecipeImageError,
} from './imageStore.ts';
import type { RecipeImageStore } from './imageStore.ts';

export type { RecipeImageStore } from './imageStore.ts';
export { RecipeImageError } from './imageStore.ts';
export const IMAGE_DAILY_LIMIT = 3;
const IMAGE_STYLE_VERSION = 'food-photo-v1:gemini-3.1-flash-image-preview:4:3:1K';

const normalize = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ');

/** IDs and timestamps may change when the same dish is suggested again. */
export function getRecipeImageKey(recipe: Recipe): string {
  return JSON.stringify([
    IMAGE_STYLE_VERSION,
    normalize(recipe.title),
    recipe.ingredients.map(normalize).sort(),
    recipe.instructions.map(normalize),
    normalize(recipe.visualDescription ?? ''),
  ]);
}

export function isFarmerRecipe(recipe: Recipe): boolean {
  return (recipe as Recipe & { source?: string }).source === 'farmer' || recipe.id.startsWith('farmer-');
}

export function getImageUsageDay(now: number): string {
  return new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

type ManagerOptions = {
  generate: (recipe: Recipe, requestId: string) => Promise<string>;
  store?: RecipeImageStore;
  now?: () => number;
};

export function createRecipeImageManager(options: ManagerOptions) {
  const store = options.store ?? new IndexedDbRecipeImageStore();
  const now = options.now ?? Date.now;
  const memory = new Map<string, string>();
  const pending = new Map<string, Promise<string>>();
  let activeKey: string | undefined;
  let accessWarning: string | undefined;
  let persistenceWarning: string | undefined;

  function remember(key: string, image: string) {
    memory.delete(key);
    memory.set(key, image);
    let bytes = [...memory].reduce((total, [itemKey, value]) => total + (itemKey.length + value.length) * 2, 0);
    while (memory.size > IMAGE_CACHE_MAX_ENTRIES || (bytes > IMAGE_CACHE_MAX_BYTES && memory.size > 1)) {
      const oldestKey = memory.keys().next().value!;
      bytes -= (oldestKey.length + memory.get(oldestKey)!.length) * 2;
      memory.delete(oldestKey);
    }
  }

  function storageFailure(error: unknown): never {
    accessWarning = '画像の保存先を利用できません。新しい画像の生成を停止しています。レシピはそのまま利用できます。';
    throw error instanceof RecipeImageError ? error : new RecipeImageError('IMAGE_STORAGE_UNAVAILABLE', accessWarning);
  }

  async function getCached(recipe: Recipe): Promise<string | undefined> {
    const key = getRecipeImageKey(recipe);
    if (recipe.imageBase64) {
      remember(key, recipe.imageBase64);
      return recipe.imageBase64;
    }
    const existing = memory.get(key);
    if (existing) {
      remember(key, existing);
      return existing;
    }
    try {
      const image = await store.read(key, now());
      accessWarning = undefined;
      if (image) remember(key, image);
      return image;
    } catch (error) {
      return storageFailure(error);
    }
  }

  async function getUsage() {
    try {
      const used = await store.readUsage(getImageUsageDay(now()));
      accessWarning = undefined;
      return { used, limit: IMAGE_DAILY_LIMIT, remaining: Math.max(0, IMAGE_DAILY_LIMIT - used) };
    } catch (error) {
      return storageFailure(error);
    }
  }

  function generate(recipe: Recipe): Promise<string> {
    if (isFarmerRecipe(recipe)) {
      return Promise.reject(new RecipeImageError('FARMER_FREE', '農家直伝レシピは画像生成を使わず、無料で利用できます。'));
    }
    const key = getRecipeImageKey(recipe);
    const existing = pending.get(key);
    if (existing) return existing;

    // Install the promise synchronously, before the first asynchronous cache
    // lookup. Disabling a React button by itself cannot prevent a double click.
    const operation = Promise.resolve().then(async () => {
      const cached = await getCached(recipe);
      if (cached) return cached;
      if (activeKey !== undefined) {
        throw new RecipeImageError('IMAGE_BUSY', '別の画像を生成中です。終わってから選んでください。');
      }
      activeKey = key;
      const day = getImageUsageDay(now());
      const requestId = crypto.randomUUID();
      let reserved = false;
      let refund = false;
      try {
        try {
          await store.reserve(day, requestId, now(), IMAGE_DAILY_LIMIT);
          reserved = true;
          refund = true;
          accessWarning = undefined;
        } catch (error) {
          if (error instanceof RecipeImageError && ['IMAGE_BUSY', 'BROWSER_DAILY_LIMIT'].includes(error.code)) throw error;
          return storageFailure(error);
        }
        // Another tab could have saved the same image between our first cache
        // read and its lease release. Recheck after claiming our own lease.
        const sharedImage = await getCached(recipe);
        if (sharedImage) {
          remember(key, sharedImage);
          return sharedImage;
        }
        refund = false;
        const image = await options.generate(recipe, requestId);
        if (typeof image !== 'string' || image.length > 8 * 1024 * 1024
          || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(image)) {
          throw new RecipeImageError('IMAGE_INVALID_DATA', '画像データが返りませんでした。レシピはそのまま利用できます。');
        }
        remember(key, image);
        try {
          await store.write(key, image, now());
        } catch {
          persistenceWarning = '画像を端末に保存できませんでした。今の画面では表示できますが、再読み込み後に再利用できない場合があります。';
        }
        return image;
      } catch (error) {
        // Only an explicit server rejection before the provider was called can
        // refund an attempt. Timeout, network loss and provider failure count.
        refund = refund || (error !== null && typeof error === 'object' && 'dispatched' in error && error.dispatched === false);
        throw error;
      } finally {
        if (reserved) {
          try { await store.release(day, requestId, refund); }
          catch {
            accessWarning = '画像の利用回数を更新できませんでした。しばらく待ってから再度開いてください。';
          }
        }
      }
    }).finally(() => {
      pending.delete(key);
      if (activeKey === key) activeKey = undefined;
    });
    pending.set(key, operation);
    return operation;
  }

  return { getCached, generate, getUsage, getStorageWarning: () => persistenceWarning ?? accessWarning };
}

export const recipeImageManager = createRecipeImageManager({
  generate: async (recipe, requestId) => {
    const { generateRecipeImage } = await import('./geminiService.ts');
    return generateRecipeImage(recipe, requestId);
  },
});
