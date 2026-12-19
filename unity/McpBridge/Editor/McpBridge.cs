// @why: [2026-12-19] v1.8.0-cs: 実用性向上。1) 正規表現JSONパースを内製MiniJsonに置換（数値・bool・ネスト・エスケープを正しく読む）。2) read_console op（LogEntries 反射→Editor.log フォールバック）でコンパイルエラーをAIに返し、「書く→refresh→エラー読む→直す」の緑ゲートループをAI内で完結させる。3) set_transform / add_component / delete_object を追加しシーン操作語彙を拡大。4) capture に mode:"game"（Playモード中のGame View全体・UI込み）を追加（ScreenCapture・遅延応答）。5) refresh_assets はコンパイル状態と read_console の指針を返す。
// @tags: SPEC, mcp, unity, education
//
// 導入: このファイルを Unity プロジェクトの Assets/McpBridge/Editor/ に置くと自動で待ち受け開始。
// 確認: メニュー Tools > MCP Bridge で状態ウィンドウを開ける。
// 検証: リポジトリの test/unity-compile-check.mjs が実UnityのRoslyn+DLLで本ファイルのコンパイルを検証する。

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace YumeMcp
{
    // @why: Editor起動・スクリプトリコンパイル後に自動で待ち受けを再開し、講義・デモ中の手順を減らすため
    [InitializeOnLoad]
    public static class McpBridgeBoot
    {
        static McpBridgeBoot()
        {
            McpBridgeServer.EnsureStarted();
            // @why: Unity API はメインスレッドでしか呼べないため、TCPスレッドは要求を積むだけで、update でメインスレッド処理する
            EditorApplication.update += McpBridgeServer.Pump;
        }
    }

    public class McpBridgeWindow : EditorWindow
    {
        [MenuItem("Tools/MCP Bridge")]
        static void Open()
        {
            GetWindow<McpBridgeWindow>("MCP Bridge");
        }

        void OnGUI()
        {
            GUILayout.Label("yume-hyper-min unity-bridge", EditorStyles.boldLabel);
            GUILayout.Space(4);
            EditorGUILayout.TextArea(McpBridgeServer.Status(), GUILayout.MinHeight(80));
            if (GUILayout.Button("待ち受けを再起動"))
            {
                McpBridgeServer.Restart();
            }
        }
    }

    internal static class McpBridgeServer
    {
        // @why: [2026-12-19] ポートを環境変数 UNITY_MCP_PORT で変更可能に（Unity複数起動・他ツールとの衝突対策）。アダプタ側（mcp/unity-bridge-*）も同じ環境変数を読む
        static readonly int Port = ReadPort();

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

        static TcpListener listener;
        static Thread acceptThread;
        static readonly object gate = new object();
        static readonly Queue<Req> pending = new Queue<Req>();
        static readonly Queue<Deferred> deferred = new Queue<Deferred>();
        static string status = "(未起動)";
        static string lastOp = "(なし)";
        static int handled;

        class Req
        {
            public TcpClient client;
            public string json;
        }

        // @why: ScreenCapture は次フレーム以降に実ファイルが現れるため、応答を数update遅らせてファイル確認後に返す
        class Deferred
        {
            public TcpClient client;
            public Func<string> produce;
        }

        public static string Status()
        {
            return status + $"\n処理済みリクエスト: {handled} 件 / 最後のop: {lastOp} / 遅延応答: {deferred.Count} 件";
        }

        public static void EnsureStarted()
        {
            if (listener == null) Start();
        }

        public static void Restart()
        {
            Stop();
            Start();
        }

        static void Start()
        {
            try
            {
                listener = new TcpListener(IPAddress.Loopback, Port);
                listener.Start();
                acceptThread = new Thread(AcceptLoop) { IsBackground = true };
                acceptThread.Start();
                status = $"待ち受け中 127.0.0.1:{Port}";
            }
            catch (Exception e)
            {
                status = "(起動失敗) " + e.Message;
                listener = null;
            }
        }

        static void Stop()
        {
            try { listener?.Stop(); } catch { }
            listener = null;
        }

        // TCPスレッド: 1接続=1リクエストのJSON 1行を受け取り、メインスレッドへ積むだけ
        static void AcceptLoop()
        {
            while (listener != null)
            {
                TcpClient client = null;
                try { client = listener.AcceptTcpClient(); }
                catch { break; }
                try
                {
                    client.ReceiveTimeout = 60000;
                    var reader = new StreamReader(client.GetStream(), new UTF8Encoding(false));
                    string line = reader.ReadLine();
                    if (!string.IsNullOrWhiteSpace(line))
                    {
                        lock (gate) pending.Enqueue(new Req { client = client, json = line });
                    }
                    else
                    {
                        client.Close();
                    }
                }
                catch
                {
                    try { client?.Close(); } catch { }
                }
            }
        }

        // メインスレッド: 積まれた要求を処理して応答を書き戻す（update毎に呼ばれる）
        public static void Pump()
        {
            // 1) 即時応答系リクエスト
            while (true)
            {
                Req req = null;
                lock (gate)
                {
                    if (pending.Count > 0) req = pending.Dequeue();
                }
                if (req == null) break;

                string resp;
                try
                {
                    var args = MiniJson.ParseObject(req.json);
                    lastOp = S(args, "op") ?? "(null)";
                    resp = HandleSafe(req, args);
                }
                catch (Exception e)
                {
                    resp = Resp(false, e.Message);
                }
                if (resp != null) WriteResp(req.client, resp);
            }

            // 2) 遅延応答（ファイル出力待ちなど）
            // @why: スナップショット方式。単純に再enqueueすると同一update内で同じDeferredを取り出し続ける無限ループになる
            List<Deferred> still = null;
            while (true)
            {
                Deferred d = null;
                lock (gate)
                {
                    if (deferred.Count > 0) d = deferred.Dequeue();
                }
                if (d == null) break;

                string resp = null;
                try { resp = d.produce(); }
                catch (Exception e) { resp = Resp(false, e.Message); }
                if (resp != null)
                {
                    WriteResp(d.client, resp);
                }
                else
                {
                    // produce() が null（＝まだ完了条件に届かない）は次updateで再判定するため保留。捨てると応答が永久に返らない
                    (still ??= new List<Deferred>()).Add(d);
                }
            }
            if (still != null)
            {
                lock (gate)
                {
                    foreach (var d in still) deferred.Enqueue(d);
                }
            }
        }

        static void WriteResp(TcpClient client, string resp)
        {
            try
            {
                var stream = client.GetStream();
                var bytes = new UTF8Encoding(false).GetBytes(resp + "\n");
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush();
            }
            catch (Exception e)
            {
                status = "(応答書込失敗) " + e.Message;
            }
            finally
            {
                try { client?.Close(); } catch { }
            }
        }

        // 戻り値が null の場合は要求側が遅延応答を登録済み（この呼び出しでは応答を書かない）
        static string HandleSafe(Req req, Dictionary<string, object> args)
        {
            try
            {
                string op = S(args, "op");
                if (string.IsNullOrEmpty(op)) return Resp(false, "op がありません");
                handled++;
                lastOp = op;
                switch (op)
                {
                    case "ping":
                        return Resp(true, "pong unity " + Application.unityVersion);

                    case "scene_info":
                        return SceneInfo(B(args, "all"));

                    case "create_primitive":
                        return CreatePrimitive(S(args, "type"), S(args, "name"), S(args, "pos"));

                    case "set_transform":
                        return SetTransform(S(args, "name"), S(args, "pos"), S(args, "rot"), S(args, "scale"));

                    case "add_component":
                        return AddComponentOp(S(args, "name"), S(args, "component"));

                    case "delete_object":
                        return DeleteObject(S(args, "name"));

                    case "set_play":
                    {
                        bool on = B(args, "on");
                        if (on && !EditorApplication.isPlaying) EditorApplication.isPlaying = true;
                        if (!on && EditorApplication.isPlaying) EditorApplication.isPlaying = false;
                        return Resp(true, EditorApplication.isPlaying ? "playing" : "stopped");
                    }

                    case "capture":
                        return Capture(req, S(args, "path"), S(args, "mode"));

                    case "refresh_assets":
                    {
                        // @why: エージェントがコードを書き換えた後の緑ゲート用。コンパイル状態と次アクション（read_consoleでエラー確認）を返す
                        AssetDatabase.Refresh();
                        return Resp(true, EditorApplication.isCompiling
                            ? "refresh OK (compiling... 数秒待って read_console levels:error でコンパイルエラーを確認せよ。なければ緑ゲート合格)"
                            : "refresh OK (compile complete)。read_console levels:error でエラー無しを確認せよ（エラー0件なら緑ゲート合格）");
                    }

                    case "read_console":
                        return ReadConsoleOp(S(args, "levels"), N(args, "max"), B(args, "clear"));

                    default:
                        return Resp(false, "不明なop: " + op + "（ping/scene_info/create_primitive/set_transform/add_component/delete_object/set_play/capture/refresh_assets/read_console）");
                }
            }
            catch (Exception e)
            {
                return Resp(false, e.Message);
            }
        }

        // ---------------------------------------------------------------- シーン操作

        static string SceneInfo(bool all)
        {
            var scene = EditorSceneManager.GetActiveScene();
            var sb = new StringBuilder();
            sb.Append("scene:").Append(string.IsNullOrEmpty(scene.path) ? "(untitled)" : scene.name).Append("\nobjects:");
            int budget = all ? 120 : 40;
            foreach (var go in scene.GetRootGameObjects())
            {
                if (budget <= 0) { sb.Append("\n(上限超過で省略)"); break; }
                AppendHierarchy(sb, go.transform, 0, ref budget);
            }
            return Resp(true, sb.ToString());
        }

        static void AppendHierarchy(StringBuilder sb, Transform t, int depth, ref int budget)
        {
            if (budget-- <= 0) return;
            sb.Append("\n").Append(' ', depth * 2).Append(t.name);
            if (!t.gameObject.activeInHierarchy) sb.Append(" (inactive)");
            for (int i = 0; i < t.childCount && budget > 0; i++)
                AppendHierarchy(sb, t.GetChild(i), depth + 1, ref budget);
        }

        static string CreatePrimitive(string type, string name, string pos)
        {
            var map = new Dictionary<string, PrimitiveType>(StringComparer.OrdinalIgnoreCase)
            {
                { "Cube", PrimitiveType.Cube },
                { "Sphere", PrimitiveType.Sphere },
                { "Cylinder", PrimitiveType.Cylinder },
                { "Capsule", PrimitiveType.Capsule },
                { "Plane", PrimitiveType.Plane },
            };
            if (string.IsNullOrEmpty(type) || !map.ContainsKey(type))
                return Resp(false, "type は Cube/Sphere/Cylinder/Capsule/Plane のどれかで指定してください");

            var v = ParseVec3(pos, "pos", true); // 空=原点を許す
            var go = GameObject.CreatePrimitive(map[type]);
            go.name = string.IsNullOrEmpty(name) ? type : name;
            go.transform.position = v;
            Undo.RegisterCreatedObjectUndo(go, "MCP create " + go.name);
            EditorSceneManager.MarkSceneDirty(EditorSceneManager.GetActiveScene());
            var p = go.transform.position;
            return Resp(true, $"作成 {go.name} at pos:{p.x},{p.y},{p.z}");
        }

        static string SetTransform(string name, string pos, string rot, string scale)
        {
            var go = FindOrError(name);
            Undo.RecordObject(go.transform, "MCP set_transform " + name);
            if (!string.IsNullOrEmpty(pos)) go.transform.localPosition = ParseVec3(pos, "pos", false);
            if (!string.IsNullOrEmpty(rot)) go.transform.localEulerAngles = ParseVec3(rot, "rot", false);
            if (!string.IsNullOrEmpty(scale)) go.transform.localScale = ParseVec3(scale, "scale", false);
            EditorSceneManager.MarkSceneDirty(EditorSceneManager.GetActiveScene());
            var t = go.transform;
            return Resp(true, $"transform更新 {name} pos:{t.localPosition.x},{t.localPosition.y},{t.localPosition.z} rot:{t.localEulerAngles.x},{t.localEulerAngles.y},{t.localEulerAngles.z} scale:{t.localScale.x},{t.localScale.y},{t.localScale.z}");
        }

        static string AddComponentOp(string name, string component)
        {
            var go = FindOrError(name);
            var type = ResolveComponentType(component);
            if (type == null)
                return Resp(false, $"コンポーネント型が見つからない: {component}（例: Rigidbody, BoxCollider, Light, AudioSource）");
            if (go.GetComponent(type) != null)
                return Resp(false, $"{name} には既に {component} が付いています");
            Undo.AddComponent(go, type);
            EditorSceneManager.MarkSceneDirty(EditorSceneManager.GetActiveScene());
            return Resp(true, $"{name} に {type.FullName} を追加");
        }

        static string DeleteObject(string name)
        {
            var go = FindOrError(name);
            Undo.DestroyObjectImmediate(go);
            EditorSceneManager.MarkSceneDirty(EditorSceneManager.GetActiveScene());
            return Resp(true, $"削除 {name}");
        }

        static GameObject FindOrError(string name)
        {
            if (string.IsNullOrEmpty(name)) throw new Exception("name が空です");
            var go = GameObject.Find(name);
            if (go == null) throw new Exception($"オブジェクトが見つからない: {name}（scene_info で名前を確認せよ）");
            return go;
        }

        // コンポーネント型の解決: まずUnityEngine/Assembly-CSharp配下の名前空間付き → ダメなら素名で全走査
        static Type ResolveComponentType(string name)
        {
            if (string.IsNullOrEmpty(name)) return null;
            var t = TryType(name) ?? TryType("UnityEngine." + name);
            if (t != null && typeof(Component).IsAssignableFrom(t)) return t;
            foreach (var asm in AppDomain.CurrentDomain.GetAssemblies())
            {
                if (asm.IsDynamic) continue;
                var an = asm.GetName().Name ?? "";
                if (!(an.StartsWith("UnityEngine") || an.StartsWith("Unity.") || an.StartsWith("Assembly-CSharp"))) continue;
                try
                {
                    foreach (var ct in asm.GetExportedTypes())
                    {
                        if (ct.Name == name && typeof(Component).IsAssignableFrom(ct)) return ct;
                    }
                }
                catch { }
            }
            return null;
        }

        static Type TryType(string fullName)
        {
            foreach (var asm in AppDomain.CurrentDomain.GetAssemblies())
            {
                if (asm.IsDynamic) continue;
                try
                {
                    var t = asm.GetType(fullName, false);
                    if (t != null) return t;
                }
                catch { }
            }
            return null;
        }

        // ---------------------------------------------------------------- capture

        // @why: スクショを見ながらエディタを操作するvisionループの核。mode:"game"（Playモード中）は ScreenCapture で Game View 全体（UI込み）を撮る。それ以外は Camera.main を自分の RenderTexture に描いて同期取得する（ScreenCapture はフレーム遅延があり同期応答できないため）
        // @tags: SPEC, mcp, unity, vision, education
        static string Capture(Req req, string pathBase, string mode)
        {
            if (mode == "game")
            {
                if (!EditorApplication.isPlaying)
                    return Resp(false, "mode:game はPlayモード中のみ使える。先に set_play on:true を呼べ（Playモードでなければ通常captureを代用する）");
                var rel = "Captures/" + SanitizeName(pathBase) + "-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".png";
                ScreenCapture.CaptureScreenshot(rel); // 次フレーム以降に書かれる
                // @why: デッドラインは実時間ベース。Editorはバックグラウンドでupdateが約4fpsまで落ちるため、tick数依存だと環境でタイムアウト挙動が変わる。ブリッジ側はcaptureのみ60秒待つ
                var started = DateTime.UtcNow;
                deferred.Enqueue(new Deferred
                {
                    client = req.client,
                    produce = () =>
                    {
                        var abs = Path.GetFullPath(rel);
                        if (File.Exists(abs)) return Resp(true, "game:" + abs.Replace("\\", "/"));
                        if ((DateTime.UtcNow - started).TotalSeconds > 45)
                            return Resp(false, "(capture game timeout) Game View が表示されているか確認してください");
                        return null;
                    },
                });
                return null; // 遅延応答
            }
            return CaptureCamera(pathBase);
        }

        static string SanitizeName(string s)
        {
            if (string.IsNullOrEmpty(s)) return "capture";
            var sb = new StringBuilder();
            foreach (var ch in s) sb.Append(char.IsLetterOrDigit(ch) || ch == '-' || ch == '_' ? ch : '_');
            return sb.ToString();
        }

        static string CaptureCamera(string pathBase)
        {
            var cam = Camera.main;
            if (cam == null)
                return Resp(false, "Camera.main がありません（シーンに MainCamera タグのカメラを置いてください）");
            const int w = 1280, h = 720;
            var rt = new RenderTexture(w, h, 24);
            Texture2D tex = null;
            var oldTarget = cam.targetTexture;
            byte[] pngBytes;
            try
            {
                cam.targetTexture = rt;
                cam.Render();
                RenderTexture.active = rt;
                tex = new Texture2D(w, h, TextureFormat.RGB24, false);
                tex.ReadPixels(new Rect(0, 0, w, h), 0, 0);
                tex.Apply();
                pngBytes = tex.EncodeToPNG();
            }
            finally
            {
                // @why: 例外時もカメラ/RT/アクティブ状態を必ず復元する（Editorの描画を壊さない）
                RenderTexture.active = null;
                cam.targetTexture = oldTarget;
                rt.Release();
                if (tex != null) UnityEngine.Object.DestroyImmediate(tex);
            }
            var dir = Path.Combine(Directory.GetCurrentDirectory(), "Captures");
            Directory.CreateDirectory(dir);
            var stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss");
            var file = Path.Combine(dir, SanitizeName(pathBase) + "-" + stamp + ".png");
            File.WriteAllBytes(file, pngBytes);
            return Resp(true, file.Replace("\\", "/"));
        }

        // ---------------------------------------------------------------- コンソール読み取り

        // @why: 「書く→refresh→エラーを読む→直す」をAI内で完結させる。Unity の LogEntries は内部APIで版により形状が違うため、複数パターンを試し、全滅時は Editor.log の error CS 行へフォールバックする
        // @tags: SPEC, mcp, unity, green-gate
        // @note: タプルは Unity のBCL構成で ValueTuple 参照が揺れるため使わず、Entry クラスで返す
        sealed class Entry
        {
            public string Sev;
            public string Text;
        }

        static string ReadConsoleOp(string levels, double? maxD, bool clear)
        {
            int max = maxD.HasValue && maxD.Value > 0 ? Math.Min((int)maxD.Value, 200) : 20;
            var wanted = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (string.IsNullOrEmpty(levels)) { wanted.Add("error"); wanted.Add("warning"); wanted.Add("log"); }
            else foreach (var lv in levels.Split(',')) if (lv.Trim().Length > 0) wanted.Add(lv.Trim());

            var entries = TryReadViaLogEntries(400); // (severity, text)
            string via;
            if (entries != null) via = "console";
            else { via = "editor.log(フォールバック: error系のみ取得可)"; entries = ReadEditorLogErrors(); }

            if (clear) ClearConsole();

            var outLines = new List<string>();
            int errors = 0, warnings = 0;
            foreach (var e in entries)
            {
                if (e.Sev == "error") errors++;
                else if (e.Sev == "warning") warnings++;
                if (!wanted.Contains(e.Sev)) continue;
                var one = e.Text.Replace("\r", " ").Replace("\n", " / ");
                if (one.Length > 300) one = one.Substring(0, 300) + "…";
                outLines.Add($"[{e.Sev}] {one}");
            }
            if (outLines.Count > max) outLines = outLines.GetRange(outLines.Count - max, max);
            var summary = $"({via}) 表示中 {outLines.Count} 件 / 全体: error {errors} 件, warning {warnings} 件";
            if (outLines.Count == 0) return Resp(true, summary + "\n該当なし");
            return Resp(true, summary + "\n" + string.Join("\n", outLines));
        }

        // LogEntries は内部API。版により GetEntryInternal / GetEntryAtCount 等が違うため複数パターンを試す
        static List<Entry> TryReadViaLogEntries(int limit)
        {
            try
            {
                var asm = typeof(EditorWindow).Assembly;
                var le = asm.GetType("UnityEditor.LogEntries");
                if (le == null) return null;
                var BF = BindingFlags.Public | BindingFlags.Static;
                var miCount = le.GetMethod("GetCount", BF);
                if (miCount == null) return null;
                var miStart = le.GetMethod("StartGettingEntries", BF);
                var miEnd = le.GetMethod("EndGettingEntries", BF);
                var entryType = asm.GetType("UnityEditor.LogEntry");
                var miInternal = le.GetMethod("GetEntryInternal", BF);
                var miAtCount = le.GetMethod("GetEntryAtCount", BF);

                miStart?.Invoke(null, null);
                int count = (int)miCount.Invoke(null, null);
                var list = new List<Entry>();
                int from = Math.Max(0, count - limit);
                for (int i = from; i < count; i++)
                {
                    object entry = null;
                    if (miInternal != null && entryType != null)
                    {
                        var inst = Activator.CreateInstance(entryType);
                        miInternal.Invoke(null, new[] { (object)i, inst });
                        entry = inst;
                    }
                    else if (miAtCount != null)
                    {
                        entry = miAtCount.Invoke(null, new object[] { i });
                    }
                    else break;
                    if (entry == null) break;

                    // @why: [2026-12-19] 実機Unity 6000.7.1f1 のメタデータ検証で発見： 新しめのUnityでは本文フィールドが condition から message に改名されている。両方を試す（旧版互換）
                    string cond = ReadMemberString(entry, "condition") ?? ReadMemberString(entry, "message");
                    int mode = ReadMemberInt(entry, "mode");
                    string file = ReadMemberString(entry, "file");
                    var text = string.IsNullOrEmpty(file) ? cond : $"{cond}  ({file})";
                    list.Add(new Entry { Sev = SeverityOf(cond, mode), Text = text ?? "" });
                }
                miEnd?.Invoke(null, null);
                return list;
            }
            catch
            {
                return null; // 版差・例外時は Editor.log フォールバックへ
            }
        }

        static string ReadMemberString(object o, string name)
        {
            var t = o.GetType();
            var f = t.GetField(name, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance);
            if (f != null) return f.GetValue(o) as string;
            var p = t.GetProperty(name, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance);
            return p != null ? p.GetValue(o) as string : null;
        }

        static int ReadMemberInt(object o, string name)
        {
            var t = o.GetType();
            var f = t.GetField(name, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance);
            if (f != null)
            {
                var v = f.GetValue(o);
                if (v is int i) return i;
                try { return Convert.ToInt32(v); } catch { return 0; }
            }
            var p = t.GetProperty(name, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance);
            if (p != null) { try { return Convert.ToInt32(p.GetValue(o)); } catch { return 0; } }
            return 0;
        }

        // @why: mode のビット割当は版により揺れるため、ビット推定と文字列ヒューリスティクスの両方を使う（raw値は応答に含めない・誤判定時は文字列で拾う）
        static string SeverityOf(string cond, int mode)
        {
            string label;
            if ((mode & 1) != 0) label = "error";
            else if ((mode & 4) != 0) label = "warning";
            else label = "log";
            var low = (cond ?? "").ToLowerInvariant();
            if (low.Contains("error cs") || low.Contains("exception") || low.Contains("error:")) label = "error";
            else if (low.Contains("warning cs") || low.Contains("warning:")) label = label == "log" ? "warning" : label;
            return label;
        }

        static void ClearConsole()
        {
            try
            {
                var le = typeof(EditorWindow).Assembly.GetType("UnityEditor.LogEntries");
                if (le == null) return;
                var m = le.GetMethod("ClearEntries", BindingFlags.Public | BindingFlags.Static)
                     ?? le.GetMethod("Clear", BindingFlags.Public | BindingFlags.Static);
                m?.Invoke(null, null);
            }
            catch { }
        }

        // @why: LogEntries の反射が版違いで失敗した場合の保険。コンパイルエラーは Editor.log に「error CS」として出るので、そこから拾えば版に依存しない
        static List<Entry> ReadEditorLogErrors()
        {
            try
            {
                string path;
                if (Application.platform == RuntimePlatform.WindowsEditor)
                    path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Unity", "Editor", "Editor.log");
                else
                    path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Library", "Logs", "Unity", "Editor.log");
                if (!File.Exists(path)) return new List<Entry>();
                using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                using var sr = new StreamReader(fs);
                var all = new List<string>();
                string line;
                while ((line = sr.ReadLine()) != null) all.Add(line);
                int start = Math.Max(0, all.Count - 800);
                var res = new List<Entry>();
                for (int i = start; i < all.Count; i++)
                {
                    var l = all[i];
                    if (l.Contains("error CS") || l.Contains("warning CS") || l.Contains("Scripts have compiler errors"))
                        res.Add(new Entry { Sev = l.Contains("warning CS") ? "warning" : "error", Text = l });
                }
                return res;
            }
            catch
            {
                return new List<Entry>();
            }
        }

        // ---------------------------------------------------------------- 値のパース

        // @why: pos:x,y,z のドメインタグ形式（ハーネス規約と整合）を受け取る。素の "x,y,z" も許容。読めない場合は黙って原点にせずエラーで返す（座標ミスの隠蔽防止）
        static Vector3 ParseVec3(string tag, string key, bool allowEmpty)
        {
            if (string.IsNullOrEmpty(tag))
            {
                if (allowEmpty) return Vector3.zero;
                throw new Exception(key + " が空です");
            }
            var s = tag;
            int colon = s.IndexOf(':');
            if (colon >= 0) s = s.Substring(colon + 1);
            var parts = s.Split(',');
            if (parts.Length != 3)
                throw new Exception($"{key} は {key}:x,y,z の形式で指定してください（例: {key}:0,1,0） 受け取った値: {tag}");
            float x = ParseFloatOrThrow(parts[0], key, tag);
            float y = ParseFloatOrThrow(parts[1], key, tag);
            float z = ParseFloatOrThrow(parts[2], key, tag);
            return new Vector3(x, y, z);
        }

        static float ParseFloatOrThrow(string s, string key, string tag)
        {
            if (!float.TryParse(s.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var v))
                throw new Exception($"{key} の数値が読めません: 「{s}」（受け取った値: {tag}）");
            return v;
        }

        // ---------------------------------------------------------------- 簡易アクセサ

        static string S(Dictionary<string, object> d, string k)
        {
            if (d != null && d.TryGetValue(k, out var v) && v != null)
            {
                if (v is string s) return s;
                if (v is bool b) return b ? "true" : "false";
                if (v is double n) return n.ToString("R", CultureInfo.InvariantCulture);
                return v.ToString();
            }
            return null;
        }

        static bool B(Dictionary<string, object> d, string k)
        {
            if (d != null && d.TryGetValue(k, out var v))
            {
                if (v is bool b) return b;
                if (v is string s) return s == "true" || s == "1" || s == "on";
                if (v is double n) return n != 0;
            }
            return false;
        }

        static double? N(Dictionary<string, object> d, string k)
        {
            if (d != null && d.TryGetValue(k, out var v))
            {
                if (v is double n) return n;
                if (v is string s && double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var p)) return p;
            }
            return null;
        }

        // ---------------------------------------------------------------- 応答シリアライズ

        static string Resp(bool ok, string data)
        {
            return "{\"ok\":" + (ok ? "true" : "false") + ",\"data\":\"" + Escape(data) + "\"}";
        }

        static string Escape(string s)
        {
            if (s == null) return "";
            var sb = new StringBuilder(s.Length + 16);
            foreach (var ch in s)
            {
                switch (ch)
                {
                    case '\\': sb.Append("\\\\"); break;
                    case '"': sb.Append("\\\""); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (ch < 0x20) sb.Append("\\u").Append(((int)ch).ToString("x4"));
                        else sb.Append(ch);
                        break;
                }
            }
            return sb.ToString();
        }
    }

    // ---------------------------------------------------------------- 内製ミニJSONパーサ
    // @why: 正規表現による素朴な抽出は数値・bool・ネスト・エスケープに弱く、ツール追加時に学生が必ず詰まるため。依存ゼロのまま最小限のRFC的パーサに置き換えた
    // @tags: SPEC, json, education
    internal static class MiniJson
    {
        public static Dictionary<string, object> ParseObject(string s)
        {
            int i = 0;
            var v = ParseValue(s, ref i);
            var dict = v as Dictionary<string, object>;
            if (dict == null) throw new Exception("リクエストがJSONオブジェクトでない");
            SkipWs(s, ref i);
            if (i < s.Length) throw new Exception("JSONの後に余分な文字がある");
            return dict;
        }

        static void SkipWs(string s, ref int i)
        {
            while (i < s.Length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n')) i++;
        }

        static object ParseValue(string s, ref int i)
        {
            SkipWs(s, ref i);
            if (i >= s.Length) throw new Exception("JSONが途中で終わっている");
            switch (s[i])
            {
                case '{': return ParseObj(s, ref i);
                case '[': return ParseArr(s, ref i);
                case '"': return ParseStr(s, ref i);
                case 't': Word(s, ref i, "true"); return true;
                case 'f': Word(s, ref i, "false"); return false;
                case 'n': Word(s, ref i, "null"); return null;
                default: return ParseNum(s, ref i);
            }
        }

        static Dictionary<string, object> ParseObj(string s, ref int i)
        {
            var d = new Dictionary<string, object>();
            i++; SkipWs(s, ref i);
            if (i < s.Length && s[i] == '}') { i++; return d; }
            while (true)
            {
                SkipWs(s, ref i);
                if (i >= s.Length || s[i] != '"') throw new Exception("オブジェクトのキーは文字列でなければならない");
                var key = ParseStr(s, ref i);
                SkipWs(s, ref i);
                if (i >= s.Length || s[i] != ':') throw new Exception("キーの後に : がない");
                i++;
                d[key] = ParseValue(s, ref i);
                SkipWs(s, ref i);
                if (i >= s.Length) throw new Exception("オブジェクトが閉じられていない");
                if (s[i] == ',') { i++; continue; }
                if (s[i] == '}') { i++; return d; }
                throw new Exception("オブジェクト区切りが不正");
            }
        }

        static List<object> ParseArr(string s, ref int i)
        {
            var a = new List<object>();
            i++; SkipWs(s, ref i);
            if (i < s.Length && s[i] == ']') { i++; return a; }
            while (true)
            {
                a.Add(ParseValue(s, ref i));
                SkipWs(s, ref i);
                if (i >= s.Length) throw new Exception("配列が閉じられていない");
                if (s[i] == ',') { i++; continue; }
                if (s[i] == ']') { i++; return a; }
                throw new Exception("配列区切りが不正");
            }
        }

        static string ParseStr(string s, ref int i)
        {
            var sb = new StringBuilder();
            i++; // 開きクォート
            while (i < s.Length)
            {
                char c = s[i++];
                if (c == '"') return sb.ToString();
                if (c == '\\')
                {
                    if (i >= s.Length) throw new Exception("エスケープが途中で終わっている");
                    char e = s[i++];
                    switch (e)
                    {
                        case '"': sb.Append('"'); break;
                        case '\\': sb.Append('\\'); break;
                        case '/': sb.Append('/'); break;
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'u':
                            if (i + 4 > s.Length) throw new Exception("\\u の桁が足りない");
                            sb.Append((char)Convert.ToInt32(s.Substring(i, 4), 16));
                            i += 4;
                            break;
                        default: throw new Exception("不明なエスケープ: \\" + e);
                    }
                }
                else sb.Append(c);
            }
            throw new Exception("文字列が閉じられていない");
        }

        static object ParseNum(string s, ref int i)
        {
            int start = i;
            while (i < s.Length && "-+.eE0123456789".IndexOf(s[i]) >= 0) i++;
            if (start == i) throw new Exception("読めない文字: " + (i < s.Length ? s[i].ToString() : "(終端)"));
            return double.Parse(s.Substring(start, i - start), NumberStyles.Float, CultureInfo.InvariantCulture);
        }

        static void Word(string s, ref int i, string w)
        {
            if (i + w.Length > s.Length || s.Substring(i, w.Length) != w) throw new Exception("リテラルが不正");
            i += w.Length;
        }
    }
}
