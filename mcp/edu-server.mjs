// @why: [2026-12-18] 講義（MCPの仕組みを教える）用のサンプルMCPサーバー。mcp-kit.mjs の使い方の実例にもなる。ツールは「bashでは簡単に代替できないサーバー側の状態・処理」を選定し、MCPの存在意義が伝わるようにした。
// @tags: SPEC, mcp, education
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { startMcpServer } from "./mcp-kit.mjs";

// サーバー側状態の実例: メモはこのMCPサーバープロセスが生きている間だけ保持される
const memos = [];

startMcpServer({
	name: "yume-edu-server",
	version: "1.0.0",
	tools: {
		// 最小のツール: 引数なしで固定値を返す（MCPの最小構成の実例）
		now: {
			description: "現在時刻をサーバー側で取得して返す（NOW: ISO8601形式）",
			schema: { type: "object", properties: {} },
			handler: () => `NOW:${new Date().toISOString()}`,
		},

		// ドメインタグ規約の実例: IDを id: 接頭辞付きで返す
		uuid: {
			description: "新しい一意IDを発行する（id:xxxx 形式のドメインタグ付き）",
			schema: { type: "object", properties: {} },
			handler: () => `id:${randomUUID()}`,
		},

		// 引数を取るツールの実例: ディレクトリ一覧（サーバー側ファイルシステムに触る）
		list_files: {
			description: "指定ディレクトリのファイル一覧を返す。path（省略時はカレント）",
			schema: {
				type: "object",
				properties: { path: { type: "string", description: "一覧するディレクトリ" } },
			},
			handler: (args) => {
				const root = process.cwd();
				const target = path.resolve(root, String(args.path ?? "."));
				const rel = path.relative(root, target);
				if (rel.startsWith("..") || path.isAbsolute(rel)) {
					return `(拒否) サーバーの作業ディレクトリ外: ${args.path}`;
				}
				if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
					return `(なし) ディレクトリが存在しない: ${args.path ?? "."}`;
				}
				const entries = fs.readdirSync(target, { withFileTypes: true }).slice(0, 100);
				const lines = entries.map((e) => {
					const st = fs.statSync(path.join(target, e.name));
					return `${e.isDirectory() ? "d" : "-"} ${String(st.size).padStart(8)} ${e.name}`;
				});
				return `[${target}] ${entries.length}件\n${lines.join("\n") || "(空)"}`;
			},
		},

		// サーバー側状態を持つツールの実例: メモ（プロセスが生きている間だけ保持）
		memo: {
			description: "サーバー側メモに1行追記する（text 必須）。MCPサーバーが状態を持てることの実例",
			schema: {
				type: "object",
				properties: { text: { type: "string", description: "追記する1行" } },
				required: ["text"],
			},
			handler: (args) => {
				memos.push(String(args.text ?? ""));
				return `(memo 保存: 全${memos.length}件) ${args.text}`;
			},
		},
		show_memos: {
			description: "サーバー側メモの一覧を返す",
			schema: { type: "object", properties: {} },
			handler: () => (memos.length ? memos.map((m, i) => `${i + 1}: ${m}`).join("\n") : "(メモは空)"),
		},
	},
});
