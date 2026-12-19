#!/usr/bin/env node
// @why: [2026-09-04] 開発環境(pi + yume-kit群)が重く、OpenRouter の :free モデルではシステムプロンプトとツール定義だけで文脈を食い潰す。read/write/edit/bash の4ツール+短い規約に絞り、node 18+ の fetch だけで動く薄いハーネスを目指す。低スペックLLMの一気実装による自滅を防ぐ計画ファースト・段階的増分実装規約、純粋関数（推論局所化）原則、計画認識型スマートNudgeを導入し、v1.4.0として強化。ポート衝突自動回避付き内蔵Webサーバーとブラウザconsole.error自動収集フックも統合。
// @why: [2026-09-04] E2Eスノーボール強制を追加。コード変更後にテストスイート(node --test等)の全パスを完了条件にし、バグ→回帰テストの蓄積をnudgeで強制する。緑ゲート(1回のbash)を包含し回帰防止と知識蓄積を加えた上位互換。v1.5.0。
// @tags: SPEC, harness, zero-dependency, ai-agent, yume-kit, webserver, plan-first, pure-functions, e2e-snowball, csharp
// @why: [C#対応版] isCodeFile に .cs/.csx/.cshtml/.razor を追加し、isTestRun/isAllowedTestCommand に dotnet test/build を追加。システムプロンプトとスノーボールnudgeのテストコマンド指定を言語汎化（node --test / npm test / pytest / go test / cargo test / dotnet test）。これにより C#(.NET) プロジェクトでも E2Eスノーボール強制・--test-only モードが正しく機能する。
/**
 * yume-hyper-min — 単一ファイル・依存ゼロのミニコーディングハーネス
 *
 * 実行:
 *   node agent.mjs "簡単なTODOアプリを1ファイルで作って"
 *   node agent.mjs --lite "低スペックLLM向け（max_tokens縮小/ツール説明短縮）"
 *   node agent.mjs --resume "続きをやって"
 *   node agent.mjs --model cohere/north-mini-code "レビューして"
 *   node agent.mjs --yes "全自動で動かして"
 *   node agent.mjs --json "pi等の親プロセス連携用"
 *   node agent.mjs --test-only "テスト作成専用ワーカー"
 *   node agent.mjs --serve "Webサーバー単体起動（プレビュー＆エラー収集）"
 *
 * 環境変数: OPENROUTER_API_KEY（必須）
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

// ------------------------------------------------------------------ 定数
const HOME = os.homedir();
const CWD = process.cwd();
// @why: CWD外やsymlink経由で作業領域から脱出できないよう、ツールの全ファイル操作を実体パス基準で検査する
// @tags: SPEC, security, sandbox
const WORKSPACE_ROOT = fs.realpathSync(CWD);
const DATA_DIR = path.join(HOME, ".yume-hyper-min");
const DEFAULT_MODEL = "openrouter/free"; // 統括エイリアス: OpenRouter 側で無料モデルを自動選択
// ルーティングエイリアス（:free サフィックス自動付与の対象外）
const ALIAS_MODELS = [
	"openrouter/free",
	"openrouter/auto",
	"openrouter/auto-beta",
	"openrouter/pareto-code",
	"openrouter/fusion",
	"openrouter/bodybuilder",
];
const FALLBACKS = [
	"z-ai/glm-5.2:free",
	"minimax/minimax-m3:free",
	"cohere/north-mini-code:free",
	"google/gemma-4-31b-it:free",
	"poolside/laguna-s-2.1:free",
];
// 実行時に config.fallbacks で上書き可能（配布先でも効く）
let ACTIVE_FALLBACKS = FALLBACKS;
const MAX_STEPS = 40;
const VERSION = "1.8.0-cs";

// 通常 / 低スペック（lite）プロファイル
const PROFILES = {
	normal: { maxTokens: 4096, maxCtx: 180_000, readLines: 2000, bashCap: 8000, temp: 0.2 },
	lite: { maxTokens: 2048, maxCtx: 100_000, readLines: 500, bashCap: 2000, temp: 0.1 },
};
let PROFILE = PROFILES.normal; // main で設定

// ------------------------------------------------------------------ MCP クライアント（依存ゼロ・stdio トランスポート）
// @why: 講座（Unity/MCP活用）で外部ツールをLLMに開放するため。MCPのstdioはJSON-RPCの行区切りなので、Node標準機能だけで実装できる
// @tags: SPEC, mcp, zero-dependency
let MCP_CLIENTS = [];
let MCP_TOOLS = [];
const MCP_TOOL_MAP = new Map(); // 接頭辞付きツール名 → { client, name }

class McpClient {
	constructor(command, alias) {
		this.command = command;
		this.alias = alias;
		this.child = null;
		this.nextId = 1;
		this.pending = new Map();
		this.buffer = "";
	}
	handleMessage(line) {
		let msg;
		try {
			msg = JSON.parse(line);
		} catch {
			return;
		}
		if (msg.id !== undefined && this.pending.has(msg.id)) {
			const p = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			if (msg.error) p.reject(new Error(msg.error.message || "MCPエラー"));
			else p.resolve(msg.result);
			return;
		}
		if (msg.method && msg.id !== undefined && !this.pending.has(msg.id)) {
			this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
		}
	}
	send(obj) {
		try {
			this.child?.stdin?.write(JSON.stringify(obj) + "\n");
		} catch {}
	}
	request(method, params, timeoutMs = 30000) {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`${method} がタイムアウト(${timeoutMs}ms)`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (v) => {
					clearTimeout(timer);
					resolve(v);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			this.send({ jsonrpc: "2.0", id, method, params });
		});
	}
	async start() {
		this.child = spawn(this.command, { shell: true, stdio: ["pipe", "pipe", "pipe"] });
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk) => {
			this.buffer += chunk;
			let idx;
			while ((idx = this.buffer.indexOf("\n")) >= 0) {
				const line = this.buffer.slice(0, idx).trim();
				this.buffer = this.buffer.slice(idx + 1);
				if (line) this.handleMessage(line);
			}
		});
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", () => {}); // サーバー側ログは静かに破棄
		this.child.on("exit", () => {
			for (const p of this.pending.values()) p.reject(new Error("MCPサーバーが終了した"));
			this.pending.clear();
		});
		await this.request("initialize", {
			protocolVersion: "2024-11-05",
			capabilities: {},
			clientInfo: { name: "yume-hyper-min", version: VERSION },
		}, 15000);
		this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
		const list = await this.request("tools/list", {}, 15000);
		return list?.tools ?? [];
	}
	async callTool(name, args) {
		const r = await this.request("tools/call", { name, arguments: args ?? {} }, 120000);
		const parts = Array.isArray(r?.content) ? r.content : [];
		const text = parts.map((p) => (p.type === "text" ? p.text : JSON.stringify(p))).join("\n");
		return (r?.isError ? "(MCPツールエラー) " : "") + (text || "(結果なし)");
	}
	kill() {
		try {
			this.child?.kill();
		} catch {}
	}
}

// ------------------------------------------------------------------ 内蔵 Web サーバー（衝突回避 & console.error 収集）
function safeLocalFilePath(rootDir, requestPath) {
	let decoded;
	try {
		decoded = decodeURIComponent(String(requestPath || "/").split("?", 1)[0] || "/");
	} catch {
		return null;
	}
	if (decoded.includes("\0")) return null;
	const root = fs.realpathSync(rootDir);
	const lexical = path.resolve(root, `.${path.sep}${decoded.replaceAll("/", path.sep)}`);
	const relative = path.relative(root, lexical);
	if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
	let existing = lexical;
	while (!fs.existsSync(existing)) {
		const parent = path.dirname(existing);
		if (parent === existing) return null;
		existing = parent;
	}
	const realExisting = fs.realpathSync(existing);
	const realRelative = path.relative(root, realExisting);
	if (realRelative === ".." || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) return null;
	if (fs.existsSync(lexical)) {
		const realTarget = fs.realpathSync(lexical);
		const targetRelative = path.relative(root, realTarget);
		if (targetRelative === ".." || targetRelative.startsWith(`..${path.sep}`) || path.isAbsolute(targetRelative)) return null;
	}
	return lexical;
}

const MIME_TYPES = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".wasm": "application/wasm",
	".pdf": "application/pdf",
};

// ブラウザ側の console.error / window.onerror を自動傍受してサーバーに送る極小フック
const BROWSER_HOOK_SCRIPT = `<script id="__yhm_err_hook__">
(function(){
  function report(type, msg, source, line, col, stack) {
    try {
      var payload = JSON.stringify({
        type: type,
        message: String(msg || ''),
        source: source || '',
        line: line || 0,
        col: col || 0,
        stack: stack || '',
        ts: new Date().toISOString()
      });
      if (navigator.sendBeacon) {
        navigator.sendBeacon('/__yhm_log__', payload);
      } else {
        fetch('/__yhm_log__', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload }).catch(function(){});
      }
    } catch(e){}
  }
  window.onerror = function(msg, url, line, col, error) {
    report('error', msg, url, line, col, error && error.stack);
  };
  window.addEventListener('unhandledrejection', function(e) {
    var r = e.reason;
    report('unhandledrejection', r && r.message || String(r), '', 0, 0, r && r.stack);
  });
  var origErr = console.error;
  console.error = function() {
    origErr.apply(console, arguments);
    var text = Array.prototype.slice.call(arguments).map(function(a){
      return (typeof a === 'object') ? JSON.stringify(a) : String(a);
    }).join(' ');
    report('console.error', text, '', 0, 0, '');
  };
})();
</script>`;

function createLocalServer(rootDir, state) {
	const root = fs.realpathSync(rootDir);
	return http.createServer((req, res) => {
		try {
			const pathname = String(req.url || "/").split("?", 1)[0] || "/";
			if (req.method !== "GET" && req.method !== "HEAD" && !(req.method === "POST" && pathname === "/__yhm_log__")) {
				res.writeHead(405, { "Allow": "GET, HEAD, POST", "Content-Type": "text/plain; charset=utf-8" });
				res.end(req.method === "HEAD" ? undefined : "Method Not Allowed");
				return;
			}

			// ブラウザエラー受信エンドポイント
			if (req.method === "POST" && pathname === "/__yhm_log__") {
				let body = "";
				req.on("data", (c) => (body += c));
				req.on("end", () => {
					try {
						// @why: 送信元ブラウザの無制限送信とメモリ増殖を防ぐため、ボディ上限とエラー保持上限を設ける
						// @tags: SPEC, robustness
						if (body.length > 65536) throw new Error("payload too large");
						const errData = JSON.parse(body || "{}");
						const errs = state?.browserErrors;
						if (errs && errs.length >= 500) errs.splice(0, errs.length - 500);
						state?.browserErrors?.push(errData);
						if (!state?.isQuiet) {
							const loc = errData.source ? ` (${path.basename(errData.source)}:${errData.line})` : "";
							console.error(`\n  [browser-${errData.type}] ${errData.message}${loc}`);
						}
					} catch {}
					res.writeHead(204);
					res.end();
				});
				return;
			}

			// エラー一覧取得 JSON エンドポイント
			if (req.method === "GET" && pathname === "/__yhm_errors__") {
				res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
				res.end(JSON.stringify(state?.browserErrors || [], null, 2));
				return;
			}

			// 静的ファイル配信
			const filePath = pathname.endsWith("/") ? `${pathname}index.html` : pathname;
			const safePath = safeLocalFilePath(root, filePath);
			if (!safePath) {
				res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
				res.end(req.method === "HEAD" ? undefined : "Forbidden");
				return;
			}

			if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
				const ext = path.extname(safePath).toLowerCase();
				const mime = MIME_TYPES[ext] || "application/octet-stream";

				// HTML の場合は動的にエラー収集フックを注入
				if (ext === ".html" || ext === ".htm") {
					let html = fs.readFileSync(safePath, "utf8");
					if (!html.includes("__yhm_err_hook__")) {
						if (html.includes("</body>")) {
							html = html.replace("</body>", `${BROWSER_HOOK_SCRIPT}\n</body>`);
						} else {
							html += `\n${BROWSER_HOOK_SCRIPT}`;
						}
					}
					res.writeHead(200, {
						"Content-Type": mime,
						"Cache-Control": "no-cache",
					});
					if (req.method === "HEAD") res.end();
					else res.end(html);
				} else {
					res.writeHead(200, {
						"Content-Type": mime,
						"Cache-Control": "no-cache",
					});
					if (req.method === "HEAD") res.end();
					else fs.createReadStream(safePath).pipe(res);
				}
			} else {
				res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
				res.end(req.method === "HEAD" ? undefined : `404 Not Found: ${pathname}`);
			}
		} catch (err) {
			res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
			res.end(`500 Internal Server Error: ${err.message}`);
		}
	});
}

// ポート衝突回避制御: basePort から順に空きポートを探索して起動
async function startLocalServer(rootDir, basePort = 3000, keepAlive = false, state = {}) {
	const maxPort = basePort + 500;
	for (let port = basePort; port < maxPort; port++) {
		const res = await new Promise((resolve) => {
			const s = createLocalServer(rootDir, state);
			s.once("error", (err) => {
				if (err.code === "EADDRINUSE") {
					resolve(null); // ポート衝突: 次のポートへ
				} else {
					resolve({ err });
				}
			});
			s.listen(port, "127.0.0.1", () => {
				if (!keepAlive) s.unref(); // CLI 実行完了時にプロセス終了をブロックしない
				resolve({ server: s, port, url: `http://localhost:${port}` });
			});
		});
		if (res && res.server) return res;
	}
	return { server: null, port: 0, url: null };
}

// ------------------------------------------------------------------ CLI
function parseArgs(argv) {
	const o = {
		model: null,
		resume: false,
		yes: false,
		paid: false,
		fallback: true,
		lite: false,
		init: false,
		json: false,
		testOnly: false,
		serve: false,
		doctor: false,
		mcp: [],
		port: 3000,
		version: false,
		help: false,
		maxSteps: MAX_STEPS,
		prompt: null,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--resume") o.resume = true;
		else if (a === "--yes" || a === "-y") o.yes = true;
		else if (a === "--paid" || a === "--no-free") o.paid = true;
		else if (a === "--no-fallback") o.fallback = false;
		else if (a === "--lite") o.lite = true;
		else if (a === "--json") o.json = true;
		else if (a === "--test-only") o.testOnly = true;
		else if (a === "--serve") o.serve = true;
		else if (a === "--doctor") o.doctor = true;
		else if (a === "--mcp") {
			const v = argv[++i];
			if (v === undefined) die("--mcp <command> が不正");
			o.mcp.push(v);
		} else if (a === "--port") {
			o.port = parseInt(argv[++i], 10) || 3000;
		} else if (a === "--model") {
			o.model = argv[++i];
			if (o.model === undefined) die("--model <id> が不正");
		} else if (a === "--max-steps") o.maxSteps = parseInt(argv[++i], 10) || MAX_STEPS;
		else if (a === "--init") o.init = true;
		else if (a === "--version" || a === "-v") o.version = true;
		else if (a === "--help" || a === "-h") o.help = true;
		else o.prompt = a;
	}
	return o;
}

function die(msg) {
	console.error(msg);
	process.exit(1);
}

function loadConfig() {
	try {
		return JSON.parse(fs.readFileSync(path.join(DATA_DIR, "config.json"), "utf8") || "{}");
	} catch {
		return {};
	}
}

function insideWorkspace(candidate) {
	const relative = path.relative(WORKSPACE_ROOT, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function workspacePath(targetPath) {
	if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) return null;
	const lexical = path.resolve(WORKSPACE_ROOT, targetPath);
	if (!insideWorkspace(lexical)) return null;

	// 既存の祖先を実体化して、CWD内を指すsymlinkも拒否する。
	let existing = lexical;
	while (!fs.existsSync(existing)) {
		const parent = path.dirname(existing);
		if (parent === existing) return null;
		existing = parent;
	}
	let realExisting;
	try {
		realExisting = fs.realpathSync(existing);
	} catch {
		return null;
	}
	if (!insideWorkspace(realExisting)) return null;
	if (fs.existsSync(lexical)) {
		let realTarget;
		try {
			realTarget = fs.realpathSync(lexical);
		} catch {
			return null;
		}
		if (realTarget !== lexical || !insideWorkspace(realTarget)) return null;
	}
	return lexical;
}

function isAllowedTestCommand(command) {
	const value = String(command || "").trim();
	if (!value || /[;&|<>`$()]/.test(value)) return false;
	return /^(?:npm(?:\.cmd)?\s+(?:test|run\s+test(?::[A-Za-z0-9_-]+)?)(?:\s+[^;&|<>`]*)?|node(?:\.exe)?\s+(?:--test(?:\s+[^;&|<>`]*)?|(?:test|tests)[\\/][^;&|<>`]*)|(?:python|python3)(?:\.exe)?\s+-m\s+pytest(?:\s+[^;&|<>`]*)?|pytest(?:\.exe)?(?:\s+[^;&|<>`]*)?|go\s+test(?:\s+[^;&|<>`]*)?|cargo\s+test(?:\s+[^;&|<>`]*)?|dotnet(?:\.exe)?\s+(?:test|build)(?:\s+[^;&|<>`]*)?)$/i.test(value);
}

// E2Eスノーボール: テスト実行コマンドの検出（node --test / npm test / pytest / go test / cargo test 等）
// @why: コード変更後にテストスイートの全パスを完了条件にするため、テスト実行を検出して lastTestPassAt を更新する
// @tags: SPEC, e2e-snowball, verification
function isTestRun(command) {
	const value = String(command || "").trim();
	if (!value) return false;
	return /(?:^|\s)(?:npm(?:\.cmd)?\s+(?:test|run\s+test)|node(?:\.exe)?\s+--test|node(?:\.exe)?\s+(?:test|tests)[\\/]|(?:python|python3)(?:\.exe)?\s+-m\s+pytest|pytest(?:\.exe)?|go\s+test|cargo\s+test|dotnet(?:\.exe)?\s+test)/i.test(value);
}

function saveConfig(cfg) {
	try {
		fs.mkdirSync(DATA_DIR, { recursive: true });
		const configPath = path.join(DATA_DIR, "config.json");
		fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
		// @why: APIキーを含む設定ファイルを同一マシン上の他ユーザーから読まれにくくする
		// @tags: SPEC, security
		fs.chmodSync(configPath, 0o600);
	} catch {}
}

// 低スペックっぽいモデルIDを自動判定（小サイズ/ローカル小モデルのパターン）
function isLikelyLite(model) {
	const m = (model || "").toLowerCase();
	const big = /(?:26b|31b|32b|70b|120b|405b|650b|a55b|550b)/;
	if (big.test(m)) return false;
	return /(?:small|lite|nano|tiny|1\.5b|3b|7b|8b|14b|0\.5b|0\.6b|1b)/.test(m);
}

// ------------------------------------------------------------------ セッション & ctxlog
function sessionPath(resume) {
	fs.mkdirSync(DATA_DIR, { recursive: true });
	// @why: 複数プロジェクトを並行利用しても --resume が別CWDの会話を拾わないよう、実体パスごとにセッションを分離する
	// @tags: SPEC, isolation
	const cwdKey = createHash("sha256").update(fs.realpathSync(CWD)).digest("hex").slice(0, 16);
	const dir = path.join(DATA_DIR, "sessions", cwdKey);
	fs.mkdirSync(dir, { recursive: true });
	if (resume) {
		const files = fs
			.readdirSync(dir)
			.filter((f) => f.endsWith(".jsonl"))
			.sort()
			.reverse();
		if (!files.length) throw new Error("継続できるセッションがありません");
		return path.join(dir, files[0]);
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	return path.join(dir, `session-${stamp}.jsonl`);
}

function appendSession(sf, entry) {
	try {
		fs.appendFileSync(sf, JSON.stringify(entry) + "\n");
	} catch {}
}

function appendCtxlog(who, model, task, summary, touchedFiles, success, steps, durationMs) {
	const entry = {
		ts: new Date().toISOString(),
		who: who || "yume-hyper-min:free",
		model,
		task: (task || "(resume)").slice(0, 120),
		summary: (summary || "").slice(0, 200),
		files: Array.from(touchedFiles || []),
		success,
		steps,
		durationMs,
	};
	const line = JSON.stringify(entry) + "\n";
	try {
		fs.mkdirSync(DATA_DIR, { recursive: true });
		fs.appendFileSync(path.join(DATA_DIR, "ctxlog.jsonl"), line);
		if (fs.existsSync(path.join(CWD, "ctxlog.jsonl"))) {
			fs.appendFileSync(path.join(CWD, "ctxlog.jsonl"), line);
		}
	} catch {}
}

// ------------------------------------------------------------------ LLM
function buildTools(lite) {
	const t = [
		{
			type: "function",
			function: {
				name: "read",
				description: "ファイル内容を行番号付きで読む。path必須。offset/limit(行)任意。",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string" },
						offset: { type: "number" },
						limit: { type: "number" },
					},
					required: ["path"],
				},
			},
		},
		{
			type: "function",
			function: {
				name: "write",
				description: "ファイル新規作成/全上書き。path と content 必須。",
				parameters: {
					type: "object",
					properties: { path: { type: "string" }, content: { type: "string" } },
					required: ["path", "content"],
				},
			},
		},
		{
			type: "function",
			function: {
				name: "edit",
				description: "ファイル内の oldText を newText に一意置換。oldText は一意になるよう文脈を含める。",
				parameters: {
					type: "object",
					properties: { path: { type: "string" }, oldText: { type: "string" }, newText: { type: "string" } },
					required: ["path", "oldText", "newText"],
				},
			},
		},
		{
			type: "function",
			function: {
				name: "bash",
				description: "シェル実行。ls/grep/find/node test など。コマンド文字列のみ。",
				parameters: {
					type: "object",
					properties: { command: { type: "string" } },
					required: ["command"],
				},
			},
		},
	];
	if (lite) {
		for (const f of t) {
			for (const p of Object.values(f.function.parameters.properties)) delete p.description;
			f.function.description = f.function.description.split("。")[0] + "。";
		}
	}
	return t;
}

// OpenRouter のモデル一覧から画像入力対応モデルID集合を取得（1回だけ・失敗時 null=全対応扱い）。
// @why: 画像が履歴に入るとテキスト専用モデルへのフォールバックが 404 で全滅するため、送信時に対応判定して画像を外す
// @tags: SPEC, robustness, vision
let _imageModelsPromise = null;
function getImageCapableModels() {
	if (process.env.OR_BASE) return Promise.resolve(null); // モック環境では判定しない
	if (!_imageModelsPromise) {
		_imageModelsPromise = fetch("https://openrouter.ai/api/v1/models")
			.then((r) => r.json())
			.then((j) => {
				const set = new Set();
				for (const m of j.data || []) {
					const mods = m.architecture?.input_modalities || [];
					if (mods.includes("image")) set.add(m.id);
				}
				return set;
			})
			.catch(() => null);
	}
	return _imageModelsPromise;
}

// 画像入力非対応モデル用に、content の image_url ブロックをテキストに置き換えたコピーを作る
function makeTextOnly(msg) {
	const m2 = { ...msg };
	if (Array.isArray(m2.content)) {
		m2.content = m2.content
			.map((b) => (b && b.type === "text" ? String(b.text ?? "") : "(画像省略)"))
			.join("\n");
	}
	return m2;
}

async function callLLM(messages, model, apiKey, useTools) {
	const imageOk = await getImageCapableModels();
	const modelHasImage = !imageOk || imageOk.has(model);
	const outMsgs = messages.map((m) => (modelHasImage ? m : makeTextOnly(m)));
	const body = {
		model,
		messages: outMsgs,
		max_tokens: PROFILE.maxTokens,
		temperature: PROFILE.temp,
		stream: false,
	};
	if (useTools) {
		body.tools = MCP_TOOLS.length
			? buildTools(PROFILE === PROFILES.lite).concat(MCP_TOOLS)
			: buildTools(PROFILE === PROFILES.lite);
	}

	const res = await fetch(process.env.OR_BASE ?? "https://openrouter.ai/api/v1/chat/completions", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
			"X-Title": "yume-hyper-min",
			"HTTP-Referer": "https://github.com/none",
		},
		body: JSON.stringify(body),
	});
	if (!res.ok) {
		const text = await res.text();
		throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
	}
	const j = await res.json();
	const msg = j.choices?.[0]?.message;
	if (!msg) throw new Error("応答形式が不正");
	return msg;
}

async function callWithRetry(messages, opt, apiKey, onModel) {
	const models = opt.paid ? [opt.model] : [opt.model, ...(opt.fallback ? ACTIVE_FALLBACKS : [])];
	let lastErr;
	for (const m of models) {
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const r = await callLLM(messages, m, apiKey, true);
				if (m !== models[0] && !opt.json) console.error(`  ← 応答モデル: ${m}`);
				onModel?.(m, true);
				r._model = m;
				return r;
			} catch (e) {
				onModel?.(m, false);
				lastErr = e;
				const code = /HTTP (\d+)/.exec(e.message)?.[1];
				if (code && ["400", "401", "403"].includes(code) && attempt === 1) throw e;
				const wait = Math.min(1000 * 2 ** attempt, 8000);
				if (!opt.json) console.error(`  ⚠ ${m}: ${e.message.slice(0, 70)} → ${wait}ms待機`);
				await sleep(wait);
			}
		}
		if (!opt.json) console.error(`  ✗ ${m} 不可 → 次候補`);
	}
	throw lastErr ?? new Error("全モデル失敗");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ 壊れた JSON 修復
function repairArgs(raw) {
	let s = String(raw ?? "").trim();
	if (!s) return {};
	try {
		return JSON.parse(s);
	} catch {
		/* 修復に進む */
	}
	s = s.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
	const si = s.indexOf("{");
	const ei = s.lastIndexOf("}");
	if (si >= 0 && ei > si) s = s.slice(si, ei + 1);
	s = s
		.replace(/'/g, '"')
		.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, '$1"$2"$3');
	s = s.replace(/,\s*[}\]]*$/, "}");
	try {
		return JSON.parse(s);
	} catch {
		const obj = {};
		for (const key of ["path", "content", "command", "oldText", "newText", "offset", "limit"]) {
			const re = new RegExp(`["']?${key}["']?\\s*[:=]\\s*["']?([^"',}\\]]+)["']?`, "i");
			const mm = s.match(re);
			if (mm) {
				const v = mm[1].trim();
				obj[key] = /^\d+$/.test(v) ? Number(v) : v;
			}
		}
		return obj;
	}
}

