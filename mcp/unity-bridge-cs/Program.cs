// @why: [2026-12-19] v1.8.0-cs: Node を使わない Unity ブリッジ。講義の「Node不要で動く」を Unity デモでも成立させるため、mcp/unity-bridge-server.mjs（Node版アダプタ）と同じ MCP stdio プロトコルを C#/.NET 8 の標準機能だけで実装した。Editor側プラグイン（unity/McpBridge/Editor/McpBridge.cs）が 127.0.0.1:7777 でTCP待ち受けし、本サーバーが stdio JSON-RPC ↔ TCP を中継する。
// @tags: SPEC, mcp, unity, zero-dependency, education
//
// 使い方（ハーネス側）:
//   dotnet build mcp/unity-bridge-cs
//   dotnet run -- --mcp "dotnet run --project mcp/unity-bridge-cs --no-build" --yes "Cube を pos:0,1,0 に作って scene_info で確認して"
//
// 注意: stdout は JSON-RPC 専用。ログは一切 stdout に出さない（stdio プロトコル破壊防止）。

using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

internal static class Program
{
    const string Host = "127.0.0.1";
    // @why: Unity複数起動・衝突対策。Editor側プラグインと同じ UNITY_MCP_PORT 環境変数で変更できる（Node版ブリッジと同じ挙動）
    static readonly int Port = ReadPort();
    const int TimeoutMs = 20000;
    // @why: [2026-12-19] capture は Editor 側で最大45秒待つ遅延応答のため、captureのみ60秒待つ（Node版ブリッジと同じ挙動）
    const int TimeoutCaptureMs = 60000;
    const string ServerName = "yume-unity-bridge-cs";
    const string ServerVersion = "1.8.0";

    // @why: mcp/unity-bridge-server.mjs と同じツール面を提供する。op名はEditor側プラグインの実装に対応
    sealed record Tool(string Op, string Description, string Schema);

