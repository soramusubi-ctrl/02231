# おつかれさまです！ごはん、手伝います！

> 手元の野菜から献立を考えてくれる AI アシスタント。  
> Gemini API を使ったレシピ生成・画像生成・野菜カメラ認識に対応しています。

---

## 機能一覧

| 機能 | 説明 |
|---|---|
| 野菜選択 | 手持ちの野菜をタップして選択 |
| カメラ認識 | スマホカメラで野菜を撮影して自動追加 |
| レシピ生成 | 1品・2品献立・3日分作り置き・3日分献立から選択 |
| 画像生成 | 必要な料理のボタンを押したときだけ生成。保存済み画像を再利用 |
| 画像の利用上限 | ブラウザごとに1日3回、サーバー全体の共有上限は初期値1日30回（日本時間） |
| 農家直伝レシピ | APIキー不要・無料。画像生成の上限に関係なく利用可能 |
| お気に入り | レシピを保存（LocalStorage） |
| 買い物リスト | 材料をリストに追加・チェック・コピー |
| A4 印刷 | レシピカードを A4 用紙に印刷 |

---

## 技術スタック

- **React 19** + **TypeScript**
- **Vite 6** (バンドラー)
- **TailwindCSS 3** (スタイリング)
- **Google Gemini API**
  - レシピ・野菜認識: `gemini-3-flash-preview`
  - 料理画像生成: `gemini-3.1-flash-image-preview`（Nano Banana 2）

---

## ローカル開発

### 前提条件

- Node.js 24 以上（TypeScriptを使うモックテストを含む）
- 通常のAI機能を実行する場合のみ、サーバー用の Google Gemini API キー
- 画像生成を有効にする場合のみ、共有上限を保存する Upstash Redis

### セットアップ

```bash
# 1. リポジトリをクローン
git clone https://github.com/soramusubi-ctrl/02231.git
cd 02231

# 2. 依存パッケージをインストール
npm install

# 3. 環境変数ファイルを作成
cp .env.local.example .env.local
# .env.local を編集して GEMINI_API_KEY に API キーを設定

# 4. 開発サーバーを起動
npx vercel dev
# Vercel Functions を含めて起動します。npm run dev は画面のみです。
```

### ビルド

```bash
npm run build
# → dist/ ディレクトリに出力されます
```

### 有料APIを使わない検証

```bash
npm ci
npm run typecheck
npm test
npx playwright install chromium
npm run test:e2e
```

`npm test` はプロバイダーと共有ストアをモックに差し替えます。ブラウザテストはローカルViteだけを起動し、すべての `/api/*` をモック化して外部通信を遮断します。実際のAPIキー・Redis・Vercelは不要です。既存のChromiumを使う場合は `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` で実行ファイルを指定できます。

画面だけを見る場合は `npm run dev` で起動できます。農家直伝レシピはこの状態でも使えます。画像生成の仕様・設定・検証範囲は [変更記録](docs/optional-images.md) を参照してください。

---

## Vercel へのデプロイ

### 方法 1: Vercel ダッシュボードから（推奨）

1. [vercel.com](https://vercel.com) にログイン
2. **Add New Project** → **Import Git Repository** で `soramusubi-ctrl/02231` を選択
3. **Framework Preset**: `Vite` を選択（自動検出される場合が多い）
4. **Build & Output Settings**:
   - Build Command: `npm run build`
   - Output Directory: `dist`
5. **Environment Variables** に以下を追加:
   ```
   GEMINI_API_KEY = あなたの Gemini API キー
   ```
6. **Deploy** をクリック

### 方法 2: Vercel CLI から

```bash
# Vercel CLI をインストール（未インストールの場合）
npm install -g vercel

# プロジェクトルートで実行
vercel

# 環境変数を設定
vercel env add GEMINI_API_KEY

# 本番デプロイ
vercel --prod
```

---

## 環境変数

| 変数名 | 説明 | 必須 |
|---|---|---|
| `GEMINI_API_KEY` | Google Gemini API キー | ✅ |
| `IMAGE_GENERATION_ENABLED` | `true` のときだけ料理画像の生成を有効化。初期値は停止 | 画像生成時のみ |
| `IMAGE_DAILY_LIMIT` | アプリ全体の画像生成試行数／日。初期値 `30`、`0` で停止 | 任意 |
| `UPSTASH_REDIS_REST_URL` | 画像の共有上限を保存するHTTPS REST URL | 画像生成時のみ |
| `UPSTASH_REDIS_REST_TOKEN` | 同じRedisの書き込み可能なRESTトークン | 画像生成時のみ |

> `GEMINI_API_KEY` はサーバー専用です。環境変数の名前に `VITE_` は付けないでください。農家直伝レシピはキーなしでも利用できます。

画像生成は、明示的な有効化・APIキー・共有上限ストアの設定がそろった場合だけ動きます。上限を確認できないときは有料APIを呼びません。環境変数の追加や本番公開はこの修正の適用とは別の操作です。

---

## プロジェクト構造

```
.
├── src/
│   ├── main.tsx              # エントリーポイント
│   ├── App.tsx               # メインアプリ
│   ├── types.ts              # 型定義
│   ├── index.css             # グローバルスタイル（TailwindCSS + 印刷CSS）
│   ├── components/
│   │   ├── Header.tsx        # ヘッダー・ナビゲーション
│   │   ├── VegetableManager.tsx  # 野菜選択・カメラ認識
│   │   ├── RecipeCard.tsx    # レシピカード（印刷対応）
│   │   └── ShoppingList.tsx  # 買い物リスト
│   └── services/
│       └── geminiService.ts  # Gemini API 連携
├── index.html
├── vite.config.ts
├── tailwind.config.js
├── postcss.config.js
├── tsconfig.json
├── vercel.json               # Vercel SPA 設定
└── .env.local.example        # 環境変数サンプル
```

---

## 印刷について

レシピカードの「印刷（A4）」ボタンを押すと、ブラウザの印刷ダイアログが開きます。

- **用紙サイズ**: A4 縦向き
- **余白**: 上下 15mm / 左右 12mm
- **印刷範囲**: レシピカード（材料・手順・使い回しポイント）のみ
- ヘッダー・ボタン類は自動的に非表示になります

---

## ライセンス

Private
