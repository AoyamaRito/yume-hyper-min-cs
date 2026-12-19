# バンタン Unity 講座（社会人向け）— デモ台本

// @why: 講義本番で迷わないための手順書。所要30分想定・失敗時のフォールバック付き。
// @tags: SPEC, education, demo

## カリキュラムとの接続（新規講師向けカリキュラムガイド準拠）

この講座は16章・4フェーズ構成（Phase1基礎 / Phase2チーム開発 / Phase3応用 / Phase4最終仕上げ）。
**指導の軸は「自ら判断し設計する姿勢」と「職務分離」**であり、AIは次の位置に限定的に置く:

| カリキュラム上の位置 | 本ハーネスの役割 |
|---|---|
| **第4章「ゲームAI基礎」の AI活用法**（開発時のコード修正・バック調査等でのAI活用を到達目標に含む） | 正規の教材。エージェントの内部（mcp-kit等100行）を読ませ、AIの仕組みを可視化する |
| **第2章「C#言語基礎と演習」** | 演習のレビュアー/テスト要員として使用（学生が設計・実装し、AIがテスト追加と緑ゲートを担当） |
| **第12章「C#応用設計とリファクタリング」**（保守性・拡張性） | `@why` 規約・E2Eスノーボールが「保守性の機械化」として一致 |
| **開発プロセス（企画→設計→実装→テスト→改善→公開）** | Plan-First→緑ゲート→テスト強制が「実装→テスト→改善」の可視化例 |

⚠ **禁じる運用**: 「ゲームを全部AIに作らせる」デモ。演習は自力設計が評価軸（カリキュラム明記）のため、AIは「作らせる道具」ではなく「**第4章の学習対象＋レビュアー/テスト要員**」として位置づける。受講者にはこの線引き自体を明示的に教える（職務分離の教材になる）。

📌 **導入順序（確定）**: **手作業のやり方（企画→設計→実装→手動テスト→改善）を先に教え、その後に本ハーネスを教える**。受講者が手作業の苦労を経験済みなので、「テスト強制・緑ゲートはあの面倒だった確認を機械が見落としなく守ってくれるもの」として体感差がつく。理解の逆転（道具だけ覚えて原理を知らない）を防ぐ。

## 事前準備（講義前日までに済ませる）

- [ ] デモPCに **.NET SDK 8+** と Unity（任意の最近のLTS）が入っている（**Node.js は不要** — UnityブリッジもC#版 `mcp/unity-bridge-cs` を使う。v1.8.0-cs）
- [ ] `yume-hyper-min-cs` フォルダがデスクトップ等にある（APIキー設定済み: `~/.yume-hyper-min/config.json`）
- [ ] `dotnet build mcp/unity-bridge-cs` を**事前に1回実行**しておく（`--no-build` 付きで起動するため。初回ビルド出力がstdioを汚すのを避ける）
- [ ] `dotnet run -- --doctor` を実行し、**Smart App Control が NG 表示でないか、Unity ライセンスが OK か確認**（強制モードのPCでは Unity 2021+ のスクリプトコンパイルが失敗する。ライセンス未認証だと batchmode が exit 198。講師PCなら事前に両方解消。生徒機は doctor で検出して個別対応）
- [ ] デモ用 Unity プロジェクトを1つ作り、`unity/McpBridge/` を `Assets/` にコピー済み（Editor起動時に自動で待ち受け開始）
- [ ] **リハーサル**: 下のデモ1〜2-5を一度通して、無料モデルの当日の応答品質を確認
- [ ] （ネット障害対策）mock デモも準備: `dotnet test` の様子を見せれば「APIなしでも検証できる」を伝えられる

## オープニング（5分）

1. 「今日作るもの」: AIがファイルを読み・書き・テストして**最後まで自分でやり遂げる**様子を見せる
2. ブラックボックス否定: `agent.mjs` は1ファイル1,200行、`mcp-kit.mjs` は100行。**全部中身が読める・全部自作**
3. 線引き宣言（重要）: 「AIは作らせる道具ではなく、**仕組みを学ぶ対象とレビュアー**です。設計と判断はあなた自身」— カリキュラムの指導の軸（自ら設計する姿勢）と整合させる

## デモ1: 最小体験（5分）

```bash
dotnet run -- --yes "C#のコンソールアプリ（挨拶するだけ）を dotnet run で動く形で作って"
```

見せるポイント:
- 計画 → 実装 → **`dotnet run` の緑ゲート**（exit 0 確認）→ 完了宣言の流れ
- 「完了」の前にテスト・実行確認が自動で入る仕組み（E2Eスノーボール）を一行で説明

失敗したら（無料モデルの暴走）: `--resume` で継続 or 別モデル指定 `--model <id>:free` で再実行。**これ自体が「使いこなし」の教材**としてそのまま説明する。

## デモ2: MCP の仕組み（10分）

### 2-1. MCPサーバーの中身を見る（2分）

`mcp/mcp-kit.mjs` を開いて、100行を軽く読む。「JSONを1行受け取って1行返すだけ」。

### 2-2. 教育用サーバーで動かす（3分）

```bash
dotnet run -- --mcp "node mcp/edu-server.mjs" "memo に 'MCP初体験' と書いて show_memos で確認して"
```

- 受講者演習: `mcp/edu-server.mjs` に1ツール足してもらう（README の演習課題）
- 足したツールが AI から呼べるようになる瞬間を見せる → **「AIの手足を自分で作れる」**