function extractToolCalls(msg) {
	const out = [];
	for (const t of msg?.tool_calls ?? []) {
		const fn = typeof t.function === "string" ? { name: t.function } : t.function ?? {};
		const name = String(fn.name ?? "").trim();
		if (!name) continue;
		let raw = fn.arguments ?? "{}";
		if (typeof raw !== "string") raw = JSON.stringify(raw);
		out.push({ id: t.id ?? `c${out.length}`, name, raw });
	}
	return out;
}


// capture等のツール結果にPNGパスが含まれる場合、その画像をbase64で次のuserメッセージに添付する（visionループ）
// @why: LLMがスクリーンショットを見て判断する「見て操作する」エディタ自動化を実現する
// @tags: SPEC, mcp, vision, education
function attachImageIfAny(resultStr, messages, sf) {
	try {
		const m = /([A-Za-z]:[\/\\][^\s'<>]+\.png|Captures[\/\\][^\s'<>]+\.png)/i.exec(String(resultStr || ""));
		if (!m) return;
		let p = m[0];
		if (!path.isAbsolute(p)) p = path.join(CWD, p);
		if (!fs.existsSync(p)) return;
		const buf = fs.readFileSync(p);
		if (buf.length > 8 * 1024 * 1024) return; // 巨大画像は添付せずテキストのみで続行
		const imgMsg = {
			role: "user",
			content: [
				{ type: "text", text: "(直前のツール結果のスクリーンショットを添付した。画像を見て次の行動を判断せよ)" },
				{ type: "image_url", image_url: { url: "data:image/png;base64," + buf.toString("base64") } },
			],
		};
		messages.push(imgMsg);
		appendSession(sf, imgMsg);
	} catch {}
}

