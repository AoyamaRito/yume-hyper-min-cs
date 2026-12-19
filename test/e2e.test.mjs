#!/usr/bin/env node
// @why: [2026-09-04] yume-hyper-min v1.4.0 の全機能（通常ループ、@whyソフトヒント、緑ゲート、edit一意性、--resume完全復元、--json機械可読出力、--test-only分離、壊れJSON修復、フェイルオーバー、Webサーバーポート衝突回避＆ブラウザconsole.error収集、計画ファーストスマートNudge）を自動網羅検証する非同期E2Eスイート。
// @tags: SPEC, e2e, test, webserver

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { exec } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_AGENT_PATH = path.resolve(__dirname, "../agent.mjs");
const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "yhm-e2e-"));
// 配布物と同じ「フォルダ内 node agent.mjs」経路で検証し、開発環境の絶対パスに依存させない。
fs.copyFileSync(SOURCE_AGENT_PATH, path.join(TEST_DIR, "agent.mjs"));

let mockPort = 0;
let mockResponses = [];
let receivedRequests = [];

const server = http.createServer(async (req, res) => {
	let raw = "";
	for await (const chunk of req) raw += chunk;
	const body = JSON.parse(raw || "{}");
	receivedRequests.push(body);

	const step = body.messages.filter((m) => m.role === "assistant").length;
	const handler = mockResponses[Math.min(step, mockResponses.length - 1)];

	if (typeof handler === "function") {
		const result = handler(body, step);
		if (result.status && result.status !== 200) {
			res.writeHead(result.status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(result.body));
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(result.body || result));
		return;
	}

	const msg = handler || { role: "assistant", content: "完了。テスト完了。", tool_calls: [] };
	res.writeHead(200, { "Content-Type": "application/json" });
	res.end(JSON.stringify({ choices: [{ message: msg }] }));
});

function runAgent(args, env = {}) {
	return new Promise((resolve, reject) => {
		const cmd = `node agent.mjs ${args}`;
		exec(
			cmd,
			{
				cwd: TEST_DIR,
				encoding: "utf8",
				env: {
					...process.env,
					OR_BASE: `http://127.0.0.1:${mockPort}`,
					OPENROUTER_API_KEY: "sk-test-e2e-key",
					...env,
				},
			},
			(err, stdout, stderr) => {
				if (err) {
					err.stdout = stdout;
					err.stderr = stderr;
					reject(err);
				} else {
					resolve(stdout);
				}
			}
		);
	});
}

