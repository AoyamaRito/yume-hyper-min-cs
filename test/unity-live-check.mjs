// @why: [2026-12-19] 実Unity起動時の全opライブ検証。ライセンス認証済みUnityでブリッジが動いている状態なら
//       1コマンドで ping / scene_info / create_primitive / set_transform / add_component / delete_object /
//       refresh_assets+read_console（緑ゲートループ）/ capture / set_play+capture mode:game を実機検証する。
//       Unity未起動・未認証でも墜落せず、手順を案内して終了する。
// @tags: SPEC, unity, verification, live, education
//
// 使い方（事前に Unity でプロジェクトを開き、Assets/McpBridge を配置してブリッジを起動しておく）:
//   node test/unity-live-check.mjs <Unityプロジェクトのパス>
//   （Unityが未起動なら SKIP・ポートは環境変数 UNITY_MCP_PORT で変更可）
import net from "node:net";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.UNITY_MCP_PORT) || 7777;
const HOST = "127.0.0.1";
const projectDir = process.argv[2];

let failed = 0;
const assert = (cond, label, detail = "") => {
	console.log(`${cond ? "  ✓" : "  ✗ [FAIL]"} ${label}${detail ? ` — ${detail}` : ""}`);
	if (!cond) failed++;
};

function call(op, args = {}, timeoutMs = 30000) {
	return new Promise((resolve) => {
		const socket = net.createConnection({ host: HOST, port: PORT });
		let buf = Buffer.alloc(0);
		const finish = (result) => {
			try { socket.destroy(); } catch {}
			resolve(result);
		};
		socket.setTimeout(timeoutMs);
		socket.on("connect", () => socket.write(JSON.stringify({ op, ...args }) + "\n"));
		socket.on("data", (chunk) => {
			buf = Buffer.concat([buf, chunk]);
			const idx = buf.indexOf(0x0a);
			if (idx < 0) return;
			const line = buf.subarray(0, idx).toString("utf8").trim();
			try {
				const res = JSON.parse(line);
				finish({ ok: !!res.ok, data: String(res.data ?? "") });
			} catch {
				finish({ ok: false, data: `(応答がJSONでない) ${line.slice(0, 80)}` });
			}
		});
		socket.on("timeout", () => finish({ ok: false, data: `(タイムアウト ${timeoutMs}ms)` }));
		socket.on("error", (e) => finish({ ok: false, data: `(接続エラー) ${e.message}` }));
	});
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 0) 事前確認: Unityが動いているか
console.log(`▶ Unity ブリッジ 127.0.0.1:${PORT} に接続を試みる`);
const probe = await call("ping", {}, 8000);
if (!probe.ok) {
	console.log(`[SKIP] Unity に接続できません（${probe.data}）`);
	console.log("  手順:");
	console.log("  1) Unity Hub でライセンス認証（未認証だと batchmode が exit 198 — dotnet run -- --doctor で確認可）");
	console.log("  2) 検証したいプロジェクトを開き、unity/McpBridge/ を Assets/ に配置（自動で待ち受け開始）");
	console.log("  3) 再実行: node test/unity-live-check.mjs <プロジェクトのパス>");
	process.exit(2);
}
console.log(`  ✓ 接続: ${probe.data}`);

if (!projectDir || !fs.existsSync(path.join(projectDir, "Assets"))) {
	console.log("[SKIP] Unityプロジェクトのパスを指定してください（Assets/ を含むフォルダ）");
	console.log("  使い方: node test/unity-live-check.mjs <Unityプロジェクトのパス>");
	process.exit(2);
}
const assets = path.join(projectDir, "Assets");
const checkDir = path.join(assets, "YumeLiveCheck");
fs.mkdirSync(checkDir, { recursive: true });