// ------------------------------------------------------------------ ツール
function clip(s, cap) {
	if (s.length <= cap) return s;
	const head = Math.floor(cap * 0.6);
	const tail = cap - head;
	return s.slice(0, head) + `\n…(略 ${s.length - cap}字)…\n` + s.slice(-tail);
}

function isCodeFile(p) {
	return /\.(m?js|ts|tsx|jsx|py|go|rs|sh|c|cpp|cs|csx|cshtml|razor|rb|php|java|html)$/i.test(p || "");
}

function isTestFile(p) {
	return /(test|spec|\.test\.|\.spec\.|_test\.)/i.test(p || "");
}

function runTool(name, arg, state, opt) {
	const p = PROFILE;
	switch (name) {
		case "read": {
			const targetPath = arg.path ?? "";
			// --test-only でも既存コードの読込は許可する。テストを書くには仕様・実装の確認が必要だが、変更はテストファイルに限定する。
			const fp = workspacePath(targetPath);
			if (!fp) return `(拒否: 作業領域外またはsymlink経由) ${targetPath}`;
			if (!fs.existsSync(fp)) return `(なし) ${targetPath}`;
			let raw;
			try {
				raw = fs.readFileSync(fp, "utf8");
			} catch (e) {
				return `(読込エラー) ${arg.path}: ${e.message}`;
			}
			const lines = raw.split(/\r?\n/);
			const off = Math.max(0, (arg.offset || 1) - 1);
			const lim = arg.limit ?? Math.min(lines.length - off, p.readLines);
			const slice = lines.slice(off, off + lim);
			const numbered = slice.map((line, idx) => `${off + idx + 1} | ${line}`).join("\n");
			return `[${arg.path} ${off + 1}-${off + slice.length}/${lines.length}行]\n${numbered || "(空)"}`;
		}
		case "write": {
			const targetPath = arg.path ?? "";
			if (opt?.testOnly && !isTestFile(targetPath)) {
				return `(拒否: --test-only モード) プロダクトコード ${targetPath} の作成は禁止されています。テストファイル (*.test.*) を作成してください。`;
			}
			const fp = workspacePath(targetPath);
			if (!fp) return `(拒否: 作業領域外またはsymlink経由) ${targetPath}`;
			try {
				fs.mkdirSync(path.dirname(fp), { recursive: true });
				const content = arg.content ?? "";
				fs.writeFileSync(fp, content);
				state?.touchedFiles?.add(targetPath);
				if (isCodeFile(targetPath)) state.lastCodeChangeAt = Date.now();
				let hint = "";
				if (isCodeFile(targetPath) && !content.includes("@why:")) {
					hint = " [ヒント: 先頭に // @why: 理由 の記述を推奨]";
				}
				return `(書込OK) ${targetPath} ${content.length}字${hint}`;
			} catch (e) {
				return `(書込エラー) ${targetPath}: ${e.message}`;
			}
		}
		case "edit": {
			const targetPath = arg.path ?? "";
			if (opt?.testOnly && !isTestFile(targetPath)) {
				return `(拒否: --test-only モード) プロダクトコード ${targetPath} の編集は禁止されています。テストファイル (*.test.*) を編集してください。`;
			}
			const fp = workspacePath(targetPath);
			if (!fp) return `(拒否: 作業領域外またはsymlink経由) ${targetPath}`;
			if (!fs.existsSync(fp)) return `(失敗) ファイルなし: ${targetPath}`;
			let s;
			try {
				s = fs.readFileSync(fp, "utf8");
			} catch (e) {
				return `(読込エラー) ${targetPath}: ${e.message}`;
			}
			const normS = s.replace(/\r\n/g, "\n");
			const normOld = String(arg.oldText ?? "").replace(/\r\n/g, "\n");
			const normNew = String(arg.newText ?? "").replace(/\r\n/g, "\n");

			if (!normOld) return "(失敗) oldText が空です";

			const count = normS.split(normOld).length - 1;
			if (count === 0) {
				return `(失敗) oldText が見つかりません: ${normOld.slice(0, 80)}`;
			}
			if (count > 1) {
				return `(失敗) oldText が一意ではありません(${count}箇所に合致)。前後の行を含めて一意に指定してください`;
			}
			const out = normS.replace(normOld, normNew);
			try {
				fs.writeFileSync(fp, out);
				state?.touchedFiles?.add(targetPath);
				if (isCodeFile(targetPath)) state.lastCodeChangeAt = Date.now();
				return `(置換OK) ${targetPath}`;
			} catch (e) {
				return `(書込エラー) ${targetPath}: ${e.message}`;
			}
		}
		case "bash": {
			if (opt?.testOnly && !isAllowedTestCommand(arg.command)) {
				return `(拒否: --test-only モード) テスト実行コマンドだけが許可されています: ${arg.command ?? ""}`;
			}
			try {
				// @why: 小型モデルが無限ループ等を書いたときにハーネス全体が永久停止するのを防ぐ。120秒で強制切断する
				// @tags: SPEC, robustness
				const out = execSync(arg.command ?? "", {
					cwd: CWD,
					encoding: "utf8",
					maxBuffer: 4 * 1024 * 1024,
					timeout: 120000,
				});
				if (isTestRun(arg.command)) state.lastTestPassAt = Date.now();
				return clip(out || "(出力なし)", p.bashCap);
			} catch (e) {
				const timeoutHint =
					e.signal || /timed out/i.test(String(e.message))
						? "\n(タイムアウト: 120秒で強制中断。無限ループや対話待ちコマンドは書かないこと)"
						: "";
				return clip(
					`(命令失敗)${timeoutHint}\nSTDOUT:${String(e.stdout || "")}\nSTDERR:${String(e.stderr || e.message || "")}`,
					p.bashCap
				);
			}
		}
		default:
			return `(不明ツール) ${name}`;
	}
}

