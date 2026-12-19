// @why: [2026-12-18] Unity Editor をMCP経由で操作するための自作ブリッジ（stdio↔TCPアダプタ）。Unity Editor は stdio 子プロセスにできないため、Editor側C#プラグイン（次段実装）が 127.0.0.1:7777 でTCP待ち受けし、このサーバーが中継する。Unity未起動でも墜落せず、分かりやすいエラーをLLMに返す。
// @tags: SPEC, mcp, unity, education
import net from "node:net";
import { startMcpServer } from "./mcp-kit.mjs";

const UNITY_HOST = "127.0.0.1";
// @why: Unity複数起動・衝突対策。Editor側プラグインと同じ UNITY_MCP_PORT 環境変数で変更できる
const UNITY_PORT = Number(process.env.UNITY_MCP_PORT) || 7777;
const TIMEOUT_MS = 20000;
// @why: [2026-12-19] capture は Editor 側で最大45秒待つ遅延応答のため、captureのみ60秒待つ。Editorはバックグラウンドでupdateが約4fpsまで落ちるため固定短タイムアウトだと応答前に切れる
const TIMEOUT_CAPTURE_MS = 60000;

// Unity Editor 側プラグインへ JSON 1行を送り、JSON 1行の応答を受け取る
function unityCall(op, args = {}) {
	const timeoutMs = op === "capture" ? TIMEOUT_CAPTURE_MS : TIMEOUT_MS;
	return new Promise((resolve) => {
		const socket = net.createConnection({ host: UNITY_HOST, port: UNITY_PORT });
		let buffer = "";
		const finish = (result) => {
			try {
				socket.destroy();
			} catch {}
			resolve(result);
		};
		socket.setTimeout(timeoutMs);
		socket.on("connect", () => socket.write(JSON.stringify({ op, ...args }) + "\n"));
		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			const idx = buffer.indexOf("\n");
			if (idx < 0) return;
			const line = buffer.slice(0, idx).trim();
			try {
				const res = JSON.parse(line);
				finish(res.ok ? String(res.data ?? "(成功)") : `(Unityエラー) ${res.error ?? res.data ?? "不明"}`);
			} catch {
				finish(`(Unityエラー) 応答がJSONでない: ${line.slice(0, 80)}`);
			}
		});
		socket.on("timeout", () => finish(`(Unityタイムアウト(${timeoutMs}ms)) Editor側の応答がありません`));
		socket.on("error", () =>
			finish("(Unity未接続) Unity Editor で mcp-bridge エディタウィンドウを開いて待ち受けてください")
		);
	});
}

startMcpServer({
	name: "yume-unity-bridge",
	version: "0.1.0",
	tools: {
		editor_ping: {
			description: "Unity Editor との接続を確認する（ブリッジ動作確認の最初の一歩）",
			schema: { type: "object", properties: {} },
			handler: () => unityCall("ping"),
		},
		scene_info: {
			description: "現在のシーン名とヒエラルキーを取得する。all:true で子階層も含める（省略時は直下のみ）",
			schema: {
				type: "object",
				properties: { all: { type: "boolean", description: "true で子階層も含めて返す" } },
			},
			handler: (args) => unityCall("scene_info", { all: Boolean(args.all) }),
		},
		create_primitive: {
			description: "シーンに基本形状を作成する。type: Cube/Sphere/Cylinder/Capsule/Plane。pos は pos:x,y,z のドメインタグ形式",
			schema: {
				type: "object",
				properties: {
					type: { type: "string", enum: ["Cube", "Sphere", "Cylinder", "Capsule", "Plane"] },
					name: { type: "string" },
					pos: { type: "string", description: "pos:x,y,z（例: pos:0,1,0）" },
				},
				required: ["type"],
			},
			handler: (args) => unityCall("create_primitive", { type: args.type, name: args.name, pos: args.pos }),
		},
		set_transform: {
			description: "指定名のオブジェクトの位置・回転・スケールを設定する（未指定の軸系は現状維持）",
			schema: {
				type: "object",
				properties: {
					name: { type: "string", description: "オブジェクト名（scene_info で確認できる）" },
					pos: { type: "string", description: "pos:x,y,z（例: pos:0,1,0）" },
					rot: { type: "string", description: "rot:x,y,z（オイラー角・度数法）" },
					scale: { type: "string", description: "scale:x,y,z" },
				},
				required: ["name"],
			},
			handler: (args) => unityCall("set_transform", args),
		},
		add_component: {
			description: "指定名のオブジェクトにコンポーネントを追加する（例: Rigidbody, BoxCollider, Light, AudioSource）",
			schema: {
				type: "object",
				properties: {
					name: { type: "string" },
					component: { type: "string", description: "コンポーネント型名（UnityEngine配下またはAssembly-CSharpのクラス名）" },
				},
				required: ["name", "component"],
			},
			handler: (args) => unityCall("add_component", args),
		},
		delete_object: {
			description: "指定名のオブジェクトを削除する（Undo可能）",
			schema: {
				type: "object",
				properties: { name: { type: "string" } },
				required: ["name"],
			},
			handler: (args) => unityCall("delete_object", args),
		},
		set_play: {
			description: "再生モードを切り替える。on: true で再生開始、false で停止",
			schema: {
				type: "object",
				properties: { on: { type: "boolean" } },
				required: ["on"],
			},
			handler: (args) => unityCall("set_play", { on: Boolean(args.on) }),
		},
		capture: {
			description: "スクリーンショットをPNG保存して絶対パスを返す。画像はハーネスが自動でLLMに添付される。mode:'game' はPlayモード中のGame View全体（uGUI込み）。省略時はCamera.main視点（Overlay UIは写らない）",
			schema: {
				type: "object",
				properties: {
					path: { type: "string" },
					mode: { type: "string", enum: ["camera", "game"], description: "camera=Camera.main視点(既定), game=Game View全体(Playモード中のみ)" },
				},
				required: [],
			},
			handler: (args) => unityCall("capture", { path: args.path ?? "", mode: args.mode ?? "camera" }),
		},
		refresh_assets: {
			description: "Assetデータベースを更新してスクリプトのコンパイル結果を反映させる。返答の指示に従い read_console でコンパイルエラーを確認せよ",
			schema: { type: "object", properties: {} },
			handler: () => unityCall("refresh_assets"),
		},
		read_console: {
			description: "Unityコンソールのログを読む。コード変更後の緑ゲートでは levels:error でコンパイルエラー(error CS…)を確認し、あれば自力で修正する。clear:true で読んだ後にログを消せる",
			schema: {
				type: "object",
				properties: {
					levels: { type: "string", description: "カンマ区切り: error/warning/log（省略時は全部）" },
					max: { type: "number", description: "最大取得件数（既定20・上限200）" },
					clear: { type: "boolean", description: "読んだ後にコンソールをクリアする" },
				},
				required: [],
			},
			handler: (args) => unityCall("read_console", { levels: args.levels, max: args.max, clear: Boolean(args.clear) }),
		},
	},
});
