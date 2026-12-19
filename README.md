# yume-hyper-min-cs — 単一ファイル・依存ゼロのミニコーディングハーネス（C#/.NET対応版）

> **Unityブリッジ実用化（v1.8.0-cs）**: 緑ゲートの修正ループをAI内で完結させる `read_console` op を追加（LogEntries 反射 → 版差時は Editor.log フォールバック）。さらに `set_transform` / `add_component` / `delete_object`、子階層込み `scene_info`、UI込み Game View キャプチャ（`capture mode:game`・Playモード）を追加。正規表現JSONパースを内製MiniJsonに置換。**C#製Unityブリッジ（`mcp/unity-bridge-cs/`）** で Unity デモも Node 不要に。検証は4層: `test/unity-compile-check.mjs`（実Roslyn+実DLLでコンパイル）／ `test/unity-api-check`（実機 UnityEditor.dll のメタデータで反射前提を検証・**Unity起動不要**・Unity 6000.7.1f1 の `condition→message` 改名バグを検出）／ `test/unity-bridge-cs.test.mjs`（TCPモックE2E）／ `test/unity-live-check.mjs`（**実機ライブ全op検証**・ライセンス認証後に `npm run test:unity-live -- <プロジェクトパス>`）。
>
> **講義スライド**: `slides.html` — 依存ゼロの単一HTMLスライド（15枚・キーボード操作・PDF印刷対応・実写スクショ埋め込み）。`dotnet run -- --serve` でブラウザから提示可能。
>
> **スクショを見て操作する(vision)対応（v1.7.0-cs）**: `--mcp` 接続したブリッジの `capture` op（EditorのCameraをPNG保存）の結果パスは自動でbase64画像として次のメッセージに添付され、LLMが画面を見て判断する。「Cubeを置いてPlayしてスクショで確認して」が1コマンドで動く。要 vision対応モデル（`z-ai/glm-5.3-flash` / `google/gemma-4-31b-it:free` 等は対応済み）。モックMCPサーバーでのE2E検証済み（画像中の文字を正確に読めた）。
>
> **C#ネイティブ版（v1.6.0-cs / agent.cs）**: Node.js に一切依存しない .NET 8 単一ファイル実装。`agent.mjs`（Node版）の全機能を C# に移植済み。npm / Node ランタイム不要で、**dotnet SDK 8 だけで動きます**。
>
> ```bash
> # 実行（dotnet SDK のみ必要）
> dotnet run -- "こんにちはと書いた hello.txt を作って"
> dotnet run -- --yes --json "TODOアプリを作って"   # 全自動 + JSON出力
> dotnet run -- --resume "続きをやって"           # セッション継続
> dotnet run -- --doctor                        # 環境チェック
> ```
>
> 実装: `agent.cs`（1ファイル・NuGet依存ゼロ）。4ツール（read/write/edit/bash）、MCPクライアント（stdio JSON-RPC）、内蔵Webサーバー（TcpListener 素書き・URL ACL不要）、E2Eスノーボール強制、`--test-only`、`--json`、120秒bashタイムアウト、迷走ガード、壊れたJSON引数の自動修復まで完全移植。設定・セッションは Node 版と同じ `~/.yume-hyper-min/` を共有（config.json に APIキー・pin・fallbacks を保存、キー未登録なら `dotnet run -- --init`）。

### Unity プロジェクトでの使い方（講義ルート）

> **推奨**: Unity を起動せず `dotnet build` でスクリプトの緑ゲートを回す。
> Unity は「Preferences → External Tools → Generate all csproj files」を一度有効化すると `Assembly-CSharp.csproj` が生成される。以降、エージェントは `dotnet build Assembly-CSharp.csproj`（数秒・Node不要・Smart App Control 無関係）で構文エラー検出する。エディタ上でのコンパイルエラー・警告は MCPブリッジの `read_console` で読める。
>
> ```bash
> # 緑ゲートループ（AI内で完結）: 書く → dotnet build → エラー修正 → refresh_assets + read_console で最終確認
> dotnet run -- --yes "Player.cs にジャンプ処理を追加して dotnet build Assembly-CSharp.csproj で検証して"
>
> # Unityエディタを直接操作する場合（Node不要・C#版ブリッジ）
> dotnet build mcp/unity-bridge-cs
> dotnet run -- --yes --mcp "dotnet run --project mcp/unity-bridge-cs --no-build" \
>   "Cube を pos:0,1,0 に作って set_transform で回して capture で確認して"
> ```
>
> **Unity CLI（batchmode）は推奨しない**: 1回45〜80秒かかる・GUI Editor起動中はプロジェクトロックで排他・Smart App Control 有効PCでは ILPP/Burst DLL がブロックされコンパイル不能（実測）。`--doctor` が SAC 強制モードを検出して講義前に警告する。