const estTokens = (s) => Math.floor((s?.length ?? 0) / 4);

function pruneMessages(messages, maxCtx) {
	// @why: 削除1回ごとに配列全体を JSON.stringify し直す O(n²) をやめ、各メッセージのトークン概算を先に計算して累計を増分更新する O(n) 圧縮にする（長い --resume セッションで毎ステップ数秒のストールを防ぐ）
	// @tags: SPEC, performance
	let total = 0;
	const costs = messages.map((m) => {
		const c = estTokens(JSON.stringify(m));
		total += c;
		return c;
	});
	while (total > maxCtx && messages.length > 3) {
		let cutIdx = -1;
		for (let i = 2; i < messages.length; i++) {
			if (messages[i].role === "user") {
				cutIdx = i;
				break;
			}
		}
		if (cutIdx > 1) {
			for (let i = 1; i < cutIdx; i++) total -= costs[i];
			messages.splice(1, cutIdx - 1);
			costs.splice(1, cutIdx - 1);
		} else {
			const removeCount = Math.max(1, messages.length - 3);
			for (let i = 1; i <= removeCount; i++) total -= costs[i];
			messages.splice(1, removeCount);
			costs.splice(1, removeCount);
			break;
		}
	}
}

// ------------------------------------------------------------------ 確認
function askYesNo(promptText) {
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	return new Promise((resolve) =>
		rl.question(promptText, (a) => {
			rl.close();
			resolve(/^y/i.test(a.trim()));
		})
	);
}

