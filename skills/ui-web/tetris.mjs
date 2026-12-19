// @why: [2026-09-04] Three.jsで3Dテトリスをクリーンに書き直し。重力は1系統のみ、回転は行列転置で正しく、ボードは3D配列、固定ブロックと現在ピースを別MeshGroupで管理。
// @tags: [three, tetris, game, 3d, ui, rewrite]

import * as THREE from "https://cdn.jsdelivr.net/npm/three@0.165.0/build/three.module.js";

// ====================================================================
// ゲーム定数
// ====================================================================
const COLS = 10;
const ROWS = 20;
const BLOCK_SIZE = 1;             // ワールド座標での1ブロックあたりサイズ
const GRAVITY_MS = 800;           // 自動落下の間隔(ms)
const SOFT_DROP_FACTOR = 8;       // 下キー押下時の落下速度倍率

// テトロミノ定義: 2D配列でブロック形状(colorは色ID)
// 形状は z=0 のXY平面で定義し、3Dに展開
const TETROMINOES = {
	I: { shape: [[1,1,1,1]],            color: 0x00ffff },
	O: { shape: [[1,1],[1,1]],         color: 0xffff00 },
	T: { shape: [[0,1,0],[1,1,1]],      color: 0xff00ff },
	S: { shape: [[0,1,1],[1,1,0]],      color: 0x00ff00 },
	Z: { shape: [[1,1,0],[0,1,1]],      color: 0xff0000 },
	J: { shape: [[1,0,0],[1,1,1]],      color: 0x0000ff },
	L: { shape: [[0,0,1],[1,1,1]],      color: 0xffa500 },
};
const PIECE_TYPES = Object.keys(TETROMINOES);

// ====================================================================
// Three.js シーン
// ====================================================================
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x111122);

const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 200);
camera.position.set(COLS * 0.6, ROWS * 0.5, 20);
camera.lookAt(COLS / 2, ROWS / 2, 0);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(window.devicePixelRatio);
document.body.appendChild(renderer.domElement);

// ライティング
scene.add(new THREE.AmbientLight(0xffffff, 0.55));
const dirLight = new THREE.DirectionalLight(0xffffff, 0.9);
dirLight.position.set(10, 20, 15);
scene.add(dirLight);

// グリッド床（透明に近い）
const grid = new THREE.GridHelper(Math.max(COLS, ROWS), Math.max(COLS, ROWS), 0x444466, 0x333355);
grid.position.set(COLS / 2 - 0.5, 0, 0);
scene.add(grid);

// 壁（左右と奥の境界を線で表現）
const wallMat = new THREE.LineBasicMaterial({ color: 0x666688 });
function makeWall(points) {
	const geom = new THREE.BufferGeometry().setFromPoints(points.map(p => new THREE.Vector3(...p)));
	return new THREE.Line(geom, wallMat);
}
scene.add(makeWall([
	[-0.5, 0, 0], [-0.5, ROWS, 0], [COLS - 0.5, ROWS, 0], [COLS - 0.5, 0, 0], [-0.5, 0, 0],
]));
scene.add(makeWall([
	[-0.5, 0, 0], [COLS - 0.5, 0, 0], [COLS - 0.5, ROWS, 0], [-0.5, ROWS, 0],
]));

// ====================================================================
// ブロック描画
// ====================================================================
// 色ID -> MeshStandardMaterial のマップ
const colorMaterialMap = new Map();
function getColorMaterial(colorId) {
	if (colorMaterialMap.has(colorId)) return colorMaterialMap.get(colorId);
	const mat = new THREE.MeshStandardMaterial({ color, flatShading: true });
	colorMaterialMap.set(colorId, mat);
	return mat;
}
// 上のバグ修正: color引数を使ってなかった
function getColorMaterial2(color) {
	if (colorMaterialMap.has(color)) return colorMaterialMap.get(color);
	const mat = new THREE.MeshStandardMaterial({ color, flatShading: true });
	colorMaterialMap.set(color, mat);
	return mat;
}

const blockGeometry = new THREE.BoxGeometry(BLOCK_SIZE * 0.95, BLOCK_SIZE * 0.95, BLOCK_SIZE * 0.95);

function makeBlock(color, x, y, z) {
	const block = new THREE.Mesh(blockGeometry, getColorMaterial2(color));
	block.position.set(x, y, z);
	return block;
}

