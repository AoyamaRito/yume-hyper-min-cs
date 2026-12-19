// @why: [2026-09-04] 開発環境(pi + yume-kit群)が重く、OpenRouter の :free モデルではシステムプロンプトとツール定義だけで文脈を食い潰す。read/write/edit/bash の4ツール+短い規約に絞り、依存ゼロの薄いハーネスを目指す。低スペックLLMの一気実装による自滅を防ぐ計画ファースト・段階的増分実装規約、純粋関数（推論局所化）原則、計画認識型スマートNudgeを導入。ポート衝突自動回避付き内蔵Webサーバーとブラウザconsole.error自動収集フックも統合。
// @why: [C#ネイティブ版] Node.js に一切依存しない .NET 8 単一ファイル実装。npm/Nodeランタイム不要で dotnet SDK だけで動く。
// @tags: SPEC, harness, zero-dependency, ai-agent, yume-kit, webserver, plan-first, pure-functions, e2e-snowball, csharp, dotnet-native
/**
 * yume-hyper-min-cs — 単一ファイル・依存ゼロのミニコーディングハーネス（C#ネイティブ版）
 *
 * 実行（dotnet SDK のみ必要・Node不要）:
 *   dotnet run -- "簡単なTODOアプリを1ファイルで作って"
 *   dotnet run -- --lite "低スペックLLM向け（max_tokens縮小/ツール説明短縮）"
 *   dotnet run -- --resume "続きをやって"
 *   dotnet run -- --model cohere/north-mini-code "レビューして"
 *   dotnet run -- --yes "全自動で動かして"
 *   dotnet run -- --json "pi等の親プロセス連携用"
 *   dotnet run -- --test-only "テスト作成専用ワーカー"
 *   dotnet run -- --serve "Webサーバー単体起動（プレビュー＆エラー収集）"
 *
 * 環境変数: OPENROUTER_API_KEY（必須）
 */
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace YumeHyperMin;

internal static class Program
{
    // ------------------------------------------------------------------ 定数
    static readonly string HOME = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    static readonly string CWD = Directory.GetCurrentDirectory();
    // @why: CWD外やsymlink経由で作業領域から脱出できないよう、ツールの全ファイル操作を実体パス基準で検査する
    // @tags: SPEC, security, sandbox
    static readonly string WORKSPACE_ROOT = Realpath(CWD);
    static readonly string DATA_DIR = Path.Combine(HOME, ".yume-hyper-min");
    const string DEFAULT_MODEL = "openrouter/free"; // 統括エイリアス: OpenRouter 側で無料モデルを自動選択
    // ルーティングエイリアス（:free サフィックス自動付与の対象外）
    static readonly string[] ALIAS_MODELS =
    {
        "openrouter/free",
        "openrouter/auto",
        "openrouter/auto-beta",
        "openrouter/pareto-code",
        "openrouter/fusion",
        "openrouter/bodybuilder",
    };
    static readonly string[] FALLBACKS =
    {
        "z-ai/glm-5.2:free",
        "minimax/minimax-m3:free",
        "cohere/north-mini-code:free",
        "google/gemma-4-31b-it:free",
        "poolside/laguna-s-2.1:free",
    };
    // 実行時に config.fallbacks で上書き可能（配布先でも効く）
    static string[] ACTIVE_FALLBACKS = FALLBACKS;
    const int MAX_STEPS = 40;
    const string VERSION = "1.8.0-cs";

    // 通常 / 低スペック（lite）プロファイル
    sealed record Profile(int MaxTokens, int MaxCtx, int ReadLines, int BashCap, double Temp);
    static readonly Profile NormalP = new(4096, 180_000, 2000, 8000, 0.2);
    static readonly Profile LiteP = new(2048, 100_000, 500, 2000, 0.1);
    static Profile P = NormalP; // main で設定

    static readonly List<McpClient> McpClients = new();
    static readonly List<JsonObject> McpTools = new();
    static readonly Dictionary<string, (McpClient Client, string OrigName)> McpToolMap = new();