> 本フォルダは yume-hyper-min v1.5.0 の **C#対応フォーク（v1.6.0-cs）** です。
> 変更点: `.cs` / `.csx` / `.cshtml` / `.razor` をコードファイルとして認識し、`dotnet test` / `dotnet build` をテスト実行として検出。E2Eスノーボール強制・`--test-only` モードが C#(.NET) プロジェクトでも正しく機能します。テストコマンドの指示は言語汎化（node --test / npm test / pytest / go test / cargo test / dotnet test）。
> さらに `pruneMessages` を O(n²)→O(n) に最適化（5,000msg のセッション圧縮が 5.97秒 → 9.2ms）。Test 4 の mock シナリオにテスト実行ステップを追加し E2E 全10シナリオ PASS。計測は `npm run test:perf`。
>
> **MCP対応（v1.6.0-cs）**: `--mcp <command>` で外部MCPサーバーをstdio接続（依存ゼロ・複数指定可）。サーバー側のツールが `mcp_s1_<名前>` 形式でLLMに追加開放され、`tools/call` が中継される。`--test-only` 時はMCP呼出しを拒否。起動失敗時は警告して4ツールで続行。検証は `npm run test:mcp`。
>
> **自作MCPサーバー群（`mcp/`）**: 極小フレームワーク `mcp-kit.mjs`（100行・教材）＋教育用サーバー `edu-server.mjs`＋Unity Editor ブリッジ `unity-bridge-server.mjs`（Editor側C#プラグインは `unity/`）。検証は `npm run test:mcp-kit`。講義デモ台本は `DEMO_SCRIPT.md`。
>
> **堅牢性修正（v1.6.0-cs）**: bash ツールに 120 秒タイムアウト（無限ループ停止対策）／内蔵Webサーバーから CORS `*` を廃止（ローカルファイルの他サイト読み出し防止）／ブラウザエラー収集にサイズ・件数上限。
>
> ```bash
> node agent.mjs --mcp "node unity-mcp-server.mjs" --yes "プレイヤーを動かすスクリプトを作ってEditorで確認して"
> ```

---

## 元リポジトリ（yume-hyper-min）について

> **設計者**: Hiroyuki OKINOI  
> **ライセンス**: MIT License  
> **Windows が基本対応環境です**（install.cmd ・ PowerShell/コマンドプロンプトで動作。Chrome/Edge があれば UI 検証スキルも使用可）。macOS/Linux も install.sh で同じく動きます。

// @why: [2026-09-04] pi + yume-kit 群はツール定義とシステムプロンプトが大きく、OpenRouter の :free モデル/低価格モデルには文脈が重すぎる。read/write/edit/bash の4ツールに絞り、node 標準機能だけで動く薄いハーネスを作る。
// @tags: [code, harness]

---

## 制作意図・設計思想（Design Intent & Philosophy）

本システムは、現代の AI エージェント開発が直面している「巨大化・高コスト化・複雑化」の罠に対するアンチテーゼとして設計されました。

```
                    ┌─────────────────────────────────────────┐
                    │       yume-hyper-min の 5 大設計思想    │
                    └────────────────────┬────────────────────┘
          ┌──────────────────┬───────────┴───────────┬──────────────────┐
          ▼                  ▼                       ▼                  ▼
   ① 第一原理の4ツール   ② 無料枠・小規模の民主化 ③ ドメインタグ(意味型化) ④ 親エージェント共生
          │                  │                       │                  │
          └──────────────────┴───────────┬───────────┴──────────────────┘
                                         ▼
                                 ⑤ ゼロ依存の可搬性
```

1. **第一原理への回帰（極小規約・4つのツール）**
   - 多くのフレームワークが数千トークンのプロンプトと巨大 Schema で LLM の注意機構（Attention）を浪費する中、エージェントの本質を `read / write / edit / bash` の 4 操作に凝縮。LLM の脳容量を 99% 課題解決に集中させます。
