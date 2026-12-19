// mock.mjs — agent.mjs の動作検証用モック OpenRouter API サーバー
// ローカル 8787 で chat/completions を模す。指定ステップでツール呼び出し→完了を返す。
import http from "node:http";

const PORT = process.env.PORT || 8787;
const FAIL_FIRST = process.env.FAIL_FIRST === "1"; // 1回目429を返す（リトライ検証）
const base = JSON.parse(process.env.MOCK_BODY || "[{}]"); // シナリオ
let callCount = 0;

const server = http.createServer(async (req, res) => {
	let raw = "";
	for await (const c of req) raw += c;
	const body = JSON.parse(raw || "{}");
	callCount++;
	console.log(`[mock] req#${callCount} model=${body.model} tools=${!!body.tools} nmsg=${body.messages.length}`);


	if (FAIL_FIRST && callCount === 1) {
		res.writeHead(429, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ error: { code: 429, message: "Rate limit (mock)" } }));
		return;
	}

	const step = body.messages.filter((m) => m.role === "assistant").length; // アシスタントの応答ごとに進む（nudgeでも進める）
	const kind = base[Math.min(step, base.length - 1)];
	let msg;
	if (kind === "read") {
		msg = { role: "assistant", content: "まず index.html を読む。", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"index.html"}' } }] };
	} else if (kind === "write") {
		msg = { role: "assistant", content: "作る。", tool_calls: [{ id: "c2", type: "function", function: { name: "write", arguments: '{"path":"hello.txt","content":"hello yume"}' } }] };
	} else if (kind === "bash") {
		msg = { role: "assistant", content: "実行する。", tool_calls: [{ id: "c3", type: "function", function: { name: "bash", arguments: '{"command":"pwd && ls"}' } }] };
	} else if (kind === "raw") {
		// 低スペック典型: シングルクォー屋・ジンクォート・フェンス付き引数
		msg = { role: "assistant", content: "読む。", tool_calls: [{ id: "c4", type: "function", function: { name: "read", arguments: `{'path':'index.html'}` } }] };
	} else if (kind === "mcp") {
		// MCP統合検証: LLMが外部MCPツール（echo・接頭辞 mcp_s1_）を呼ぶ
		msg = { role: "assistant", content: "MCPツールを呼ぶ。", tool_calls: [{ id: "c9", type: "function", function: { name: "mcp_s1_echo", arguments: JSON.stringify({ text: "hello-mcp" }) } }] };
	} else if (kind === "talk") {
		// 語るだけ: ツールを呼ばずに長い説明だけ返す（低スペック典型）
		msg = { role: "assistant", content: "まず方針を考えます。ディレクトリを確認してから進めたいですね。", tool_calls: [] };
	} else {
		// 検証マーカー: 実際にLLMへ届いた tool メッセージの内容を確認して完了文言に反映する
		const sawEcho = body.messages.some((m) => m.role === "tool" && /ECHO:hello-mcp/.test(String(m.content)));
		const sawMcpDenied = body.messages.some((m) => m.role === "tool" && /MCPツールは使用できません/.test(String(m.content)));
		const text = sawEcho
			? "完了。MCP echo の結果を確認した（ECHO:hello-mcp）。"
			: sawMcpDenied
				? "完了。MCPは拒否された（MCP-DENIED-OK）。"
				: "完了。hello.txt を作成し検証した。";
		msg = { role: "assistant", content: text, tool_calls: [] };
	}
	res.writeHead(200, { "Content-Type": "application/json" });
	res.end(JSON.stringify({ choices: [{ message: msg }] }));
});

server.listen(PORT, () => console.log(`mock API on :${PORT}`));