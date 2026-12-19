---
name: yume-hyper-min
description: 低スペックLLM向け軽量コーディングハーネス。read/write/edit/bash の4ツール・単一ファイル・依存ゼロ。openrouter/free 標準・計画ファースト段階的実装・純粋関数推論局所化・ドメインタグ規約・設定自己更新・毎回の初期読み込み対応。
---

// @why: [2026-09-02→09-04] openrouter/free などの低スペックLLMでは pi の標準ハーネス（yume-kit群・ツール定義・スキル）が文脈を食い潰す。単一ファイル・依存ゼロの軽量ハーネスとして登録。ドメインタグ規約・計画ファースト段階的増分実装規約・純粋関数原則を追加。
// @tags: SPEC

# yume-hyper-min — 低スペックLLM向けミニコーディングハーネス

## 概要

- **1ファイル**（`agent.mjs`）・**npm 不要**・node 18+ だけで動作・**このフォルダ自体が配布物**
- OpenRouter `openrouter/free`（統合エイリアス・無料）を標準に、キー1つで read/write/edit/bash のループ
- システムプロンプト約200トークン・ツール4個。低スペックLLMに「仕事」を残す
- `lite` プロファイル（max_tokens 2048・温度低下・readLines 500・bashCap 2000）＋モデルID自動判定（small/lite/nano/7b系 → lite）
- **段階的増分実装（Plan-First）& 純粋関数原則**: 一気作成による自滅を防ぐ行動原則＋ロジックの局所化（引数→戻り値）＋計画認識型スマートNudge
- **毎回の初期読み込み**: 起動ごとに「あなたは yume-hyper-min（agent.mjs v…）で動作中」の kick を必ず送る（自己認識）
- **設定の自己更新**: `~/.yume-hyper-min/config.json` を実行のたび更新（runs / lastRun / モデル別成功・失敗 → 次回モデル優先の学習）

## ドメインタグ規約（ユーザー発明・2026）

誤解しやすい値（通貨・座標・3D位置・ID・測定付き）は、単独の整数や構造のまま渡さず
**「ドメイン名:値」の文字列**で扱う。例: `usd:100` / `jpy:1500` / `x:10,y:20,z:30` / `n:3` / `id:abc123`。

- 意味の取り違えを防ぎ、LLM の再推論（推論コスト）を下げる
- `config.json` の `domainTags` にドメイン一覧を書くと必須扱いになる（使用ドメインとして指示）
- システムプロンプトに常時載る規約（シスプロはそれでも約300トークン台に維持）

## 使い方

```bash
node agent.mjs "こんにちはと書いた hello.txt を作って"   # 基本（openrouter/free）
node agent.mjs --yes "全自動で"                          # bash確認をスキップ
node agent.mjs --resume "続きをよろしく"               # 前回セッション継続
node agent.mjs --lite "低スペック向け"                # 強制 lite プロファイル
node agent.mjs --model cohere/north-mini-code:free "コードレビュー"
node agent.mjs --init                              # OpenRouter キー登録（初回）
node agent.mjs --help / --version
```

## 設定（自己更新される）

`~/.yume-hyper-min/config.json`:

```json
{
  "apiKey": "sk-or-...",
  "model": "openrouter/free",
  "fallbacks": ["z-ai/glm-5.2:free", "minimax/minimax-m3:free", "google/gemma-4-31b-it:free"],
  "instructions": "あなたは日本語で答えよ。",
  "domainTags": ["usd", "jpy", "pos"],
  "who": "Taro",
  "stats": { "runs": 0, "byModel": {} }
}
```

| キー | 役割 |
|---|---|
| `model` / `fallbacks` | 既定モデル／フェイルオーバー候補（成功回数順に並び替え） |
| `instructions` | 毎回の追加指示（kick に載る） |
| `domainTags` | ドメインタグ規約で必須扱いにするドメイン一覧 |
| `who` | 変更者タグ。`// @who: <名前>` を生成ファイルに指示 |
| `stats` / `lastRun` / `lastOkModel` | 自己更新（実行履歴・モデル学習） |

## オプション

| フラグ | 意味 |
|---|---|
| `--resume` | 最新セッションを継続 |
| `--yes / -y` | bashの実行確認をスキップ |
| `--lite` | 強制 lite プロファイル（未指定ならモデルID自動判定） |
| `--paid` | 有料モデル用（`:free` を付けない） |
| `--no-fallback` | フェイルオーバー無効 |
| `--model <id>` | モデル指定（既定 openrouter/free） |
| `--max-steps N` | ステップ上限（既定40） |
| `--init` | APIキーを ~/.yume-hyper-min/config.json に登録 |
| `--help` / `--version` | ヘルプ / バージョン |

> 注: 一部の旧ドキュメントに `--no-lite` や `profile: "lite"` があったが現行には無い（--lite/--model で判定）。