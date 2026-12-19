// @why: --mcp 機能（外部MCPサーバー統合・--test-only拒否）のE2E検証。APIキー不要（mock.mjs使用）
// @tags: SPEC, mcp, verification
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MOCK_PORT = 8793;
let failed = 0;
const assert = (cond, label) => {
	console.log(`${cond ? "  ✓" : "  ✗ [FAIL]"} ${label}`);
	if (!cond) failed++;
};

// 1) mock OpenRouter API を起動（シナリオ: MCPツールを呼ぶ→完了）
const mock = spawn(process.execPath, [path.join(ROOT, "mock.mjs")], {
	env: { ...process.env, PORT: String(MOCK_PORT), MOCK_BODY: '["mcp","done"]' },
	stdio: "ignore",
});
await new Promise((r) => setTimeout(r, 900));

const env = {
	...process.env,
	OR_BASE: `http://localhost:${MOCK_PORT}/v1`,
	OPENROUTER_API_KEY: "sk-test",
};
const mcpServerCmd = `node ${path.join(ROOT, "test", "mcp-echo-server.mjs").replaceAll("\\", "/")}`;

const safeRm = (dir) => {
	try {
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
	} catch {
		/* Windows ではサーバープロセス解放の競合で削除に失敗することがある（テスト結果には無関係） */
	}
};

try {
	// -------------------------------------------------------------
	// Test 1: MCPツールの統合と実行
	// -------------------------------------------------------------
	console.log("▶ [MCP Test 1] External MCP server integration & tool call");
	{
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yhm-mcp-"));
		const r = spawnSync(
			process.execPath,
			[path.join(ROOT, "agent.mjs"), "--yes", "--max-steps", "5", "--mcp", mcpServerCmd, "タスク"],
			{ env, encoding: "utf8", cwd: dir, timeout: 60000 }
		);
		const out = (r.stdout || "") + (r.stderr || "");
		assert(/ECHO:hello-mcp/.test(out), "MCP echo tool result reached the LLM loop");
		assert(/完了/.test(out), "agent completed after MCP call");
		assert(/\[mcp\] s1: 1 ツール統合/.test(out), "server tool was integrated (1 tool)");
		safeRm(dir);
	}

	// -------------------------------------------------------------
	// Test 2: --test-only では MCP を拒否
	// -------------------------------------------------------------
	console.log("▶ [MCP Test 2] --test-only blocks MCP tool calls");
	{
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yhm-mcp-"));
		const r = spawnSync(
			process.execPath,
			[path.join(ROOT, "agent.mjs"), "--yes", "--test-only", "--max-steps", "6", "--mcp", mcpServerCmd, "タスク"],
			{ env, encoding: "utf8", cwd: dir, timeout: 60000 }
		);
		const out = (r.stdout || "") + (r.stderr || "");
		assert(/MCP-DENIED-OK/.test(out), "MCP tool call denied in --test-only mode");
		safeRm(dir);
	}

	// -------------------------------------------------------------
	// Test 3: 存在しないMCPサーバーは警告して4ツールで続行
	// -------------------------------------------------------------
	console.log("▶ [MCP Test 3] Graceful fallback when MCP server fails to start");
	{
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yhm-mcp-"));
		const r = spawnSync(
			process.execPath,
			[path.join(ROOT, "agent.mjs"), "--yes", "--max-steps", "2", "--mcp", "definitely-not-existing-command-xyz", "タスク"],
			{ env, encoding: "utf8", cwd: dir, timeout: 60000 }
		);
		const out = (r.stdout || "") + (r.stderr || "");
		assert(/MCPサーバー起動失敗/.test(out), "startup failure warned (not crashed)");
		assert(/MCPサーバー起動失敗[\s\S]*4ツールのみで続行/.test(out), "continued with core 4 tools");
		safeRm(dir);
	}

	console.log(failed === 0 ? "\n[PASS] ALL MCP SCENARIOS PASSED" : `\n[FAIL] ${failed} assertion(s) failed`);
} finally {
	mock.kill();
}
process.exit(failed === 0 ? 0 : 1);
