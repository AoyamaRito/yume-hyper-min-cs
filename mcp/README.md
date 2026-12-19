# mcp/ — 自作 MCP サーバー群（依存ゼロ）

// @why: 講座（Unity・MCP活用）で「黒箱を見せない」ため、MCPサーバーも全部自作する。MCP stdio は行区切り JSON-RPC なので Node 標準機能だけで実装できる。
// @tags: SPEC, mcp, education, zero-dependency

## 構成

| ファイル | 役割 |
|---|---|
| `mcp-kit.mjs` | MCPサーバーを書くための極小フレームワーク。`startMcpServer({ name, version, tools })` にツール定義を渡すだけでサーバーになる。**講義の教材そのもの**（中身は100行強で全部読める） |
| `edu-server.mjs` | 教育用サンプルサーバー。5つのツールで MCP の基本概念を網羅する |
| `unity-bridge-server.mjs` | Unity Editor ブリッジ（Node版）。stdio↔TCP アダプタ。Editor 側の C# プラグイン（別途実装）と 127.0.0.1:7777 で会話する |
| `unity-bridge-cs/` | Unity Editor ブリッジ（**C#版・Node不要**）。Node版と同じツール面・同じ Editor プラグインと対になる（v1.8.0-cs） |

## edu-server の5ツールと学習ポイント

| ツール | 学ぶこと |
|---|---|
| `now` | 最小構成：引数なし・固定応答 |
| `uuid` | ドメインタグ規約（`id:xxxx`）を返す例 |
| `list_files` | 引数を取り、サーバー側ファイルシステムに触る。**作業ディレクトリ外を拒否**する沙车（セキュリティの基本） |
| `memo` | サーバーが**状態を持てる**こと（プロセス生存中のみ保持） |
| `show_memos` | 状態の読み出し。write と read のペア |

## unity-bridge のツール（Editor 側 C# プラグインと対になる）

`editor_ping` / `scene_info`（子階層可）/ `create_primitive`（`pos:x,y,z` ドメインタグ形式）/ `set_transform` / `add_component` / `delete_object` / `set_play` / `capture`（mode:game でUI込み）/ `refresh_assets` / `read_console`（コンパイルエラー読み取り・緑ゲートの核）

Unity 未起動でも `(Unity未接続) ...` を LLM に返して**墜落しない**。

コード変更後の緑ゲートループはこれでAI内で完結する:

```
コード書換 → refresh_assets → 数秒待つ → read_console levels:error
  → エラーがあれば自力修正して再検証 → エラー0件で完了
```

## Node不要で使う（C#版ブリッジ）

```bash
dotnet build mcp/unity-bridge-cs
node agent.mjs --mcp "dotnet run --project mcp/unity-bridge-cs --no-build" --yes "Cube を pos:0,1,0 に作って capture で確認して"
```

`dotnet run` 初回実行時にビルド出力がstdoutへ出てstdioを汚すため、**先に `dotnet build` しておく**のが安全（`--no-build` 付きで起動）。

## 使い方

```bash
# ハーネスから使う
node agent.mjs --mcp "node mcp/edu-server.mjs" "memo に 'テスト' と書いて show_memos で確認して"
node agent.mjs --mcp "node mcp/unity-bridge-server.mjs" --yes "Cube を原点に置いて"

# 単体テスト（APIキー不要・LLM不要）
npm run test:mcp-kit
```

## 新しいツールの追加方法（講義の演習課題に）

```js
// mcp/edu-server.mjs の tools に1エントリ足すだけ
greet: {
	description: "名前を受け取り挨拶を返す",
	schema: {
		type: "object",
		properties: { name: { type: "string" } },
		required: ["name"],
	},
	handler: (args) => `こんにちは、${args.name} さん！`,
},
```

1. `tools` に足す → 2. `npm run test:mcp-kit` で確認 → 3. ハーネスから `--mcp` で呼ぶ。これが MCP サーバー開発の全工程です。
