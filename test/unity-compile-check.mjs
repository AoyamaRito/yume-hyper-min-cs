// @why: McpBridge.cs を Unity の実コンパイラ（Roslyn）＋実DLL（UnityEditor/UnityEngine）で検証する。Unity Editor のインストール完了を待ってから実行する（npm run test:unity）
// @tags: SPEC, unity, verification
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CS = path.join(ROOT, "unity", "McpBridge", "Editor", "McpBridge.cs");

// 1) Unity Editor を探す（UnityHub の記録 → 標準パス）
function findEditors() {
	const out = [];
	try {
		const v2 = JSON.parse(
			fs.readFileSync(path.join(os.homedir(), "AppData", "Roaming", "UnityHub", "editors-v2.json"), "utf8")
		);
		for (const k of Object.keys(v2)) {
			const loc = v2[k]?.location;
			if (loc && fs.existsSync(loc)) out.push(loc);
		}
	} catch {}
	const hub = "C:/Program Files/Unity/Hub/Editor";
	if (fs.existsSync(hub)) {
		for (const v of fs.readdirSync(hub)) out.push(path.join(hub, v));
	}
	return out;
}

// 2) エディタ内の C# コンパイラを探す
//    Unity 6000.7+: DotNetSdk/dotnet.exe + DotNetSdk/sdk/*/Roslyn/bincore/csc.dll
//    Unity 6 前半:  NetCoreRuntime/dotnet.exe + DotNetSdkRoslyn/csc.dll
//    旧:           Tools/Roslyn/csc.exe
// @why: [2026-12-19] v1.8.0-cs: Unity 6000.7.1f1 実機でレイアウト変更を検出したため対応
// @tags: SPEC, unity, verification
function findCompiler(editorDir) {
	const data = path.join(editorDir, "Editor", "Data");
	if (!fs.existsSync(data)) return null;
	const roslynExe = path.join(data, "Tools", "Roslyn", "csc.exe");
	if (fs.existsSync(roslynExe)) return { kind: "exe", csc: roslynExe };
	const dotnetExe = path.join(data, "NetCoreRuntime", "dotnet.exe");
	const sdkRoslyn = path.join(data, "DotNetSdkRoslyn", "csc.dll");
	if (fs.existsSync(dotnetExe) && fs.existsSync(sdkRoslyn)) return { kind: "dotnet", csc: sdkRoslyn, dotnet: dotnetExe };
	// Unity 6000.7+: SDK 同梱の dotnet と Roslyn bincore
	const sdkDotnet = path.join(data, "DotNetSdk", "dotnet.exe");
	if (fs.existsSync(sdkDotnet)) {
		const sdkDir = path.join(data, "DotNetSdk", "sdk");
		if (fs.existsSync(sdkDir)) {
			for (const ver of fs.readdirSync(sdkDir)) {
				const csc = path.join(sdkDir, ver, "Roslyn", "bincore", "csc.dll");
				if (fs.existsSync(csc)) return { kind: "dotnet", csc, dotnet: sdkDotnet };
			}
		}
	}
	return null;
}