    static readonly Dictionary<string, Tool> Tools = new()
    {
        ["editor_ping"] = new Tool("ping",
            "Unity Editor との接続を確認する（ブリッジ動作確認の最初の一歩）",
            "{\"type\":\"object\",\"properties\":{}}"),
        ["scene_info"] = new Tool("scene_info",
            "現在のシーン名とヒエラルキーを取得する。all:true で子階層も含める（省略時は直下のみ）",
            "{\"type\":\"object\",\"properties\":{\"all\":{\"type\":\"boolean\",\"description\":\"true で子階層も含めて返す\"}}}"),
        ["create_primitive"] = new Tool("create_primitive",
            "シーンに基本形状を作成する。type: Cube/Sphere/Cylinder/Capsule/Plane。pos は pos:x,y,z のドメインタグ形式",
            "{\"type\":\"object\",\"properties\":{\"type\":{\"type\":\"string\",\"enum\":[\"Cube\",\"Sphere\",\"Cylinder\",\"Capsule\",\"Plane\"]},\"name\":{\"type\":\"string\"},\"pos\":{\"type\":\"string\",\"description\":\"pos:x,y,z（例: pos:0,1,0）\"}},\"required\":[\"type\"]}"),
        ["set_transform"] = new Tool("set_transform",
            "指定名のオブジェクトの位置・回転・スケールを設定する（未指定の軸系は現状維持）",
            "{\"type\":\"object\",\"properties\":{\"name\":{\"type\":\"string\",\"description\":\"オブジェクト名（scene_info で確認できる）\"},\"pos\":{\"type\":\"string\",\"description\":\"pos:x,y,z（例: pos:0,1,0）\"},\"rot\":{\"type\":\"string\",\"description\":\"rot:x,y,z（オイラー角・度数法）\"},\"scale\":{\"type\":\"string\",\"description\":\"scale:x,y,z\"}},\"required\":[\"name\"]}"),
        ["add_component"] = new Tool("add_component",
            "指定名のオブジェクトにコンポーネントを追加する（例: Rigidbody, BoxCollider, Light, AudioSource）",
            "{\"type\":\"object\",\"properties\":{\"name\":{\"type\":\"string\"},\"component\":{\"type\":\"string\",\"description\":\"コンポーネント型名（UnityEngine配下またはAssembly-CSharpのクラス名）\"}},\"required\":[\"name\",\"component\"]}"),
        ["delete_object"] = new Tool("delete_object",
            "指定名のオブジェクトを削除する（Undo可能）",
            "{\"type\":\"object\",\"properties\":{\"name\":{\"type\":\"string\"}},\"required\":[\"name\"]}"),
        ["set_play"] = new Tool("set_play",
            "再生モードを切り替える。on: true で再生開始、false で停止",
            "{\"type\":\"object\",\"properties\":{\"on\":{\"type\":\"boolean\"}},\"required\":[\"on\"]}"),
        ["capture"] = new Tool("capture",
            "スクリーンショットをPNG保存して絶対パスを返す。画像はハーネスが自動でLLMに添付される。mode:'game' はPlayモード中のGame View全体（uGUI込み）。省略時はCamera.main視点（Overlay UIは写らない）",
            "{\"type\":\"object\",\"properties\":{\"path\":{\"type\":\"string\"},\"mode\":{\"type\":\"string\",\"enum\":[\"camera\",\"game\"],\"description\":\"camera=Camera.main視点(既定), game=Game View全体(Playモード中のみ)\"}},\"required\":[]}"),
        ["refresh_assets"] = new Tool("refresh_assets",
            "Assetデータベースを更新してスクリプトのコンパイル結果を反映させる。返答の指示に従い read_console でコンパイルエラーを確認せよ",
            "{\"type\":\"object\",\"properties\":{}}"),
        ["read_console"] = new Tool("read_console",
            "Unityコンソールのログを読む。コード変更後の緑ゲートでは levels:error でコンパイルエラー(error CS…)を確認し、あれば自力で修正する。clear:true で読んだ後にログを消せる",
            "{\"type\":\"object\",\"properties\":{\"levels\":{\"type\":\"string\",\"description\":\"カンマ区切り: error/warning/log（省略時は全部）\"},\"max\":{\"type\":\"number\",\"description\":\"最大取得件数（既定20・上限200）\"},\"clear\":{\"type\":\"boolean\",\"description\":\"読んだ後にコンソールをクリアする\"}},\"required\":[]}"),
    };

    static int ReadPort()
    {
        try
        {
            var s = Environment.GetEnvironmentVariable("UNITY_MCP_PORT");
            if (int.TryParse(s, out var p) && p > 0 && p < 65536) return p;
        }
        catch { }
        return 7777;
    }