// ボード上の固定ブロック用グループ
const boardGroup = new THREE.Group();
scene.add(boardGroup);

// 現在ピース用グループ
const pieceGroup = new THREE.Group();
scene.add(pieceGroup);

// ワールド座標変換: (boardX, boardY) → Three.js (x, y)
function boardToWorld(bx, by) {
	return { x: bx, y: by + 0.5 };
}

// ====================================================================
// ゲーム状態
// ====================================================================
// board[y][x] = 0 (空き) または color (固定済み)
let board = Array.from({ length: ROWS }, () => Array(COLS).fill(0));
let score = 0;
let gameOver = false;
let dropTimer = 0;
let softDropping = false;
let lastTimeMs = 0;

class Piece {
	constructor(type) {
		this.type = type;
		this.shape = TETROMINOES[type].shape;
		this.color = TETROMINOES[type].color;
		// スポーン位置: ボード上部中央寄せ
		this.x = Math.floor((COLS - this.shape[0].length) / 2);
		this.y = 0;
	}
	getCells() {
		const cells = [];
		for (let ry = 0; ry < this.shape.length; ry++) {
			for (let rx = 0; rx < this.shape[ry].length; rx++) {
				if (this.shape[ry][rx]) cells.push({ x: this.x + rx, y: this.y + ry, color: this.color });
			}
		}
		return cells;
	}
	rotate() {
		// 90度時計回り: 行列の転置 + 各行反転
		const N = this.shape.length;
		const M = this.shape[0].length;
		const rotated = Array.from({ length: M }, () => Array(N).fill(0));
		for (let y = 0; y < N; y++) {
			for (let x = 0; x < M; x++) {
				rotated[x][N - 1 - y] = this.shape[y][x];
			}
		}
		const oldShape = this.shape;
		this.shape = rotated;
		// 壁キック: 左右にずらして衝突回避を試みる
		const kicks = [0, -1, 1, -2, 2];
		for (const k of kicks) {
			this.x += k;
			if (this.isValid()) return; // 成功
			this.x -= k;
		}
		this.shape = oldShape; // 全部失敗なら元に戻す
	}
	isValid() {
		for (const c of this.getCells()) {
			if (c.x < 0 || c.x >= COLS || c.y < 0 || c.y >= ROWS) return false;
			if (board[c.y][c.x]) return false;
		}
		return true;
	}
	move(dx, dy) {
		this.x += dx;
		this.y += dy;
		if (!this.isValid()) {
			this.x -= dx;
			this.y -= dy;
			return false;
		}
		return true;
	}
	dropOne() {
		this.y += 1;
		if (!this.isValid()) {
			this.y -= 1;
			return false;
		}
		return true;
	}
}

let currentPiece = new Piece(randomPieceType());

function randomPieceType() {
	return PIECE_TYPES[Math.floor(Math.random() * PIECE_TYPES.length)];
}

// ====================================================================
// 固定・ライン消去
// ====================================================================
function freezePiece() {
	for (const c of currentPiece.getCells()) {
		board[c.y][c.x] = c.color;
		const w = boardToWorld(c.x, c.y);
		boardGroup.add(makeBlock(c.color, w.x, w.y, 0));
	}
	// ライン消去（下から走査）
	let cleared = 0;
	for (let y = ROWS - 1; y >= 0; y--) {
		if (board[y].every(cell => cell !== 0)) {
			// boardから行を削除
			board.splice(y, 1);
			board.unshift(Array(COLS).fill(0));
			// boardGroupから該当y座標のブロックを削除
			const toRemove = [];
			boardGroup.children.forEach(child => {
				if (Math.abs(child.position.y - (y + 0.5)) < 0.1) toRemove.push(child);
			});
			toRemove.forEach(child => {
				boardGroup.remove(child);
				child.geometry = null; // 共有ジオメトリは破棄しない
			});
			// 上のブロックを下に1つ動かす
			boardGroup.children.forEach(child => {
				if (child.position.y > y + 0.5) child.position.y -= 1;
			});
			cleared++;
			y++; // 同じyを再チェック
		}
	}
	// スコア
	const points = [0, 100, 300, 500, 800];
	score += points[cleared] || 0;
	updateScoreUI();
	// 次ピース
	currentPiece = new Piece(randomPieceType());
	if (!currentPiece.isValid()) {
		gameOver = true;
		showGameOver();
	}
}

