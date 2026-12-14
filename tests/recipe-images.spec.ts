import { test as base, expect, type BrowserContext, type Page, type Route } from '@playwright/test';

// Only fictional text and a one-pixel PNG are used. Every API request is intercepted.
const IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const GENERATE_IMAGE = 'この料理の画像を作る';
const RETRY_IMAGE = '画像を再試行する';
const GENERATE_RECIPES = 'レシピを生成する';

type MockRecipe = {
  id: string;
  title: string;
  ingredients: string[];
  instructions: string[];
  visualDescription: string;
  createdAt: string;
};

function makeRecipes(prefix = 'first', count = 9): MockRecipe[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index + 1}`,
    title: `架空のトマト料理 ${index + 1}`,
    ingredients: [`トマト ${index + 1}個`, '塩 少々'],
    instructions: [`架空の手順 ${index + 1}：トマトを切る。`, '皿に盛り付ける。'],
    visualDescription: `Fictional home-cooked tomato dish number ${index + 1}.`,
    createdAt: '2026-12-15T00:00:00.000Z',
  }));
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

type ImageCall = { recipe: MockRecipe; requestId: string };
type MockApi = {
  recipes: MockRecipe[];
  textCalls: unknown[];
  imageCalls: ImageCall[];
  unexpected: string[];
  imageResponse: (route: Route, call: ImageCall) => Promise<void>;
};

async function installMockApi(context: BrowserContext): Promise<MockApi> {
  const api: MockApi = {
    recipes: makeRecipes(),
    textCalls: [],
    imageCalls: [],
    unexpected: [],
    imageResponse: async (route) => route.fulfill({ json: { imageBase64: IMAGE } }),
  };

  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
      // Existing decorative images / fonts are blocked too; no external traffic is sent.
      if (!['images.unsplash.com', 'fonts.googleapis.com', 'fonts.gstatic.com'].includes(url.hostname)) {
        api.unexpected.push(`${request.method()} ${url.origin}${url.pathname}`);
      }
      await route.abort('blockedbyclient');
      return;
    }

    if (!url.pathname.startsWith('/api/')) {
      await route.continue();
      return;
    }

    if (request.method() === 'POST' && url.pathname === '/api/generate-recipes') {
      api.textCalls.push(request.postDataJSON());
      await route.fulfill({ json: api.recipes });
      return;
    }
    if (request.method() === 'POST' && url.pathname === '/api/generate-recipe-image') {
      const call = request.postDataJSON() as ImageCall;
      api.imageCalls.push(call);
      await api.imageResponse(route, call);
      return;
    }

    api.unexpected.push(`${request.method()} ${url.pathname}`);
    await route.abort('blockedbyclient');
  });
  return api;
}

const test = base.extend<{ api: MockApi }>({
  api: async ({ context }, use) => {
    const api = await installMockApi(context);
    await use(api);
    expect(api.unexpected, 'All unrecognized API / external service requests must be blocked').toEqual([]);
  },
});

async function generatePlan(page: Page) {
  await page.goto('/');
  await page.getByText('トマト', { exact: true }).click();
  await page.getByRole('button', { name: /3日分献立\(朝\+夕\)/ }).click();
  await page.getByRole('button', { name: GENERATE_RECIPES, exact: true }).click();
  await expect(page.locator('.recipe-card')).toHaveCount(9);
  await expect(page.getByRole('button', { name: GENERATE_RECIPES, exact: true })).toBeEnabled();
}

async function regeneratePlan(page: Page) {
  const response = page.waitForResponse((res) => res.url().endsWith('/api/generate-recipes'));
  await page.getByRole('button', { name: GENERATE_RECIPES, exact: true }).click();
  await response;
  await expect(page.getByRole('button', { name: GENERATE_RECIPES, exact: true })).toBeEnabled();
  await expect(page.locator('.recipe-card')).toHaveCount(9);
}

const card = (page: Page, index = 0) => page.locator('.recipe-card').nth(index);
const cardImage = (page: Page, index = 0) => card(page, index).locator('img');
const imageButton = (page: Page, index = 0) => card(page, index).getByRole('button', { name: GENERATE_IMAGE, exact: true });

async function createImage(page: Page, index = 0) {
  await imageButton(page, index).click();
  await expect(cardImage(page, index)).toHaveAttribute('src', IMAGE);
}

async function goToFavorites(page: Page) {
  await page.locator('header').getByRole('button', { name: 'お気に入り', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'お気に入りレシピ', exact: true })).toBeVisible();
}

test('nine recipes make no image requests; only two selected dishes call the image API', async ({ page, api }) => {
  await generatePlan(page);
  expect(api.textCalls).toHaveLength(1);
  expect(api.imageCalls).toHaveLength(0);
  await expect(page.getByRole('button', { name: GENERATE_IMAGE, exact: true })).toHaveCount(9);
  await expect(card(page).getByText('画像なしで利用できます', { exact: true })).toBeVisible();

  await createImage(page, 0);
  await createImage(page, 4);
  expect(api.imageCalls.map(({ recipe }) => recipe.id)).toEqual(['first-1', 'first-5']);
  expect(new Set(api.imageCalls.map(({ requestId }) => requestId)).size).toBe(2);
  expect(api.imageCalls.every(({ requestId }) => /^[0-9a-f-]{36}$/i.test(requestId))).toBe(true);
  await expect(page.locator('.recipe-card img')).toHaveCount(2);
  await page.setViewportSize({ width: 1280, height: 1400 });
  await page.getByRole('heading', { name: /提案されたレシピ（9品）/ })
    .evaluate((heading) => { heading.scrollIntoView({ block: 'start' }); window.scrollBy(0, -100); });
  await page.screenshot({ path: test.info().outputPath('desktop-image-selection.png') });
});

test('rapid clicks coalesce into one request and other dishes wait for completion', async ({ page, api }) => {
  const pending = deferred();
  api.imageResponse = async (route) => {
    await pending.promise;
    await route.fulfill({ json: { imageBase64: IMAGE } });
  };
  await generatePlan(page);
  // Dispatch several events in the same JS task, before React can rely on a disabled rerender.
  await imageButton(page).evaluate((button: HTMLButtonElement) => {
    for (let i = 0; i < 8; i += 1) button.click();
  });
  await expect.poll(() => api.imageCalls.length).toBe(1);
  await expect(imageButton(page, 1)).toBeDisabled();
  await expect(card(page).getByRole('button', { name: '画像を生成中…', exact: true })).toBeDisabled();
  pending.release();
  await expect(cardImage(page)).toHaveAttribute('src', IMAGE);
  await expect(imageButton(page, 1)).toBeEnabled();
  expect(api.imageCalls).toHaveLength(1);
});

test('identical content with new IDs reuses cached images; changed ingredients do not', async ({ page, api }) => {
  await generatePlan(page);
  await createImage(page);
  api.recipes = api.recipes.map((recipe) => ({ ...recipe, id: `new-${recipe.id}` }));
  await regeneratePlan(page);
  await expect(cardImage(page)).toHaveAttribute('src', IMAGE);
  expect(api.imageCalls).toHaveLength(1);

  api.recipes = api.recipes.map((recipe, index) => index === 0
    ? { ...recipe, id: 'changed-ingredients', ingredients: ['架空の黄色いトマト 2個', '塩 少々'] }
    : recipe);
  await regeneratePlan(page);
  await expect(imageButton(page)).toBeEnabled();
  await expect(cardImage(page)).toHaveCount(0);
  expect(api.imageCalls).toHaveLength(1);
});

test('a favorite saved during generation receives the image and reuses it after reload', async ({ page, api }) => {
  const pending = deferred();
  api.imageResponse = async (route) => {
    await pending.promise;
    await route.fulfill({ json: { imageBase64: IMAGE } });
  };
  await generatePlan(page);
  await imageButton(page).click();
  await expect.poll(() => api.imageCalls.length).toBe(1);
  await card(page).getByRole('button', { name: 'お気に入り', exact: true }).click();
  await goToFavorites(page);
  pending.release();
  await expect(cardImage(page)).toHaveAttribute('src', IMAGE);

  await page.reload();
  await goToFavorites(page);
  await expect(cardImage(page)).toHaveAttribute('src', IMAGE);
  expect(api.textCalls).toHaveLength(1);
  expect(api.imageCalls).toHaveLength(1);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('veggie-chef-recipes') ?? '[]'));
  expect(stored).toHaveLength(1);
  expect(stored[0].imageBase64, 'New images belong in IndexedDB, not the small localStorage recipe list').toBeUndefined();
});

test('a late image from an old plan cannot replace the next meal plan', async ({ page, api }) => {
  const pending = deferred();
  api.imageResponse = async (route) => {
    await pending.promise;
    await route.fulfill({ json: { imageBase64: IMAGE } });
  };
  await generatePlan(page);
  await imageButton(page).click();
  await expect.poll(() => api.imageCalls.length).toBe(1);
  api.recipes = makeRecipes('second').map((recipe) => ({ ...recipe, title: `別の日の${recipe.title}` }));
  await regeneratePlan(page);
  await expect(card(page).getByRole('heading', { name: '別の日の架空のトマト料理 1', exact: true })).toBeVisible();
  pending.release();
  // The busy guard clears when the old response is processed, giving a deterministic completion barrier.
  await expect(imageButton(page)).toBeEnabled();
  await expect(cardImage(page)).toHaveCount(0);
  await expect(page.locator('.recipe-card')).toHaveCount(9);
  await expect(card(page).getByRole('heading', { name: '別の日の架空のトマト料理 1', exact: true })).toBeVisible();
});

test('a provider failure leaves text usable and only an explicit retry sends another request', async ({ page, api }) => {
  api.imageResponse = async (route) => route.fulfill({
    status: 502,
    json: { error: 'モック画像生成エラー', dispatched: true },
  });
  await generatePlan(page);
  await imageButton(page).click();
  await expect(card(page).getByText('モック画像生成エラー', { exact: false })).toBeVisible();
  await expect(card(page).getByRole('button', { name: RETRY_IMAGE, exact: true })).toBeEnabled();
  expect(api.imageCalls).toHaveLength(1);
  await expect(card(page).getByText('架空の手順 1：トマトを切る。', { exact: true })).toBeVisible();
  await card(page).getByRole('button', { name: '買い物リストへ', exact: true }).click();
  await expect(card(page).getByRole('button', { name: '追加しました', exact: true })).toBeVisible();

  api.imageResponse = async (route) => route.fulfill({ json: { imageBase64: IMAGE } });
  await card(page).getByRole('button', { name: RETRY_IMAGE, exact: true }).click();
  await expect(cardImage(page)).toHaveAttribute('src', IMAGE);
  expect(api.imageCalls).toHaveLength(2);
  expect(api.imageCalls[0].requestId).not.toBe(api.imageCalls[1].requestId);
});

test('three attempts reach the daily limit while already cached images remain available', async ({ page, api }) => {
  await generatePlan(page);
  for (const index of [0, 1, 2]) await createImage(page, index);
  expect(api.imageCalls).toHaveLength(3);
  await expect(imageButton(page, 3)).toBeDisabled();
  await expect(page.getByText(/今日の画像生成\s*3\s*\/\s*3\s*回/)).toBeVisible();

  api.recipes = api.recipes.map((recipe) => ({ ...recipe, id: `cached-${recipe.id}` }));
  await regeneratePlan(page);
  await expect(page.locator('.recipe-card img')).toHaveCount(3);
  await expect(imageButton(page, 3)).toBeDisabled();
  expect(api.imageCalls).toHaveLength(3);

  await generatePlan(page);
  await expect(page.locator('.recipe-card img')).toHaveCount(3);
  await expect(imageButton(page, 3)).toBeDisabled();
  await expect(page.getByText(/今日の画像生成\s*3\s*\/\s*3\s*回/)).toBeVisible();
  expect(api.imageCalls).toHaveLength(3);
});

test('an explicit pre-dispatch server rejection does not spend the local allowance', async ({ page, api }) => {
  api.imageResponse = async (route) => route.fulfill({
    status: 503,
    json: { error: '画像生成は現在お休み中です。', code: 'IMAGE_GENERATION_DISABLED', dispatched: false },
  });
  await generatePlan(page);
  await imageButton(page).click();
  await expect(card(page).getByText('画像生成は現在お休み中です。', { exact: false })).toBeVisible();
  await expect(page.getByText(/今日の画像生成\s*0\s*\/\s*3\s*回/)).toBeVisible();
  expect(api.imageCalls).toHaveLength(1);
});

test('a pending image in another tab cannot trigger a duplicate provider request', async ({ page, context, api }) => {
  const pending = deferred();
  api.imageResponse = async (route) => {
    await pending.promise;
    await route.fulfill({ json: { imageBase64: IMAGE } });
  };
  await generatePlan(page);
  const second = await context.newPage();
  await generatePlan(second);
  await imageButton(page).click();
  await expect.poll(() => api.imageCalls.length).toBe(1);
  await imageButton(second).click();
  await expect(card(second).getByText(/別の|ほかの|他の|生成中|お待ち/)).toBeVisible();
  expect(api.imageCalls).toHaveLength(1);
  pending.release();
  await expect(cardImage(page)).toHaveAttribute('src', IMAGE);
  // A refresh reads the shared persistent cache without another API call.
  await generatePlan(second);
  await expect(cardImage(second)).toHaveAttribute('src', IMAGE);
  expect(api.imageCalls).toHaveLength(1);
  await second.close();
});

test('two tabs competing for the last daily slot dispatch at most one new image request', async ({ page, context, api }) => {
  await generatePlan(page);
  await createImage(page, 0);
  await createImage(page, 1);
  const second = await context.newPage();
  await generatePlan(second);
  const pending = deferred();
  api.imageResponse = async (route) => {
    await pending.promise;
    await route.fulfill({ json: { imageBase64: IMAGE } });
  };

  await Promise.all([imageButton(page, 2).click(), imageButton(second, 3).click()]);
  await expect.poll(() => api.imageCalls.length).toBe(3);
  const firstPageWon = api.imageCalls[2].recipe.id === 'first-3';
  const winner = firstPageWon ? page : second;
  const winnerIndex = firstPageWon ? 2 : 3;
  const loser = firstPageWon ? second : page;
  const loserIndex = firstPageWon ? 3 : 2;
  await expect(card(loser, loserIndex).getByRole('alert')).toBeVisible();
  expect(api.imageCalls).toHaveLength(3);
  pending.release();
  await expect(cardImage(winner, winnerIndex)).toHaveAttribute('src', IMAGE);
  await expect(page.getByText(/今日の画像生成\s*3\s*\/\s*3\s*回/)).toBeVisible();
  await expect(second.getByText(/今日の画像生成\s*3\s*\/\s*3\s*回/)).toBeVisible();
  expect(api.imageCalls).toHaveLength(3);
  await second.close();
});

test('legacy farmer favorites retain their saved images without requiring any API', async ({ page, api }) => {
  await page.addInitScript(({ recipe, image }) => {
    localStorage.setItem('veggie-chef-recipes', JSON.stringify([{ ...recipe, imageBase64: image }]));
  }, { recipe: { ...makeRecipes('legacy', 1)[0], id: 'farmer-legacy', title: '保存済みの農家直伝レシピ' }, image: IMAGE });
  await page.goto('/');
  await goToFavorites(page);
  await expect(cardImage(page)).toHaveAttribute('src', IMAGE);
  await expect(page.getByRole('button', { name: GENERATE_IMAGE, exact: true })).toHaveCount(0);
  expect(api.textCalls).toHaveLength(0);
  expect(api.imageCalls).toHaveLength(0);
});

test('farmer recipes stay free at the image limit, including favorites, shopping and print', async ({ page, api }) => {
  await generatePlan(page);
  for (const index of [0, 1, 2]) await createImage(page, index);
  await page.getByRole('button', { name: '農家直伝', exact: true }).click();
  await page.getByRole('button', { name: GENERATE_RECIPES, exact: true }).click();
  await expect(card(page).getByRole('heading', { name: '【農家直伝】トマトの塩麹漬け', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: GENERATE_IMAGE, exact: true })).toHaveCount(0);
  expect(api.textCalls).toHaveLength(1);
  expect(api.imageCalls).toHaveLength(3);

  await card(page).getByRole('button', { name: 'お気に入り', exact: true }).click();
  await goToFavorites(page);
  await expect(page.getByRole('button', { name: GENERATE_IMAGE, exact: true })).toHaveCount(0);
  await card(page).getByRole('button', { name: '買い物リストへ', exact: true }).click();
  await page.locator('header').getByRole('button', { name: '買い物リスト', exact: true }).click();
  await expect(page.getByText('塩麹 大さじ2', { exact: true })).toBeVisible();
  await goToFavorites(page);
  await page.evaluate(() => {
    const state = window as unknown as Window & { printCalls: number };
    state.printCalls = 0;
    window.print = () => { state.printCalls += 1; };
    window.focus = () => {};
  });
  await card(page).getByRole('button', { name: '印刷（A4）', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as Window & { printCalls: number }).printCalls)).toBe(1);
  expect(api.textCalls).toHaveLength(1);
  expect(api.imageCalls).toHaveLength(3);
});

test('unavailable image storage prevents paid requests but does not block local farmer recipes', async ({ page, api }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      get() { throw new DOMException('Mock storage is unavailable', 'SecurityError'); },
    });
  });
  await generatePlan(page);
  await expect(imageButton(page)).toBeDisabled();
  await expect(page.getByRole('alert').filter({ hasText: /保存|ストレージ|端末/ }).first()).toBeVisible();
  expect(api.imageCalls).toHaveLength(0);
  await page.getByRole('button', { name: '農家直伝', exact: true }).click();
  await page.getByRole('button', { name: GENERATE_RECIPES, exact: true }).click();
  await expect(card(page).getByRole('heading', { name: '【農家直伝】トマトの塩麹漬け', exact: true })).toBeVisible();
  expect(api.textCalls).toHaveLength(1);
  expect(api.imageCalls).toHaveLength(0);
});

test('a narrow mobile screen can use text recipes and explicit image controls without overflow', async ({ page, api }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await generatePlan(page);
  await expect(imageButton(page)).toBeVisible();
  await expect(card(page).getByRole('button', { name: '買い物リストへ', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(api.imageCalls).toHaveLength(0);
  await createImage(page, 0);
  await createImage(page, 1);
  await card(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('mobile-image-controls.png') });
});
