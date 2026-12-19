#!/bin/bash
# yume-hyper-min-cs セットアップ（macOS / Linux）
# 使い方: 展開したフォルダで `bash install.sh` を実行
# @why: [2026-12-19] v1.8.0-cs: C#版（.NET SDK 8+・Node不要）を主経路に変更。Node.js 版（agent.mjs）は任意

set -e
cd "$(dirname "$0")"

echo "=== yume-hyper-min-cs セットアップ ==="

DOTNET_OK=0

# 1. C#版（推奨・Node不要・.NET SDK 8+）
if command -v dotnet >/dev/null 2>&1; then
  echo "[✓] dotnet SDK: $(dotnet --version)"
  echo "    C#版ハーネスをビルド中..."
  if dotnet build agent.csproj -v q --nologo >/dev/null 2>&1; then
    echo "[✓] C#版ビルド完了。使い方: dotnet run -- \"やりたいこと\""
    DOTNET_OK=1
  else
    echo "[--] C#版のビルドに失敗（.NET SDK 8+ が必要: https://dotnet.microsoft.com/download）"
  fi
else
  echo "[--] dotnet が見つからない（C#版は使えない: https://dotnet.microsoft.com/download）"
fi

# 1b. Unityブリッジ（C#版）も事前ビルド（--no-build 起動のため）
if [ "$DOTNET_OK" = "1" ] && [ -f mcp/unity-bridge-cs/unity-bridge-cs.csproj ]; then
  echo "    Unityブリッジ（C#版）をビルド中..."
  if dotnet build mcp/unity-bridge-cs -v q --nologo >/dev/null 2>&1; then
    echo "[✓] Unityブリッジ（C#版）ビルド完了"
  else
    echo "[--] Unityブリッジのビルドに失敗（講義前に dotnet build mcp/unity-bridge-cs を実行せよ）"
  fi
fi

# 2. Node.js 版（任意・agent.mjs）
NODE_OK=0
if command -v node >/dev/null 2>&1; then
  NODE_OK=1
  echo "[✓] Node.js: $(node -v)"
  if command -v npm >/dev/null 2>&1; then
    if npm install -g . >/dev/null 2>&1; then
      echo "[✓] npm グローバル: yume-hyper-min-cs コマンドが使えます"
    else
      echo "[--] npm グローバルに失敗。agent.mjs 版は 'node agent.mjs' で使ってください"
    fi
  else
    echo "[--] npm が見つからないため、agent.mjs 版は 'node agent.mjs' で使ってください"
  fi
else
  echo "[--] Node.js 無し: agent.mjs 版は使えませんが、C#版（dotnet）は Node 不要で問題ありません"
fi

# 3. Web UI 検証スキル（任意・playwright-core）: Node がある場合のみ
if [ "$NODE_OK" = "1" ] && [ -f skills/ui-web/ui-graph.mjs ]; then
  echo ""
  echo "[ui-graph] Web UI 検証スキルが見つかりました。使う場合は依存を導入します:"
  (cd skills/ui-web && npm install >/dev/null 2>&1 && echo "[✓] ui-graph 依存を導入しました。Chrome/Edge があれば 'node skills/ui-web/ui-graph.mjs scan index.html' が使えます") || true
fi

# 4. API キー未設定なら案内
KEY=$(node -e "try{const c=require(require('os').homedir()+'/.yume-hyper-min/config.json');process.stdout.write(c.apiKey||'')}catch(e){}" 2>/dev/null || true)
if [ -z "$KEY" ]; then
  echo ""
  echo "=== 仕上げ: OpenRouter API キーを登録してください（無料） ==="
  echo " 1) https://openrouter.ai/keys でアカウント作成 → Create key"
  echo " 2) C#版: dotnet run -- --init（npm 導入済みなら: yume-hyper-min-cs --init）"
  echo ""
fi

echo ""
echo "=== 環境チェック（講義前は必ず実行） ==="
echo "  dotnet run -- --doctor"
echo "  Node/APIキー/dotnet/Unity/ライセンス/Smart App Control を一括診断します"
echo ""
echo "=== ローカルWebサーバー（HTML確認用・Node がある場合） ==="
echo "  node webserver.mjs → http://127.0.0.1:4173/ をChrome/Edgeで開く（終了は Ctrl+C）"
echo ""
echo "=== 完了です ==="
