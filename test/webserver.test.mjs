#!/usr/bin/env node
// @why: [2026-09-04] 同梱webserverがWindows授業環境でもfile://の代替として確実に動き、外部公開やパス脱出を起こさないことをAPIキーなしで検証する。
// @tags: SPEC, e2e, web, security

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createStaticServer } from "../webserver.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "yhm-webserver-"));
fs.mkdirSync(path.join(root, "nested"));
fs.writeFileSync(path.join(root, "index.html"), "<h1>ok</h1>\n");
fs.writeFileSync(path.join(root, "nested", "data.json"), '{"ok":true}\n');

function rawRequest(basePort, requestPath, method = "GET") {
	return new Promise((resolve, reject) => {
		const request = http.request({ host: "127.0.0.1", port: basePort, path: requestPath, method }, (response) => {
			let body = "";
			response.setEncoding("utf8");
			response.on("data", (chunk) => { body += chunk; });
			response.on("end", () => resolve({ response, body }));
		});
		request.on("error", reject);
		request.end();
	});
}

const server = createStaticServer(root, { port: 0 });
try {
	server.listen({ host: "127.0.0.1", port: 0 });
	await once(server, "listening");
	const address = server.address();
	const base = `http://127.0.0.1:${address.port}`;

	const index = await fetch(`${base}/`);
	assert.equal(index.status, 200);
	assert.match(await index.text(), /<h1>ok<\/h1>/);
	assert.match(index.headers.get("content-type"), /^text\/html/);

	const nested = await fetch(`${base}/nested/data.json`);
	assert.equal(nested.status, 200);
	assert.match(nested.headers.get("content-type"), /^application\/json/);

	const head = await fetch(`${base}/`, { method: "HEAD" });
	assert.equal(head.status, 200);
	assert.equal(await head.text(), "");

	const missing = await fetch(`${base}/missing.txt`);
	assert.equal(missing.status, 404);
	const escape = await rawRequest(address.port, "/%2e%2e/%2e%2e/etc/passwd");
	assert.equal(escape.response.statusCode, 403);
	const method = await rawRequest(address.port, "/", "POST");
	assert.equal(method.response.statusCode, 405);

	console.log("webserver test: PASS (GET, HEAD, MIME, 404, traversal guard)");
} finally {
	server.close();
	fs.rmSync(root, { recursive: true, force: true });
}
