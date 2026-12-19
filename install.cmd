@echo off
rem yume-hyper-min-cs セットアップ（Windows）
rem 展開したフォルダで install.cmd をダブルクリック
rem @why: [2026-12-19] v1.8.0-cs: C#版（.NET SDK 8+・Node不要）を主経路に変更。Node.js 版（agent.mjs）は任意。旧版は Node 無しで即終了しており、C#版の「Node不要」が配布物上で成立していなかった
cd /d "%~dp0"
echo === yume-hyper-min-cs セットアップ ===

rem --- 1) C#版（推奨・Node不要・.NET SDK 8+） ---
set DOTNET_OK=0
where dotnet >nul 2>nul
if errorlevel 1 goto no_dotnet
for /f "delims=" %%v in ('dotnet --version') do echo [OK] dotnet SDK: %%v
echo     C#版ハーネスをビルド中...
dotnet build agent.csproj -v q --nologo
if errorlevel 1 goto dotnet_build_fail
echo [OK] C#版ビルド完了。使い方: dotnet run -- "やりたいこと"
set DOTNET_OK=1
goto unity_bridge

:dotnet_build_fail
echo [-- C#版のビルドに失敗（.NET SDK 8+ が必要: winget install Microsoft.DotNet.SDK.8）
goto unity_bridge

:no_dotnet
echo [-- dotnet が見つからない（C#版は使えない: winget install Microsoft.DotNet.SDK.8）

:unity_bridge
if not exist mcp\unity-bridge-cs\unity-bridge-cs.csproj goto after_bridge
if not "%DOTNET_OK%"=="1" goto after_bridge
echo     Unityブリッジ（C#版）をビルド中...
dotnet build mcp\unity-bridge-cs -v q --nologo
if errorlevel 1 goto after_bridge
echo [OK] Unityブリッジ（C#版）ビルド完了（--no-build で起動するため事前ビルド推奨）
:after_bridge

rem --- 2) Node.js 版（任意・agent.mjs） ---
where node >nul 2>nul
if errorlevel 1 goto no_node
for /f "delims=" %%v in ('node -v') do echo [OK] Node.js: %%v
where npm >nul 2>nul
if errorlevel 1 goto no_npm
npm install -g .
if errorlevel 1 goto npm_fail
echo [OK] npm グローバル: yume-hyper-min-cs コマンドが使えます
goto after_node

:no_npm
echo [-- npm が無いため、agent.mjs 版は 'node agent.mjs' で使ってください
goto after_node

:npm_fail
echo [-- npm グローバルインストールに失敗。agent.mjs 版は 'node agent.mjs' で使ってください
goto after_node

:no_node
echo [-- Node.js 無し: agent.mjs 版は使えませんが、C#版（dotnet）は Node 不要で問題ありません
goto after_node

:after_node

rem --- Web UI 検証スキル（任意）: playwright-core を導入（Node がある場合のみ） ---
where node >nul 2>nul
if errorlevel 1 goto skip_uiweb
if not exist skills\ui-web\ui-graph.mjs goto skip_uiweb
echo.
echo [ui-graph] Web UI 検証スキルが見つかりました。使う場合は依存を導入します:
cd skills\ui-web
call npm install
cd /d "%~dp0"
echo [OK] ui-graph 依存を導入しました。Chrome/Edge があれば 'node skills\ui-web\ui-graph.mjs scan index.html' が使えます
:skip_uiweb

echo.
echo === 次に: OpenRouter API キーを登録（無料） ===
echo  1) https://openrouter.ai/keys でアカウント作成 → Create key
echo  2) C#版: dotnet run -- --init     （npm 導入済みなら: yume-hyper-min-cs --init）
echo.
echo === 環境チェック（講義前は必ず実行） ===
echo  3) dotnet run -- --doctor
echo     Node/APIキー/dotnet/Unity/ライセンス/Smart App Control を一括診断します
echo.
echo === 完了です ===
pause
