# unity/ — Unity Editor ブリッジ（全部自作）

// @why: MCPサーバーを購入・依存せず、講義で「中身が見える」状態で Unity をエージェントに操作させるため。Editor側プラグインと Node側/C#側アダプタの2部構成。
// @tags: SPEC, mcp, unity, education

## 構成（2部構成）

```
yume-hyper-min-cs (MCPクライアント)
    │ stdio（行区切りJSON-RPC）
mcp/unity-bridge-server.mjs   ← Node側アダプタ（Nodeを使う場合）
  or
mcp/unity-bridge-cs/          ← C#側アダプタ（v1.8.0-cs・Node不要）
    │ TCP 127.0.0.1:7777（1接続=1リクエスト）
unity/McpBridge/Editor/McpBridge.cs  ← Unity Editor側プラグイン（このフォルダ）
    │
Unity Editor（シーン操作・再生・コンパイル・コンソール読み取り）
```

なぜ2部構成か: Unity Editor は stdio 子プロセスにできないため。Editor 内 C# が TCP で待ち受け、アダプタがそれを MCP に変換する。**両方の中身が全部読める**のが自作の利点。C#版は `mcp-kit.mjs` と同じツール面を `Program.cs`（約200行）で提供する。

## Editor 側の導入（受講者手順）

1. `unity/McpBridge/` フォルダを、Unity プロジェクトの `Assets/` の下にコピーする
   （例: `Assets/McpBridge/Editor/McpBridge.cs` — Editor フォルダ直下なので自動コンパイルされる）
2. コンパイルが通ると**自動で待ち受け開始**（127.0.0.1:7777）
3. メニュー **Tools > MCP Bridge** で状態ウィンドウを開ける（待ち受け中か・処理件数・最後のopが見える）
4. ポート 7777 が他の用途と衝突する場合は、**環境変数 `UNITY_MCP_PORT`** で変更する（Editor側プラグイン・両アダプタ・doctor が同じ環境変数を読む。コード変更は不要）

## 動作確認の手順（講義デモの流れ）

```bash
# C#版（Node不要・v1.8.0-cs 推奨）:
dotnet build mcp/unity-bridge-cs
node agent.mjs --mcp "dotnet run --project mcp/unity-bridge-cs --no-build" --yes \
  "Cube を原点に作って scene_info で確認して"
# Node版でも同じ:
node agent.mjs --mcp "node mcp/unity-bridge-server.mjs" --yes "Cube を原点に作って scene_info で確認して"
```

エージェントの動き:
1. `mcp_s1_editor_ping` で接続確認
2. `mcp_s1_create_primitive` で Cube 生成（`pos:x,y,z` ドメインタグ形式）
3. `mcp_s1_scene_info` で結果確認 → LLM が自力で緑ゲートを回す

Unity 側で見えるもの: ヒエラルキーに Cube が増える。Tools > MCP Bridge で処理件数が増える。

## 対応コマンド（op）

| op | Editor 側の動作 | 用途 |
|---|---|---|
| `ping` | unityVersion を返す | 接続確認（最初の一歩） |
| `scene_info` | シーン名＋ヒエラルキー（`all:true` で子階層も・上限あり） | 状態把握 |
| `create_primitive` | 基本形状を生成（Undo登録・シーンDirty化）。座標は `pos:x,y,z`。**読めない座標はエラーで返す**（黙って原点にしない） | シーン構築 |
| `set_transform` | 指定オブジェクトの pos/rot/scale を設定（未指定は現状維持・Undo登録） | 配置調整 |
| `add_component` | 指定オブジェクトにコンポーネント追加（UnityEngine配下＋Assembly-CSharp のクラスを解決） | 挙動付け |
| `delete_object` | 指定オブジェクト削除（Undo可能） | シーン整理 |
| `set_play` | 再生モード切替 | 動作確認 |
| `refresh_assets` | AssetDatabase.Refresh＋コンパイル状態返答＋**read_console でエラー確認せよ**の指針 | コード変更後の緑ゲート |
| `read_console` | コンソールのログ読み取り（levels: error/warning/log・max・clear）。**コンパイルエラー（error CS…）をAIに返す** | 緑ゲートの修正ループ |
| `capture` | PNG保存して絶対パス返答（ハーネスが画像をLLMに自動添付）。`mode:"game"` はPlayモード中のGame View全体（uGUI込み）。既定は Camera.main 視点 | 見た目の確認（visionループ） |

### 緑ゲートの修正ループ（v1.8.0-cs の核心）

```
コード書換 → refresh_assets → 数秒待つ → read_console levels:error
  → error CS… が出たら自力で修正して再検証 → エラー0件で完了
```

これまでの最大の弱点だった「コンパイルエラーがAIに返らず、学生がConsoleを見るしかなかった」問題を解消した。`read_console` は Unity 内部API（LogEntries）を反射で読み、**Unity の版差で反射が失敗した場合は Editor.log の `error CS` 行へ自動フォールバック**する（版にほぼ依存しない）。なおコンパイル完了を待たずに即応答する設計（コンパイル→ドメインリロードでTCP接続が切れるため）。AI側は「数秒待って read_console を再呼び出し」するループで待つ。

## 実機検証（ライセンス認証済みUnityで1コマンド）

Unity でプロジェクトを開き（`unity/McpBridge/` を `Assets/` に配置済み）、以下を実行する:

```bash
npm run test:unity-live -- <Unityプロジェクトのパス>
# 例: npm run test:unity-live -- C:/Users/me/MyProject
```

ping / scene_info / **緑ゲートループ（わざと文法エラーを入れて refresh→read_console で検出→修正→エラー0件確認）** / create_primitive / set_transform / add_component / delete_object / capture / set_play+capture mode:game / エラー処理を順に検証する。Unity未起動・未認証ならSKIPして手順を案内する（exit 2）。

## 既知の制限

- `capture mode:game` は最大45秒待つ遅延応答。ブリッジ側は capture のみ60秒待つ（それ以外のopは20秒）。Editorがバックグラウンドだとupdateが約4fpsまで落ちるため、タイムアウトは実時間ベースで判定する
- `refresh_assets` はコンパイル完了を待たない（ドメインリロードで接続が切れるため）。エラー確認は `read_console` の再呼び出しで行う
- `read_console` の重大度ラベルは LogEntries のモードビット推定＋文字列ヒューリスティクス。`raw` 値の割当は版差があるため、error CS / warning CS の文字列も併用して判定する
- `capture`（既定）は Overlay の uGUI が写らない。UI込みなら `mode:"game"`（Playモード中のみ・Game View の表示サイズに依存）
- Editor がバックグラウンドでも動くが、再生モード中の頻繁な操作は Editor の応答が遅くなることがある
- ドメインタグ規約に従い、座標は `pos:x,y,z` で渡す（素の `x,y,z` も許容）
- 検証: `npm run test:unity`（実UnityのRoslyn+DLLで McpBridge.cs をコンパイル検証・Node必要）／ `npm run test:unity-api`（実機 UnityEditor.dll のメタデータで反射前提を検証・**Unity起動不要**・Unityの版差改名を検出）／ `npm run test:unity-bridge-cs`（TCPモックE2E・APIキー不要）