    static int Main()
    {
        try { Console.OutputEncoding = Encoding.UTF8; } catch { }
        // 標準入力のUTF-8を確実に読む
        using var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        string line;
        while ((line = stdin.ReadLine()) != null)
        {
            line = line.Trim();
            if (line.Length == 0) continue;

            JsonObject msg;
            try
            {
                if (JsonNode.Parse(line) is not JsonObject o) continue;
                msg = o;
            }
            catch { continue; } // 壊れた行は黙って捨てる（mcp-kit.mjs と同じ）

            var id = msg["id"];
            if (id == null) continue; // 通知は無視

            var method = msg["method"]?.ToString() ?? "";
            if (method == "initialize")
            {
                Send(new JsonObject
                {
                    ["jsonrpc"] = "2.0",
                    ["id"] = id.DeepClone(),
                    ["result"] = new JsonObject
                    {
                        ["protocolVersion"] = "2024-11-05",
                        ["capabilities"] = new JsonObject { ["tools"] = new JsonObject() },
                        ["serverInfo"] = new JsonObject { ["name"] = ServerName, ["version"] = ServerVersion },
                    },
                });
            }
            else if (method == "tools/list")
            {
                var arr = new JsonArray();
                foreach (var (name, t) in Tools)
                {
                    arr.Add(new JsonObject
                    {
                        ["name"] = name,
                        ["description"] = t.Description,
                        ["inputSchema"] = JsonNode.Parse(t.Schema),
                    });
                }
                Send(new JsonObject { ["jsonrpc"] = "2.0", ["id"] = id.DeepClone(), ["result"] = new JsonObject { ["tools"] = arr } });
            }
            else if (method == "tools/call")
            {
                var toolName = msg["params"]?["name"]?.ToString();
                var args = msg["params"]?["arguments"] as JsonObject ?? new JsonObject();
                string text;
                if (toolName == null || !Tools.TryGetValue(toolName, out var tool))
                    text = $"(不明ツール) {toolName}";
                else
                    text = UnityCall(tool.Op, args).GetAwaiter().GetResult();
                Send(new JsonObject
                {
                    ["jsonrpc"] = "2.0",
                    ["id"] = id.DeepClone(),
                    ["result"] = new JsonObject
                    {
                        ["content"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = text }),
                    },
                });
            }
            else
            {
                Send(new JsonObject { ["jsonrpc"] = "2.0", ["id"] = id.DeepClone(), ["result"] = new JsonObject() });
            }
        }
        return 0;
    }

    static void Send(JsonObject obj)
    {
        try { Console.Out.Write(obj.ToJsonString() + "\n"); Console.Out.Flush(); } catch { }
    }

    // Editor側プラグインへ JSON 1行を送り、JSON 1行の応答を受け取る（mcp/unity-bridge-server.mjs の unityCall と同じ挙動）
    static async Task<string> UnityCall(string op, JsonObject args)
    {
        var payload = new JsonObject { ["op"] = op };
        foreach (var kv in args) payload[kv.Key] = kv.Value?.DeepClone();
        var timeoutMs = op == "capture" ? TimeoutCaptureMs : TimeoutMs;

        try
        {
            using var client = new TcpClient();
            using var cts = new CancellationTokenSource(timeoutMs);
            await client.ConnectAsync(Host, Port, cts.Token);
            await using var stream = client.GetStream();

            var reqBytes = new UTF8Encoding(false).GetBytes(payload.ToJsonString() + "\n");
            await stream.WriteAsync(reqBytes, cts.Token);
            await stream.FlushAsync(cts.Token);

            var buf = new MemoryStream();
            var chunk = new byte[4096];
            while (true)
            {
                int n = await stream.ReadAsync(chunk, 0, chunk.Length, cts.Token);
                if (n <= 0) break;
                int nl = Array.IndexOf(chunk, (byte)'\n', 0, n);
                if (nl >= 0) { buf.Write(chunk, 0, nl); break; }
                buf.Write(chunk, 0, n);
                if (buf.Length > 1_000_000) break;
            }
            // @why: 応答はUTF-8（日本語のシーン名・エラー文を含む）。1バイトずつ(char)にするとマルチバイトが化けるため、バイト列で受けてから一括デコードする
            var respLine = new UTF8Encoding(false).GetString(buf.ToArray()).Trim();
            if (respLine.Length == 0) return "(Unityエラー) 応答が空でした";
            if (JsonNode.Parse(respLine) is not JsonObject res)
                return $"(Unityエラー) 応答がJSONでない: {(respLine.Length > 80 ? respLine.Substring(0, 80) : respLine)}";
            var ok = res["ok"]?.GetValue<bool>() ?? false;
            var data = res["data"]?.ToString() ?? "(成功)";
            return ok ? data : $"(Unityエラー) {data}";
        }
        catch (OperationCanceledException)
        {
            return $"(Unityタイムアウト({timeoutMs}ms)) Editor側の応答がありません";
        }
        catch (SocketException)
        {
            return "(Unity未接続) Unity Editor で Tools > MCP Bridge を開いて待ち受けてください";
        }
        catch (Exception e)
        {
            return $"(Unityエラー) {e.Message}";
        }
    }
}