    static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(120) };

    static int Main(string[] args)
    {
        try { Console.OutputEncoding = Encoding.UTF8; } catch { }
        try { return MainAsync(args).GetAwaiter().GetResult(); }
        catch (Exception e)
        {
            Console.Error.WriteLine($"\n[fatal] {e}");
            return 1;
        }
    }

    // ------------------------------------------------------------------ MCP クライアント（依存ゼロ・stdio トランスポート）
    // @why: 講座（Unity/MCP活用）で外部ツールをLLMに開放するため。MCPのstdioはJSON-RPCの行区切りなので、標準機能だけで実装できる
    // @tags: SPEC, mcp, zero-dependency
    sealed class McpClient
    {
        readonly string _command;
        readonly string _alias;
        Process _proc;
        long _nextId = 1;
        readonly Dictionary<long, TaskCompletionSource<JsonNode>> _pending = new();
        readonly object _lock = new();

        public McpClient(string command, string alias) { _command = command; _alias = alias; }

        void HandleMessage(string line)
        {
            JsonNode msg;
            try { msg = JsonNode.Parse(line); } catch { return; }
            if (msg is not JsonObject) return;
            var idNode = msg["id"];
            var hasId = idNode != null && !IsJsonNull(idNode);
            long id = 0;
            if (hasId) { try { id = idNode.GetValue<long>(); } catch { hasId = false; } }
            TaskCompletionSource<JsonNode> tcs = null;
            if (hasId)
            {
                lock (_lock)
                {
                    if (_pending.TryGetValue(id, out var t)) { _pending.Remove(id); tcs = t; }
                }
            }
            if (tcs != null)
            {
                if (msg["error"] != null)
                    tcs.TrySetException(new Exception(msg["error"]?["message"]?.ToString() ?? "MCPエラー"));
                else
                    tcs.TrySetResult(msg["result"]);
                return;
            }
            if (msg["method"] != null && hasId)
            {
                Send(new JsonObject
                {
                    ["jsonrpc"] = "2.0",
                    ["id"] = id,
                    ["error"] = new JsonObject { ["code"] = -32601, ["message"] = "Method not found" },
                });
            }
        }

        void Send(JsonObject obj)
        {
            try { _proc?.StandardInput?.Write(obj.ToJsonString() + "\n"); } catch { }
        }

        public Task<JsonNode> Request(string method, JsonNode parameters, int timeoutMs = 30000)
        {
            var id = _nextId++;
            var tcs = new TaskCompletionSource<JsonNode>(TaskCreationOptions.RunContinuationsAsynchronously);
            lock (_lock) _pending[id] = tcs;
            Send(new JsonObject { ["jsonrpc"] = "2.0", ["id"] = id, ["method"] = method, ["params"] = parameters });
            var timer = Task.Delay(timeoutMs);
            return Task.WhenAny(tcs.Task, timer).ContinueWith(t =>
            {
                if (t.Result == timer)
                {
                    lock (_lock) _pending.Remove(id);
                    throw new Exception($"{method} がタイムアウト({timeoutMs}ms)");
                }
                return tcs.Task.GetAwaiter().GetResult();
            });
        }

        public async Task<JsonArray> Start()
        {
            var isWin = OperatingSystem.IsWindows();
            var psi = new ProcessStartInfo
            {
                FileName = isWin ? "cmd.exe" : "/bin/sh",
                Arguments = isWin ? $"/d /s /c \"{_command}\"" : "-c \"" + _command.Replace("\"", "\\\"") + "\"",
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };
            EnsureDotnetOnPath(psi);
            _proc = Process.Start(psi);
            _ = Task.Run(async () =>
            {
                string line;
                while ((line = await _proc.StandardOutput.ReadLineAsync()) != null)
                {
                    line = line.Trim();
                    if (line.Length > 0) HandleMessage(line);
                }
            });
            _ = Task.Run(async () => // サーバー側ログは静かに破棄
            {
                try { while (await _proc.StandardError.ReadLineAsync() != null) { } } catch { }
            });
            _ = Task.Run(async () =>
            {
                await _proc.WaitForExitAsync();
                TaskCompletionSource<JsonNode>[] ps;
                lock (_lock) { ps = _pending.Values.ToArray(); _pending.Clear(); }
                foreach (var t in ps) t.TrySetException(new Exception("MCPサーバーが終了した"));
            });
            await Request("initialize", new JsonObject
            {
                ["protocolVersion"] = "2024-11-05",
                ["capabilities"] = new JsonObject(),
                ["clientInfo"] = new JsonObject { ["name"] = "yume-hyper-min", ["version"] = VERSION },
            }, 15000);
            Send(new JsonObject { ["jsonrpc"] = "2.0", ["method"] = "notifications/initialized" });
            var list = await Request("tools/list", new JsonObject(), 15000);
            return list?["tools"] as JsonArray ?? new JsonArray();
        }

        public async Task<string> CallTool(string name, JsonNode args)
        {
            var r = await Request("tools/call", new JsonObject { ["name"] = name, ["arguments"] = args ?? new JsonObject() }, 120000);
            var parts = r?["content"] as JsonArray ?? new JsonArray();
            var text = string.Join("\n", parts.Where(p => p != null).Select(p =>
                p["type"]?.ToString() == "text" ? (p["text"]?.ToString() ?? "") : p.ToJsonString()));
            var isError = false;
            try { isError = r?["isError"]?.GetValue<bool>() ?? false; } catch { }
            return (isError ? "(MCPツールエラー) " : "") + (text.Length > 0 ? text : "(結果なし)");
        }

        public void Kill() { try { _proc?.Kill(true); } catch { } }
    }

    // ------------------------------------------------------------------ 内蔵 Web サーバー（TcpListener 素書き・衝突回避 & console.error 収集）
    // @why: HttpListener は Windows で URL ACL（管理者権限）が必要になるケースがあるため、生 TCP で最小限の HTTP/1.1 を実装する
    // @tags: SPEC, webserver, zero-dependency
    static string SafeLocalFilePath(string rootDir, string requestPath)
    {
        string decoded;
        try
        {
            var raw = (requestPath ?? "/").Split('?')[0];
            decoded = Uri.UnescapeDataString(raw.Length == 0 ? "/" : raw);
        }
        catch { return null; }
        if (decoded.Contains('\0')) return null;
        var root = Realpath(rootDir);
        var lexical = Path.GetFullPath(Path.Combine(root, decoded.Replace('/', Path.DirectorySeparatorChar).TrimStart(Path.DirectorySeparatorChar)));
        if (EscapesRoot(root, lexical)) return null;
        var existing = lexical;
        while (!Directory.Exists(existing) && !File.Exists(existing))
        {
            var parent = Path.GetDirectoryName(existing);
            if (parent == null || parent == existing) return null;
            existing = parent;
        }
        string realExisting;
        try { realExisting = Realpath(existing); } catch { return null; }
        if (EscapesRoot(root, realExisting)) return null;
        if (File.Exists(lexical) || Directory.Exists(lexical))
        {
            string realTarget;
            try { realTarget = Realpath(lexical); } catch { return null; }
            if (EscapesRoot(root, realTarget)) return null;
        }
        return lexical;
    }

    static bool EscapesRoot(string root, string candidate)
    {
        var rel = Path.GetRelativePath(root, candidate);
        return rel == ".." || rel.StartsWith("..\\" + Path.DirectorySeparatorChar, StringComparison.Ordinal)
            || rel.StartsWith("../" + Path.DirectorySeparatorChar, StringComparison.Ordinal)
            || Path.IsPathRooted(rel);
    }

    static readonly Dictionary<string, string> MimeTypes = new()
    {
        [".html"] = "text/html; charset=utf-8",
        [".htm"] = "text/html; charset=utf-8",
        [".css"] = "text/css; charset=utf-8",
        [".js"] = "application/javascript; charset=utf-8",
        [".mjs"] = "application/javascript; charset=utf-8",
        [".json"] = "application/json; charset=utf-8",
        [".png"] = "image/png",
        [".jpg"] = "image/jpeg",
        [".jpeg"] = "image/jpeg",
        [".gif"] = "image/gif",
        [".svg"] = "image/svg+xml",
        [".ico"] = "image/x-icon",
        [".txt"] = "text/plain; charset=utf-8",
        [".md"] = "text/markdown; charset=utf-8",
        [".wasm"] = "application/wasm",
        [".pdf"] = "application/pdf",
    };

    // ブラウザ側の console.error / window.onerror を自動傍受してサーバーに送る極小フック
    const string BrowserHookScript = "<script id=\"__yhm_err_hook__\">\n(function(){\n  function report(type, msg, source, line, col, stack) {\n    try {\n      var payload = JSON.stringify({\n        type: type,\n        message: String(msg || ''),\n        source: source || '',\n        line: line || 0,\n        col: col || 0,\n        stack: stack || '',\n        ts: new Date().toISOString()\n      });\n      if (navigator.sendBeacon) {\n        navigator.sendBeacon('/__yhm_log__', payload);\n      } else {\n        fetch('/__yhm_log__', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload }).catch(function(){});\n      }\n    } catch(e){}\n  }\n  window.onerror = function(msg, url, line, col, error) {\n    report('error', msg, url, line, col, error && error.stack);\n  };\n  window.addEventListener('unhandledrejection', function(e) {\n    var r = e.reason;\n    report('unhandledrejection', r && r.message || String(r), '', 0, 0, r && r.stack);\n  });\n  var origErr = console.error;\n  console.error = function() {\n    origErr.apply(console, arguments);\n    var text = Array.prototype.slice.call(arguments).map(function(a){\n      return (typeof a === 'object') ? JSON.stringify(a) : String(a);\n    }).join(' ');\n    report('console.error', text, '', 0, 0, '');\n  };\n})();\n</script>";

    sealed class WebServer
    {
        TcpListener _listener;
        string _root;
        AgentState _state;
        public string Url;

        public static WebServer Start(string rootDir, int basePort, AgentState state)
        {
            var root = Realpath(rootDir);
            for (var port = basePort; port < basePort + 500; port++)
            {
                var ws = new WebServer { _root = root, _state = state };
                try
                {
                    ws._listener = new TcpListener(IPAddress.Parse("127.0.0.1"), port);
                    ws._listener.Start();
                }
                catch (SocketException) { continue; } // ポート衝突: 次のポートへ
                ws.Url = $"http://localhost:{port}";
                _ = Task.Run(ws.AcceptLoop);
                return ws;
            }
            return null;
        }

        async Task AcceptLoop()
        {
            while (true)
            {
                TcpClient client;
                try { client = await _listener.AcceptTcpClientAsync(); }
                catch { break; }
                _ = Task.Run(() => HandleClient(client));
            }
        }

        async Task HandleClient(TcpClient client)
        {
            try
            {
                using (client)
                {
                    var stream = client.GetStream();
                    var (method, path, body, ok) = await ReadRequest(stream);
                    if (!ok) return;
                    var pathname = (path ?? "/").Split('?')[0];
                    if (pathname.Length == 0) pathname = "/";

                    if (method != "GET" && method != "HEAD" && !(method == "POST" && pathname == "/__yhm_log__"))
                    {
                        await WriteResponse(stream, 405, "Method Not Allowed", "text/plain; charset=utf-8",
                            method == "HEAD" ? null : Encoding.UTF8.GetBytes("Method Not Allowed"), allow: "GET, HEAD, POST");
                        return;
                    }

                    // ブラウザエラー受信エンドポイント
                    if (method == "POST" && pathname == "/__yhm_log__")
                    {
                        try
                        {
                            // @why: 送信元ブラウザの無制限送信とメモリ増殖を防ぐため、ボディ上限とエラー保持上限を設ける
                            // @tags: SPEC, robustness
                            if (body.Length > 65536) throw new Exception("payload too large");
                            var text = body.Length == 0 ? "{}" : Encoding.UTF8.GetString(body);
                            var errData = JsonNode.Parse(text) ?? new JsonObject();
                            lock (_state.ErrorsLock)
                            {
                                if (_state.BrowserErrors.Count >= 500)
                                    _state.BrowserErrors.RemoveRange(0, _state.BrowserErrors.Count - 500);
                                _state.BrowserErrors.Add(errData);
                            }
                            if (!_state.IsQuiet)
                            {
                                var src = errData["source"]?.ToString();
                                var loc = string.IsNullOrEmpty(src) ? "" : $" ({Path.GetFileName(src)}:{errData["line"]})";
                                Console.Error.WriteLine($"\n  [browser-{errData["type"]}] {errData["message"]}{loc}");
                            }
                        }
                        catch { }
                        await WriteResponse(stream, 204, "No Content", null, null);
                        return;
                    }

                    // エラー一覧取得 JSON エンドポイント
                    if (method == "GET" && pathname == "/__yhm_errors__")
                    {
                        JsonNode arr;
                        lock (_state.ErrorsLock)
                            arr = new JsonArray(_state.BrowserErrors.Select(e => e.DeepClone()).ToArray());
                        await WriteResponse(stream, 200, "OK", "application/json; charset=utf-8",
                            Encoding.UTF8.GetBytes(arr.ToJsonString(new JsonSerializerOptions { WriteIndented = true })));
                        return;
                    }

                    // 静的ファイル配信
                    var filePath = pathname.EndsWith("/") ? pathname + "index.html" : pathname;
                    var safePath = SafeLocalFilePath(_root, filePath);
                    if (safePath == null)
                    {
                        await WriteResponse(stream, 403, "Forbidden", "text/plain; charset=utf-8",
                            method == "HEAD" ? null : Encoding.UTF8.GetBytes("Forbidden"));
                        return;
                    }

                    if (File.Exists(safePath))
                    {
                        var ext = Path.GetExtension(safePath).ToLowerInvariant();
                        var mime = MimeTypes.GetValueOrDefault(ext, "application/octet-stream");
                        if (ext == ".html" || ext == ".htm")
                        {
                            // HTML の場合は動的にエラー収集フックを注入
                            var html = File.ReadAllText(safePath);
                            if (!html.Contains("__yhm_err_hook__"))
                            {
                                var idx = html.IndexOf("</body>", StringComparison.OrdinalIgnoreCase);
                                html = idx >= 0
                                    ? html.Substring(0, idx) + BrowserHookScript + "\n" + html.Substring(idx)
                                    : html + "\n" + BrowserHookScript;
                            }
                            await WriteResponse(stream, 200, "OK", mime, Encoding.UTF8.GetBytes(html), cache: "no-cache");
                        }
                        else
                        {
                            await WriteResponse(stream, 200, "OK", mime, File.ReadAllBytes(safePath), cache: "no-cache");
                        }
                    }
                    else
                    {
                        await WriteResponse(stream, 404, "Not Found", "text/plain; charset=utf-8",
                            method == "HEAD" ? null : Encoding.UTF8.GetBytes($"404 Not Found: {pathname}"));
                    }
                }
            }
            catch
            {
                // 接続切断等は無視
            }
        }

        static async Task<(string Method, string Path, byte[] Body, bool Ok)> ReadRequest(NetworkStream stream)
        {
            var head = new MemoryStream();
            var buf = new byte[8192];
            int headerEnd = -1;
            while (head.Length < 65536)
            {
                var n = await stream.ReadAsync(buf.AsMemory(0, buf.Length));
                if (n <= 0) break;
                head.Write(buf, 0, n);
                var bytes = head.ToArray();
                var idx = FindSeq(bytes, "\r\n\r\n");
                if (idx >= 0) { headerEnd = idx; break; }
            }
            if (headerEnd < 0) return (null, null, null, false);
            var all = head.ToArray();
            var headerText = Encoding.Latin1.GetString(all, 0, headerEnd);
            var lines = headerText.Split("\r\n");
            var reqLine = lines[0].Split(' ');
            if (reqLine.Length < 2) return (null, null, null, false);
            var method = reqLine[0].ToUpperInvariant();
            var path = reqLine[1];

            var contentLength = 0;
            foreach (var l in lines.Skip(1))
            {
                var ci = l.IndexOf(':');
                if (ci <= 0) continue;
                var name = l.Substring(0, ci).Trim();
                if (name.Equals("Content-Length", StringComparison.OrdinalIgnoreCase))
                    int.TryParse(l.Substring(ci + 1).Trim(), out contentLength);
            }
            var bodyStart = headerEnd + 4;
            var body = new byte[contentLength];
            var have = all.Length - bodyStart;
            if (have > 0) Array.Copy(all, bodyStart, body, 0, Math.Min(have, contentLength));
            var offset = Math.Min(have, contentLength);
            while (offset < contentLength)
            {
                var n = await stream.ReadAsync(body.AsMemory(offset, contentLength - offset));
                if (n <= 0) break;
                offset += n;
            }
            return (method, path, body, true);
        }

        static int FindSeq(byte[] bytes, string seq)
        {
            var pat = Encoding.Latin1.GetBytes(seq);
            for (var i = 0; i <= bytes.Length - pat.Length; i++)
            {
                var m = true;
                for (var j = 0; j < pat.Length; j++)
                {
                    if (bytes[i + j] != pat[j]) { m = false; break; }
                }
                if (m) return i;
            }
            return -1;
        }

        static async Task WriteResponse(NetworkStream stream, int code, string reason, string contentType, byte[] body, string allow = null, string cache = null)
        {
            var sb = new StringBuilder();
            sb.Append($"HTTP/1.1 {code} {reason}\r\n");
            if (contentType != null) sb.Append($"Content-Type: {contentType}\r\n");
            if (cache != null) sb.Append($"Cache-Control: {cache}\r\n");
            if (allow != null) sb.Append($"Allow: {allow}\r\n");
            sb.Append($"Content-Length: {(body?.Length ?? 0)}\r\n");
            sb.Append("Connection: close\r\n\r\n");
            var headBytes = Encoding.Latin1.GetBytes(sb.ToString());
            await stream.WriteAsync(headBytes);
            if (body != null && body.Length > 0) await stream.WriteAsync(body);
            await stream.FlushAsync();
        }
    }

    // ------------------------------------------------------------------ CLI
    sealed class Options
    {
        public string Model;
        public bool Resume, Yes, Paid, Fallback = true, Lite, Init, Json, TestOnly, Serve, Doctor, Version, Help;
        public List<string> Mcp = new();
        public int Port = 3000;
        public int MaxSteps = MAX_STEPS;
        public string Prompt;
    }

    static Options ParseArgs(string[] argv)
    {
        var o = new Options();
        for (var i = 0; i < argv.Length; i++)
        {
            var a = argv[i];
            if (a == "--resume") o.Resume = true;
            else if (a == "--yes" || a == "-y") o.Yes = true;
            else if (a == "--paid" || a == "--no-free") o.Paid = true;
            else if (a == "--no-fallback") o.Fallback = false;
            else if (a == "--lite") o.Lite = true;
            else if (a == "--json") o.Json = true;
            else if (a == "--test-only") o.TestOnly = true;
            else if (a == "--serve") o.Serve = true;
            else if (a == "--doctor") o.Doctor = true;
            else if (a == "--mcp")
            {
                i++;
                if (i >= argv.Length) Die("--mcp <command> が不正");
                o.Mcp.Add(argv[i]);
            }
            else if (a == "--port")
            {
                i++;
                o.Port = i < argv.Length && int.TryParse(argv[i], out var pv) && pv != 0 ? pv : 3000;
            }
            else if (a == "--model")
            {
                i++;
                if (i >= argv.Length) Die("--model <id> が不正");
                o.Model = argv[i];
            }
            else if (a == "--max-steps")
            {
                i++;
                o.MaxSteps = i < argv.Length && int.TryParse(argv[i], out var mv) && mv != 0 ? mv : MAX_STEPS;
            }
            else if (a == "--init") o.Init = true;
            else if (a == "--version" || a == "-v") o.Version = true;
            else if (a == "--help" || a == "-h") o.Help = true;
            else o.Prompt = a;
        }
        return o;
    }

    static void Die(string msg)
    {
        Console.Error.WriteLine(msg);
        Environment.Exit(1);
    }

    static JsonObject LoadConfig()
    {
        try
        {
            var text = File.ReadAllText(Path.Combine(DATA_DIR, "config.json"));
            if (JsonNode.Parse(string.IsNullOrWhiteSpace(text) ? "{}" : text) is JsonObject o) return o;
            return new JsonObject();
        }
        catch { return new JsonObject(); }
    }

    static void SaveConfig(JsonObject cfg)
    {
        try
        {
            Directory.CreateDirectory(DATA_DIR);
            var configPath = Path.Combine(DATA_DIR, "config.json");
            File.WriteAllText(configPath, cfg.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + "\n");
            // @why: APIキーを含む設定ファイルを同一マシン上の他ユーザーから読まれにくくする
            // @tags: SPEC, security
            if (!OperatingSystem.IsWindows())
            {
                try { File.SetUnixFileMode(configPath, UnixFileMode.UserRead | UnixFileMode.UserWrite); } catch { }
            }
        }
        catch { }
    }

    static bool IsJsonNull(JsonNode n)
    {
        try { return n != null && n.GetValueKind() == JsonValueKind.Null; }
        catch { return false; }
    }

    static bool InsideWorkspace(string candidate)
    {
        var relative = Path.GetRelativePath(WORKSPACE_ROOT, candidate);
        return relative == "" || (relative != ".." && !EscapesLike(relative) && !Path.IsPathRooted(relative));
    }

    static bool EscapesLike(string rel) =>
        rel.StartsWith("..\\" + "") || rel.StartsWith("../") || rel.StartsWith("..\\") || rel == "..";

    static string WorkspacePath(string targetPath)
    {
        if (targetPath == null || targetPath.Trim().Length == 0 || targetPath.Contains('\0')) return null;
        var lexical = Path.GetFullPath(Path.Combine(WORKSPACE_ROOT, targetPath));
        if (!InsideWorkspace(lexical)) return null;

        // 既存の祖先を実体化して、CWD内を指すsymlinkも拒否する。
        var existing = lexical;
        while (!Directory.Exists(existing) && !File.Exists(existing))
        {
            var parent = Path.GetDirectoryName(existing);
            if (parent == null || parent == existing) return null;
            existing = parent;
        }
        string realExisting;
        try { realExisting = Realpath(existing); } catch { return null; }
        if (!InsideWorkspace(realExisting)) return null;
        if (File.Exists(lexical) || Directory.Exists(lexical))
        {
            string realTarget;
            try { realTarget = Realpath(lexical); } catch { return null; }
            if (!SamePath(realTarget, lexical) || !InsideWorkspace(realTarget)) return null;
        }
        return lexical;
    }

    static bool SamePath(string a, string b) =>
        string.Equals(a, b, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);

    // 存在しないパスでは祖先を辿って実体パスを解決する（fs.realpathSync 相当）
    static string Realpath(string p)
    {
        var cur = Path.GetFullPath(p);
        var tail = new List<string>();
        while (!Directory.Exists(cur) && !File.Exists(cur))
        {
            var parent = Path.GetDirectoryName(cur);
            if (parent == null || parent == cur) return cur;
            tail.Add(Path.GetFileName(cur));
            cur = Path.GetFullPath(parent);
        }
        var real = cur;
        try
        {
            string target = null;
            if (File.Exists(cur)) target = new FileInfo(cur).ResolveLinkTarget(true)?.FullName;
            else if (Directory.Exists(cur)) target = new DirectoryInfo(cur).ResolveLinkTarget(true)?.FullName;
            if (target != null) real = target;
        }
        catch { }
        tail.Reverse();
        foreach (var t in tail) real = Path.Combine(real, t);
        return Path.GetFullPath(real);
    }

    static bool IsAllowedTestCommand(string command)
    {
        var value = (command ?? "").Trim();
        if (value.Length == 0 || Regex.IsMatch(value, "[;&|<>`$()]")) return false;
        return Regex.IsMatch(value,
            @"^(?:npm(?:\.cmd)?\s+(?:test|run\s+test(?::[A-Za-z0-9_-]+)?)(?:\s+[^;&|<>`]*)?|node(?:\.exe)?\s+(?:--test(?:\s+[^;&|<>`]*)?|(?:test|tests)[\\/][^;&|<>`]*)|(?:python|python3)(?:\.exe)?\s+-m\s+pytest(?:\s+[^;&|<>`]*)?|pytest(?:\.exe)?(?:\s+[^;&|<>`]*)?|go\s+test(?:\s+[^;&|<>`]*)?|cargo\s+test(?:\s+[^;&|<>`]*)?|dotnet(?:\.exe)?\s+(?:test|build)(?:\s+[^;&|<>`]*)?)$",
            RegexOptions.IgnoreCase);
    }

    // E2Eスノーボール: テスト実行コマンドの検出（node --test / npm test / pytest / go test / cargo test 等）
    // @why: コード変更後にテストスイートの全パスを完了条件にするため、テスト実行を検出して lastTestPassAt を更新する
    // @tags: SPEC, e2e-snowball, verification
    static bool IsTestRun(string command)
    {
        var value = (command ?? "").Trim();
        if (value.Length == 0) return false;
        return Regex.IsMatch(value,
            @"(?:^|\s)(?:npm(?:\.cmd)?\s+(?:test|run\s+test)|node(?:\.exe)?\s+--test|node(?:\.exe)?\s+(?:test|tests)[\\/]|(?:python|python3)(?:\.exe)?\s+-m\s+pytest|pytest(?:\.exe)?|go\s+test|cargo\s+test|dotnet(?:\.exe)?\s+test)",
            RegexOptions.IgnoreCase);
    }

    // 低スペックっぽいモデルIDを自動判定（小サイズ/ローカル小モデルのパターン）
    static bool IsLikelyLite(string model)
    {
        var m = (model ?? "").ToLowerInvariant();
        if (Regex.IsMatch(m, "26b|31b|32b|70b|120b|405b|650b|a55b|550b")) return false;
        return Regex.IsMatch(m, "small|lite|nano|tiny|1\\.5b|3b|7b|8b|14b|0\\.5b|0\\.6b|1b");
    }

    // ------------------------------------------------------------------ セッション & ctxlog
    static string SessionPath(bool resume)
    {
        Directory.CreateDirectory(DATA_DIR);
        // @why: 複数プロジェクトを並行利用しても --resume が別CWDの会話を拾わないよう、実体パスごとにセッションを分離する
        // @tags: SPEC, isolation
        var cwdKey = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Realpath(CWD)))).Substring(0, 16).ToLowerInvariant();
        var dir = Path.Combine(DATA_DIR, "sessions", cwdKey);
        Directory.CreateDirectory(dir);
        if (resume)
        {
            var files = Directory.GetFiles(dir, "*.jsonl")
                .Select(Path.GetFileName)
                .OrderByDescending(f => f, StringComparer.Ordinal)
                .ToList();
            if (files.Count == 0) throw new Exception("継続できるセッションがありません");
            return Path.Combine(dir, files[0]);
        }
        var stamp = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'").Replace(":", "-").Replace(".", "-");
        return Path.Combine(dir, $"session-{stamp}.jsonl");
    }

    static void AppendSession(string sf, JsonNode entry)
    {
        try { File.AppendAllText(sf, entry.ToJsonString() + "\n"); } catch { }
    }

    static void AppendCtxlog(string who, string model, string task, string summary, IEnumerable<string> touchedFiles, bool success, int steps, long durationMs)
    {
        var entry = new JsonObject
        {
            ["ts"] = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'"),
            ["who"] = string.IsNullOrEmpty(who) ? "yume-hyper-min:free" : who,
            ["model"] = model,
            ["task"] = Clip((task ?? "(resume)"), 120),
            ["summary"] = Clip(summary ?? "", 200),
            ["files"] = new JsonArray((touchedFiles ?? Array.Empty<string>()).Select(f => (JsonNode)f).ToArray()),
            ["success"] = success,
            ["steps"] = steps,
            ["durationMs"] = durationMs,
        };
        var line = entry.ToJsonString() + "\n";
        try
        {
            Directory.CreateDirectory(DATA_DIR);
            File.AppendAllText(Path.Combine(DATA_DIR, "ctxlog.jsonl"), line);
            var cwdLog = Path.Combine(CWD, "ctxlog.jsonl");
            if (File.Exists(cwdLog)) File.AppendAllText(cwdLog, line);
        }
        catch { }
    }

    // ------------------------------------------------------------------ LLM
    static JsonObject FnTool(string name, string description, JsonObject properties, string[] required) =>
        new()
        {
            ["type"] = "function",
            ["function"] = new JsonObject
            {
                ["name"] = name,
                ["description"] = description,
                ["parameters"] = new JsonObject
                {
                    ["type"] = "object",
                    ["properties"] = properties,
                    ["required"] = new JsonArray(required.Select(r => (JsonNode)r).ToArray()),
                },
            },
        };

    static JsonArray BuildTools(bool lite)
    {
        var t = new JsonArray
        {
            FnTool("read", "ファイル内容を行番号付きで読む。path必須。offset/limit(行)任意。",
                new JsonObject { ["path"] = new JsonObject { ["type"] = "string" }, ["offset"] = new JsonObject { ["type"] = "number" }, ["limit"] = new JsonObject { ["type"] = "number" } },
                new[] { "path" }),
            FnTool("write", "ファイル新規作成/全上書き。path と content 必須。",
                new JsonObject { ["path"] = new JsonObject { ["type"] = "string" }, ["content"] = new JsonObject { ["type"] = "string" } },
                new[] { "path", "content" }),
            FnTool("edit", "ファイル内の oldText を newText に一意置換。oldText は一意になるよう文脈を含める。",
                new JsonObject { ["path"] = new JsonObject { ["type"] = "string" }, ["oldText"] = new JsonObject { ["type"] = "string" }, ["newText"] = new JsonObject { ["type"] = "string" } },
                new[] { "path", "oldText", "newText" }),
            FnTool("bash", "シェル実行。ls/grep/find/node test など。コマンド文字列のみ。",
                new JsonObject { ["command"] = new JsonObject { ["type"] = "string" } },
                new[] { "command" }),
        };
        if (lite)
        {
            foreach (var f in t.OfType<JsonObject>())
            {
                var fn = (JsonObject)f["function"];
                if (fn["parameters"] is JsonObject prm && prm["properties"] is JsonObject props)
                    foreach (var kv in props)
                        if (kv.Value is JsonObject po) po.Remove("description");
                var d = fn["description"]?.ToString() ?? "";
                fn["description"] = d.Split('。')[0] + "。";
            }
        }
        return t;
    }

    static Task<HashSet<string>> _imageModelsTask;

    // OpenRouter のモデル一覧から画像入力対応モデルのID集合を取得する（1回だけ取得してキャッシュ。取得失敗時は null=判定不可=全対応扱い）
    // @why: セッション中に画像が履歴に入ると、テキスト専用モデルへのフォールバックが 404 "No endpoints found that support image input" で全滅する。送信時に対応判定して画像を外す
    // @tags: SPEC, robustness, vision
    static Task<HashSet<string>> GetImageCapableModelsAsync()
    {
        if (Environment.GetEnvironmentVariable("OR_BASE") != null) return null; // モック環境では判定しない
        if (_imageModelsTask == null)
        {
            _imageModelsTask = Task.Run(async () =>
            {
                try
                {
                    using var req = new HttpRequestMessage(HttpMethod.Get, "https://openrouter.ai/api/v1/models");
                    using var res = await Http.SendAsync(req);
                    res.EnsureSuccessStatusCode();
                    var j = JsonNode.Parse(await res.Content.ReadAsStringAsync());
                    var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    foreach (var m in j?["data"] as JsonArray ?? new JsonArray())
                    {
                        var mods = m?["architecture"]?["input_modalities"] as JsonArray;
                        if (mods != null && mods.Any(x => x?.ToString() == "image"))
                            set.Add(m["id"]?.ToString() ?? "");
                    }
                    return set;
                }
                catch { return null; }
            });
        }
        return _imageModelsTask;
    }

    // 画像入力非対応モデル用に、content の image_url ブロックをテキストに置き換えたコピーを作る
    static JsonObject MakeTextOnly(JsonNode msg)
    {
        var clone = (JsonObject)msg.DeepClone();
        if (clone["content"] is JsonArray arr)
        {
            var texts = new List<string>();
            foreach (var b in arr)
                texts.Add(b?["type"]?.ToString() == "text" ? (ToStr(b["text"]) ?? "") : "(画像省略)");
            clone["content"] = string.Join("\n", texts);
        }
        return clone;
    }

    static async Task<JsonNode> CallLlmAsync(List<JsonNode> messages, string model, string apiKey, bool useTools)
    {
        var imageOk = await GetImageCapableModelsAsync();
        var modelHasImage = imageOk == null || imageOk.Contains(model);
        var bodyMsgs = messages.Select(m => modelHasImage ? m.DeepClone() : (JsonNode)MakeTextOnly(m)).ToArray();
        var body = new JsonObject
        {
            ["model"] = model,
            ["messages"] = new JsonArray(bodyMsgs),
            ["max_tokens"] = P.MaxTokens,
            ["temperature"] = P.Temp,
            ["stream"] = false,
        };
        if (useTools)
        {
            var tools = BuildTools(P == LiteP);
            foreach (var t in McpTools) tools.Add(t.DeepClone());
            body["tools"] = tools;
        }

        var baseUri = Environment.GetEnvironmentVariable("OR_BASE");
        using var req = new HttpRequestMessage(HttpMethod.Post,
            string.IsNullOrWhiteSpace(baseUri) ? "https://openrouter.ai/api/v1/chat/completions" : baseUri);
        req.Headers.TryAddWithoutValidation("Authorization", $"Bearer {apiKey}");
        req.Headers.TryAddWithoutValidation("X-Title", "yume-hyper-min");
        req.Headers.TryAddWithoutValidation("HTTP-Referer", "https://github.com/none");
        req.Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");
        using var res = await Http.SendAsync(req);
        if (!res.IsSuccessStatusCode)
        {
            var text = await res.Content.ReadAsStringAsync();
            throw new Exception($"HTTP {(int)res.StatusCode}: {Clip(text, 300)}");
        }
        var j = JsonNode.Parse(await res.Content.ReadAsStringAsync());
        var msg = j?["choices"]?[0]?["message"];
        if (msg == null) throw new Exception("応答形式が不正");
        return msg;
    }

    static async Task<(JsonNode Msg, string Model)> CallWithRetry(List<JsonNode> messages, Options opt, string apiKey, Action<string, bool> onModel)
    {
        var models = opt.Paid
            ? new[] { opt.Model }
            : new[] { opt.Model }.Concat(opt.Fallback ? ACTIVE_FALLBACKS : Array.Empty<string>()).ToArray();
        Exception lastErr = null;
        foreach (var m in models)
        {
            for (var attempt = 0; attempt < 2; attempt++)
            {
                try
                {
                    var r = await CallLlmAsync(messages, m, apiKey, true);
                    if (m != models[0] && !opt.Json) Console.Error.WriteLine($"  ← 応答モデル: {m}");
                    onModel?.Invoke(m, true);
                    return (r, m);
                }
                catch (Exception e)
                {
                    onModel?.Invoke(m, false);
                    lastErr = e;
                    var code = Regex.Match(e.Message, @"HTTP (\d+)").Groups[1].Value;
                    if ((code == "400" || code == "401" || code == "403") && attempt == 1) throw;
                    var wait = (int)Math.Min(1000L * (1L << attempt), 8000);
                    if (!opt.Json) Console.Error.WriteLine($"  ⚠ {m}: {Clip(e.Message, 70)} → {wait}ms待機");
                    await Task.Delay(wait);
                }
            }
            if (!opt.Json) Console.Error.WriteLine($"  ✗ {m} 不可 → 次候補");
        }
        throw lastErr ?? new Exception("全モデル失敗");
    }

    // ------------------------------------------------------------------ 壊れた JSON 修復
    static JsonObject RepairArgs(string raw)
    {
        var s = (raw ?? "").Trim();
        var result = new JsonObject();
        if (s.Length == 0) return result;
        try { if (JsonNode.Parse(s) is JsonObject o) return o; } catch { /* 修復に進む */ }
        s = Regex.Replace(s, "^```(?:json)?\\s*", "", RegexOptions.IgnoreCase);
        s = Regex.Replace(s, "```\\s*$", "");
        var si = s.IndexOf('{');
        var ei = s.LastIndexOf('}');
        if (si >= 0 && ei > si) s = s.Substring(si, ei - si + 1);
        s = s.Replace("'", "\"");
        s = Regex.Replace(s, "([{,]\\s*)([A-Za-z_][A-Za-z0-9_]*)(\\s*:)", "$1\"$2\"$3");
        s = Regex.Replace(s, ",\\s*[}\\]]*$", "}");
        try { if (JsonNode.Parse(s) is JsonObject o2) return o2; } catch { }
        foreach (var key in new[] { "path", "content", "command", "oldText", "newText", "offset", "limit" })
        {
            var mm = Regex.Match(s, $"[\"']?{key}[\"']?\\s*[:=]\\s*[\"']?([^\"',}}\\]]+)[\"']?", RegexOptions.IgnoreCase);
            if (mm.Success)
            {
                var v = mm.Groups[1].Value.Trim();
                result[key] = Regex.IsMatch(v, "^\\d+$") ? (JsonNode)long.Parse(v) : (JsonNode)v;
            }
        }
        return result;
    }

    sealed record ToolCall(string Id, string Name, string Raw);

    static List<ToolCall> ExtractToolCalls(JsonNode msg)
    {
        var list = new List<ToolCall>();
        if (msg?["tool_calls"] is not JsonArray arr) return list;
        foreach (var t in arr)
        {
            if (t == null) continue;
            JsonNode fnNode = t["function"];
            string name, raw;
            if (fnNode is JsonValue)
            {
                name = (ToStr(fnNode) ?? "").Trim();
                raw = "{}";
            }
            else
            {
                name = (ToStr(fnNode?["name"]) ?? "").Trim();
                var a = fnNode?["arguments"];
                raw = a == null || IsJsonNull(a) ? "{}" : (a is JsonValue ? (ToStr(a) ?? "{}") : a.ToJsonString());
            }
            if (name.Length == 0) continue;
            var id = ToStr(t["id"]) ?? $"c{list.Count}";
            list.Add(new ToolCall(id, name, raw));
        }
        return list;
    }

    // ------------------------------------------------------------------ ツール
    static string Clip(string s, int cap)
    {
        if (s == null) return "";
        if (s.Length <= cap) return s;
        var head = (int)(cap * 0.6);
        var tail = cap - head;
        return s.Substring(0, head) + $"\n…(略 {s.Length - cap}字)…\n" + s.Substring(s.Length - tail);
    }

    static bool IsCodeFile(string p) =>
        Regex.IsMatch(p ?? "", @"\.(m?js|ts|tsx|jsx|py|go|rs|sh|c|cpp|cs|csx|cshtml|razor|rb|php|java|html)$", RegexOptions.IgnoreCase);

    static bool IsTestFile(string p) =>
        Regex.IsMatch(p ?? "", @"test|spec|\.test\.|\.spec\.|_test\.", RegexOptions.IgnoreCase);

    sealed record ExecResult(string Stdout, string Stderr, int? ExitCode, bool TimedOut);

    // @why: 小型モデルが無限ループ等を書いたときにハーネス全体が永久停止するのを防ぐ。120秒で強制切断する
    // @tags: SPEC, robustness
    static ExecResult RunShell(string command, int timeoutMs = 120000)
    {
        var isWin = OperatingSystem.IsWindows();
        var psi = new ProcessStartInfo
        {
            FileName = isWin ? "cmd.exe" : "/bin/sh",
            Arguments = isWin ? $"/d /s /c \"{command}\"" : "-c \"" + command.Replace("\"", "\\\"") + "\"",
            WorkingDirectory = CWD,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        EnsureDotnetOnPath(psi);
        using var proc = Process.Start(psi);
        var soTask = proc.StandardOutput.ReadToEndAsync();
        var seTask = proc.StandardError.ReadToEndAsync();
        var exited = false;
        try { exited = proc.WaitForExitAsync().Wait(timeoutMs); } catch { }
        if (!exited)
        {
            try { proc.Kill(true); } catch { }
            try { proc.WaitForExit(5000); } catch { }
        }
        string so, se;
        try { so = soTask.GetAwaiter().GetResult() ?? ""; } catch { so = ""; }
        try { se = seTask.GetAwaiter().GetResult() ?? ""; } catch { se = ""; }
        var timedOut = !exited;
        int? code = null;
        try { if (proc.HasExited) code = proc.ExitCode; } catch { }
        return new ExecResult(so, se, code, timedOut);
    }

    // @why: 単一exe版でDOTNET_ROOTのみ設定された環境（例: ポータブルSDK）でも、bash/MCP子プロセスで dotnet が使えるようにする
    // @tags: SPEC, robustness, distribution
    static void EnsureDotnetOnPath(ProcessStartInfo psi)
    {
        try
        {
            var dotnetRoot = Environment.GetEnvironmentVariable("DOTNET_ROOT");
            if (string.IsNullOrEmpty(dotnetRoot) || !Directory.Exists(dotnetRoot))
            {
                // @why: [2026-12-19] v1.8.0-cs: C#版Unityブリッジ（dotnet run --project mcp/unity-bridge-cs）を確実に起こすため。DOTNET_ROOT未設定なら実行中dotnetの場所から補う（PATHにdotnetが無い環境でMCPだけ死ぬ事故の防止）
                var exe = Environment.ProcessPath;
                var dir = string.IsNullOrEmpty(exe) ? null : Path.GetDirectoryName(exe);
                if (dir != null && (File.Exists(Path.Combine(dir, "dotnet.exe")) || File.Exists(Path.Combine(dir, "dotnet"))))
                    dotnetRoot = dir;
            }
            if (string.IsNullOrEmpty(dotnetRoot) || !Directory.Exists(dotnetRoot)) return;
            var current = psi.EnvironmentVariables["PATH"] ?? "";
            var sep = OperatingSystem.IsWindows() ? ";" : ":";
            if (current.Split(sep).Any(p => string.Equals(p, dotnetRoot, StringComparison.OrdinalIgnoreCase))) return;
            psi.EnvironmentVariables["PATH"] = dotnetRoot + sep + current;
        }
        catch { }
    }

    static string RunTool(string name, JsonObject arg, AgentState state, Options opt)
    {
        var p = P;
        switch (name)
        {
            case "read":
            {
                var targetPath = ToStr(arg["path"]) ?? "";
                // --test-only でも既存コードの読込は許可する。テストを書くには仕様・実装の確認が必要だが、変更はテストファイルに限定する。
                var fp = WorkspacePath(targetPath);
                if (fp == null) return $"(拒否: 作業領域外またはsymlink経由) {targetPath}";
                if (!File.Exists(fp)) return $"(なし) {targetPath}";
                string raw;
                try { raw = File.ReadAllText(fp); }
                catch (Exception e) { return $"(読込エラー) {targetPath}: {e.Message}"; }
                var lines = Regex.Split(raw, "\\r?\\n");
                var off = Math.Max(0, (ToInt(arg["offset"], 1) == 0 ? 1 : ToInt(arg["offset"], 1)) - 1);
                var lim = !IsJsonNull(arg["limit"])
                    ? ToInt(arg["limit"], Math.Min(lines.Length - off, p.ReadLines))
                    : Math.Min(lines.Length - off, p.ReadLines);
                if (lim < 0) lim = 0;
                var slice = lines.Skip(off).Take(lim).ToList();
                var numbered = string.Join("\n", slice.Select((line, idx) => $"{off + idx + 1} | {line}"));
                return $"[{targetPath} {off + 1}-{off + slice.Count}/{lines.Length}行]\n{(slice.Count == 0 ? "(空)" : numbered)}";
            }
            case "write":
            {
                var targetPath = ToStr(arg["path"]) ?? "";
                if (opt.TestOnly && !IsTestFile(targetPath))
                    return $"(拒否: --test-only モード) プロダクトコード {targetPath} の作成は禁止されています。テストファイル (*.test.*) を作成してください。";
                var fp = WorkspacePath(targetPath);
                if (fp == null) return $"(拒否: 作業領域外またはsymlink経由) {targetPath}";
                try
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(fp));
                    var content = ToStr(arg["content"]) ?? "";
                    File.WriteAllText(fp, content);
                    state.TouchedFiles.Add(targetPath);
                    if (IsCodeFile(targetPath)) state.LastCodeChangeAt = DateTime.Now;
                    var hint = "";
                    if (IsCodeFile(targetPath) && !content.Contains("@why:"))
                        hint = " [ヒント: 先頭に // @why: 理由 の記述を推奨]";
                    return $"(書込OK) {targetPath} {content.Length}字{hint}";
                }
                catch (Exception e)
                {
                    return $"(書込エラー) {targetPath}: {e.Message}";
                }
            }
            case "edit":
            {
                var targetPath = ToStr(arg["path"]) ?? "";
                if (opt.TestOnly && !IsTestFile(targetPath))
                    return $"(拒否: --test-only モード) プロダクトコード {targetPath} の編集は禁止されています。テストファイル (*.test.*) を編集してください。";
                var fp = WorkspacePath(targetPath);
                if (fp == null) return $"(拒否: 作業領域外またはsymlink経由) {targetPath}";
                if (!File.Exists(fp)) return $"(失敗) ファイルなし: {targetPath}";
                string s;
                try { s = File.ReadAllText(fp); }
                catch (Exception e) { return $"(読込エラー) {targetPath}: {e.Message}"; }
                var normS = s.Replace("\r\n", "\n");
                var normOld = (ToStr(arg["oldText"]) ?? "").Replace("\r\n", "\n");
                var normNew = (ToStr(arg["newText"]) ?? "").Replace("\r\n", "\n");

                if (normOld.Length == 0) return "(失敗) oldText が空です";

                var count = CountOccurrences(normS, normOld);
                if (count == 0)
                    return $"(失敗) oldText が見つかりません: {Clip(normOld, 80)}";
                if (count > 1)
                    return $"(失敗) oldText が一意ではありません({count}箇所に合致)。前後の行を含めて一意に指定してください";
                var output = normS.Replace(normOld, normNew);
                try
                {
                    File.WriteAllText(fp, output);
                    state.TouchedFiles.Add(targetPath);
                    if (IsCodeFile(targetPath)) state.LastCodeChangeAt = DateTime.Now;
                    return $"(置換OK) {targetPath}";
                }
                catch (Exception e)
                {
                    return $"(書込エラー) {targetPath}: {e.Message}";
                }
            }
            case "bash":
            {
                var cmdRaw = ToStr(arg["command"]) ?? "";
                if (opt.TestOnly && !IsAllowedTestCommand(cmdRaw))
                    return $"(拒否: --test-only モード) テスト実行コマンドだけが許可されています: {cmdRaw}";
                var r = RunShell(cmdRaw);
                var failed = r.TimedOut || (r.ExitCode ?? 1) != 0;
                if (!failed)
                {
                    if (IsTestRun(cmdRaw)) state.LastTestPassAt = DateTime.Now;
                    return Clip(r.Stdout.Length == 0 ? "(出力なし)" : r.Stdout, p.BashCap);
                }
                var timeoutHint = r.TimedOut
                    ? "\n(タイムアウト: 120秒で強制中断。無限ループや対話待ちコマンドは書かないこと)"
                    : "";
                return Clip($"(命令失敗){timeoutHint}\nSTDOUT:{r.Stdout}\nSTDERR:{(r.Stderr.Length > 0 ? r.Stderr : "Command failed")}", p.BashCap);
            }
            default:
                return $"(不明ツール) {name}";
        }
    }

    static int CountOccurrences(string s, string needle)
    {
        if (needle.Length == 0) return 0;
        var count = 0;
        var idx = 0;
        while ((idx = s.IndexOf(needle, idx, StringComparison.Ordinal)) >= 0) { count++; idx += needle.Length; }
        return count;
    }

    // capture等のツール結果にPNGパスが含まれる場合、その画像をbase64で次のuserメッセージに添付する（OpenRouter の image_url 形式）
    static void TryAttachImage(string resultStr, List<JsonNode> messages, string sf)
    {
        try
        {
            var m = Regex.Match(resultStr ?? "", @"([A-Za-z]:[/\\][^\s'<>]+\.png|Captures[/\\][^\s'<>]+\.png)", RegexOptions.IgnoreCase);
            if (!m.Success) return;
            var imgPath = m.Value;
            if (!Path.IsPathRooted(imgPath)) imgPath = Path.Combine(CWD, imgPath);
            if (!File.Exists(imgPath)) return;
            var bytes = File.ReadAllBytes(imgPath);
            if (bytes.Length > 8 * 1024 * 1024) return; // 巨大画像は添付せずテキストのみで続行
            var b64 = Convert.ToBase64String(bytes);
            var imgMsg = new JsonObject
            {
                ["role"] = "user",
                ["content"] = new JsonArray(
                    new JsonObject { ["type"] = "text", ["text"] = "(直前のツール結果のスクリーンショットを添付した。画像を見て次の行動を判断せよ)" },
                    new JsonObject { ["type"] = "image_url", ["image_url"] = new JsonObject { ["url"] = "data:image/png;base64," + b64 } }
                ),
            };
            messages.Add(imgMsg);
            AppendSession(sf, imgMsg);
        }
        catch { }
    }

    static void PruneMessages(List<JsonNode> messages, int maxCtx)
    {
        // @why: 削除1回ごとに配列全体を JSON.stringify し直す O(n²) をやめ、各メッセージのトークン概算を先に計算して累計を増分更新する O(n) 圧縮にする（長い --resume セッションで毎ステップ数秒のストールを防ぐ）
        // @tags: SPEC, performance
        long total = 0;
        var costs = new long[messages.Count];
        for (var i = 0; i < messages.Count; i++)
        {
            costs[i] = messages[i].ToJsonString().Length / 4;
            total += costs[i];
        }
        while (total > maxCtx && messages.Count > 3)
        {
            var cutIdx = -1;
            for (var i = 2; i < messages.Count; i++)
            {
                if (messages[i]["role"]?.ToString() == "user") { cutIdx = i; break; }
            }
            if (cutIdx > 1)
            {
                for (var i = 1; i < cutIdx; i++) total -= costs[i];
                messages.RemoveRange(1, cutIdx - 1);
                costs = costs.Where((_, idx) => idx < 1 || idx >= cutIdx).ToArray();
            }
            else
            {
                var removeCount = Math.Max(1, messages.Count - 3);
                for (var i = 1; i <= removeCount; i++) total -= costs[i];
                messages.RemoveRange(1, removeCount);
                break;
            }
        }
    }

    // ------------------------------------------------------------------ 確認
    static bool AskYesNo(string promptText)
    {
        Console.Out.Write(promptText);
        Console.Out.Flush();
        var a = Console.ReadLine() ?? "";
        return Regex.IsMatch(a.Trim(), "^y", RegexOptions.IgnoreCase);
    }

    // ------------------------------------------------------------------ プロンプト
    static string SystemPrompt(string cwd, bool isLite, string customInstructions, JsonArray domainTags, string who, string uiGraphPath, bool testOnly, string webUrl)
    {
        var domainLine = domainTags is { Count: > 0 }
            ? $"この作業で扱う値は必ず文字列+ドメインタグで保持せよ（使用ドメイン: {string.Join(", ", domainTags.Select(t => t?.ToString() ?? ""))}）。"
            : "";
        var uiLine = uiGraphPath != null && File.Exists(Path.Combine(uiGraphPath, "ui-graph.mjs"))
            ? $"\nUI検証スキル: HTML/UI を作成したら必ず検証せよ → node {uiGraphPath}/ui-graph.mjs scan <file.html>（--mobile可）。exit 1 が返ったら異常を修正して再検証。"
            : "";
        var whoLine = string.IsNullOrEmpty(who) ? "" : $" と変更者タグも書け: // @who: {who}";
        var testOnlyLine = testOnly
            ? "\n【テスト専用ワーカーモード】プロダクトコードは改変不可。テストファイル（*.test.*）の作成・修正とテスト実行(bash)のみを行え。"
            : "";
        var webLine = webUrl != null
            ? $"\nローカルWebサーバー常時稼働中: {webUrl} （HTML作成時はブラウザやcurlでこのURLからプレビュー可能。ブラウザで発生したconsole.errorや未処理エラーは自動収集されます）。"
            : "";

        var basePrompt = isLite
            ? $"""
              あなたはコーディングエージェント yume-hyper-min (v{VERSION})。cwd={cwd} でタスクを完了せよ。
              規約: 一気に全て作るな。段階的増分実装（1ステップ1ファイル）を徹底せよ。
              手順: ①計画・調査（read/bashで既存把握と手順整理） ②純粋関数・1ファイルずつ実装（ロジックは引数→戻り値の独立関数に） ③bashで構文・テスト検証(exit 0 の緑ゲート必須) ④バグは再現テストを test/ に追加し、プロジェクトのテストコマンド（node --test / npm test / pytest / go test / cargo test / dotnet test 等）で全パスを確認 ⑤完了宣言。日本語・簡潔。ファイル冒頭に // @why: 理由。{whoLine}{testOnlyLine}{webLine}
              """
            : $"""
              あなたは yume-hyper-min (v{VERSION})。単一ファイル・依存ゼロのコーディングハーネス。cwd={cwd} でタスクを完遂する。
              規約: 日本語・簡潔。段階的増分実装（Plan-First & Incremental Implementation）の原則に従い、read→write→edit→bash で検証しながら進む。
              - 段階的増分実装原則: 一気に全コードを作ろうとするな。複数ファイルや非自明なタスクでは、まず方針・手順（必要に応じて TODO.md）を整理し、1ステップに1ファイルずつ確実に実装・検証せよ。
              - 純粋関数・推論の局所化: 計算・判定・データ変換などのロジックは外部変数に依存しない関数（引数→戻り値）に切り出せ。思考スコープが局所化し推論ブレとバグを防ぐ。
              - read: 行番号付きで出力される。
              - edit: oldText は必ずファイル内で一意になるよう前後の文脈を含める。
              - write: ファイル新規作成または全書き換え。
              - 緑ゲート原則: コードを作成・修正した場合は、必ず bash で構文確認・実行確認・テストを実行して exit 0 (正常) を確認してから「完了」と宣言せよ。
              - E2Eスノーボール原則: バグを発見・修正したら、必ずそのバグを再現するテストを test/ に追加せよ。テストスイートは雪だるま式に成長し回帰を防ぐ。コード変更後はプロジェクトのテストスイート（node --test / npm test / pytest / go test / cargo test / dotnet test 等、プロジェクト種別に応じて選べ）の全パスが完了宣言の必須条件。
              - 完了時: 「完了」と宣言し、3行以内で作業サマリーを報告する。
              - コード作成時はファイル冒頭に // @why: 理由 を書く。{whoLine}
              ドメインタグ規約（推論コスト削減・取り違え防止）:
              - 誤解しやすい値（通貨・座標・3D位置・ID・計測付き）は、単独の整数や構造のままで渡さず、「ドメイン名:値」の文字列で扱う。
              - 例: 通貨 → usd:100 / jpy:1500。3D座標 → x:10,y:20,z:30。数量 → n:3。ID → id:abc123。
              - これにより LLM が単位や意味を取り違えて推論し直すのを防ぐ。{domainLine}{uiLine}{testOnlyLine}{webLine}
              """;

        return customInstructions.Length > 0 ? $"{basePrompt}\n\n追加指示:\n{customInstructions}" : basePrompt;
    }

    static string ResolveUiGraphPath(JsonObject cfg)
    {
        var cfgPath = ToStr(cfg["uiGraphPath"]);
        if (cfgPath != null && File.Exists(Path.Combine(cfgPath, "ui-graph.mjs"))) return cfgPath;
        var here = AppContext.BaseDirectory;
        foreach (var p in new[] { Path.Combine(here, "skills", "ui-web"), Path.Combine(CWD, "skills", "ui-web") })
        {
            if (File.Exists(Path.Combine(p, "ui-graph.mjs"))) return p;
        }
        return null;
    }

    // ------------------------------------------------------------------ main
    static void LoadDotEnv()
    {
        try
        {
            var f = Path.Combine(CWD, ".env");
            if (!File.Exists(f)) return;
            foreach (var line in File.ReadAllLines(f))
            {
                var m = Regex.Match(line, "^\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*(.*?)\\s*$");
                if (m.Success && Environment.GetEnvironmentVariable(m.Groups[1].Value) == null)
                    Environment.SetEnvironmentVariable(m.Groups[1].Value, m.Groups[2].Value);
            }
        }
        catch { }
    }

    static void PrintHelp()
    {
        Console.WriteLine($"""
        yume-hyper-min v{VERSION} — 単一ファイル・依存ゼロのミニコーディングハーネス（C#ネイティブ版・Node不要）

        使い方:
          dotnet run -- "タスク指示"
          dotnet run -- --yes "全自動（bash確認をスキップ）"
          dotnet run -- --resume "続きをやって"
          dotnet run -- --init          # APIキーを登録（初回のみ）
          dotnet run -- --lite "タスク"  # 低スペックLLM向け
          dotnet run -- --model <id> "タスク"  # モデル指定（:free 自動付与）
          dotnet run -- --json "タスク"  # pi等の親プロセス連携用JSON出力
          dotnet run -- --test-only "テスト作成" # SWMR文脈分離テストワーカー
          dotnet run -- --serve         # 内蔵Webサーバー単体起動（プレビュー＆エラー収集）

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
          --doctor        環境事前チェック（.NET/キー/モデル/dotnet/Unity/ポート）
          --version, -v   バージョン表示
          --help, -h      このヘルプ

        環境変数/ファイル:
          OPENROUTER_API_KEY  環境変数（.env からも読む）
          キーは openrouter.ai/keys で無料作成できます
        """);
    }

    static async Task<int> RunInit()
    {
        var cfg0 = LoadConfig();
        var envKey = (Environment.GetEnvironmentVariable("YHM_INIT_KEY") ?? "").Trim();
        var envUi = (Environment.GetEnvironmentVariable("YHM_INIT_UI") ?? "").Trim();

        Console.Out.Write("OpenRouter API キーを貼り込んで Enter (openrouter.ai/keys で無料作成): ");
        Console.Out.Flush();
        var key = envKey.Length > 0 ? envKey : (Console.ReadLine() ?? "").Trim();
        if (envKey.Length == 0 && !Regex.IsMatch(key, "^sk-"))
            throw new Exception("キーが正しくない形です（sk- で始まるもの）。");
        Console.Out.Write("Web UI 検証スキル (ui-graph: レイアウト破損を自動検出) も使いますか? [y/N] ");
        Console.Out.Flush();
        var useUi = envUi.Length > 0 ? envUi : (Console.ReadLine() ?? "").Trim();

        cfg0["apiKey"] = key;
        if (cfg0["model"] == null) cfg0["model"] = DEFAULT_MODEL;
        if (Regex.IsMatch(useUi, "^y", RegexOptions.IgnoreCase))
        {
            cfg0["uiGraph"] = true;
            Console.WriteLine("✓ ui-graph を有効化しました（HTML/UI 作成時に自動検証）");
        }
        Directory.CreateDirectory(DATA_DIR);
        var configPath = Path.Combine(DATA_DIR, "config.json");
        File.WriteAllText(configPath, cfg0.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + "\n");
        if (!OperatingSystem.IsWindows())
        {
            try { File.SetUnixFileMode(configPath, UnixFileMode.UserRead | UnixFileMode.UserWrite); } catch { }
        }
        Console.WriteLine("✓ 保存しました: ~/.yume-hyper-min/config.json");
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, "https://openrouter.ai/api/v1/key");
            req.Headers.TryAddWithoutValidation("Authorization", $"Bearer {key}");
            using var r = await Http.SendAsync(req);
            if (r.IsSuccessStatusCode)
                Console.WriteLine("✓ キーは有効です。使えます: dotnet run -- \"こんにちはと書いた hello.txt を作って\"");
            else
                Console.WriteLine($"! キー検証に失敗（HTTP {(int)r.StatusCode}）。キーが正しいか確認してください。");
        }
        catch
        {
            Console.WriteLine("! キー検証（ネット接続）はスキップされました。");
        }
        return 0;
    }

    // 環境事前チェック（講義・配布前の確認用）。ネットワーク呼出はしない（モデル到達性は実行時にフェイルオーバーで吸収）
    // @why: 講義本番で「動かない」を防ぐため、ランタイム/APIキー/dotnet/Unityブリッジ/ポートを一括診断する
    // @tags: SPEC, doctor, education
    static async Task<bool> ProbePort(int port)
    {
        try
        {
            using var c = new TcpClient();
            var connectTask = c.ConnectAsync(IPAddress.Loopback, port);
            var done = await Task.WhenAny(connectTask, Task.Delay(1500));
            if (done == connectTask && connectTask.IsCompletedSuccessfully) { c.Close(); return true; }
            return false;
        }
        catch { return false; }
    }

    static async Task<int> RunDoctor(JsonObject config)
    {
        Console.WriteLine($"=== yume-hyper-min v{VERSION} doctor ===");
        var ng = 0;
        void Ok(bool cond, string label, string hint = "")
        {
            if (!cond) ng++;
            Console.WriteLine($"  {(cond ? "OK " : "NG ")} {label}{(hint.Length > 0 ? "\n     → " + hint : "")}");
        }

        // 1) .NET ランタイム（このハーネス自身が .NET で動いている）
        Ok(true, $".NET Runtime {Environment.Version}（8+ 必要）");

        // 2) APIキー
        var key = Environment.GetEnvironmentVariable("OPENROUTER_API_KEY") ?? ToStr(config["apiKey"]);
        Ok(!string.IsNullOrEmpty(key), "OpenRouter APIキー",
            key != null ? "" : "`--init` で登録するか、環境変数 OPENROUTER_API_KEY / .env に設定してください");

        // 3) モデル設定
        if (config["pin"]?.GetValue<bool>() == true)
        {
            Console.WriteLine($"  OK  モデル固定（pin）: {config["model"]}");
            Console.WriteLine($"      フォールバック: {(config["fallbacks"] as JsonArray)?.ToJsonString() ?? "[]"}");
        }
        else
        {
            var modelLabel = config["lastOkModel"] != null
                ? "前回成功モデル " + config["lastOkModel"]
                : (ToStr(config["model"]) ?? DEFAULT_MODEL);
            Console.WriteLine($"  OK  モデル: {modelLabel}（pin 未設定・学習優先）");
        }

        // 4) dotnet（C#レッスン用・任意）
        var dotnetRes = RunShell("dotnet --version", 10000);
        var dotnetVer = dotnetRes.ExitCode == 0 ? dotnetRes.Stdout.Trim() : null;
        Ok(!string.IsNullOrEmpty(dotnetVer),
            !string.IsNullOrEmpty(dotnetVer) ? $"dotnet SDK {dotnetVer}" : "dotnet SDK（C#演習に必要・任意）",
            !string.IsNullOrEmpty(dotnetVer) ? "" : "winget install Microsoft.DotNet.SDK.8");

        // 5) Unity Editor 検出
        // @why: [2026-12-19] editors-v2.json は schema_version+data 形式。旧実装はトップレベルのキー（schema_version等）をエディタとして誤認していた
        var editors = new List<string>();
        try
        {
            var v2 = (JsonObject)JsonNode.Parse(File.ReadAllText(Path.Combine(HOME, "AppData", "Roaming", "UnityHub", "editors-v2.json")));
            if (v2["data"] is JsonArray arr)
                foreach (var e in arr) { var loc = ToStr(e?["location"]); if (!string.IsNullOrEmpty(loc)) editors.Add(loc); }
            else
                foreach (var kv in v2)
                {
                    if (kv.Key == "schema_version") continue;
                    editors.Add(ToStr(kv.Value?["location"]) ?? kv.Key);
                }
        }
        catch { }
        if (editors.Count == 0)
        {
            // @why: macOS の講義PCにも対応（標準インストール先を追加列挙）
            var homeDir2 = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            var hubDirs = new[]
            {
                Path.Combine("C:\\", "Program Files", "Unity", "Hub", "Editor"),
                Path.Combine(homeDir2, "Applications", "Unity", "Hub", "Editor"),
                Path.Combine("/", "Applications", "Unity", "Hub", "Editor"),
            };
            foreach (var hubDir in hubDirs)
            {
                if (!Directory.Exists(hubDir)) continue;
                editors.AddRange(Directory.GetDirectories(hubDir));
                if (editors.Count > 0) break;
            }
        }
        Ok(editors.Count > 0, "Unity Editor", editors.Count > 0 ? "" : "未検出。Unity Hub でのインストール完了を待つか、標準外の場所なら unity/README.md 参照");
        foreach (var e in editors) Console.WriteLine($"      editor: {e}");

        // 5b) Unity ライセンス認証の有無（ヒューリスティック）
        // @why: [2026-12-19] 実機検証で「ライセンス未認証 → batchmode起動が exit 198」を経験。講義前に検出する。
        //      正攻みの確認は重いため、ライセンスファイルの存在で判定する（無ければ要確認として警告）
        if (editors.Count > 0)
        {
            var ulfFound = false;
            var licRoots = new List<string>
            {
                Path.Combine("C:\\", "ProgramData", "Unity", "licenses"),
                Path.Combine(HOME, "AppData", "Local", "Unity"),
                Path.Combine(HOME, "AppData", "Roaming", "Unity"),
            };
            // macOS も列挙（講義PCがMacの場合）
            var homeDir = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            licRoots.Add(Path.Combine(homeDir, "Library", "Application Support", "Unity"));
            foreach (var dir in licRoots)
            {
                try
                {
                    if (!Directory.Exists(dir)) continue;
                    if (Directory.GetFiles(dir, "*.ulf", SearchOption.AllDirectories).Length > 0) { ulfFound = true; break; }
                }
                catch { }
            }
            if (ulfFound)
                Ok(true, "Unity ライセンス", "");
            else
                Ok(false, "Unity ライセンス（要確認）", "ライセンスファイルが見つからない。Unity Hub から一度起動して Personal ライセンスを認証せよ。未認証だと batchmode 起動が exit 198 で失敗する（実測）");
        }

        // 6) Unity ブリッジ待ち受け（ポートは UNITY_MCP_PORT で変更可・Editor側と同じ環境変数）
        static int BridgePort()
        {
            try
            {
                var s = Environment.GetEnvironmentVariable("UNITY_MCP_PORT");
                if (int.TryParse(s, out var p) && p > 0 && p < 65536) return p;
            }
            catch { }
            return 7777;
        }
        var bridgeUp = await ProbePort(BridgePort());
        Console.WriteLine($"  {(bridgeUp ? "OK " : "-- ")} Unity MCP Bridge（port {BridgePort()}）: {(bridgeUp ? "待ち受け中" : "未起動")}{(bridgeUp ? "" : "（Editor起動中のみ表示に影響なし・使う時だけ必要）")}");

        // 7) Webサーバー既定ポート
        var webPort = ToInt(config["port"], 3000);
        var webPortFree = !(await ProbePort(webPort));
        Console.WriteLine($"  {(webPortFree ? "OK " : "-- ")} Webサーバー既定ポート {webPort}: {(webPortFree ? "空きあり（衝突時は自動探索）" : "使用中（起動時に次の空きポートへ自動回避）")}");

        // 8) データディレクトリ書込
        var writable = false;
        try { Directory.CreateDirectory(DATA_DIR); writable = true; } catch { }
        Ok(writable, $"{DATA_DIR} 書込可（セッション・設定の保存先）");

        // 9) Smart App Control 検出（講義前チェック）
        // @why: SAC 強制モードのPCでは Unity 2021+ のスクリプトコンパイル（ILPP/Burst DLL読込）が失敗する。講義前に発見するためdoctorで検出する
        // @tags: SPEC, doctor, education
        var sac = -1;
        try
        {
            var sacVal = Microsoft.Win32.Registry.GetValue(
                @"HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\CI\Policy",
                "VerifiedAndReputablePolicyState", -1);
            if (sacVal is int i) sac = i;
        }
        catch { }
        if (sac == 1)
        {
            ng++;
            Console.WriteLine("  NG  Smart App Control: 強制モード → Unity 2021+ のスクリプトコンパイルが失敗します");
            Console.WriteLine("     → Windowsセキュリティ > アプリとブラウザーコントロール > スマート アプリ コントロール > オフ（開発者PCの公式ガイダンス。一度オフにすると再オンは不可）");
        }
        else
        {
            var sacLabel = sac == 0 ? "オフ" : sac == 2 ? "評価モード（要観察）" : "なし/判定不可";
            Console.WriteLine($"  OK  Smart App Control: {sacLabel}");
        }

        Console.WriteLine(ng == 0 ? "\n[doctor] 問題なし。すぐ使えます" : $"\n[doctor] 要対応項目 {ng} 件");
        return ng == 0 ? 0 : 1;
    }

    static JsonNode ToStrNode(string s) => s == null ? null : s;

    static string ToStr(JsonNode n)
    {
        if (n == null || IsJsonNull(n)) return null;
        try
        {
            if (n is JsonValue v && v.TryGetValue<string>(out var s)) return s;
        }
        catch { }
        return n.ToJsonString();
    }

    static int ToInt(JsonNode n, int dflt)
    {
        if (n == null || IsJsonNull(n)) return dflt;
        try
        {
            if (n is JsonValue v)
            {
                if (v.TryGetValue<int>(out var i)) return i;
                if (v.TryGetValue<long>(out var l)) return (int)l;
                if (v.TryGetValue<double>(out var d)) return (int)d;
                if (v.TryGetValue<string>(out var s) && int.TryParse(s, out var i2)) return i2;
            }
        }
        catch { }
        return dflt;
    }

    static bool ToBool(JsonNode n)
    {
        if (n == null || IsJsonNull(n)) return false;
        try
        {
            if (n is JsonValue v)
            {
                if (v.TryGetValue<bool>(out var b)) return b;
                if (v.TryGetValue<string>(out var s)) return Regex.IsMatch(s, "^(true|1)$", RegexOptions.IgnoreCase);
                if (v.TryGetValue<double>(out var d)) return d != 0;
            }
        }
        catch { }
        return false;
    }

    static JsonObject EnsureObj(JsonObject parent, string key)
    {
        if (parent.TryGetPropertyValue(key, out var v) && v is JsonObject o) return o;
        var created = new JsonObject();
        parent[key] = created;
        return created;
    }

    static int Score(JsonObject config, string m)
    {
        var byModel = config["stats"]?["byModel"] as JsonObject;
        if (byModel == null || !byModel.TryGetPropertyValue(m, out var v) || v is not JsonObject s) return 0;
        var ok = ToInt(s["ok"], 0);
        var fail = ToInt(s["fail"], 0);
        return ok - fail * 2;
    }

    sealed class AgentState
    {
        public HashSet<string> TouchedFiles = new();
        public List<JsonNode> BrowserErrors = new();
        public readonly object ErrorsLock = new();
        public bool IsQuiet;
        public DateTime? LastCodeChangeAt;
        public DateTime? LastTestPassAt;
    }

    static async Task<int> MainAsync(string[] argv)
    {
        var startTime = DateTime.UtcNow;
        LoadDotEnv();
        var opt = ParseArgs(argv);
        var config = LoadConfig();
        // @why: .envで授業ごとの無料モデルを指定でき、CLI指定を最優先にしつつ設定ファイルより明示的に切り替えやすくする
        // @tags: SPEC, configuration
        if (opt.Model == null)
        {
            var envModel = (Environment.GetEnvironmentVariable("OPENROUTER_MODEL") ?? "").Trim();
            if (envModel.Length > 0) opt.Model = envModel;
        }

        if (opt.Help) { PrintHelp(); return 0; }
        if (opt.Version) { Console.WriteLine($"yume-hyper-min v{VERSION}"); return 0; }
        if (opt.Init) return await RunInit();
        if (opt.Doctor) return await RunDoctor(config);

        // 共有ステート
        var state = new AgentState
        {
            IsQuiet = opt.Json,
            // E2Eスノーボール: コード変更とテスト通過の時刻を追跡し、未検証の完了宣言を拒否する
            LastCodeChangeAt = null,
            LastTestPassAt = null,
        };

        // ---- 内蔵 Web サーバー起動（ポート衝突自動回避 & 常時利用） ----
        var web = WebServer.Start(CWD, opt.Port, state);

        // 単体サーバー起動モード (--serve)
        if (opt.Serve)
        {
            Console.WriteLine($"=== yume-hyper-min v{VERSION} Web Server ===");
            Console.WriteLine($"[webserver] {web?.Url} (serving {CWD})");
            Console.WriteLine("[feature] console.error / window.onerror 自動収集が有効です");
            Console.WriteLine($"[endpoint] エラー確認: {web?.Url}/__yhm_errors__");
            Console.WriteLine("Press Ctrl+C to stop.");
            if (web == null) return 0;
            await Task.Delay(Timeout.Infinite); // 常駐
            return 0;
        }

        // 設定の統計更新
        var stats = EnsureObj(config, "stats");
        if (stats["runs"] == null) stats["runs"] = 0;
        stats["runs"] = ToInt(stats["runs"], 0) + 1;
        EnsureObj(stats, "byModel");
        config["lastRun"] = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
        config["appliedVersion"] = VERSION;
        SaveConfig(config);

        // モデル選択
        string WithFree(string x) =>
            x != null && !x.EndsWith(":free", StringComparison.Ordinal) && !ALIAS_MODELS.Any(a => x.StartsWith(a, StringComparison.Ordinal))
                ? x + ":free" : x;
        if (opt.Model == null)
        {
            // @why: 講義・配布先では「毎回同じ有料モデルに固定したい」ニーズがある。config.pin=true なら lastOkModel 学習と :free 自動付与を両方無効化して config.model を厳守する
            // @tags: SPEC, configuration
            if (config["pin"]?.GetValue<bool>() == true && config["model"] != null)
            {
                opt.Model = ToStr(config["model"]);
            }
            else
            {
                opt.Model = config["lastOkModel"] != null
                    ? WithFree(ToStr(config["lastOkModel"]))
                    : (ToStr(config["model"]) ?? DEFAULT_MODEL);
                if (!opt.Paid && !ALIAS_MODELS.Any(a => opt.Model.StartsWith(a, StringComparison.Ordinal)) && !opt.Model.EndsWith(":free", StringComparison.Ordinal))
                    opt.Model += ":free";
            }
        }
        else if (!opt.Paid && !ALIAS_MODELS.Any(a => opt.Model.StartsWith(a, StringComparison.Ordinal)) && !opt.Model.EndsWith(":free", StringComparison.Ordinal))
        {
            opt.Model += ":free";
        }

        if (opt.Fallback)
        {
            var cfgFallbacks = config["fallbacks"] as JsonArray;
            var source = cfgFallbacks is { Count: > 0 }
                ? cfgFallbacks.Select(n => n?.ToString() ?? "").ToArray()
                : FALLBACKS;
            ACTIVE_FALLBACKS = source.OrderByDescending(m => Score(config, m)).ToArray();
        }

        var isLite = opt.Lite || IsLikelyLite(opt.Model);
        P = isLite ? LiteP : NormalP;

        // ---- MCP サーバー起動（--mcp <command>、複数可）----
        for (var idx = 0; idx < opt.Mcp.Count; idx++)
        {
            var cmd = opt.Mcp[idx];
            var alias = $"s{idx + 1}";
            var client = new McpClient(cmd, alias);
            try
            {
                var serverTools = await client.Start();
                McpClients.Add(client);
                var defs = new List<JsonObject>();
                foreach (var t in serverTools)
                {
                    var orig = ToStr(t?["name"]) ?? "";
                    var safe = Regex.Replace(orig, "[^A-Za-z0-9_-]", "_");
                    var name = $"mcp_{alias}_{safe}";
                    if (!Regex.IsMatch(name, "^[A-Za-z0-9_-]+$")) continue;
                    var desc = $"[MCP {alias}] {Clip(ToStr(t?["description"]) ?? "", 160)}";
                    var parameters = (t?["inputSchema"] as JsonObject ?? new JsonObject { ["type"] = "object", ["properties"] = new JsonObject() }).DeepClone();
                    var def = new JsonObject
                    {
                        ["type"] = "function",
                        ["function"] = new JsonObject
                        {
                            ["name"] = name,
                            ["description"] = desc,
                            ["parameters"] = parameters,
                            ["_orig"] = orig,
                        },
                    };
                    defs.Add(def);
                }
                if (isLite && defs.Count > 8)
                {
                    defs = defs.Take(8).ToList();
                    if (!opt.Json) Console.Error.WriteLine("  ⚠ lite プロファイル: MCPツールを先頭8個に制限");
                }
                foreach (var d in defs)
                {
                    var fn = (JsonObject)d["function"];
                    McpTools.Add(new JsonObject
                    {
                        ["type"] = "function",
                        ["function"] = new JsonObject
                        {
                            ["name"] = ToStr(fn["name"]),
                            ["description"] = ToStr(fn["description"]),
                            ["parameters"] = (JsonObject)fn["parameters"].DeepClone(),
                        },
                    });
                    McpToolMap[ToStr(fn["name"])] = (client, ToStr(fn["_orig"]));
                }
                if (!opt.Json) Console.Error.WriteLine($"  [mcp] {alias}: {defs.Count} ツール統合 ({Clip(cmd, 60)})");
            }
            catch (Exception e)
            {
                if (!opt.Json) Console.Error.WriteLine($"  ⚠ MCPサーバー起動失敗 ({Clip(cmd, 60)}): {Clip(e.Message, 80)} → 4ツールのみで続行");
            }
        }

        var apiKey = Environment.GetEnvironmentVariable("OPENROUTER_API_KEY") ?? ToStr(config["apiKey"]);
        if (string.IsNullOrEmpty(apiKey))
            Die("OPENROUTER_API_KEY が未設定。`yume-hyper-min --init` でキーを登録するか、.env に書いてください。");

        void OnModel(string m, bool okFlag)
        {
            var byModel = EnsureObj(EnsureObj(config, "stats"), "byModel");
            var s = EnsureObj(byModel, m);
            if (okFlag)
            {
                s["ok"] = ToInt(s["ok"], 0) + 1;
                config["lastOkModel"] = m;
            }
            else
            {
                s["fail"] = ToInt(s["fail"], 0) + 1;
            }
            SaveConfig(config);
        }

        var sf = SessionPath(opt.Resume);
        var custom = (ToStr(config["instructions"]) ?? "").Trim();
        var uiGraphPath = ToBool(config["uiGraph"]) ? ResolveUiGraphPath(config) : null;
        var sysContent = SystemPrompt(CWD, isLite, custom, config["domainTags"] as JsonArray, ToStr(config["who"]), uiGraphPath, opt.TestOnly, web?.Url);
        if (McpTools.Count > 0)
            sysContent += "\n外部MCPツール: 名前が mcp_ で始まるツールは外部MCPサーバー経由で呼べる。用途に応じて活用せよ。capture で保存したPNGスクリーンショットは自動で次のメッセージに画像として添付される。見た目・レイアウトの確認に必ず使え。"
                + "\nUnityブリッジ使用時: コードを書き換えたら refresh_assets で反映し、数秒待って read_console（levels:error）でコンパイルエラー（error CS…）を読め。エラーがあれば自力で修正して再検証し、エラー0件になってから完了とせよ。scene_info でオブジェクト名を確認してから set_transform/add_component/delete_object を使え。";
        if (Environment.GetEnvironmentVariable("YHM_DEBUG") != null)
            Console.Error.WriteLine("[sys] " + Clip(sysContent, 2000));
        var sysMsg = new JsonObject { ["role"] = "system", ["content"] = sysContent };
        var messages = new List<JsonNode> { sysMsg };

        if (opt.Resume && File.Exists(sf))
        {
            var lines = File.ReadAllText(sf).Trim().Split("\n").Where(l => l.Trim().Length > 0).ToList();
            foreach (var line in lines)
            {
                try
                {
                    var e = JsonNode.Parse(line);
                    var role = e?["role"]?.ToString();
                    if (role == "user" || role == "assistant" || role == "tool")
                        messages.Add(e);
                }
                catch { }
            }
            if (!opt.Json) Console.WriteLine($"[再開] {sf}（{lines.Count}エントリ）");
        }
        else
        {
            AppendSession(sf, sysMsg);
        }

        if (opt.Prompt != null)
        {
            var userMsg = new JsonObject { ["role"] = "user", ["content"] = opt.Prompt };
            messages.Add(userMsg);
            AppendSession(sf, userMsg);
        }
        else if (!opt.Resume)
        {
            Console.Error.WriteLine("プロンプトを指定してください。例: dotnet run -- \"TODOアプリを作って\"");
            return 1;
        }

        if (!opt.Json)
        {
            Console.WriteLine($"[yume-hyper-min v{VERSION}] model={opt.Model} cwd={CWD}");
            if (McpTools.Count > 0) Console.WriteLine($"[mcp] 外部MCPツール {McpTools.Count} 個を統合済み");
            if (web?.Url != null) Console.WriteLine($"[webserver] {web.Url} (プレビュー稼働中・ポート衝突自動回避)");
            Console.WriteLine($"[profile] {(isLite ? "lite（低スペック・コンパクト）" : "normal")}{(opt.Lite ? "" : isLite ? "（自動判定）" : "")}");
            if (opt.TestOnly) Console.WriteLine("[mode] --test-only（テスト作成専用ワーカー）");
            if (!opt.Yes) Console.WriteLine("(bash 実行時に確認します。全自動は --yes)");
        }

        var didWork = false;
        var talkCount = 0;
        var lastSigs = new List<string>();

        for (var step = 0; step < opt.MaxSteps; step++)
        {
            PruneMessages(messages, P.MaxCtx);

            if (!opt.Json) Console.Out.Write($"[step {step + 1}] ");
            var (msg, _) = await CallWithRetry(messages, opt, apiKey, OnModel);
            var text = ToStr(msg["content"]) ?? "";
            if (text.Length > 0 && !opt.Json) Console.WriteLine(text);

            var calls = ExtractToolCalls(msg);

            if (calls.Count == 0)
            {
                var assistantEntry = new JsonObject { ["role"] = "assistant", ["content"] = text.Length > 0 ? text : (JsonNode)null };
                messages.Add(assistantEntry);
                AppendSession(sf, assistantEntry);

                var doneLooks = Regex.IsMatch(text, "完了|完成|できた|済んだ|done|finish|作った|修正した", RegexOptions.IgnoreCase);
                if (!doneLooks && !didWork && talkCount < 2)
                {
                    talkCount++;
                    var isPlanning = Regex.IsMatch(text, "方針|計画|手順|作成し|作成する|実装し|実装する|まず|ステップ|TODO|todo|plan", RegexOptions.IgnoreCase);
                    var nudgeMsg = isPlanning
                        ? "（計画・方針を確認しました）では手順の最初のステップとして、read / write / bash のツールを呼び出して実装または事前確認を開始してください。段階的に1ステップ1ファイルずつ進めてください。"
                        : "（まだツールを使っていません）手を動かしてください。read / write / edit / bash のどれかで処理を実行してから進めてください。";
                    if (!opt.Json) Console.WriteLine($"  (nudge: {(isPlanning ? "計画受託→ツール実行誘導" : "ツール未使用を促す")})");
                    var userNudge = new JsonObject { ["role"] = "user", ["content"] = nudgeMsg };
                    messages.Add(userNudge);
                    AppendSession(sf, userNudge);
                    continue;
                }

                // E2Eスノーボール強制: コード変更後にテストスイートが通っていなければ完了を受理しない
                // @why: 緑ゲート(1回のbash)は「exit 0で終わった」ことしか見ず、undefined参照のような意味的バグを素通りさせる。コード変更→テスト全パスの完了条件を強制し、バグ→回帰テストの蓄積を促す。
                // @tags: SPEC, e2e-snowball, verification
                if (doneLooks && state.LastCodeChangeAt.HasValue &&
                    (!state.LastTestPassAt.HasValue || state.LastTestPassAt.Value < state.LastCodeChangeAt.Value))
                {
                    var nudgeMsg = "（E2Eスノーボール）コード変更後にテストが通っていません。test/ に回帰テストを追加し、プロジェクトのテストコマンド（node --test / npm test / pytest / go test / cargo test / dotnet test 等）を実行して全テストが exit 0 になるまで完了宣言はできません。失敗したらバグを再現するテストを書いてから修正せよ。";
                    if (!opt.Json) Console.WriteLine("  (nudge: E2Eスノーボール未検証→テスト実行を強制)");
                    var userNudge = new JsonObject { ["role"] = "user", ["content"] = nudgeMsg };
                    messages.Add(userNudge);
                    AppendSession(sf, userNudge);
                    continue;
                }

                var durationMs = (long)(DateTime.UtcNow - startTime).TotalMilliseconds;
                var summaryData = new JsonObject
                {
                    ["success"] = true,
                    ["steps"] = step + 1,
                    ["model"] = opt.Model,
                    ["serverUrl"] = web?.Url,
                    ["touchedFiles"] = new JsonArray(state.TouchedFiles.Select(f => (JsonNode)f).ToArray()),
                    ["browserErrors"] = new JsonArray(state.BrowserErrors.Select(e => (JsonNode)e.DeepClone()).ToArray()),
                    ["summary"] = text,
                    ["durationMs"] = durationMs,
                };
                try
                {
                    File.WriteAllText(Path.Combine(DATA_DIR, "last-run.json"),
                        summaryData.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
                }
                catch { }

                AppendCtxlog(ToStr(config["who"]), opt.Model, opt.Prompt, text, state.TouchedFiles, true, step + 1, durationMs);

                if (opt.Json)
                {
                    Console.WriteLine(summaryData.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
                }
                else
                {
                    Console.WriteLine($"[完了] ステップ数: {step + 1} ({durationMs / 1000.0:F1}s)");
                    if (web?.Url != null) Console.WriteLine($"  プレビュー: {web.Url}");
                    if (state.TouchedFiles.Count > 0)
                        Console.WriteLine($"  変更ファイル: {string.Join(", ", state.TouchedFiles)}");
                    if (state.BrowserErrors.Count > 0)
                        Console.WriteLine($"  [browser-error] 検知: {state.BrowserErrors.Count}件");
                }
                return 0;
            }

            // 迷走ガード
            var sig = string.Join("|", calls.Select(c => $"{c.Name}:{c.Raw}"));
            if (lastSigs.Count >= 4 && lastSigs.GetRange(lastSigs.Count - 4, 4).All(s => s == sig))
            {
                Console.Error.WriteLine("[迷走検出] 同一ツール呼び出しが4回連続。中断します。--resume で続行できます");
                return 0;
            }
            lastSigs.Add(sig);
            while (lastSigs.Count > 4) lastSigs.RemoveAt(0);

            // 複数tool_calls を含む1つの assistant メッセージを積む
            JsonArray toolCallsNode;
            if (msg["tool_calls"] is JsonArray existingCalls)
            {
                toolCallsNode = (JsonArray)existingCalls.DeepClone();
            }
            else
            {
                toolCallsNode = new JsonArray(calls.Select(c => (JsonNode)new JsonObject
                {
                    ["id"] = c.Id,
                    ["type"] = "function",
                    ["function"] = new JsonObject { ["name"] = c.Name, ["arguments"] = c.Raw },
                }).ToArray());
            }
            var assistantEntry2 = new JsonObject
            {
                ["role"] = "assistant",
                ["content"] = text.Length > 0 ? text : (JsonNode)null,
                ["tool_calls"] = toolCallsNode,
            };
            messages.Add(assistantEntry2);
            AppendSession(sf, assistantEntry2);

            // 各ツールを実行して tool メッセージを積む
            foreach (var c in calls)
            {
                var args = RepairArgs(c.Raw);

                // MCP ツール: 外部サーバーへ中継
                if (McpToolMap.TryGetValue(c.Name, out var mcpTool))
                {
                    if (opt.TestOnly)
                    {
                        var denied = new JsonObject { ["role"] = "tool", ["tool_call_id"] = c.Id, ["content"] = "(拒否: --test-only モード) MCPツールは使用できません" };
                        messages.Add(denied);
                        AppendSession(sf, denied);
                        continue;
                    }
                    string resultStr;
                    try { resultStr = await mcpTool.Client.CallTool(mcpTool.OrigName, args); }
                    catch (Exception e) { resultStr = $"(MCPエラー) {e.Message}"; }
                    didWork = true;
                    talkCount = 0;
                    if (!opt.Json) Console.WriteLine($"  [mcp] {c.Name}: {Clip(c.Raw, 80)}");
                    var toolEntry = new JsonObject { ["role"] = "tool", ["tool_call_id"] = c.Id, ["content"] = resultStr };
                    messages.Add(toolEntry);
                    AppendSession(sf, toolEntry);
                    // capture等のツール結果にPNGパスが含まれる場合、画像を次メッセージに添付（visionループ）
                    // @why: LLMがスクリーンショットを見て判断する「見て操作する」エディタ自動化を実現する
                    // @tags: SPEC, mcp, vision, education
                    TryAttachImage(resultStr, messages, sf);
                    continue;
                }

                if (c.Name == "bash" && !opt.Yes)
                {
                    var cmdText = ToStr(args["command"]) ?? "";
                    var okRun = AskYesNo($"\n❯ bash {cmdText}\n実行しますか? [y/N] ");
                    if (!okRun)
                    {
                        var toolEntry = new JsonObject { ["role"] = "tool", ["tool_call_id"] = c.Id, ["content"] = "(実行スキップ: ユーザーが拒否)" };
                        messages.Add(toolEntry);
                        AppendSession(sf, toolEntry);
                        continue;
                    }
                }

                var result = RunTool(c.Name, args, state, opt);
                didWork = true;
                talkCount = 0;
                if (!opt.Json) Console.WriteLine($"  [tool] {c.Name}: {Clip(c.Raw, 100)}");
                var toolEntry2 = new JsonObject { ["role"] = "tool", ["tool_call_id"] = c.Id, ["content"] = result };
                messages.Add(toolEntry2);
                AppendSession(sf, toolEntry2);
            }
        }

        var durationMs2 = (long)(DateTime.UtcNow - startTime).TotalMilliseconds;
        var maxStepsData = new JsonObject
        {
            ["success"] = false,
            ["steps"] = opt.MaxSteps,
            ["model"] = opt.Model,
            ["serverUrl"] = web?.Url,
            ["touchedFiles"] = new JsonArray(state.TouchedFiles.Select(f => (JsonNode)f).ToArray()),
            ["browserErrors"] = new JsonArray(state.BrowserErrors.Select(e => (JsonNode)e.DeepClone()).ToArray()),
            ["summary"] = "上限ステップ到達による中断",
            ["durationMs"] = durationMs2,
        };
        AppendCtxlog(ToStr(config["who"]), opt.Model, opt.Prompt, "上限ステップ到達", state.TouchedFiles, false, opt.MaxSteps, durationMs2);

        if (opt.Json)
        {
            Console.WriteLine(maxStepsData.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
        }
        else
        {
            Console.WriteLine($"[上限到達] {opt.MaxSteps} ステップ。--resume で続行してください。");
        }
        return 0;
    }
}
