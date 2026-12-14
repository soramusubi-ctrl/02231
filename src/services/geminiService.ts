import { v4 as uuidv4 } from 'uuid';
import { ProteinType, GenerationMode } from '../types.ts';
import type { Recipe, CookingTime, RecipeMood } from '../types.ts';

export class ApiError extends Error {
  constructor(message: string, public status: number, public dispatched?: boolean) {
    super(message);
    this.name = 'ApiError';
  }
}

async function postJson<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('AI機能のサーバーに接続できません。時間をおいて再度お試しください。');
  }
  const data = await response.json();
  if (!response.ok) {
    throw new ApiError(
      typeof data?.error === 'string' ? data.error : '処理に失敗しました。',
      response.status,
      typeof data?.dispatched === 'boolean' ? data.dispatched : undefined,
    );
  }

  return data as T;
}

export const generateRecipeText = async (
  vegetables: string[],
  protein: string,
  cookingTime: CookingTime,
  mood: RecipeMood,
  allergies: string[] = [],
  mode: GenerationMode = GenerationMode.SINGLE
): Promise<Recipe[]> => {
  if (vegetables.length === 0) {
    throw new Error('野菜を選択してください。');
  }

  const recipes = await postJson<Recipe[]>('/api/generate-recipes', {
    vegetables,
    protein,
    cookingTime,
    mood,
    allergies,
    mode,
  });

  return recipes.map((recipe) => ({
    ...recipe,
    source: 'ai',
    id: recipe.id || uuidv4(),
    createdAt: recipe.createdAt || new Date().toISOString(),
  }));
};

export const generateRecipeImage = async (recipe: Recipe, requestId: string): Promise<string> => {
  const { id, source, title, ingredients, instructions, visualDescription } = recipe;
  const data = await postJson<{ imageBase64: string }>(
    '/api/generate-recipe-image',
    { recipe: { id, source, title, ingredients, instructions, visualDescription }, requestId },
    AbortSignal.timeout(75_000),
  );
  if (typeof data.imageBase64 !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(data.imageBase64)) {
    throw new Error('画像データが返りませんでした。必要な場合は手動で再試行してください。');
  }
  return data.imageBase64;
};

export const identifyVegetables = async (base64Image: string): Promise<string[]> => {
  const data = await postJson<{ vegetables: string[] }>('/api/identify-vegetables', { base64Image });
  return data.vegetables;
};

export { ProteinType };
