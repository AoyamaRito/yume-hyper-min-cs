// @why: [2026-12-19] Unity の起動（ライセンス認証）なしで、実機 UnityEditor.dll のメタデータを検査し、
//       unity/McpBridge/Editor/McpBridge.cs の反射コード（LogEntries / LogEntry）が実機で正しく解決されるかを静的に証明する。
//       Unity の内部APIは版により改名されるため、ここで前提のズレを早期に検出する（実績: condition → message 改名の発見）。
// @tags: SPEC, unity, verification, green-gate, zero-dependency
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;

// 検査対象: インストール済みの全Unity Editor（Unity Hub の記録 → 標準パス）
var editors = new List<string>();
try
{
    var v2 = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "UnityHub", "editors-v2.json");
    if (File.Exists(v2))
    {
        using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(v2));
        foreach (var prop in doc.RootElement.EnumerateObject())
        {
            var loc = prop.Value.TryGetProperty("location", out var l) ? l.GetString() : null;
            if (!string.IsNullOrEmpty(loc) && Directory.Exists(loc)) editors.Add(loc);
        }
    }
}
catch { }
var hub = Path.Combine("C:\\", "Program Files", "Unity", "Hub", "Editor");
if (Directory.Exists(hub))
    foreach (var d in Directory.GetDirectories(hub)) if (!editors.Contains(d)) editors.Add(d);

if (editors.Count == 0)
{
    Console.WriteLine("[SKIP] Unity Editor が未検出。Unity Hub でインストール後に再実行してください（npm run test:unity-api）");
    return 2;
}

int fails = 0;
foreach (var editor in editors)
{
    var dll = Path.Combine(editor, "Editor", "Data", "Managed", "UnityEditor.dll");
    if (!File.Exists(dll))
    {
        Console.WriteLine($"[SKIP] {Path.GetFileName(editor)}: UnityEditor.dll なし");
        continue;
    }
    Console.WriteLine($"▶ {Path.GetFileName(editor)} の UnityEditor.dll をメタデータ検査");

    int localFails = 0;
    void Check(bool ok, string label) { Console.WriteLine($"  {(ok ? "OK" : "NG")} {label}"); if (!ok) localFails++; }

    await using var fs = new FileStream(dll, FileMode.Open, FileAccess.Read, FileShare.Read);
    using var pe = new PEReader(fs);
    var md = pe.GetMetadataReader();

    var leMethods = new HashSet<string>();
    var leMembers = new HashSet<string>();
    bool sawLogEntries = false, sawLogEntry = false;

    foreach (var tdh in md.TypeDefinitions)
    {
        var td = md.GetTypeDefinition(tdh);
        var ns = md.GetString(td.Namespace);
        var name = md.GetString(td.Name);
        if (ns != "UnityEditor") continue;
        if (name == "LogEntries")
        {
            sawLogEntries = true;
            foreach (var m in td.GetMethods()) leMethods.Add(md.GetString(md.GetMethodDefinition(m).Name));
        }
        if (name == "LogEntry" || name == "LogEntryStruct")
        {
            sawLogEntry = true;
            foreach (var f in td.GetFields()) leMembers.Add(md.GetString(md.GetFieldDefinition(f).Name));
            foreach (var p in td.GetProperties()) leMembers.Add(md.GetString(md.GetPropertyDefinition(p).Name));
        }
    }

    // McpBridge.cs の反射コードが前提とするAPI面
    Check(sawLogEntries, "LogEntries 型が存在する");
    Check(sawLogEntry, "LogEntry 型が存在する");
    Check(leMethods.Contains("GetCount"), "LogEntries.GetCount（必須）");
    Check(leMethods.Contains("StartGettingEntries") && leMethods.Contains("EndGettingEntries"), "StartGettingEntries / EndGettingEntries");
    Check(leMethods.Contains("GetEntryInternal") || leMethods.Contains("GetEntryAtCount") || leMethods.Contains("GetEntry"),
        "エントリ取得メソッド（GetEntryInternal / GetEntryAtCount / GetEntry のいずれか）");
    Check(leMethods.Contains("ClearEntries") || leMethods.Contains("Clear"), "クリア（ClearEntries / Clear のいずれか）");
    // 本文フィールドは版により改名される（旧: condition / 新: message）。どちらか一方でも成立すれば動く
    var bodyField = leMembers.Contains("condition") ? "condition" : leMembers.Contains("message") ? "message" : null;
    Check(bodyField != null, $"LogEntry 本文フィールド（condition または message）: {(bodyField ?? "なし")}");
    Check(leMembers.Contains("mode"), "LogEntry.mode（重大度）");
    Check(leMembers.Contains("file"), "LogEntry.file（発生源パス）");

    if (localFails == 0) Console.WriteLine("  → このEditorで反射前提はすべて成立");
    else Console.WriteLine($"  → {localFails} 件の前提が不成立（unity/McpBridge/Editor/McpBridge.cs の反射コードを見直せ）");
    fails += localFails;
}

Console.WriteLine(fails == 0 ? "\n[PASS] 全Editorで反射前提OK" : $"\n[FAIL] {fails} 件の前提が不成立");
return fails == 0 ? 0 : 1;