2. **低スペック・無料枠（:free）LLM の民主化**
   - 「壊れ JSON の自動修復」「Lite プロファイル」「計画ファースト段階的増分実装（Plan-First）」「計画認識型スマート Nudge」を内蔵し、高額なフロンティアモデルだけでなく、OpenRouter の無料枠や 7b〜30b クラスの小型モデルでも一気実装による自滅を防ぎ自律コーディングを完遂可能にします。
3. **データ表現とロジックの型・推論局所化（Domain Tags & Pure Functions）**
   - 確率的な LLM が誤認しやすい値（通貨、3D座標、ID等）を `usd:100`, `jpy:1500`, `pos:x:10,y:20,z:30`, `n:3` のように **「値自体に型と意味を埋め込む」** ことで推論ブレを防止。
   - さらにロジックを **「純粋関数（引数→戻り値）」** に局所化させ、外部状態の追跡による脳容量パンクとバグを防ぎ、即座に単体テスト（緑ゲート）を通せる構造を強制します。
4. **二層階層アーキテクチャ（親 pi ↔ 子 yume-hyper-min の共生）**
   - 高知能な親エージェント（pi）の貴重なコンテキストを些細な作業ログで汚さず、サブタスクを yume-hyper-min に委譲して `--json` で結果だけを受け取る、持続可能なマルチエージェント運用を実現します。
5. **ゼロ依存の普遍的可搬性（教育・再配布の即効性）**
   - `npm install` や外部バイナリを一切排除し、Node.js 18+ のみで動作。Windows / Mac を問わず zip 展開後 1 クリックで誰でも即日エージェント開発を始められます。

---

## これは何

- **1ファイル**（`agent.mjs`）・**npm 不要**・node 18+ の fetch だけで動作
- OpenRouter の `openrouter/free`（統続エイリアス.無料）を標準に、キー1つで read/write/edit/bash のエージェントループ
- システムプロンプト約200トークン・ツール定義4個。小さいモデルに「仕事」を残す
- セッションは JSONL。`--resume` で文脈を引き継ぐ（作業ディレクトリごとに分離）
- 迷走ガード（同一ツール4連呼で中断）・429/5xx バックオフ・モデル自動フェイルオーバー
- **計画ファースト・段階的増分実装**: 一気に作ろうとせず、調査・計画 → 1ステップ1ファイル実装 → 緑ゲート検証の原則をプロンプトとスマートNudgeで誘導
- **毎回の初期読み込み**: 起動のたびに「あなたは yume-hyper-min で動作中」の初期指示を必ず LLM に渡す（自分がこのハーネスであることの自己認識を毎回固定）
- **設定の自己更新**: `~/.yume-hyper-min/config.json` を実行のたびに自動更新（実行回数・最終実行時刻・モデル別の成功/失敗・次に優先するモデル）。「前回うまくいったモデル」を覚えて次回を改善する
- **作業領域保護**: read/write/edit は CWD 外・symlink 経由の脱出を拒否。`--test-only` の bash もテスト実行コマンドに限定
- **同梱webserver**: `node webserver.mjs` でlocalhostに配信。file://直開きによるfetch・ES Modules・相対パス差異を避ける
- **緑ゲート状態**: コード変更後は成功した bash 実行を確認しない限り完了扱いにしない。`--json` の確認UIは stderr に出力

## 配布について

**このフォルダ丸ごとが配布物です**。コピー（または zip 化）して生徒に配ってください。
`dist/` の中にも同内容の zip / npm pack を置いてありますが、必要最低限ならこのフォルダを渡すだけで動きます（Node.js 18+ のみ必要）。

インストールはフォルダ内で:

```bash
bash install.sh      # macOS/Linux
install.cmd          # Windows
```
それと `yume-hyper-min --init` で OpenRouter キーを登録 → すぐ使えます。

## インストール（生徒・受講者向け）

**主経路（v1.8.0-cs）: .NET SDK 8 だけ。Node.js は不要**（OpenRouter アカウント（無料）のみ別途）。

