// @why: --mcp 機能のE2E検証用の極小MCPサーバー（echoツール1個のみ・依存ゼロ）
// @tags: SPEC, mcp, test-fixture
import readline from "node:readline";

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const rl = readline.createInterface({ input: process.stdin });

rl.on("line", (line) => {
	let msg;
	try {
		msg = JSON.parse(line);
	} catch {
		return;
	}
	if (msg.method === "initialize") {
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				protocolVersion: "2024-11-05",
				capabilities: { tools: {} },
				serverInfo: { name: "echo-test", version: "1.0.0" },
			},
		});
	} else if (msg.method === "tools/list") {
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				tools: [
					{
						name: "echo",
						description: "入力テキストをそのまま返す検証用ツール",
						inputSchema: {
							type: "object",
							properties: { text: { type: "string" } },
							required: ["text"],
						},
					},
				],
			},
		});
	} else if (msg.method === "tools/call") {
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				content: [{ type: "text", text: `ECHO:${msg.params?.arguments?.text ?? ""}` }],
			},
		});
	} else if (msg.id !== undefined) {
		send({ jsonrpc: "2.0", id: msg.id, result: {} });
	}
});