// 3) 参照アセンブリを探す（UnityEditor.dll と UnityEngine モジュール群）
// 3) 参照アセンブリを探す（UnityEditor.dll / UnityEngine モジュール群 + BCL基盤）
// @why: [2026-12-19] v1.8.0-cs: Unity 6000.7+ のレイアウトでも BCL（mscorlib/System/System.Core/Facades）を実在パスで解決する。旧来の素名 -r はこのレイアウトで CS0006 になる
// @tags: SPEC, unity, verification
function findReferences(editorDir) {
	const data = path.join(editorDir, "Editor", "Data");
	const refs = [];
	const managed = path.join(data, "Managed");
	const ue = path.join(managed, "UnityEditor.dll");
	if (fs.existsSync(ue)) refs.push(ue);
	const moduleDir = path.join(managed, "UnityEngine");
	if (fs.existsSync(moduleDir)) {
		// @why: MonoBehaviour プラグインが参照するモジュール（IMGUIModule=EditorWindow GUI, ScreenCaptureModule=画面キャプチャ, ImageConversionModule=EncodeToPNG, PhysicsModule=Rigidbody等）を含める。欠けると CS0012/CS0103 で偽陰性になる
		const mods = [
			/^UnityEngine\.dll$/i,
			/^UnityEngine\.CoreModule\.dll$/i,
			/^UnityEngine\.IMGUIModule\.dll$/i,
			/^UnityEngine\.ImageConversionModule\.dll$/i,
			/^UnityEngine\.ScreenCaptureModule\.dll$/i,
			/^UnityEngine\.PhysicsModule\.dll$/i,
		];
		for (const f of fs.readdirSync(moduleDir)) {
			if (mods.some((re) => re.test(f))) refs.push(path.join(moduleDir, f));
		}
	}
	// BCL 基盤: Unity の実編集コンパイルと同じ unity-4.8-api（4.8 API 相当）を第一候補にする。
	// @why: MonoBleedingEdge/lib/mono/unity は 2.0 プロファイル相当で IsNullOrWhiteSpace 等が無く偽エラーになる（6000.7.1f1 実測）
	for (const dir of [
		path.join(data, "UnityReferenceAssemblies", "unity-4.8-api"),
		path.join(data, "UnityReferenceAssemblies", "unity-4.8-api", "Facades"),
		path.join(data, "MonoBleedingEdge", "lib", "mono", "unity"),
	]) {
		if (!fs.existsSync(dir)) continue;
		for (const name of ["mscorlib.dll", "System.dll", "System.Core.dll", "System.Runtime.dll", "System.Net.Primitives.dll", "netstandard.dll"]) {
			const p = path.join(dir, name);
			if (fs.existsSync(p) && !refs.some((r) => path.basename(r).toLowerCase() === name.toLowerCase())) refs.push(p);
		}
	}
	return refs;
}

const editors = findEditors();
if (!editors.length) {
	console.log("[test:unity] Unity Editor が未検出。Unity Hub でインストール完了後に再実行してください（npm run test:unity）");
	process.exit(2);
}

let failed = 0;
for (const editorDir of editors) {
	const version = path.basename(editorDir);
	const compiler = findCompiler(editorDir);
	const refs = findReferences(editorDir);
	if (!compiler) {
		console.log(`[SKIP] ${version}: コンパイラ（Roslyn）が見つかりません`);
		continue;
	}
	if (refs.length < 2) {
		console.log(`[SKIP] ${version}: 参照DLL（UnityEditor/UnityEngine）が見つかりません`);
		continue;
	}
	const outDll = path.join(os.tmpdir(), `yhm-mcpbridge-${Date.now()}.dll`);
	const args = [
		"-noLogo", "-noConfig", "-nostdlib+",
		"-t:library", `-out:${outDll}`,
		...refs.map((r) => `-r:${r}`),
		CS,
	];
	console.log(`▶ ${version} で McpBridge.cs を実コンパイル検証（参照 ${refs.length} DLL）`);
	try {
		execFileSync(compiler.kind === "exe" ? compiler.csc : compiler.dotnet, compiler.kind === "exe" ? args : [compiler.csc, ...args], {
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf8",
			timeout: 120000,
		});
		console.log("  ✓ コンパイル成功（Unity の実API・実コンパイラで検証済み）");
		try { fs.unlinkSync(outDll); } catch {}
	} catch (e) {
		failed++;
		console.log("  ✗ コンパイルエラー:");
		console.log(String((e.stdout || "") + (e.stderr || "")).split("\n").slice(0, 30).join("\n"));
	}
}

console.log(failed === 0 ? "\n[PASS] Unity 実機コンパイル検証 OK" : `\n[FAIL] ${failed} editor(s) でコンパイル失敗`);
process.exit(failed === 0 ? 0 : 1);