```bash
# 1) 配布フォルダを展開してセットアップ（macOS/Linux）
bash install.sh
# Windows は install.cmd をダブルクリック
#   → C#版のビルド + Unityブリッジ（C#版）の事前ビルドまで一括

# 2) OpenRouter API キー（無料）を登録
#    https://openrouter.ai/keys で作成 → 下のコマンド
dotnet run -- --init

# 3) 環境診断（講義前は必須: Unityのライセンス/SAC も見る）
dotnet run -- --doctor

# 4) 動くか確認: hello.txt が作られる（<展開したフォルダ> は実パスに読み替え）
mkdir ~/yhm-demo && cd ~/yhm-demo
dotnet run --project <展開したフォルダ> -- "こんにちはと書いた hello.txt を作って"
```

**任意の Node.js 版（agent.mjs）**: Node.js 18+（https://nodejs.org の LTS）が必要。`npm i -g ./`（install.sh/cmd が既にやる場合は不要）で `yume-hyper-min-cs` コマンド化。C#版と同じ `~/.yume-hyper-min/` 設定・セッションを共有します。

- キーは `~/.yume-hyper-min/config.json` に保存（Unix系では権限0600）。または作業フォルダの`.env`に`OPENROUTER_API_KEY=...`を書いても可
- `.env`では`OPENROUTER_MODEL=openrouter/free`も指定できます。`--paid`を付けない限り、モデルは無料指定（`openrouter/free`または`:free`）に正規化されます
- 既定モデルは `openrouter/free`（無料）。429/不足時は他の `:free` に自動切替

`.env.example`を`.env`にコピーして使えます。実キーは配布ZIP・Webサイト・Gitに入れないでください。

## 使い方

```bash
# タスク実行（デフォルト: openrouter/free = 統続エイリアス。OpenRouter側が無料モデルを自動選択）
node agent.mjs "requestsの簡単なTODOアプリを1ファイルで作って"

# 全自動（bash の確認をスキップ）※ローカル専用・自己責任
node agent.mjs --yes "テストを書いて rev して"

# 前回のセッションを継続
node agent.mjs --resume "直した。もう一度通して"

# モデルを指定（無指定は openrouter/free。個別無料は :free サフィックス、有料は --paid）
node agent.mjs --model cohere/north-mini-code:free "コードレビュー"
node agent.mjs --model deepseek/deepseek-v4-flash --paid "本気で直して"
```

### オプション

> 無料モデルを使う場合は、`.env`の`OPENROUTER_MODEL=openrouter/free`（または未指定）を使用してください。有料モデルは`--paid`を明示した場合のみ許可されます。
>
> `--test-only` はテストファイルの read/write/edit と、`npm test` / `node --test` / `pytest` / `go test` などの検証コマンドだけを許可します。任意の bash は実行できません。

| フラグ | 意味 |
|---|---|
| `--model <id>` | モデル指定（無指定なら統続エイリアス `openrouter/free`） |
| `--paid` | `:free` を付けない（有料モデル直接用） |
| `--no-fallback` | フェイルオーバー無効（落ちたら個別 `:free` に順に切替） |
| `--resume` | 最新セッションを継続（履歴を完全復元） |
| `--yes` / `-y` | bash の実行確認をスキップ |
| `--json` | 機械可読な JSON 形式で実行結果を出力（pi などの親プロセス連携用） |
| `--test-only` | テスト作成専用ワーカーモード（テストファイルの変更とテスト実行コマンドのみ許可） |
| `--serve` | 内蔵Webサーバー単体起動（CWDプレビュー＆ブラウザconsole.error自動収集） |
| `--mcp <cmd>` | 外部MCPサーバーをstdio接続で統合（複数指定可・依存ゼロ実装） |
| `--doctor` | 環境事前チェック（Node/APIキー/モデル/dotnet/Unity/ポートを一括診断） |
| `--port N` | Webサーバーの開始ポート番号（既定3000。衝突時は自動で次の空きポートを探索） |
| `--max-steps N` | ステップ上限（デフォルト40） |

## 設定（自己更新される）

`~/.yume-hyper-min/config.json`（実行のたびに**自動で更新**されます。手で全部書く必要なし）

```json
{
  "model": "openrouter/free",
  "fallbacks": ["z-ai/glm-5.2:free", "google/gemma-4-31b-it:free"],
  "instructions": "あなたは日本語で答えよ。",
  "stats": { "runs": 12, "byModel": { "openrouter/free": { "ok": 24, "fail": 1 } } },
  "lastRun": "2026-09-02T...",
  "lastOkModel": "openrouter/free"
}
```

