// @why: 自作MCPサーバー群（mcp-kit / edu-server / unity-bridge）を直接JSON-RPCで検証する。APIキー不要・LLM不要の純プロトコルテスト
// @tags: SPEC, mcp, verification
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_DIR = path.join(path.dirname(HERE), "mcp"); // 自作MCPサーバー群の場所（<root>/mcp/）
let failed = 0;
const assert = (cond, label) => {
	console.log(`${cond ? "  ✓" : "  ✗ [FAIL]"} ${label}`);
	if (!cond) failed++;
};

// MCPサーバーを子プロセスで起動し、リクエストを送って応答を集めるヘルパ
function talkTo(serverFile, requests, cwd) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [serverFile], { cwd, stdio: ["pipe", "pipe", "pipe"] });
		const responses = [];
		let buffer = "";
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error("MCPサーバー応答タイムアウト"));
		}, 15000);
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			buffer += chunk;
			let idx;
			while ((idx = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, idx).trim();
				buffer = buffer.slice(idx + 1);
				if (!line) continue;
				try {
					responses.push(JSON.parse(line));
				} catch {}
			}
			// 全リクエストの応答が揃ったら終了
			const wantIds = requests.filter((r) => r.id !== undefined).map((r) => r.id);
			if (wantIds.length && wantIds.every((id) => responses.some((s) => s.id === id))) {
				clearTimeout(timer);
				child.kill();
				resolve(responses);
			}
		});
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		for (const r of requests) child.stdin.write(JSON.stringify(r) + "\n");
	});
}

// -------------------------------------------------------------
// Test 1: mcp-kit / edu-server のプロトコル検証
// -------------------------------------------------------------
console.log("▶ [MCP-Kit Test 1] edu-server: initialize / tools/list / tools/call");
{
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yhm-mcpkit-"));
	fs.writeFileSync(path.join(dir, "a.txt"), "hello");
	fs.mkdirSync(path.join(dir, "sub"));
	const responses = await talkTo(
		path.join(MCP_DIR, "edu-server.mjs"),
		[
			{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
			{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
			{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "now", arguments: {} } },
			{ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "uuid", arguments: {} } },
			{ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "list_files", arguments: { path: "." } } },
			{ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "list_files", arguments: { path: "../escape" } } },
			{ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "memo", arguments: { text: "メモ1" } } },
			{ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "show_memos", arguments: {} } },
		],
		dir
	);
	const byId = Object.fromEntries(responses.map((r) => [r.id, r]));
	assert(byId[1]?.result?.serverInfo?.name === "yume-edu-server", "initialize returns serverInfo");
	assert((byId[2]?.result?.tools ?? []).length === 5, "tools/list exposes 5 tools");
	assert(/^NOW:\d{4}-\d{2}-\d{2}T/.test(byId[3]?.result?.content?.[0]?.text ?? ""), "now returns NOW:<iso>");
	assert(/^id:[0-9a-f-]{36}$/.test(byId[4]?.result?.content?.[0]?.text ?? ""), "uuid returns domain-tagged id");
	assert(/a\.txt/.test(byId[5]?.result?.content?.[0]?.text ?? ""), "list_files lists files");
	assert(/拒否/.test(byId[6]?.result?.content?.[0]?.text ?? ""), "list_files refuses escape outside cwd");
	assert(/memo 保存/.test(byId[7]?.result?.content?.[0]?.text ?? ""), "memo saves server-side state");
	assert(/1: メモ1/.test(byId[8]?.result?.content?.[0]?.text ?? ""), "show_memos returns saved state");
	try {
		fs.rmSync(dir, { recursive: true, force: true });
	} catch {}
}

// -------------------------------------------------------------
// Test 2: unity-bridge は Unity 未起動でもエラー文言を返して墜落しない
// -------------------------------------------------------------
console.log("▶ [MCP-Kit Test 2] unity-bridge: graceful error when Unity is not running");
{
	const responses = await talkTo(
		path.join(MCP_DIR, "unity-bridge-server.mjs"),
		[
			{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
			{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "editor_ping", arguments: {} } },
			{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "scene_info", arguments: {} } },
		],
		process.cwd()
	);
	const byId = Object.fromEntries(responses.map((r) => [r.id, r]));
	assert(byId[1]?.result?.serverInfo?.name === "yume-unity-bridge", "unity-bridge initializes");
	assert(/Unity未接続|Unityタイムアウト/.test(byId[2]?.result?.content?.[0]?.text ?? ""), "editor_ping fails gracefully");
	assert(/Unity未接続|Unityタイムアウト/.test(byId[3]?.result?.content?.[0]?.text ?? ""), "scene_info fails gracefully");
}

console.log(failed === 0 ? "\n[PASS] ALL MCP-KIT SCENARIOS PASSED" : `\n[FAIL] ${failed} assertion(s) failed`);
process.exit(failed === 0 ? 0 : 1);
