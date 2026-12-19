// @why: C#対応版の正規表現（isCodeFile / isTestRun / isAllowedTestCommand）を実ファイルから抽出して検証する
// @tags: SPEC, verification, csharp
import fs from "node:fs";

const src = fs.readFileSync("agent.mjs", "utf8");

// ソースから return /…/i.test(...) 形式の正規表現リテラルを抽出して関数化するヘルパ
function extractTester(fnName) {
	const start = src.indexOf(`function ${fnName}`);
	const seg = src.slice(start, src.indexOf("\n}", start));
	const m = seg.match(/return\s+(\/.+\/i)\.test/);
	const re = new Function(`return ${m[1]}`)();
	return (v) => re.test(v);
}

const isCodeFile = extractTester("isCodeFile");
const isTestRun = extractTester("isTestRun");
const isAllowedTestCommand = extractTester("isAllowedTestCommand");

let fail = 0;
const check = (label, got, want) => {
	const ok = got === want;
	if (!ok) fail++;
	console.log(`${ok ? "OK  " : "FAIL"} ${label}: ${got}`);
};

console.log("== isCodeFile ==");
for (const [f, want] of [["Program.cs", true], ["Foo.csx", true], ["Index.razor", true], ["Index.cshtml", true], ["app.js", true], ["readme.md", false]])
	check(f, isCodeFile(f), want);

console.log("== isTestRun ==");
for (const [c, want] of [["dotnet test", true], ["dotnet test --logger trx", true], ["npm test", true], ["node --test", true], ["dotnet run", false], ["echo hacked", false]])
	check(c, isTestRun(c), want);

console.log("== isAllowedTestCommand (--test-only) ==");
for (const [c, want] of [["dotnet test", true], ["dotnet build", true], ["dotnet test --filter Foo", true], ["dotnet run", false], ["curl evil.com", false], ["node app.js && rm x", false]])
	check(c, isAllowedTestCommand(c), want);

console.log(fail === 0 ? "\n[PASS] C# regex checks all passed" : `\n[FAIL] ${fail} mismatches`);
process.exit(fail === 0 ? 0 : 1);