// ------------------------------------------------------------------ プロンプト
function systemPrompt(cwd, isLite, customInstructions, domainTags, who, uiGraphPath, testOnly, webUrl) {
	const domainLine = domainTags?.length
		? `この作業で扱う値は必ず文字列+ドメインタグで保持せよ（使用ドメイン: ${domainTags.join(", ")}）。`
		: "";
	const uiLine =
		uiGraphPath && fs.existsSync(uiGraphPath)
			? `\nUI検証スキル: HTML/UI を作成したら必ず検証せよ → node ${uiGraphPath}/ui-graph.mjs scan <file.html>（--mobile可）。exit 1 が返ったら異常を修正して再検証。`
			: "";
	const whoLine = who ? ` と変更者タグも書け: // @who: ${who}` : "";
	const testOnlyLine = testOnly
		? `\n【テスト専用ワーカーモード】プロダクトコードは改変不可。テストファイル（*.test.*）の作成・修正とテスト実行(bash)のみを行え。`
		: "";
	const webLine = webUrl
		? `\nローカルWebサーバー常時稼働中: ${webUrl} （HTML作成時はブラウザやcurlでこのURLからプレビュー可能。ブラウザで発生したconsole.errorや未処理エラーは自動収集されます）。`
		: "";

	const base = isLite
		? `あなたはコーディングエージェント yume-hyper-min (v${VERSION})。cwd=${cwd} でタスクを完了せよ。
規約: 一気に全て作るな。段階的増分実装（1ステップ1ファイル）を徹底せよ。
手順: ①計画・調査（read/bashで既存把握と手順整理） ②純粋関数・1ファイルずつ実装（ロジックは引数→戻り値の独立関数に） ③bashで構文・テスト検証(exit 0 の緑ゲート必須) ④バグは再現テストを test/ に追加し、プロジェクトのテストコマンド（node --test / npm test / pytest / go test / cargo test / dotnet test 等）で全パスを確認 ⑤完了宣言。日本語・簡潔。ファイル冒頭に // @why: 理由。${whoLine}${testOnlyLine}${webLine}`
		: `あなたは yume-hyper-min (v${VERSION})。単一ファイル・依存ゼロのコーディングハーネス。cwd=${cwd} でタスクを完遂する。
規約: 日本語・簡潔。段階的増分実装（Plan-First & Incremental Implementation）の原則に従い、read→write→edit→bash で検証しながら進む。
- 段階的増分実装原則: 一気に全コードを作ろうとするな。複数ファイルや非自明なタスクでは、まず方針・手順（必要に応じて TODO.md）を整理し、1ステップに1ファイルずつ確実に実装・検証せよ。
- 純粋関数・推論の局所化: 計算・判定・データ変換などのロジックは外部変数に依存しない関数（引数→戻り値）に切り出せ。思考スコープが局所化し推論ブレとバグを防ぐ。
- read: 行番号付きで出力される。
- edit: oldText は必ずファイル内で一意になるよう前後の文脈を含める。
- write: ファイル新規作成または全書き換え。
- 緑ゲート原則: コードを作成・修正した場合は、必ず bash で構文確認・実行確認・テストを実行して exit 0 (正常) を確認してから「完了」と宣言せよ。
- E2Eスノーボール原則: バグを発見・修正したら、必ずそのバグを再現するテストを test/ に追加せよ。テストスイートは雪だるま式に成長し回帰を防ぐ。コード変更後はプロジェクトのテストスイート（node --test / npm test / pytest / go test / cargo test / dotnet test 等、プロジェクト種別に応じて選べ）の全パスが完了宣言の必須条件。
- 完了時: 「完了」と宣言し、3行以内で作業サマリーを報告する。
- コード作成時はファイル冒頭に // @why: 理由 を書く。${whoLine}
ドメインタグ規約（推論コスト削減・取り違え防止）:
- 誤解しやすい値（通貨・座標・3D位置・ID・計測付き）は、単独の整数や構造のままで渡さず、「ドメイン名:値」の文字列で扱う。
- 例: 通貨 → usd:100 / jpy:1500。3D座標 → x:10,y:20,z:30。数量 → n:3。ID → id:abc123。
- これにより LLM が単位や意味を取り違えて推論し直すのを防ぐ。${domainLine}${uiLine}${testOnlyLine}${webLine}`;

	return customInstructions ? `${base}\n\n追加指示:\n${customInstructions}` : base;
}

function resolveUiGraphPath(cfg) {
	if (cfg.uiGraphPath && fs.existsSync(cfg.uiGraphPath)) return cfg.uiGraphPath;
	const here = path.dirname(fileURLToPath(import.meta.url));
	for (const p of [path.join(here, "skills", "ui-web"), path.join(CWD, "skills", "ui-web")]) {
		if (fs.existsSync(path.join(p, "ui-graph.mjs"))) return p;
	}
	return null;
}

// ------------------------------------------------------------------ main
function loadDotEnv() {
	try {
		const f = path.join(CWD, ".env");
		if (!fs.existsSync(f)) return;
		for (const line of fs.readFileSync(f, "utf8").split(/\r?\n/)) {
			const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
			if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
		}
	} catch {}
}

function printHelp() {
	console.log(`yume-hyper-min v${VERSION} — 単一ファイル・依存ゼロのミニコーディングハーネス

使い方:
  yume-hyper-min "タスク指示"
  yume-hyper-min --yes "全自動（bash確認をスキップ）"
  yume-hyper-min --resume "続きをやって"
  yume-hyper-min --init          # APIキーを登録（初回のみ）
  yume-hyper-min --lite "タスク"  # 低スペックLLM向け
  yume-hyper-min --model <id> "タスク"  # モデル指定（:free 自動付与）
  yume-hyper-min --json "タスク"  # pi等の親プロセス連携用JSON出力
  yume-hyper-min --test-only "テスト作成" # SWMR文脈分離テストワーカー
  yume-hyper-min --serve         # 内蔵Webサーバー単体起動（プレビュー＆エラー収集）

オプション:
  --resume        最新セッションを継続（履歴完全復元）
  --yes / -y      bashの実行確認をスキップ
  --lite          低スペックLLM向け（max_tokens縮小・ツール短縮）
  --paid          有料モデル用（:free を付けない）
  --no-fallback   フェイルオーバー無効
  --model <id>    モデル指定（既定 openrouter/free）
  --max-steps N   ステップ上限（既定40）
  --json          機械可読JSON形式で結果出力（piサブエージェント用）
  --test-only     テストファイルのみ作成・編集を許可（プロダクト改変防止）
  --serve         内蔵Webサーバーを常駐起動（プレビュー＆console.error収集）
  --mcp <cmd>     外部MCPサーバーをstdio接続で統合し、そのツールをLLMに追加開放（複数指定可）
  --port N        Webサーバーの開始ポート（既定3000、衝突時は自動探索）
  --init          APIキーを ~/.yume-hyper-min/config.json に登録
  --doctor        環境事前チェック（Node/キー/モデル/dotnet/Unity/ポート）
  --version, -v   バージョン表示
  --help, -h      このヘルプ

環境変数/ファイル:
  OPENROUTER_API_KEY  環境変数（.env からも読む）
  キーは openrouter.ai/keys で無料作成できます`);
}