// ====================================================================
// 入力
// ====================================================================
window.addEventListener("keydown", (e) => {
	if (gameOver) return;
	switch (e.key) {
		case "ArrowLeft":  currentPiece.move(-1, 0); break;
		case "ArrowRight": currentPiece.move(1, 0); break;
		case "ArrowDown":  softDropping = true; break;
		case "ArrowUp":
		case "x":
		case "X":          currentPiece.rotate(); break;
		case "z":
		case "Z":          // 反時計回り
			currentPiece.rotate();
			currentPiece.rotate();
			currentPiece.rotate();
			break;
		case " ":          // ハードドロップ
			while (currentPiece.dropOne()) score += 2;
			freezePiece();
			break;
	}
});
window.addEventListener("keyup", (e) => {
	if (e.key === "ArrowDown") softDropping = false;
});

// ====================================================================
// 描画更新
// ====================================================================
function updateScoreUI() {
	const el = document.getElementById("score");
	if (el) el.textContent = `Score: ${score}`;
}

function renderPiece() {
	// pieceGroupをクリア
	while (pieceGroup.children.length) {
		const child = pieceGroup.children[0];
		pieceGroup.remove(child);
		child.geometry = null;
	}
	for (const c of currentPiece.getCells()) {
		const w = boardToWorld(c.x, c.y);
		pieceGroup.add(makeBlock(c.color, w.x, w.y, 0));
	}
}

function showGameOver() {
	const overlay = document.createElement("div");
	overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,0.85);color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;font-family:monospace;z-index:1000;";
	overlay.innerHTML = `
		<h1 style="font-size:48px;margin:0 0 16px;">GAME OVER</h1>
		<p style="font-size:24px;">Final Score: <strong>${score}</strong></p>
		<p style="margin-top:24px;">Press R to restart</p>
	`;
	document.body.appendChild(overlay);
	window.addEventListener("keydown", function restart(e) {
		if (e.key.toLowerCase() === "r") {
			location.reload();
		}
	}, { once: true });
}

// ====================================================================
// メインループ
// ====================================================================
function gameLoop(timeMs) {
	requestAnimationFrame(gameLoop);
	if (gameOver) return;

	const delta = timeMs - lastTimeMs;
	lastTimeMs = timeMs;

	// 重力タイマー
	dropTimer += delta;
	const interval = softDropping ? GRAVITY_MS / SOFT_DROP_FACTOR : GRAVITY_MS;
	if (dropTimer >= interval) {
		dropTimer = 0;
		if (!currentPiece.dropOne()) {
			freezePiece();
		}
	}

	renderPiece();
	renderer.render(scene, camera);
}

requestAnimationFrame(gameLoop);

// ====================================================================
// UI: スコア表示
// ====================================================================
const scoreEl = document.createElement("div");
scoreEl.id = "score";
scoreEl.style.cssText = "position:fixed;top:12px;left:12px;padding:10px 18px;background:rgba(0,0,0,0.75);color:#0ff;font-family:monospace;font-size:18px;border:1px solid #0ff;border-radius:4px;z-index:50;";
scoreEl.textContent = "Score: 0";
document.body.appendChild(scoreEl);

const helpEl = document.createElement("div");
helpEl.style.cssText = "position:fixed;bottom:12px;left:12px;padding:10px 18px;background:rgba(0,0,0,0.75);color:#fff;font-family:monospace;font-size:13px;border:1px solid #666;border-radius:4px;z-index:50;line-height:1.6;";
helpEl.innerHTML = "← → : 移動<br>↑ / X : 時計回り回転<br>Z : 反時計回り<br>↓ : ソフトドロップ<br>Space : ハードドロップ";
document.body.appendChild(helpEl);

// ====================================================================
// リサイズ対応
// ====================================================================
window.addEventListener("resize", () => {
	camera.aspect = window.innerWidth / window.innerHeight;
	camera.updateProjectionMatrix();
	renderer.setSize(window.innerWidth, window.innerHeight);
});

// ====================================================================
// エントリHTML（ページ上にロードされる場合）
// ====================================================================
if (document.body) {
	document.body.style.margin = "0";
	document.body.style.overflow = "hidden";
	document.body.style.background = "#000";
}