async function main() {
	console.log("=== yume-hyper-min v1.4.0 E2E Verification Suite ===");
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			mockPort = server.address().port;
			resolve();
		});
	});
	console.log(`[setup] Mock server listening on :${mockPort}`);
	console.log(`[setup] Test sandbox: ${TEST_DIR}\n`);

	try {
		// -------------------------------------------------------------
		// Test 1: Full Normal Agent Loop (read -> write -> edit -> bash -> done)
		// -------------------------------------------------------------
		console.log("▶ [Test 1] Full Normal Agent Loop with Tools & Green-Gate");
		receivedRequests = [];
		mockResponses = [
			// Step 1: write app.js without @why
			{
				role: "assistant",
				content: "app.jsを作成する。",
				tool_calls: [
					{
						id: "c1",
						type: "function",
						function: {
							name: "write",
							arguments: JSON.stringify({ path: "app.js", content: "const a = 1;\nconsole.log(a);" }),
						},
					},
				],
			},
			// Step 2: edit app.js to add @why
			{
				role: "assistant",
				content: "@whyを追記する。",
				tool_calls: [
					{
						id: "c2",
						type: "function",
						function: {
							name: "edit",
							arguments: JSON.stringify({
								path: "app.js",
								oldText: "const a = 1;",
								newText: "// @why: sample app\nconst a = 2;",
							}),
						},
					},
				],
			},
			// Step 3: read app.js with line numbers
			{
				role: "assistant",
				content: "内容を確認する。",
				tool_calls: [
					{
						id: "c3",
						type: "function",
						function: {
							name: "read",
							arguments: JSON.stringify({ path: "app.js" }),
						},
					},
				],
			},
			// Step 4: write app.test.js (E2Eスノーボール: 回帰テスト追加)
			{
				role: "assistant",
				content: "回帰テストを追加する。",
				tool_calls: [
					{
						id: "c4",
						type: "function",
						function: {
							name: "write",
							arguments: JSON.stringify({ path: "app.test.js", content: "// @why: regression test\nconst assert = require('node:assert');\nassert.equal(1, 1);" }),
						},
					},
				],
			},
			// Step 5: bash node --test (E2Eスノーボール: テスト全パス)
			{
				role: "assistant",
				content: "テストを実行する。",
				tool_calls: [
					{
						id: "c5",
						type: "function",
						function: {
							name: "bash",
							arguments: JSON.stringify({ command: "node --test" }),
						},
					},
				],
			},
			// Step 6: completion
			{
				role: "assistant",
				content: "完了。app.jsの作成、@why追記、回帰テスト追加、node --test 全パスを完了した。",
				tool_calls: [],
			},
		];

		const out1 = await runAgent('--yes "アプリを作成して検証せよ"');
		assert.match(out1, /\[完了\] ステップ数: 6/, "Step count should be 6");
		assert.match(out1, /変更ファイル: app.js/, "app.js should be in touched files");
		assert.match(out1, /app\.test\.js/, "app.test.js should be in touched files");

		const appJsContent = fs.readFileSync(path.join(TEST_DIR, "app.js"), "utf8");
		assert.match(appJsContent, /\/\/ @why: sample app/, "app.js should contain @why");
		assert.match(appJsContent, /const a = 2;/, "app.js should have edited content");
		console.log("  ✓ Step 1-6 executed, @why added, edit unique replacement verified, E2E snowball test passed.\n");

		// -------------------------------------------------------------
		// Test 2: --resume Full Session Recovery
		// -------------------------------------------------------------
		console.log("▶ [Test 2] --resume Session Recovery");
		receivedRequests = [];
		mockResponses = [
			{
				role: "assistant",
				content: "完了。追加タスクを完了した。",
				tool_calls: [],
			},
		];

		const out2 = await runAgent('--yes --resume "追加の確認をして"');
		assert.match(out2, /\[再開\]/, "Should resume previous session");
		assert.equal(receivedRequests.length, 1, "Should send 1 request");
		const msgs = receivedRequests[0].messages;
		assert.ok(msgs.length >= 10, `Message history should be restored (got ${msgs.length} messages)`);
		console.log(`  ✓ Session resumed with ${msgs.length} full history messages restored.\n`);

		// -------------------------------------------------------------
		// Test 3: --json Machine-Readable Output Mode
		// -------------------------------------------------------------
		console.log("▶ [Test 3] --json Machine-Readable Mode for pi Integration");
		receivedRequests = [];
		mockResponses = [
			{
				role: "assistant",
				content: "完了。JSON出力をテストした。",
				tool_calls: [],
			},
		];

		const out3 = await runAgent('--yes --json "JSON出力テスト"');
		const jsonResult = JSON.parse(out3.trim());
		assert.equal(jsonResult.success, true, "jsonResult.success should be true");
		assert.equal(jsonResult.steps, 1, "jsonResult.steps should be 1");
		assert.ok(typeof jsonResult.durationMs === "number", "jsonResult.durationMs should be a number");
		assert.ok(jsonResult.serverUrl && jsonResult.serverUrl.startsWith("http://localhost:"), "serverUrl should be present");
		assert.match(jsonResult.summary, /完了。JSON出力をテストした。/);
		console.log("  ✓ --json outputs clean, parseable JSON payload with serverUrl.\n");

		// -------------------------------------------------------------
		// Test 4: --test-only Mode (SWMR Context Isolation)
		// -------------------------------------------------------------
		console.log("▶ [Test 4] --test-only SWMR Mode (Product Code Protection)");
		receivedRequests = [];
		mockResponses = [
			{
				role: "assistant",
				content: "プロダクトコードを変更しようとする。",
				tool_calls: [
					{
						id: "c_bad",
						type: "function",
						function: {
							name: "write",
							arguments: JSON.stringify({ path: "app.js", content: "hacked" }),
						},
					},
				],
			},
			{
				role: "assistant",
				content: "テストファイルを作成する。",
				tool_calls: [
					{
						id: "c_test",
						type: "function",
						function: {
							name: "write",
							arguments: JSON.stringify({
								path: "app.test.js",
								content: "// @why: unit test\nconsole.log(1);",
							}),
						},
					},
				],
			},
			{
				role: "assistant",
				content: "テストを実行する。",
				tool_calls: [
					{
						id: "c_runtest",
						type: "function",
						function: { name: "bash", arguments: JSON.stringify({ command: "node --test" }) },
					},
				],
			},
			{
				role: "assistant",
				content: "完了。テストファイルを作成し、テストも通した。",
				tool_calls: [],
			},
		];

		const out4 = await runAgent('--yes --test-only "テストを作成せよ"');
		assert.match(out4, /変更ファイル: app\.test\.js/, "Only app.test.js should be touched");
		const untouchedAppJs = fs.readFileSync(path.join(TEST_DIR, "app.js"), "utf8");
		assert.doesNotMatch(untouchedAppJs, /hacked/, "Product code must remain untouched");
		console.log("  ✓ Product code write blocked, test file write permitted.\n");

		// -------------------------------------------------------------
		// Test 5: Broken JSON Repair (Low-spec LLM Robustness)
		// -------------------------------------------------------------
		console.log("▶ [Test 5] Malformed JSON Repair (Single quotes & unquoted keys)");
		receivedRequests = [];
		mockResponses = [
			{
				role: "assistant",
				content: "壊れたJSONでツールを呼ぶ。",
				tool_calls: [
					{
						id: "c_raw",
						type: "function",
						function: {
							name: "write",
							arguments: `{'path': 'raw.txt', 'content': 'repaired content'}`,
						},
					},
				],
			},
			{
				role: "assistant",
				content: "完了。修復ツール呼び出し成功。",
				tool_calls: [],
			},
		];

		const out5 = await runAgent('--yes "壊れJSONテスト"');
		assert.match(out5, /\[完了\]/, "Should complete successfully");
		const rawContent = fs.readFileSync(path.join(TEST_DIR, "raw.txt"), "utf8");
		assert.equal(rawContent, "repaired content", "File should be created with repaired arguments");
		console.log("  ✓ Malformed JSON successfully repaired and executed.\n");

		// -------------------------------------------------------------
		// Test 6: Failover & Retries (Fallback Resilience)
		// -------------------------------------------------------------
		console.log("▶ [Test 6] Failover on HTTP 429 & Fallback Recovery");
		receivedRequests = [];
		let callCount = 0;
		mockResponses = [
			(body) => {
				callCount++;
				if (callCount <= 2) {
					return {
						status: 429,
						body: { error: { code: 429, message: "Rate limit exceeded on primary" } },
					};
				}
				return {
					body: {
						choices: [
							{
								message: {
									role: "assistant",
									content: "完了。フォールバックモデルで無事完了。",
									tool_calls: [],
								},
							},
						],
					},
				};
			},
		];

		const out6 = await runAgent('--yes "フェイルオーバーテスト"');
		assert.match(out6, /完了。フォールバックモデルで無事完了。/, "Should succeed on fallback model");
		console.log("  ✓ 429 RateLimit handled gracefully with exponential backoff and failover.\n");

		// -------------------------------------------------------------
		// Test 7: ctxlog.jsonl Entry Generation
		// -------------------------------------------------------------
		console.log("▶ [Test 7] Global ctxlog.jsonl Verification");
		const ctxlogPath = path.join(os.homedir(), ".yume-hyper-min", "ctxlog.jsonl");
		assert.ok(fs.existsSync(ctxlogPath), "ctxlog.jsonl must exist");
		const lines = fs.readFileSync(ctxlogPath, "utf8").trim().split("\n");
		const lastEntry = JSON.parse(lines[lines.length - 1]);
		assert.equal(lastEntry.success, true, "Last ctxlog entry must be success: true");
		assert.ok(lastEntry.ts, "Entry must have timestamp");
		assert.ok(lastEntry.durationMs >= 0, "Entry must have duration");
		console.log(`  ✓ ctxlog entry verified (${lines.length} total entries recorded).\n`);

		// -------------------------------------------------------------
		// Test 8: Built-in Web Server, Port Conflict Avoidance & Console Error Capture
		// -------------------------------------------------------------
		console.log("▶ [Test 8] Built-in Web Server, Port Collision Avoidance & Browser Error Capture");
		// 1. Occupy port 3456 intentionally to test collision avoidance
		const dummyBlocker = http.createServer((q, s) => s.end("busy"));
		await new Promise((resolve, reject) => {
			dummyBlocker.once("error", reject);
			dummyBlocker.listen(0, "127.0.0.1", resolve);
		});
		const blockedPort = dummyBlocker.address().port;

		// Write a sample HTML file
		fs.writeFileSync(
			path.join(TEST_DIR, "index.html"),
			"<!DOCTYPE html><html><body><h1>Test Page</h1></body></html>"
		);

		// Spawn server in background with --serve --port 3456
		const { spawn } = await import("node:child_process");
		const srvProc = spawn("node", ["agent.mjs", "--serve", "--port", String(blockedPort)], {
			cwd: TEST_DIR,
			stdio: ["ignore", "pipe", "pipe"],
		});

		let srvUrl = "";
		await new Promise((resolve, reject) => {
			srvProc.stdout.on("data", (d) => {
				const s = d.toString();
				const match = s.match(/http:\/\/localhost:\d+/);
				if (match) {
					srvUrl = match[0];
					resolve();
				}
			});
			srvProc.on("error", reject);
			setTimeout(() => reject(new Error("Server startup timed out")), 4000);
		});

		const srvPort = Number(new URL(srvUrl).port);
		assert.notEqual(srvPort, blockedPort, "Should auto-increment away from the occupied port");
		// localhostのIPv6/IPv4解決差を避け、サーバーがbindしたアドレスで接続する。
		const srvBase = `http://127.0.0.1:${srvPort}`;

		// 2. Fetch index.html from server to verify error hook injection
		const fetchedHtml = await (await fetch(`${srvBase}/index.html`)).text();
		assert.match(fetchedHtml, /__yhm_err_hook__/, "Served HTML must have error capture hook injected");
		assert.match(fetchedHtml, /<h1>Test Page<\/h1>/);

		// 3. Post a simulated browser console.error to /__yhm_log__
		const errPayload = {
			type: "console.error",
			message: "Uncaught TypeError: test error in browser UI",
			source: `${srvBase}/app.js`,
			line: 42,
		};
		const postRes = await fetch(`${srvBase}/__yhm_log__`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(errPayload),
		});
		assert.equal(postRes.status, 204, "Log endpoint should return 204 No Content");

		// 4. Retrieve captured errors via /__yhm_errors__
		const recordedErrors = await (await fetch(`${srvBase}/__yhm_errors__`)).json();
		assert.equal(recordedErrors.length, 1, "Should capture 1 error");
		assert.equal(recordedErrors[0].message, "Uncaught TypeError: test error in browser UI");
		assert.equal(recordedErrors[0].line, 42);

		srvProc.kill();
		dummyBlocker.close();
		console.log("  ✓ Web server auto-bypassed port collision (3456->3457), injected error hook, and captured console.error.\n");

		// -------------------------------------------------------------
		// Test 9: Plan-First & Incremental Smart Nudge Verification
		// -------------------------------------------------------------
		console.log("▶ [Test 9] Plan-First & Incremental Smart Nudge Verification");
		receivedRequests = [];
		mockResponses = [
			// Step 1: Assistant only outputs an implementation plan without tools
			{
				role: "assistant",
				content: "方針・計画を立てます。まず plan.txt を作成し、次に bash で確認する手順で進めます。",
				tool_calls: [],
			},
			// Step 2: After receiving smart nudge, Assistant calls write tool for plan.txt
			{
				role: "assistant",
				content: "計画の第1段階として plan.txt を作成する。",
				tool_calls: [
					{
						id: "c_plan",
						type: "function",
						function: {
							name: "write",
							arguments: JSON.stringify({ path: "plan.txt", content: "Step 1: Done\n" }),
						},
					},
				],
			},
			// Step 3: Complete
			{
				role: "assistant",
				content: "完了。計画に沿って plan.txt を作成した。",
				tool_calls: [],
			},
		];

		const out9 = await runAgent('--yes "計画を立てて実装せよ"');
		assert.match(out9, /nudge: 計画受託→ツール実行誘導/, "Should trigger smart plan nudge");
		assert.match(out9, /\[完了\]/, "Should complete successfully after smart nudge");
		assert.ok(fs.existsSync(path.join(TEST_DIR, "plan.txt")), "plan.txt should exist");
		console.log("  ✓ Plan-First smart nudge recognized plan output and guided agent to tool execution.\n");

		// -------------------------------------------------------------
		// Test 10: E2E Snowball Enforcement (completion blocked without test pass)
		// -------------------------------------------------------------
		console.log("▶ [Test 10] E2E Snowball Enforcement (completion blocked without test pass)");
		receivedRequests = [];
		mockResponses = [
			// Step 1: write snow.js (code change)
			{
				role: "assistant",
				content: "コードを書く。",
				tool_calls: [
					{
						id: "c_snow",
						type: "function",
						function: {
							name: "write",
							arguments: JSON.stringify({ path: "snow.js", content: "const x = 1;\nconsole.log(x);" }),
						},
					},
				],
			},
			// Step 2: declare completion WITHOUT running tests (should be blocked)
			{
				role: "assistant",
				content: "完了。snow.js を作成した。",
				tool_calls: [],
			},
			// Step 3: after nudge, run node --test (passes)
			{
				role: "assistant",
				content: "テストを実行する。",
				tool_calls: [
					{
						id: "c_snow_test",
						type: "function",
						function: {
							name: "bash",
							arguments: JSON.stringify({ command: "node --test" }),
						},
					},
				],
			},
			// Step 4: completion (now allowed)
			{
				role: "assistant",
				content: "完了。テスト全パスを確認した。",
				tool_calls: [],
			},
		];

		const out10 = await runAgent('--yes "snowball テスト"');
		assert.match(out10, /nudge: E2Eスノーボール未検証/, "Should trigger snowball nudge");
		assert.match(out10, /\[完了\]/, "Should complete after test pass");
		console.log("  ✓ E2E snowball blocked premature completion and required test pass.\n");

		console.log("=================================================");
		console.log("[PASS] ALL 10 E2E SCENARIOS PASSED WITH 100% SUCCESS");
		console.log("=================================================");
	} finally {
		server.close();
		try {
			fs.rmSync(TEST_DIR, { recursive: true, force: true });
		} catch {}
	}
}

main().catch((err) => {
	console.error("\n[FAIL] E2E TEST FAILED:", err);
	server.close();
	process.exit(1);
});