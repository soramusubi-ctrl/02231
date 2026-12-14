import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Recipe } from '../types';
import { IMAGE_DAILY_LIMIT, getRecipeImageKey, isFarmerRecipe, recipeImageManager } from '../services/recipeImages';

type ImageStatus = { loading?: boolean; error?: string };

/** Images are independent of the current meal plan, so late responses cannot replace it. */
export function useRecipeImages(recipes: Recipe[], savedRecipes: Recipe[]) {
  const [images, setImages] = useState<Record<string, string>>({});
  const [statuses, setStatuses] = useState<Record<string, ImageStatus>>({});
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const active = useRef<string | null>(null);
  const [usage, setUsage] = useState({ used: 0, limit: IMAGE_DAILY_LIMIT, remaining: IMAGE_DAILY_LIMIT });
  const [storageError, setStorageError] = useState<string>();
  const [storageWarning, setStorageWarning] = useState<string>();
  const candidates = useMemo(() => new Map(
    [...recipes, ...savedRecipes].map(recipe => [getRecipeImageKey(recipe), recipe]),
  ), [recipes, savedRecipes]);
  const currentCandidates = useRef(candidates);
  currentCandidates.current = candidates;
  const usageRevision = useRef(0);

  const refreshUsage = useCallback(async () => {
    const revision = ++usageRevision.current;
    try {
      const nextUsage = await recipeImageManager.getUsage();
      if (revision === usageRevision.current) {
        setUsage(nextUsage);
        setStorageError(undefined);
      }
    } catch {
      if (revision === usageRevision.current) {
        setStorageError('画像の利用回数を保存できないため、新しい画像の生成を停止しています。レシピはそのまま利用できます。');
      }
    }
    if (revision === usageRevision.current) setStorageWarning(recipeImageManager.getStorageWarning());
  }, []);

  useEffect(() => {
    let cancelled = false;
    let refreshingCache = false;
    // Old meal plans stay in the bounded cache, rather than accumulating large
    // base64 strings in React state. Keep a pending status if it is later saved.
    setImages(previous => {
      const next = Object.fromEntries(Object.entries(previous).filter(([key]) => candidates.has(key)));
      return Object.keys(next).length === Object.keys(previous).length ? previous : next;
    });
    setStatuses(previous => {
      const next = Object.fromEntries(Object.entries(previous).filter(([key]) => candidates.has(key) || key === active.current));
      return Object.keys(next).length === Object.keys(previous).length ? previous : next;
    });

    const hydrateCache = async () => {
      if (refreshingCache || cancelled) return;
      refreshingCache = true;
      try {
        const loaded = await Promise.all([...candidates].map(async ([key, recipe]) => {
          if (isFarmerRecipe(recipe) && !recipe.imageBase64) return { key, image: undefined };
          try {
            return { key, image: await recipeImageManager.getCached(recipe) };
          } catch {
            // Missing storage must not hide recipes or trigger a paid fallback.
            return { key, image: undefined };
          }
        }));
        if (cancelled) return;
        setImages(previous => {
          const next = { ...previous };
          let changed = false;
          for (const { key, image } of loaded) {
            if (image && next[key] !== image) {
              next[key] = image;
              changed = true;
            }
          }
          return changed ? next : previous;
        });
        setStorageWarning(recipeImageManager.getStorageWarning());
      } finally {
        refreshingCache = false;
      }
    };

    const refresh = () => {
      void refreshUsage();
      void hydrateCache();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        // A different tab may have created this image or used the last slot.
        refresh();
      }
    };
    refresh();
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(onVisible, 60_000);
    return () => {
      cancelled = true;
      ++usageRevision.current;
      window.clearInterval(timer);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [candidates, refreshUsage]);

  const generateImage = useCallback(async (recipe: Recipe) => {
    if (isFarmerRecipe(recipe) || active.current) return;
    const key = getRecipeImageKey(recipe);
    active.current = key;
    setActiveKey(key);
    setStatuses(previous => ({ ...previous, [key]: { loading: true } }));
    try {
      const image = await recipeImageManager.generate(recipe);
      if (currentCandidates.current.has(key)) {
        setImages(previous => ({ ...previous, [key]: image }));
      }
      setStatuses(previous => {
        const next = { ...previous };
        delete next[key];
        return next;
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '画像生成に失敗しました。必要な場合は手動で再試行してください。';
      setStatuses(previous => {
        const next = { ...previous };
        if (currentCandidates.current.has(key)) next[key] = { error: message };
        else delete next[key];
        return next;
      });
    } finally {
      active.current = null;
      setActiveKey(null);
      await refreshUsage();
    }
  }, [refreshUsage]);

  const getImageProps = (recipe: Recipe) => {
    const key = getRecipeImageKey(recipe);
    const status = statuses[key];
    const disabledReason = storageError
      ?? (activeKey && activeKey !== key ? 'ほかの料理の画像を生成しています。' : undefined)
      ?? (usage.remaining === 0 ? '今日の画像生成は上限に達しました。日本時間の午前0時にリセットされます。' : undefined);
    return {
      image: images[key],
      isImageLoading: Boolean(status?.loading),
      imageError: status?.error,
      imageDisabledReason: disabledReason,
      onGenerateImage: isFarmerRecipe(recipe) ? undefined : generateImage,
    };
  };

  return { getImageProps, usage, notice: storageError ?? storageWarning };
}