### 2-3. Unity ブリッジ（5分）

```bash
# C#版（Node不要・v1.8.0-cs）:
dotnet run -- --yes --mcp "dotnet run --project mcp/unity-bridge-cs --no-build" \
  "Cube を pos:0,1,0 に作って scene_info で確認し、Rigidbody を付けて capture で見た目を報告して"
# Node版（参考）:
# dotnet run -- --yes --mcp "node mcp/unity-bridge-server.mjs" "...同じ指示..."
```

- Unity Editor のヒエラルキーに Cube が増え、Rigidbody が付く瞬間を見せる
- `Tools > MCP Bridge` ウィンドウで処理件数・最後のopが増えるのを指差す
- 説明: 「Editor側C#（約870行）＋アダプタ（C#版約200行 or Node版約150行）の2部構成、どちらも全部自作」
- 発展: `scene_info all:true` で子階層込みの確認、`set_transform` / `delete_object` の Undo を見せる

### 2-4. スクショを見て操作する（vision ループ）（5分）★目玉デモ

```bash
dotnet run -- --yes --mcp "node mcp/unity-bridge-server.mjs" \
  "create_primitive でCubeを置いて capture でスクショを撮り、添付された画像にCubeが見えることを確認して「完了」"
```

- 実測: **2ステップ・約3秒**で完了。LLMが撮ったスクショを見て「画面中央に白色の立方体が写っています」と報告する
- 見せるポイント:
  - `Captures/` フォルダにPNGが増えていく様子
  - LLMが**画像を見て**判断している（位置が悪ければ自分で直して再撮影する）
  - 中身の説明: Editor側の `capture` op（Camera→RenderTexture→PNG）＋ハーネス側の画像自動添付（base64）。**両方とも100行以下**
- 発展: `set_play true` → `capture mode:game` → 動いている様子＋UI込みの確認まで任せられる
- ⚠ 事前確認: 使用モデルが画像入力対応か（`z-ai/glm-5.3-flash` / `google/gemma-4-31b-it:free` 等は対応済み。doctor で確認）

### デモ2-5: 緑ゲート修正ループ（read_console）（5分・オプション）

```bash
dotnet run -- --yes --mcp "dotnet run --project mcp/unity-bridge-cs --no-build" \
  "Player.cs にわざとセミコロンの文法エラーを入れて refresh_assets と read_console でエラーを読み、自力で直して緑ゲートを通してから報告して"
```

- 見せるポイント:
  - AIが `read_console levels:error` で「error CS1002」等を**自分で読み**、該当行を直して再検証する
  - 「実装→テスト→改善」の可視化そのもの。人間がやっていたConsoleとの睨めっこをAIが引き受ける
  - v1.7.0-cs 以前の弱点（エラーがAIに返らず学生がConsoleを見るしかなかった）を明示して、改善の「なぜ」を教える
- 失敗時の代替: Unity を起動せず `dotnet build Assembly-CSharp.csproj` の緑ゲートで同じ話ができる（ローカル検証の基本形）

## デモ3: テスト強制（スノーボール）（5分）

```bash
dotnet run -- --yes --test-only "xUnitで計算クラスのテストを足して dotnet test を通して"
```

- コードを書いたら**テストが通るまで完了を許さない**仕組みを見せる
- 「AIに任せてよい部分」と「人間が見るべき部分」の線引きをここで議論
- カリキュラム接続: これは「職務分離」の実例 — **AI＝バックエンド側の検証役、学生＝フロントエンド側の設計者**。また、開発プロセス（実装→テスト→改善）を機械が守る様子として、修了評価の「審査チェックリスト」文化とも同じ方向性

## クロージング（5分）

- 配布: 受講者には **単一exe版**（`dotnet publish -c Release -r win-x64 -p:PublishSingleFile=true` で約250KB）または dist zip。**.NET SDK だけで動く（Node不要）**
- 宿題提案: edu-server に自作ツールを1つ追加 → 次回発表

## トラブル対応早見表

| 症状 | 対処 |
|---|---|
| 429 / 応答が遅い | そのまま待つ（バックオフ自動）。ダメなら `--resume` 続行 |
| bash 確認で止まる | `--yes` を付け忘れ。デモは基本 `--yes` |
| `--doctor` で Smart App Control NG | Windowsセキュリティ → アプリとブラウザーコントロール → スマート アプリ コントロール → オフ（開発者PCの公式ガイダンス。講師PCは事前にオフ、生徒機は個別対応） |
| MCP が `Unity未接続` | Editor 側の Tools > MCP Bridge ウィンドウを開き直す |
| Unity 側が反応しない | ポート衝突 → 環境変数 `UNITY_MCP_PORT` で変更（Editor側プラグインとアダプタが同じ値を読む） |
| Unity が起動しない（exit 198） | ライセンス未認証。`dotnet run -- --doctor` で「Unity ライセンス（要確認）」が出たら Unity Hub から一度起動して Personal ライセンスを認証 |
| capture が `Camera.main がありません` | シーンに MainCamera タグのカメラがない。空シーンなら起動オプション `-executeMethod` でシーン生成するか、カメラを置いてから再実行 |
| UI（uGUI）がスクショに写らない | 通常captureはCamera.main視点。`capture mode:game`（Playモード中のみ）を使う |
| ネット全滅 | mock デモ（`dotnet test` の様子）に切り替え、「検証は全部ローカルでできる」を伝える |