async function runInit() {
	const cfg0 = loadConfig();
	const envKey = (process.env.YHM_INIT_KEY || "").trim();
	const envUi = (process.env.YHM_INIT_UI || "").trim();
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

	const key =
		envKey ||
		String((await ask("OpenRouter API キーを貼り込んで Enter (openrouter.ai/keys で無料作成): ")) || "").trim();
	if (!envKey && !/^sk-/.test(key)) throw new Error("キーが正しくない形です（sk- で始まるもの）。");
	const useUi =
		envUi ||
		String(
			(await ask("Web UI 検証スキル (ui-graph: レイアウト破損を自動検出) も使いますか? [y/N] ")) || ""
		).trim();
	rl.close();

	cfg0.apiKey = key;
	cfg0.model = cfg0.model ?? DEFAULT_MODEL;
	if (/^y/i.test(useUi)) {
		cfg0.uiGraph = true;
		console.log("✓ ui-graph を有効化しました（HTML/UI 作成時に自動検証）");
	}
	fs.mkdirSync(DATA_DIR, { recursive: true });
	const configPath = path.join(DATA_DIR, "config.json");
	fs.writeFileSync(configPath, JSON.stringify(cfg0, null, 2) + "\n", { mode: 0o600 });
	fs.chmodSync(configPath, 0o600);
	console.log("✓ 保存しました: ~/.yume-hyper-min/config.json");
	try {
		const r = await fetch("https://openrouter.ai/api/v1/key", { headers: { Authorization: `Bearer ${key}` } });
		if (r.ok) console.log('✓ キーは有効です。使えます: yume-hyper-min "こんにちはと書いた hello.txt を作って"');
		else console.log(`! キー検証に失敗（HTTP ${r.status}）。キーが正しいか確認してください。`);
	} catch {
		console.log("! キー検証（ネット接続）はスキップされました。");
	}
}

// 環境事前チェック（講義・配布前の確認用）。ネットワーク呼出はしない（モデル到達性は実行時にフェイルオーバーで吸収）
// @why: 講義本番で「動かない」を防ぐため、Node/APIキー/dotnet/Unityブリッジ/ポートを一括診断する
// @tags: SPEC, doctor, education
function probePort(port) {
	return new Promise((resolve) => {
		const s = net.connect({ host: "127.0.0.1", port, timeout: 1500 });
		s.on("connect", () => {
			s.destroy();
			resolve(true);
		});
		s.on("error", () => resolve(false));
		s.on("timeout", () => {
			s.destroy();
			resolve(false);
		});
	});
}

async function runDoctor(config) {
	console.log(`=== yume-hyper-min v${VERSION} doctor ===`);
	let ng = 0;
	const ok = (cond, label, hint = "") => {
		if (!cond) ng++;
		console.log(`  ${cond ? "OK " : "NG "} ${label}${hint ? "\n     → " + hint : ""}`);
	};

	// 1) Node
	const nodeOk = Number(process.versions.node.split(".")[0]) >= 18;
	ok(nodeOk, `Node.js ${process.version}（18+ 必要）`);

	// 2) APIキー
	const key = process.env.OPENROUTER_API_KEY || config.apiKey;
	ok(Boolean(key), "OpenRouter APIキー", key ? "" : "`--init` で登録するか、環境変数 OPENROUTER_API_KEY / .env に設定してください");

	// 3) モデル設定
	if (config.pin) {
		console.log(`  OK  モデル固定（pin）: ${config.model}`);
		console.log(`      フォールバック: ${JSON.stringify(config.fallbacks ?? [])}`);
	} else {
		console.log(`  OK  モデル: ${config.lastOkModel ? "前回成功モデル " + config.lastOkModel : config.model || DEFAULT_MODEL}（pin 未設定・学習優先）`);
	}

	// 4) dotnet（C#レッスン用・任意）
	let dotnetVer = null;
	try {
		dotnetVer = execSync("dotnet --version", { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] }).trim();
	} catch {}
	ok(Boolean(dotnetVer), dotnetVer ? `dotnet SDK ${dotnetVer}` : "dotnet SDK（C#演習に必要・任意）", dotnetVer ? "" : "winget install Microsoft.DotNet.SDK.8");

	// 5) Unity Editor 検出
	// @why: [2026-12-19] editors-v2.json は schema_version+data 形式。旧実装はトップレベルのキー（schema_version等）をエディタとして誤認していた
	let editors = [];
	try {
		const v2 = JSON.parse(fs.readFileSync(path.join(os.homedir(), "AppData", "Roaming", "UnityHub", "editors-v2.json"), "utf8"));
		if (Array.isArray(v2.data)) editors = v2.data.map((e) => e?.location).filter(Boolean);
		else editors = Object.keys(v2).filter((k) => k !== "schema_version").map((k) => v2[k]?.location ?? k);
	} catch {}
	if (!editors.length) {
		// @why: macOS の講義PCにも対応（標準インストール先を追加列挙）
		const hubDirs = ["C:\\Program Files\\Unity\\Hub\\Editor", path.join(os.homedir(), "Applications", "Unity", "Hub", "Editor"), "/Applications/Unity/Hub/Editor"];
		for (const hubDir of hubDirs) {
			if (fs.existsSync(hubDir)) editors = fs.readdirSync(hubDir).map((v) => path.join(hubDir, v));
			if (editors.length) break;
		}
	}
	ok(editors.length > 0, "Unity Editor", editors.length ? "" : "未検出。Unity Hub でのインストール完了を待つか、標準外の場所なら unity/README.md 参照");
	for (const e of editors) console.log(`      editor: ${e}`);

	// 5b) Unity ライセンス認証の有無（ヒューリスティック）
	// @why: [2026-12-19] 実機検証で「ライセンス未認証 → batchmode起動が exit 198」を経験。講義前に検出する
	if (editors.length) {
		const home = os.homedir();
		const licDirs = ["C:\\ProgramData\\Unity\\licenses", path.join(home, "AppData", "Local", "Unity"), path.join(home, "AppData", "Roaming", "Unity")];
		let ulfFound = false;
		for (const dir of licDirs) {
			try {
				if (!fs.existsSync(dir)) continue;
				const stack = [dir];
				while (stack.length && !ulfFound) {
					const d = stack.pop();
					for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
						if (ent.isFile() && ent.name.endsWith(".ulf")) { ulfFound = true; break; }
						if (ent.isDirectory()) stack.push(path.join(d, ent.name));
					}
				}
			} catch {}
			if (ulfFound) break;
		}
		if (ulfFound) ok(true, "Unity ライセンス", "");
		else ok(false, "Unity ライセンス（要確認）", "ライセンスファイルが見つからない。Unity Hub から一度起動して Personal ライセンスを認証せよ。未認証だと batchmode 起動が exit 198 で失敗する（実測）");
	}

	// 6) Unity ブリッジ待ち受け（ポートは UNITY_MCP_PORT で変更可・Editor側と同じ環境変数）
	const bridgePort = Number(process.env.UNITY_MCP_PORT) || 7777;
	const bridgeUp = await probePort(bridgePort);
	console.log(`  ${bridgeUp ? "OK " : "-- "} Unity MCP Bridge（port ${bridgePort}）: ${bridgeUp ? "待ち受け中" : "未起動"}${bridgeUp ? "" : "（Editor起動中のみ表示に影響なし・使う時だけ必要）"}`);

	// 7) Webサーバー既定ポート
	const webPortFree = !(await probePort(config.port || 3000));
	console.log(`  ${webPortFree ? "OK " : "-- "} Webサーバー既定ポート ${config.port || 3000}: ${webPortFree ? "空きあり（衝突時は自動探索）" : "使用中（起動時に次の空きポートへ自動回避）"}`);

	// 8) データディレクトリ書込
	let writable = false;
	try {
		fs.mkdirSync(DATA_DIR, { recursive: true });
		fs.accessSync(DATA_DIR, fs.constants.W_OK);
		writable = true;
	} catch {}
	ok(writable, `${DATA_DIR} 書込可（セッション・設定の保存先）`);

	console.log(ng === 0 ? "\n[doctor] 問題なし。すぐ使えます" : `\n[doctor] 要対応項目 ${ng} 件`);
	process.exitCode = ng === 0 ? 0 : 1;
}

