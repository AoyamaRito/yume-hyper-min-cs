// @why: agent.mjs の pruneMessages/estTokens を実ファイルから抽出し、大規模セッション時の圧縮コストを計測する
// @tags: SPEC, benchmark
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const src = fs.readFileSync(new URL("../agent.mjs", import.meta.url), "utf8");

// 関数開始位置から波括弧を数えて関数本体を丸ごと抽出
function extractFn(name) {
	const start = src.indexOf(name);
	let i = src.indexOf("{", start), depth = 0;
	for (; i < src.length; i++) {
		if (src[i] === "{") depth++;
		else if (src[i] === "}") { depth--; if (depth === 0) { i++; break; } }
	}
	return src.slice(src.indexOf(name), i);
}

const code = extractFn("const estTokens") + "\n" + extractFn("function pruneMessages");
new Function(code)(); // 構文チェック
const bench = new Function(code + `
	return function run(n) {
		const msgs = [{ role: "system", content: "x".repeat(500) }];
		for (let i = 0; i < n; i++) msgs.push({ role: i % 2 ? "user" : "assistant", content: "あ".repeat(500) });
		const s = process.hrtime.bigint();
		pruneMessages(msgs, 180000);
		return { ms: Number(process.hrtime.bigint() - s) / 1e6, remain: msgs.length };
	};`)();

for (const n of [100, 500, 2000, 5000]) {
	const r = bench(n);
	console.log(`pruneMessages: 入力${n}msg → ${r.remain}msg  ${r.ms.toFixed(1)}ms`);
}

// 元バージョンとの起動時間比較
for (const dir of ["C:/Users/aoyam/ai/yume-hyper-min", "C:/Users/aoyam/ai/yume-hyper-min-cs"]) {
	const t = [];
	for (let i = 0; i < 6; i++) {
		const s = process.hrtime.bigint();
		spawnSync("node", [dir + "/agent.mjs", "--version"], { stdio: "ignore" });
		t.push(Number(process.hrtime.bigint() - s) / 1e6);
	}
	t.sort((a, b) => a - b);
	console.log(dir.split("/").pop() + " 起動: avg=" + (t.slice(1, 6).reduce((a, b) => a + b, 0) / 5).toFixed(0) + "ms");
}

// C#正規表現チェックの実行時間
{
	const s = process.hrtime.bigint();
	spawnSync("node", ["test/cs-regex-check.mjs"], { stdio: "ignore" });
	console.log("cs-regex-check: " + (Number(process.hrtime.bigint() - s) / 1e6).toFixed(0) + "ms");
}
