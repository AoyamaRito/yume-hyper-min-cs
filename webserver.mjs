#!/usr/bin/env node
// @why: [2026-09-04] file://直開きによるfetch/ES Modules/CORS/相対パス差異を避け、Windowsの初学者でも同じHTTP環境でWeb UIを確認できる依存ゼロのローカル配信サーバーを同梱する。
// @tags: SPEC, education, web
/**
 * yume-hyper-min local static web server
 *
 * Usage:
 *   node webserver.mjs                 # current directory, port 4173
 *   node webserver.mjs ./site --port 8080
 *
 * The server binds to localhost only. Stop with Ctrl+C.
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_PORT = 4173;
const DEFAULT_HOST = "127.0.0.1";
const MIME_TYPES = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".wav": "audio/wav",
	".mp3": "audio/mpeg",
	".mp4": "video/mp4",
	".wasm": "application/wasm",
};

function usage() {
	console.log(`yume-hyper-min local web server

使い方:
  node webserver.mjs                         # カレントディレクトリを localhost:4173 で配信
  node webserver.mjs ./site                  # 配信ディレクトリを指定
  node webserver.mjs ./site --port 8080     # ポートを指定
  node webserver.mjs --help

停止: Ctrl+C
※ 127.0.0.1（このPC自身）だけで待ち受けます。外部には公開されません。`);
}

function parseArgs(argv) {
	let root = process.cwd();
	let port = DEFAULT_PORT;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") return { help: true };
		if (arg === "--port" || arg === "-p") {
			const value = Number(argv[++i]);
			if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error("--port は0〜65535の整数で指定してください");
			port = value;
		} else if (arg.startsWith("--port=")) {
			const value = Number(arg.slice("--port=".length));
			if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error("--port は0〜65535の整数で指定してください");
			port = value;
		} else if (arg.startsWith("-")) {
			throw new Error(`不明なオプション: ${arg}`);
		} else if (root === process.cwd()) {
			root = path.resolve(process.cwd(), arg);
		} else {
			throw new Error("配信ディレクトリは1つだけ指定してください");
		}
	}
	return { root, port, help: false };
}

function realInside(root, candidate) {
	const relative = path.relative(root, candidate);
	return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function safeFilePath(root, pathname) {
	let decoded;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		return null;
	}
	if (decoded.includes("\0")) return null;
	const normalized = decoded.replaceAll("/", path.sep);
	const lexical = path.resolve(root, `.${path.sep}${normalized}`);
	if (!realInside(root, lexical)) return null;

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
	if (realExisting !== root && !realInside(root, realExisting)) return null;
	const candidate = fs.existsSync(lexical) ? fs.realpathSync(lexical) : path.join(realExisting, path.relative(existing, lexical));
	if (!realInside(root, candidate)) return null;
	return lexical;
}

function requestPath(urlPath) {
	// URL()は../を正規化してしまうため、検査前の生パスを保持する。
	const pathname = String(urlPath || "/").split("?", 1)[0] || "/";
	return pathname === "/" || pathname.endsWith("/") ? `${pathname}index.html` : pathname;
}

function contentType(filePath) {
	return MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

export function createStaticServer(rootDir, options = {}) {
	const root = fs.realpathSync(path.resolve(rootDir));
	const server = http.createServer((req, res) => {
		if (req.method !== "GET" && req.method !== "HEAD") {
			res.writeHead(405, { "Allow": "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" });
			res.end(req.method === "HEAD" ? undefined : "Method Not Allowed\n");
			return;
		}

		let target;
		try {
			target = safeFilePath(root, requestPath(req.url));
		} catch {
			target = null;
		}
		if (!target || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
			res.writeHead(target ? 404 : 403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
			res.end(req.method === "HEAD" ? undefined : `${target ? "Not Found" : "Forbidden"}\n`);
			return;
		}

		const stat = fs.statSync(target);
		res.writeHead(200, {
			"Content-Type": contentType(target),
			"Content-Length": stat.size,
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
		});
		if (req.method === "HEAD") res.end();
		else fs.createReadStream(target).pipe(res);
	});
	server.rootDir = root;
	server.listenOptions = { host: options.host || DEFAULT_HOST, port: options.port ?? DEFAULT_PORT };
	return server;
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	if (options.help) {
		usage();
		return;
	}
	if (!fs.existsSync(options.root) || !fs.statSync(options.root).isDirectory()) {
		throw new Error(`配信ディレクトリがありません: ${options.root}`);
	}
	const server = createStaticServer(options.root, options);
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(server.listenOptions, () => resolve());
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : options.port;
	console.log(`yume-hyper-min webserver`);
	console.log(`配信: ${server.rootDir}`);
	console.log(`URL:   http://${DEFAULT_HOST}:${port}/`);
	console.log(`停止:  Ctrl+C`);
	const stop = () => server.close(() => process.exit(0));
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
	main().catch((error) => {
		console.error(`[webserver] ${error.message}`);
		process.exit(1);
	});
}