| キー | 役割 |
|---|---|
| `model` | 既定モデル（指定なし時に使う） |
| `pin` | `true` で `model` に固定（lastOkModel 学習・`:free` 自動付与を無効化。有料モデル固定運用用） |
| `fallbacks` | フェイルオーバー候補（成功回数順に並び替えられる） |
| `instructions` | **毎回の初期指示**に追加される文字列（手で書ける唯一のおまじない） |
| `domainTags` | ドメインタグ規約の使用ドメイン一覧（例: ["usd","jpy","pos"]）|
| `stats` / `lastRun` / `lastOkModel` | ハーネスが自己更新（実行履歴・モデル学習） |
| `who` | 変更者タグ。設定すると作成ファイルに `// @who: <名前>` を書くよう指示 |

- ドメインタグ規約（ユーザー発明・2026）: 値を整数型でなく「ドメイン名:値」の文字列で扱う（`usd:100` / `x:10,y:20,z:30`）。SDL 全体に常時載る。`domainTags` で必須ドメインを指定できる。

- 起動のたびに最初に「あなたは yume-hyper-min（agent.mjs v…）で動作中」を LLM へ渡します。
  `instructions` を書くとそれも毎回渡ります。
- 次回以降、モデル未指定なら「前回うまくいったモデル」を優先します（`--model` 指定が最優先）。

APIキーは`OPENROUTER_API_KEY`環境変数（`.env`からも読む）か、`--init`で登録（`config.apiKey`に保存）。モデルは`OPENROUTER_MODEL`環境変数（`.env`からも読む）で指定できます。

## 同梱ローカルWebサーバー

HTMLやJavaScriptを確認するときは、`file://`で直接開かず、同梱のNode.js標準Webサーバーを使います。

```bash
node webserver.mjs                 # カレントディレクトリを http://127.0.0.1:4173/ で配信
node webserver.mjs . --port 8080   # ポート指定
```

Windowsではコマンドプロンプトで実行し、表示されたURLをChrome/Edgeで開いてください。外部公開はせず、`127.0.0.1`（このPC自身）だけで待ち受けます。停止は`Ctrl+C`です。

## ツール

| ツール | 内容 |
|---|---|
| `read` | ファイルを読む（行範囲指定可） |
| `write` | ファイル作成/上書き（親dir自動作成） |
| `edit` | oldText→newText の置換 |
| `bash` | シェル実行（デフォルトは実行前に y/n 確認） |

## 低スペックLLM向け最適化

free アリに出ない / ローカル小モデル（7b前後）では、以下の対策を自動で適用します。

| 対策 | 動作 |
|---|---|
| **壊れJSON修復** | 引数が壊れ（シングルクォート/フェンス/閉じ欠け）ていても `repairArgs` が修復して実行。失敗しても主要キーを拾う |
| **語るだけnudge** | ツールを呼ばずテキストだけで回答し続けると最大2回「実際にツールを呼べ」と促す（作業不足が減る） |
| **lite プロファイル** | `--lite` かモデルIDが small/lite/nano/tiny/1.5b/3b/7b/8b/14b 相当なら自動。max_tokens 2048・温度0.1・ツール説明短縮・出力カット(2KB) |
| **ゆるいtool 取り込み** | `function` が文字列だったり `arguments` が文字列でなくても取り出す |

```bash
# 明示的に lite（スモールモデルを使う時）
node agent.mjs --lite "低スペックで実行"
# 自動判定（モデルIDに small/lite/7b 等が含まれる）
node agent.mjs --model ollama/qwen2.5-coder:7b "ローカルで"
```

```bash
mock.mjs はローカルで OpenRouter 互換 API を模す。シナリオを MOCK_BODY で指定。
MOCK_BODY='["read","write","done"]' node mock.mjs &
OR_BASE=http://localhost:8787/v1 \
OPENROUTER_API_KEY=sk-test \
node agent.mjs --yes "テスト"
```

- `FAIL_FIRST=1` … 最初のリクエストを 429 にする（リトライ検証）
- シナリオ要素: `read` / `write` / `bash` / その他=完了 / `talk`（語るだけ：nudge検証）/ `raw`（壊れJSON引数：修復検証）/ `mcp`（MCPツール呼出）
- 注意: **シナリオの最終要素が最後まで繰り返される**（完了に到達させたい場合は最後に `done` を入れる）