async function main() {
	const startTime = Date.now();
	loadDotEnv();
	const opt = parseArgs(process.argv.slice(2));
	const config = loadConfig();
	// @why: .envで授業ごとの無料モデルを指定でき、CLI指定を最優先にしつつ設定ファイルより明示的に切り替えやすくする
	// @tags: SPEC, configuration
	if (!opt.model && process.env.OPENROUTER_MODEL) opt.model = process.env.OPENROUTER_MODEL.trim();

	if (opt.help) {
		printHelp();
		return;
	}
	if (opt.version) {
		console.log(`yume-hyper-min v${VERSION}`);
		return;
	}
	if (opt.init) {
		await runInit();
		return;
	}
	if (opt.doctor) {
		await runDoctor(config);
		return;
	}

	// 共有ステート
	const state = {
		touchedFiles: new Set(),
		browserErrors: [],
		isQuiet: opt.json,
		// E2Eスノーボール: コード変更とテスト通過の時刻を追跡し、未検証の完了宣言を拒否する
		lastCodeChangeAt: null,
		lastTestPassAt: null,
	};

	// ---- 内蔵 Web サーバー起動（ポート衝突自動回避 & 常時利用） ----
	const startPort = opt.port || config.port || 3000;
	const web = await startLocalServer(CWD, startPort, opt.serve, state);

	// 単体サーバー起動モード (--serve)
	if (opt.serve) {
		console.log(`=== yume-hyper-min v${VERSION} Web Server ===`);
		console.log(`[webserver] ${web.url} (serving ${CWD})`);
		console.log(`[feature] console.error / window.onerror 自動収集が有効です`);
		console.log(`[endpoint] エラー確認: ${web.url}/__yhm_errors__`);
		console.log("Press Ctrl+C to stop.");
		return;
	}

	// 設定の統計更新
	config.stats = config.stats ?? { runs: 0, byModel: {} };
	config.stats.runs++;
	config.lastRun = new Date().toISOString();
	config.appliedVersion = VERSION;
	config.stats.byModel = config.stats.byModel ?? {};
	saveConfig(config);

	// モデル選択
	const withFree = (x) =>
		x && !/:free$/.test(x) && !ALIAS_MODELS.some((a) => x.startsWith(a)) ? x + ":free" : x;
	if (!opt.model) {
		// @why: 講義・配布先では「毎回同じ有料モデルに固定したい」ニーズがある。config.pin=true なら lastOkModel 学習と :free 自動付与を両方無効化して config.model を厳守する
		// @tags: SPEC, configuration
		if (config.pin && config.model) {
			opt.model = config.model;
		} else {
			opt.model = config.lastOkModel ? withFree(config.lastOkModel) : config.model || DEFAULT_MODEL;
			if (!opt.paid && !ALIAS_MODELS.some((a) => opt.model.startsWith(a)) && !/:free$/.test(opt.model)) {
				opt.model += ":free";
			}
		}
	} else if (!opt.paid && !ALIAS_MODELS.some((a) => opt.model.startsWith(a)) && !/:free$/.test(opt.model)) {
		opt.model += ":free";
	}

	const score = (m) => {
		const s = config.stats.byModel[m] ?? { ok: 0, fail: 0 };
		return (s.ok ?? 0) - (s.fail ?? 0) * 2;
	};
	if (opt.fallback && Array.isArray(config.fallbacks) && config.fallbacks.length) {
		ACTIVE_FALLBACKS = [...config.fallbacks].sort((a, b) => score(b) - score(a));
	} else if (opt.fallback) {
		ACTIVE_FALLBACKS = [...FALLBACKS].sort((a, b) => score(b) - score(a));
	}

	const isLite = opt.lite || isLikelyLite(opt.model);
	PROFILE = isLite ? PROFILES.lite : PROFILES.normal;

	// ---- MCP サーバー起動（--mcp <command>、複数可）----
	for (const [idx, cmd] of (opt.mcp || []).entries()) {
		const alias = `s${idx + 1}`;
		const client = new McpClient(cmd, alias);
		try {
			const serverTools = await client.start();
			MCP_CLIENTS.push(client);
			let defs = serverTools
				.map((t) => ({
					type: "function",
					function: {
						name: `mcp_${alias}_${String(t.name).replace(/[^A-Za-z0-9_-]/g, "_")}`,
						description: `[MCP ${alias}] ${String(t.description ?? "").slice(0, 160)}`,
						parameters: t.inputSchema ?? { type: "object", properties: {} },
						_orig: String(t.name),
					},
				}))
				.filter((d) => /^[A-Za-z0-9_-]+$/.test(d.function.name));
			if (isLite && defs.length > 8) {
				defs = defs.slice(0, 8);
				if (!opt.json) console.error(`  ⚠ lite プロファイル: MCPツールを先頭8個に制限`);
			}
			for (const d of defs) {
				MCP_TOOLS.push({
					type: "function",
					function: {
						name: d.function.name,
						description: d.function.description,
						parameters: d.function.parameters,
					},
				});
				MCP_TOOL_MAP.set(d.function.name, { client, name: d.function._orig });
			}
			if (!opt.json) console.error(`  [mcp] ${alias}: ${defs.length} ツール統合 (${cmd.slice(0, 60)})`);
		} catch (e) {
			if (!opt.json) console.error(`  ⚠ MCPサーバー起動失敗 (${cmd.slice(0, 60)}): ${e.message.slice(0, 80)} → 4ツールのみで続行`);
		}
	}
	if (MCP_CLIENTS.length) {
		process.on("exit", () => {
			for (const c of MCP_CLIENTS) c.kill();
		});
	}

	const apiKey = process.env.OPENROUTER_API_KEY || config.apiKey;
	if (!apiKey) {
		die("OPENROUTER_API_KEY が未設定。`yume-hyper-min --init` でキーを登録するか、.env に書いてください。");
	}

	const onModel = (m, ok) => {
		const s = (config.stats.byModel[m] = config.stats.byModel[m] ?? { ok: 0, fail: 0 });
		if (ok) {
			s.ok++;
			config.lastOkModel = m;
		} else {
			s.fail++;
		}
		saveConfig(config);
	};

	const sf = sessionPath(opt.resume);
	const custom = (config.instructions || "").trim();
	const uiGraphPath = config.uiGraph ? resolveUiGraphPath(config) : null;
	const sysMsg = {
		role: "system",
		content: systemPrompt(CWD, isLite, custom, config.domainTags, config.who, uiGraphPath, opt.testOnly, web.url),
	};
	if (MCP_TOOLS.length) {
		sysMsg.content += `\n外部MCPツール: 名前が mcp_ で始まるツールは外部MCPサーバー経由で呼べる。用途に応じて活用せよ。capture で保存したPNGスクリーンショットは自動で次のメッセージに画像として添付される。見た目・レイアウトの確認に必ず使え。` + `\nUnityブリッジ使用時: コードを書き換えたら refresh_assets で反映し、数秒待って read_console（levels:error）でコンパイルエラー（error CS…）を読め。エラーがあれば自力で修正して再検証し、エラー0件になってから完了とせよ。scene_info でオブジェクト名を確認してから set_transform/add_component/delete_object を使え。`;
	}
	if (process.env.YHM_DEBUG) console.error("[sys] " + String(sysMsg.content).slice(0, 2000));
	const messages = [sysMsg];

	if (opt.resume && fs.existsSync(sf)) {
		const lines = fs.readFileSync(sf, "utf8").trim().split(/\r?\n/).filter(Boolean);
		for (const line of lines) {
			try {
				const e = JSON.parse(line);
				if (["user", "assistant", "tool"].includes(e.role)) {
					messages.push(e);
				}
			} catch {}
		}
		if (!opt.json) console.log(`[再開] ${sf}（${lines.length}エントリ）`);
	} else {
		appendSession(sf, sysMsg);
	}

	if (opt.prompt) {
		const userMsg = { role: "user", content: opt.prompt };
		messages.push(userMsg);
		appendSession(sf, userMsg);
	} else if (!opt.resume) {
		console.error('プロンプトを指定してください。例: node agent.mjs "TODOアプリを作って"');
		process.exit(1);
	}

	if (!opt.json) {
		console.log(`[yume-hyper-min v${VERSION}] model=${opt.model} cwd=${CWD}`);
		if (MCP_TOOLS.length) console.log(`[mcp] 外部MCPツール ${MCP_TOOLS.length} 個を統合済み`);
		if (web.url) console.log(`[webserver] ${web.url} (プレビュー稼働中・ポート衝突自動回避)`);
		console.log(`[profile] ${isLite ? "lite（低スペック・コンパクト）" : "normal"}${opt.lite ? "" : isLite ? "（自動判定）" : ""}`);
		if (opt.testOnly) console.log("[mode] --test-only（テスト作成専用ワーカー）");
		if (!opt.yes) console.log("(bash 実行時に確認します。全自動は --yes)");
	}

	let didWork = false;
	let talkCount = 0;
	let lastSigs = [];

	for (let step = 0; step < opt.maxSteps; step++) {
		pruneMessages(messages, PROFILE.maxCtx);

		if (!opt.json) process.stdout.write(`[step ${step + 1}] `);
		const msg = await callWithRetry(messages, opt, apiKey, onModel);
		const text = msg.content ?? "";
		if (text && !opt.json) console.log(text);

		const calls = extractToolCalls(msg);

		if (!calls.length) {
			const assistantEntry = { role: "assistant", content: text };
			messages.push(assistantEntry);
			appendSession(sf, assistantEntry);

			const doneLooks = /完了|完成|できた|済んだ|done|finish|作った|修正した/i.test(text);
			if (!doneLooks && !didWork && talkCount < 2) {
				talkCount++;
				const isPlanning = /方針|計画|手順|作成し|作成する|実装し|実装する|まず|ステップ|TODO|todo|plan/i.test(text);
				const nudgeMsg = isPlanning
					? "（計画・方針を確認しました）では手順の最初のステップとして、read / write / bash のツールを呼び出して実装または事前確認を開始してください。段階的に1ステップ1ファイルずつ進めてください。"
					: "（まだツールを使っていません）手を動かしてください。read / write / edit / bash のどれかで処理を実行してから進めてください。";
				if (!opt.json) console.log(`  (nudge: ${isPlanning ? "計画受託→ツール実行誘導" : "ツール未使用を促す"})`);
				const userNudge = { role: "user", content: nudgeMsg };
				messages.push(userNudge);
				appendSession(sf, userNudge);
				continue;
			}

			// E2Eスノーボール強制: コード変更後にテストスイートが通っていなければ完了を受理しない
			// @why: 緑ゲート(1回のbash)は「exit 0で終わった」ことしか見ず、undefined参照のような意味的バグを素通りさせる。コード変更→テスト全パスの完了条件を強制し、バグ→回帰テストの蓄積を促す。
			// @tags: SPEC, e2e-snowball, verification
			if (doneLooks && state.lastCodeChangeAt && (!state.lastTestPassAt || state.lastTestPassAt < state.lastCodeChangeAt)) {
				const nudgeMsg = "（E2Eスノーボール）コード変更後にテストが通っていません。test/ に回帰テストを追加し、プロジェクトのテストコマンド（node --test / npm test / pytest / go test / cargo test / dotnet test 等）を実行して全テストが exit 0 になるまで完了宣言はできません。失敗したらバグを再現するテストを書いてから修正せよ。";
				if (!opt.json) console.log("  (nudge: E2Eスノーボール未検証→テスト実行を強制)");
				const userNudge = { role: "user", content: nudgeMsg };
				messages.push(userNudge);
				appendSession(sf, userNudge);
				continue;
			}

			const durationMs = Date.now() - startTime;
			const summaryData = {
				success: true,
				steps: step + 1,
				model: opt.model,
				serverUrl: web.url,
				touchedFiles: Array.from(state.touchedFiles),
				browserErrors: state.browserErrors,
				summary: text,
				durationMs,
			};
			try {
				fs.writeFileSync(path.join(DATA_DIR, "last-run.json"), JSON.stringify(summaryData, null, 2));
			} catch {}

			appendCtxlog(config.who, opt.model, opt.prompt, text, state.touchedFiles, true, step + 1, durationMs);

			if (opt.json) {
				console.log(JSON.stringify(summaryData, null, 2));
			} else {
				console.log(`[完了] ステップ数: ${step + 1} (${(durationMs / 1000).toFixed(1)}s)`);
				if (web.url) console.log(`  プレビュー: ${web.url}`);
				if (state.touchedFiles.size > 0) {
					console.log(`  変更ファイル: ${Array.from(state.touchedFiles).join(", ")}`);
				}
				if (state.browserErrors.length > 0) {
					console.log(`  [browser-error] 検知: ${state.browserErrors.length}件`);
				}
			}
			return;
		}

		// 迷走ガード
		const sig = calls.map((c) => `${c.name}:${c.raw}`).join("|");
		if (lastSigs?.length >= 4 && lastSigs.slice(-4).every((s) => s === sig)) {
			console.error("[迷走検出] 同一ツール呼び出しが4回連続。中断します。--resume で続行できます");
			return;
		}
		lastSigs = [...(lastSigs ?? []), sig].slice(-4);

		// 複数tool_calls を含む1つの assistant メッセージを積む
		const assistantEntry = {
			role: "assistant",
			content: text || null,
			tool_calls:
				msg.tool_calls ||
				calls.map((c) => ({
					id: c.id,
					type: "function",
					function: { name: c.name, arguments: c.raw },
				})),
		};
		messages.push(assistantEntry);
		appendSession(sf, assistantEntry);

		// 各ツールを実行して tool メッセージを積む
		for (const c of calls) {
			const args = repairArgs(c.raw);

			// MCP ツール: 外部サーバーへ中継
			const mcpTool = MCP_TOOL_MAP.get(c.name);
			if (mcpTool) {
				if (opt.testOnly) {
					const denied = { role: "tool", tool_call_id: c.id, content: "(拒否: --test-only モード) MCPツールは使用できません" };
					messages.push(denied);
					appendSession(sf, denied);
					continue;
				}
				let resultStr;
				try {
					resultStr = await mcpTool.client.callTool(mcpTool.name, args);
				} catch (e) {
					resultStr = `(MCPエラー) ${e.message}`;
				}
				didWork = true;
				talkCount = 0;
				if (!opt.json) console.log(`  [mcp] ${c.name}: ${String(c.raw).slice(0, 80)}`);
				const toolEntry = { role: "tool", tool_call_id: c.id, content: resultStr };
				messages.push(toolEntry);
				appendSession(sf, toolEntry);
				// capture等のPNGが結果に含まれる場合、画像を次メッセージに添付（visionループ）
				attachImageIfAny(resultStr, messages, sf);
				continue;
			}

			if (c.name === "bash" && !opt.yes) {
				const cmd = String(args.command ?? "");
				const ok = await askYesNo(`\n❯ bash ${cmd}\n実行しますか? [y/N] `);
				if (!ok) {
					const toolEntry = { role: "tool", tool_call_id: c.id, content: "(実行スキップ: ユーザーが拒否)" };
					messages.push(toolEntry);
					appendSession(sf, toolEntry);
					continue;
				}
			}

			const result = runTool(c.name, args, state, opt);
			didWork = true;
			talkCount = 0;
			if (!opt.json) console.log(`  [tool] ${c.name}: ${String(c.raw).slice(0, 100)}`);
			const toolEntry = { role: "tool", tool_call_id: c.id, content: result };
			messages.push(toolEntry);
			appendSession(sf, toolEntry);
		}
	}

	const durationMs = Date.now() - startTime;
	const maxStepsData = {
		success: false,
		steps: opt.maxSteps,
		model: opt.model,
		serverUrl: web.url,
		touchedFiles: Array.from(state.touchedFiles),
		browserErrors: state.browserErrors,
		summary: "上限ステップ到達による中断",
		durationMs,
	};
	appendCtxlog(config.who, opt.model, opt.prompt, "上限ステップ到達", state.touchedFiles, false, opt.maxSteps, durationMs);

	if (opt.json) {
		console.log(JSON.stringify(maxStepsData, null, 2));
	} else {
		console.log(`[上限到達] ${opt.maxSteps} ステップ。--resume で続行してください。`);
	}
}

main().catch((e) => {
	console.error(`\n[fatal] ${e.stack || e.message}`);
	process.exit(1);
});