try {
	// 1) scene_info
	console.log("▶ [1] scene_info");
	{
		const r = await call("scene_info", { all: true });
		assert(r.ok, "scene_info が応答", r.data.split("\n")[0]);
	}

	// 2) 緑ゲートループ（コンパイルエラーをAIが読む経路）: 悪いスクリプト → refresh → read_console
	console.log("▶ [2] 緑ゲートループ（悪いC# → refresh → read_console error）");
	const badFile = path.join(checkDir, "BadScript.cs");
	fs.writeFileSync(badFile, "// @why: ライブ検証用にわざと文法エラーを入れたファイル\nclass BadScript { void Start( { } }\n", "utf8");
	{
		const r = await call("refresh_assets");
		assert(r.ok, "refresh_assets が応答", r.data.slice(0, 40));
	}
	let sawError = false;
	for (let i = 0; i < 10; i++) {
		await sleep(2000);
		const r = await call("read_console", { levels: "error", max: 20 });
		if (/error CS/i.test(r.data)) { sawError = true; break; }
	}
	assert(sawError, "コンパイルエラー（error CS…）が read_console で読める");

	// 3) 修正 → 緑ゲート合格
	console.log("▶ [3] 修正 → 緑ゲート合格");
	fs.writeFileSync(badFile, "// @why: ライブ検証用（修正済み・文法正常）\nstatic class BadScriptFixed { public static int Ok() => 42; }\n", "utf8");
	await call("refresh_assets");
	let compiledClean = false;
	for (let i = 0; i < 10; i++) {
		await sleep(2000);
		const r = await call("read_console", { levels: "error", max: 50, clear: true });
		if (!/error CS/i.test(r.data) && !/compiling/i.test(r.data)) { compiledClean = true; break; }
	}
	assert(compiledClean, "修正後にコンパイルエラー0件を確認できる");

	// 4) シーン操作一式
	console.log("▶ [4] シーン操作（create / set_transform / add_component / delete）");
	{
		const r = await call("create_primitive", { type: "Cube", name: "YumeTestCube", pos: "pos:0,1,0" });
		assert(r.ok && /YumeTestCube/.test(r.data), "create_primitive", r.data);
	}
	{
		const r = await call("set_transform", { name: "YumeTestCube", pos: "pos:1,2,3", rot: "rot:0,45,0" });
		assert(r.ok && /pos:1,2,3/.test(r.data), "set_transform", r.data);
	}
	{
		const r = await call("add_component", { name: "YumeTestCube", component: "Rigidbody" });
		assert(r.ok, "add_component Rigidbody", r.data);
	}
	{
		const r = await call("scene_info", { all: true });
		assert(r.ok && /YumeTestCube/.test(r.data), "scene_info に反映");
	}
	{
		const r = await call("delete_object", { name: "YumeTestCube" });
		assert(r.ok, "delete_object", r.data);
	}

	// 5) capture（Camera.main 視点）
	console.log("▶ [5] capture（Camera.main）");
	{
		const r = await call("capture", { path: "yume-live" }, 40000);
		if (r.ok) {
			const file = r.data.replace(/^game:/, "");
			const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
			assert(size > 1000, "capture がPNGを保存", `${file} (${size} bytes)`);
		} else {
			assert(/Camera\.main/.test(r.data), "capture はCamera.mainなしを正しく報告（空シーン想定・手動で確認）", r.data);
		}
	}

	// 6) Play モード + UI込みキャプチャ
	console.log("▶ [6] set_play + capture mode:game");
	{
		const p = await call("set_play", { on: true }, 30000);
		if (p.ok && /playing/.test(p.data)) {
			await sleep(2000);
			const c = await call("capture", { mode: "game", path: "yume-live-game" }, 70000);
			assert(c.ok, "capture mode:game（Game View全体）", c.data.slice(0, 80));
			await call("set_play", { on: false });
		} else {
			assert(false, "set_play が成功", p.data);
		}
	}

	// 7) 不正opと不正座標のエラー処理
	console.log("▶ [7] エラー処理");
	{
		const r = await call("unknown_op_test");
		assert(!r.ok, "不明opはエラー応答");
	}
	{
		const r = await call("create_primitive", { type: "Cube", pos: "pos:abc,1,0" });
		assert(!r.ok && /pos/.test(r.data), "壊れた座標は黙って原点にせずエラー", r.data.slice(0, 60));
	}
} finally {
	// 片付け: 検証用スクリプトを除去（metaが残っていてもUnityが掃除する）
	try {
		fs.rmSync(checkDir, { recursive: true, force: true });
		await call("refresh_assets", {}, 15000);
	} catch {}
}

console.log(failed === 0 ? "\n[PASS] Unity ライブ検証 ALL PASSED" : `\n[FAIL] ${failed} assertion(s) failed`);
process.exit(failed === 0 ? 0 : 1);
