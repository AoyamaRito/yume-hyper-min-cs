// @why: [2026-12-18] 講義用MCPサーバーを全部自作する方針のため、依存ゼロの極小MCPサーバーフレームワークを用意する。MCP stdio は「行区切り JSON-RPC」なので Node 標準機能だけで実装できる。ツールをオブジェクトで定義するだけでサーバーになる構造にし、講義で「MCPの中身」を可視化できるようにする。
// @tags: SPEC, mcp, zero-dependency, education
import readline from "node:readline";

/**
 * 極小 MCP サーバーを起動する。
 *
 * @param {object} opt
 * @param {string} opt.name   サーバー名（initialize 応答に使う）
 * @param {string} opt.version
 * @param {Record<string, {
 *   description: string,
 *   schema: object,
 *   handler: (args: object) => string | Promise<string>
 * }>} opt.tools  ツール定義。handler は文字列（＝LLMへの返答）を返す
 */
export function startMcpServer({ name, version, tools }) {
	const send = (obj) => {
		try {
			process.stdout.write(JSON.stringify(obj) + "\n");
		} catch {}
	};

	const toolSpecs = Object.entries(tools).map(([toolName, t]) => ({
		name: toolName,
		description: t.description,
		inputSchema: t.schema ?? { type: "object", properties: {} },
	}));

	const rl = readline.createInterface({ input: process.stdin, terminal: false });

	rl.on("line", (line) => {
		let msg;
		try {
			msg = JSON.parse(line);
		} catch {
			return; // 壊れた行は黙って捨てる
		}
		if (msg.id === undefined) return; // 通知は無視

		if (msg.method === "initialize") {
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					protocolVersion: "2024-11-05",
					capabilities: { tools: {} },
					serverInfo: { name, version },
				},
			});
		} else if (msg.method === "tools/list") {
			send({ jsonrpc: "2.0", id: msg.id, result: { tools: toolSpecs } });
		} else if (msg.method === "tools/call") {
			const toolName = msg.params?.name;
			const args = msg.params?.arguments ?? {};
			const tool = tools[toolName];
			if (!tool) {
				send({
					jsonrpc: "2.0",
					id: msg.id,
					result: { isError: true, content: [{ type: "text", text: `(不明ツール) ${toolName}` }] },
				});
				return;
			}
			Promise.resolve()
				.then(() => tool.handler(args))
				.then((text) => send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(text) }] } }))
				.catch((e) =>
					send({
						jsonrpc: "2.0",
						id: msg.id,
						result: { isError: true, content: [{ type: "text", text: `(ツールエラー) ${e.message}` }] },
					})
				);
		} else {
			send({ jsonrpc: "2.0", id: msg.id, result: {} });
		}
	});

	rl.on("close", () => process.exit(0));
}