## オプション: Web UI 検証スキル (ui-graph)

Web UI を作るときのレイアウト破綻（はみ出し・遮蔽・極小タップ・ゼロ縮退）を機械検出する付属スキルです。

- **軽度でも有効**: ui-graph は LLM を使いません（ブラウザ内 DOM 計算）。計算結果を文字列 + exit code で返すので、軽量 LLM の誤判定・誤測定を補正します。
- `skills/ui-web/` に同席。この Mac・生徒のマシン両方で使えます。

```bash
# 初回だけ playwright-core を導入（任意の追加依存）
cd skills/ui-web && npm install && cd ../..

# 有効化（--init の「使いますか?」で y、または config.json の uiGraph: true）
node agent.mjs --init
# → HTML/UI を作ったときは「node skills/ui-web/ui-graph.mjs scan <file>」で検証する、がシステムプロンプに入る
```

単体でも使える: `node skills/ui-web/ui-graph.mjs scan <file.html> --mobile`

## テスト（モック API / API キー不要）

```bash
mock.mjs はローカルで OpenRouter 互換 API を模す。シナリオを MOCK_BODY で指定。
MOCK_BODY='["read","write","done"]' node mock.mjs &
OR_BASE=http://localhost:8787/v1 \
OPENROUTER_API_KEY=sk-test \
node agent.mjs --yes "テスト"
```

- `FAIL_FIRST=1` … 最初のリクエストを 429 にする（リトライ検証）
- シナリオ要素: `read` / `write` / `bash` / `done`（完了）/ `talk`（語るだけ：nudge検証）/ `raw`（壊れJSON引数：修復検証）

## 設計メモ（なぜ軽いか）

- デフォルトは `openrouter/free`（OpenRouter の統続エイリアス。サーバー側がその時点で利用可能な無料モデルを選択）。
  個別の `:free` モデルに固定したい場合は `--model <id>:free`。
- ツール定義は各2行。システムプロンプトは規約のみ（文脈ファイル/スキル/メモリなし）
- 古い user/assistant は概算トークンでドロップ（要約しない。小モデルに要約をさせない）
- JSONL は user/assistant の生テキストのみ保存。tool 履歴はセッションには残さない（重いため）
- OpenRouter の「:free」レート制限（20req/min 程度）はバックオフ+フェイルオーバーで吸収

## 既知の限界

- 14並列実行なし・検索なし・画像なし。プランナーなし。ただの「read/write/edit/bash ループ」
- セッション復元はテキストのみ（編集方針の履歴は進捗に残らない）。セッションは作業ディレクトリごとに分離される
- Web UI確認は`file://`ではなく、同梱の`node webserver.mjs`を使う
- free モデルの応答品質は変動する。迷走したら `--resume` か別モデルで
- APIキーは設定ファイルに保存されるため、共有アカウントでは環境変数の利用を推奨
- APIキーは設定ファイルに保存されるため、共有アカウントでは環境変数の利用を推奨

## ライセンスと帰属

**MIT License** — `LICENSE` 参照。許諾条件:

- 本フォルダ丸ごとの複製・改変・再配布・講義での利用・商用利用まで自由（無保証）。生徒が自分の作品で使うのも自由
- **配布物には `LICENSE` を必ず同梱**（このフォルダ丸ごと配れば入っている。ファイルを取り出して配るときは注意）
- 本リポジトリは yume-hyper-min（設計者: Hiroyuki OKINOI・MIT）のフォーク。フォークの変更点（C#版・Unityブリッジ・MCP等）もMITで提供する

**同一梱物に含まれない外部依存（各自インストール）:**

- OpenRouter API（無料モデル利用時）— 各自でキーを取得。**キーを配布物・Git・スクショに入れないこと**
- playwright-core（`skills/ui-web` を使う場合のみ `npm install`）— 別ライセンス。スキル本体は自前
- Unity / OpenRouter / 各モデル名の表記は商品の識別のため。本ツールはこれらの提供元と無関係です

**配布手順（講師向け）:** このフォルダをそのままzip化して配ればよい。`dist/` の `yume-hyper-min-cs-<版>.zip` / `.tgz`（npm pack 相当）は同内容。`.env`・`bin/`・`obj/`・`node_modules/` は配布物に含めない（本zipは排除済み）