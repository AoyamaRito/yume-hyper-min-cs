// @why: [2026-12-19] v1.8.0-cs: C#製Unityブリッジ（mcp/unity-bridge-cs）のE2E検証。APIキー不要。
//       実Unityの代わりに TCP 7777 にモックサーバーを立て、MCP stdio プロトコル（initialize / tools/list / tools/call）を検証する。
// @tags: SPEC, mcp, unity, verification
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PROJECT = path.join(ROOT, "mcp", "unity-bridge-cs");
const DLL = path.join(PROJECT, "bin", "Debug", "net8.0", "unity-bridge-cs.dll");
const UNITY_PORT = 7777;

let failed = 0;
const assert = (cond, label) => {
	console.log(`${cond ? "  ✓" : "  ✗ [FAIL]"} ${label}`);
	if (!cond) failed++;
};

// 0) 先にビルド（stdout をJSON-RPC専用に保つため、実運用もこの手順）
const build = spawnSync("dotnet", ["build", PROJECT], { encoding: "utf8", timeout: 120000 });
if (build.status !== 0) {
	console.log("[SKIP] unity-bridge-cs のビルドに失敗（.NET SDK 8 が必要）:", (build.stderr || "").split("\n").slice(-3).join("\n"));
	process.exit(2);
}

// 1) モックUnity（TCP 7777）: 受けたJSON行の op を見て応答
const seen = [];
const mock = net.createServer((socket) => {
	let buf = "";
	socket.on("data", (chunk) => {
		buf += chunk.toString("utf8");
		const idx = buf.indexOf("\n");
		if (idx < 0) return;
		const line = buf.slice(0, idx).trim();
		buf = buf.slice(idx + 1);
		try {
			const req = JSON.parse(line);
			seen.push(req.op);
			// capture は遅延系なので即応答しておく（モックでは実ファイルを作らない）
			// @why: 応答に日本語を含める。C#ブリッジのUTF-8デコード（1バイトずつ(char)にすると化ける）のリグレッション検出用
			socket.write(JSON.stringify({ ok: true, data: `mock-${req.op}:日本語確認` }) + "\n");
		} catch {
			socket.write(JSON.stringify({ ok: false, data: "(モック) JSONでない" }) + "\n");
		}
	});
});

let portFree = true;
try {
	await new Promise((resolve, reject) => {
		const probe = net.createServer();
		probe.once("error", () => reject(new Error("busy")));
		probe.listen(UNITY_PORT, "127.0.0.1", () => probe.close(() => resolve()));
	});
} catch {
	portFree = false;
}

if (!portFree) {
	console.log("[SKIP] ポート 7777 が使用中（実Unityが起動している可能性）。テストをスキップします");
	process.exit(2);
}

await new Promise((r) => mock.listen(UNITY_PORT, "127.0.0.1", r));

// 2) ブリッジ起動（stdio JSON-RPC）
const child = spawn("dotnet", [DLL], {
	stdio: ["pipe", "pipe", "pipe"],
});
let out = "";
child.stdout.on("data", (c) => (out += c.toString("utf8")));
child.stderr.on("data", () => {}); // 静かに破棄

const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
send({
	jsonrpc: "2.0",
	id: 1,
	method: "initialize",
	params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } },
});
send({ jsonrpc: "2.0", method: "notifications/initialized" });
send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
send({
	jsonrpc: "2.0",
	id: 3,
	method: "tools/call",
	params: { name: "editor_ping", arguments: {} },
});
send({
	jsonrpc: "2.0",
	id: 4,
	method: "tools/call",
	params: { name: "create_primitive", arguments: { type: "Cube", pos: "pos:0,1,0" } },
});

await new Promise((r) => setTimeout(r, 2500));
child.kill();
mock.close();

const lines = out.split("\n").filter((l) => l.trim().startsWith("{"));
const msgs = [];
for (const l of lines) {
	try { msgs.push(JSON.parse(l)); } catch {}
}
const byId = new Map(msgs.filter((m) => m.id != null).map((m) => [m.id, m]));

try {
	console.log("▶ [unity-bridge-cs Test 1] initialize 応答");
	const init = byId.get(1);
	assert(init?.result?.serverInfo?.name === "yume-unity-bridge-cs", "serverInfo.name が正しい");
	assert(!!init?.result?.protocolVersion, "protocolVersion を返す");

	console.log("▶ [unity-bridge-cs Test 2] tools/list");
	const list = byId.get(2);
	const names = (list?.result?.tools ?? []).map((t) => t.name);
	assert(names.length === 10, `ツールが10個（実際: ${names.length}）`);
	assert(names.includes("read_console") && names.includes("set_transform") && names.includes("add_component") && names.includes("delete_object"), "v1.8.0-cs の新ツールが含まれる");
	assert((list?.result?.tools ?? []).every((t) => t.inputSchema && t.description), "全ツールに description と inputSchema がある");

	console.log("▶ [unity-bridge-cs Test 3] tools/call → TCP中継");
	const ping = byId.get(3);
	assert(/mock-ping:日本語確認/.test(ping?.result?.content?.[0]?.text ?? ""), "editor_ping がモック応答を中継（UTF-8ラウンドトリップ）");
	const prim = byId.get(4);
	assert(/mock-create_primitive:日本語確認/.test(prim?.result?.content?.[0]?.text ?? ""), "create_primitive がモック応答を中継（UTF-8ラウンドトリップ）");
	assert(seen.includes("ping") && seen.includes("create_primitive"), "op名が Editor 側プロトコルで送られた");

	console.log(failed === 0 ? "\n[PASS] unity-bridge-cs ALL TESTS PASSED" : `\n[FAIL] ${failed} assertion(s) failed`);
} finally {
	try { child.kill(); } catch {}
}
process.exit(failed === 0 ? 0 : 1);
