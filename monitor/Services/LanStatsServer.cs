using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;
using LocalAideMonitor.Models;

namespace LocalAideMonitor.Services;

public sealed class LanStatsServer : IDisposable
{
    private readonly TelemetryStore _store;
    private readonly int _port;
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(2) };
    private readonly CancellationTokenSource _cts = new();
    private TcpListener? _listener;

    private GpuInfo _latestGpu = new();
    private List<OllamaModelInfo> _latestModels = new();
    private bool _ollamaOnline;

    private const string TrainingStatusPath = @"A:\qwen4-lora\state\training-status.json";
    private const string ContinuousModePath = @"A:\qwen4-lora\state\continuous-mode.json";
    private const string ContinuousMetricsPath = @"A:\qwen4-lora\state\continuous-metrics.json";
    private const string StopFlagPath = @"A:\qwen4-lora\state\stop-requested.flag";
    private const string ActiveModelPath = @"A:\qwen4-lora\state\active-model.json";
    private const string TrainingScriptPath = @"A:\qwen4-lora\run-training.ps1";
    private const string TrainingWorkDir = @"A:\qwen4-lora";
    private const string TrainingLogsDir = @"A:\qwen4-lora\logs";
    private readonly object _trainLock = new();
    private readonly LossHistoryStore _lossHistory = new(isServerHost: true);
    private int _launchedTrainPid;

    public LossHistoryStore LossHistory => _lossHistory;
    private static readonly JsonSerializerOptions _jsonOpts = new()
    {
        PropertyNameCaseInsensitive = true,
        NumberHandling = JsonNumberHandling.AllowReadingFromString
    };

    public LanStatsServer(TelemetryStore store, int port = 11435)
    {
        _store = store;
        _port = port;
    }

    public bool IsRunning => _listener != null;

    public void Start()
    {
        try
        {
            _listener = new TcpListener(IPAddress.Any, _port);
            _listener.Start();
            _ = Task.Run(() => AcceptLoopAsync(_cts.Token));
        }
        catch
        {
            _listener = null;
        }
        _ = Task.Run(() => HardwarePollLoopAsync(_cts.Token));
        _ = Task.Run(() => AutoResumeContinuousIfArmedAsync(_cts.Token));
    }

    private static bool ReadContinuousModeEnabled()
    {
        try
        {
            if (!File.Exists(ContinuousModePath)) return false;
            using var doc = JsonDocument.Parse(File.ReadAllText(ContinuousModePath, Encoding.UTF8));
            if (doc.RootElement.TryGetProperty("continuousEnabled", out var ce)
                && (ce.ValueKind == JsonValueKind.True || ce.ValueKind == JsonValueKind.False))
            {
                return ce.GetBoolean();
            }
        }
        catch { }
        return false;
    }

    private static void WriteContinuousModeEnabled(bool enabled)
    {
        try
        {
            var dir = Path.GetDirectoryName(ContinuousModePath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            var json = JsonSerializer.Serialize(new
            {
                continuousEnabled = enabled,
                updatedUtc = DateTimeOffset.UtcNow.ToString("o")
            }, new JsonSerializerOptions { WriteIndented = true });
            var tmp = ContinuousModePath + ".tmp";
            File.WriteAllText(tmp, json, new UTF8Encoding(false));
            File.Move(tmp, ContinuousModePath, overwrite: true);
        }
        catch { }
    }

    private async Task AutoResumeContinuousIfArmedAsync(CancellationToken ct)
    {
        try
        {
            await Task.Delay(4000, ct);
            // Wait up to 30s for drive A:\ to come online after ServerPC cold reboot
            for (int i = 0; i < 13 && !ct.IsCancellationRequested; i++)
            {
                if (File.Exists(TrainingScriptPath)) break;
                await Task.Delay(2000, ct);
            }
            if (ct.IsCancellationRequested) return;
            if (!ReadContinuousModeEnabled()) return;
            if (File.Exists(StopFlagPath)) return;
            var cur = ReadTrainingStatus();
            int pid = cur.Pid ?? 0;
            bool alive = pid > 0 && IsProcessAlive(pid);
            if (!alive && !(_launchedTrainPid > 0 && IsProcessAlive(_launchedTrainPid)))
            {
                HandleTrainStart(autoResume: true);
            }
        }
        catch { }
    }

    public StatsSnapshot GetSnapshot()
    {
        var trainingStatus = ReadTrainingStatus();
        var trainState = (trainingStatus.State ?? "idle").Trim().ToLowerInvariant();
        bool isTrainingActive = trainState == "running" || trainState == "evaluating";
        bool serverOnline = _ollamaOnline || isTrainingActive;
        var snap = _store.BuildSnapshot("serverpc-host", Environment.MachineName, serverOnline, _latestGpu, _latestModels);
        snap.TrainingStatus = trainingStatus;
        _lossHistory.IngestTrainingStatus(snap.TrainingStatus);
        return snap;
    }

    private TrainingStatus ReadTrainingStatus()
    {
        TrainingStatus status = new();
        try
        {
            if (File.Exists(TrainingStatusPath))
            {
                using var fs = new FileStream(TrainingStatusPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                using var sr = new StreamReader(fs, Encoding.UTF8);
                var raw = sr.ReadToEnd();
                if (!string.IsNullOrWhiteSpace(raw))
                {
                    status = ParseTrainingStatusTolerant(raw);
                }
            }
        }
        catch { }

        NormalizeTrainingStatus(status);

        bool isActiveState = string.Equals(status.State, "running", StringComparison.OrdinalIgnoreCase)
            || string.Equals(status.State, "evaluating", StringComparison.OrdinalIgnoreCase);

        if (isActiveState)
        {
            int pid = status.Pid ?? 0;
            if (pid > 0 && !IsProcessAlive(pid))
            {
                if (_launchedTrainPid > 0 && IsProcessAlive(_launchedTrainPid))
                {
                    status.Pid = _launchedTrainPid;
                }
                else
                {
                    status.State = "stopped";
                    status.Pid = 0;
                    isActiveState = false;
                }
            }
        }

        if (isActiveState && !string.IsNullOrWhiteSpace(status.StartedUtc) &&
            DateTimeOffset.TryParse(
                status.StartedUtc,
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                out var startedDto))
        {
            status.ElapsedSec = Math.Max(0, (int)(DateTimeOffset.UtcNow - startedDto).TotalSeconds);
        }

        if (isActiveState || status.LogTail.Count == 0)
        {
            var freshTail = ReadNewestTrainingLogTail(16);
            if (freshTail.Count > 0) status.LogTail = freshTail;
        }

        // Hydrate Artificial Analysis Intelligence Index scores from latest report if absent in status file
        if (!status.BaseIntelligenceScore.HasValue || !status.CurrentIntelligenceScore.HasValue)
        {
            HydrateIntelligenceScores(status);
        }

        status.ContinuousEnabled = ReadContinuousModeEnabled();
        status.StopRequested = File.Exists(StopFlagPath);
        if (File.Exists(ActiveModelPath))
        {
            try
            {
                using var amDoc = JsonDocument.Parse(File.ReadAllText(ActiveModelPath, Encoding.UTF8));
                var r = amDoc.RootElement;
                if (r.TryGetProperty("version", out var v) && v.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(v.GetString()))
                    status.ActiveVersion = v.GetString()!;
                if (r.TryGetProperty("digest", out var d) && d.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(d.GetString()))
                    status.ActiveModelDigest = d.GetString()!;
                if (!status.LiveTestingLoss.HasValue && r.TryGetProperty("testingLoss", out var tl) && tl.TryGetDouble(out var tlv) && double.IsFinite(tlv))
                    status.LiveTestingLoss = tlv;
            }
            catch { }
        }

        return status;
    }

    private static void HydrateIntelligenceScores(TrainingStatus status)
    {
        const string intelPath = @"A:\qwen4-lora\reports\intelligence_latest.json";
        try
        {
            if (!File.Exists(intelPath)) return;
            using var doc = JsonDocument.Parse(File.ReadAllText(intelPath, Encoding.UTF8));
            var root = doc.RootElement;
            if (!status.BaseIntelligenceScore.HasValue && root.TryGetProperty("baseIntelligenceScore", out var b) && b.TryGetDouble(out var bv))
                status.BaseIntelligenceScore = Math.Round(bv, 1);
            if (!status.CurrentIntelligenceScore.HasValue && root.TryGetProperty("currentIntelligenceScore", out var c) && c.TryGetDouble(out var cv))
                status.CurrentIntelligenceScore = Math.Round(cv, 1);
            if (status.IntelligenceBreakdown == null && root.TryGetProperty("intelligenceBreakdown", out var br) && br.ValueKind == JsonValueKind.Object)
            {
                status.IntelligenceBreakdown = new IntelligenceBreakdown
                {
                    Coding = br.TryGetProperty("coding", out var c1) && c1.TryGetDouble(out var v1) ? Math.Round(v1, 1) : 0,
                    KnowledgeWork = br.TryGetProperty("knowledgeWork", out var c2) && c2.TryGetDouble(out var v2) ? Math.Round(v2, 1) : 0,
                    Science = br.TryGetProperty("science", out var c3) && c3.TryGetDouble(out var v3) ? Math.Round(v3, 1) : 0,
                    General = br.TryGetProperty("general", out var c4) && c4.TryGetDouble(out var v4) ? Math.Round(v4, 1) : 0
                };
            }
        }
        catch { }
    }

    internal static TrainingStatus ParseTrainingStatusTolerant(string raw)
    {
        var s = new TrainingStatus();
        using var doc = JsonDocument.Parse(raw);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object) return s;

        bool TryProp(string name, out JsonElement el)
        {
            if (root.TryGetProperty(name, out el)) return true;
            foreach (var p in root.EnumerateObject())
            {
                if (string.Equals(p.Name, name, StringComparison.OrdinalIgnoreCase))
                {
                    el = p.Value;
                    return true;
                }
            }
            el = default;
            return false;
        }

        string GetStr(string name, string def = "")
        {
            if (!TryProp(name, out var el) || el.ValueKind == JsonValueKind.Null) return def;
            return el.ValueKind == JsonValueKind.String ? (el.GetString() ?? def) : el.ToString();
        }

        int? GetInt(string name)
        {
            if (!TryProp(name, out var el) || el.ValueKind == JsonValueKind.Null) return null;
            if (el.ValueKind == JsonValueKind.Number)
            {
                if (el.TryGetInt32(out var iv)) return iv;
                if (el.TryGetDouble(out var dv) && double.IsFinite(dv)) return (int)Math.Round(dv);
            }
            else if (el.ValueKind == JsonValueKind.String && double.TryParse(el.GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var sv) && double.IsFinite(sv))
            {
                return (int)Math.Round(sv);
            }
            return null;
        }

        double? GetDbl(string name)
        {
            if (!TryProp(name, out var el) || el.ValueKind == JsonValueKind.Null) return null;
            if (el.ValueKind == JsonValueKind.Number && el.TryGetDouble(out var dv) && double.IsFinite(dv)) return dv;
            if (el.ValueKind == JsonValueKind.String && double.TryParse(el.GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var sv) && double.IsFinite(sv)) return sv;
            return null;
        }

        List<double> GetDblList(string name)
        {
            var list = new List<double>();
            if (!TryProp(name, out var el) || el.ValueKind != JsonValueKind.Array) return list;
            foreach (var item in el.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.Number && item.TryGetDouble(out var d) && double.IsFinite(d))
                    list.Add(d);
            }
            return list;
        }

        List<string> GetStrList(string name)
        {
            var list = new List<string>();
            if (!TryProp(name, out var el) || el.ValueKind != JsonValueKind.Array) return list;
            foreach (var item in el.EnumerateArray())
            {
                var txt = item.ValueKind == JsonValueKind.String ? item.GetString() : (item.ValueKind == JsonValueKind.Null ? null : item.ToString());
                if (!string.IsNullOrWhiteSpace(txt)) list.Add(txt);
            }
            return list;
        }

        bool GetBool(string name, bool def = false)
        {
            if (!TryProp(name, out var el) || el.ValueKind == JsonValueKind.Null) return def;
            if (el.ValueKind == JsonValueKind.True) return true;
            if (el.ValueKind == JsonValueKind.False) return false;
            if (el.ValueKind == JsonValueKind.String && bool.TryParse(el.GetString(), out var b)) return b;
            return def;
        }

        List<int> GetIntList(string name)
        {
            var list = new List<int>();
            if (!TryProp(name, out var el) || el.ValueKind != JsonValueKind.Array) return list;
            foreach (var item in el.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.Number && item.TryGetInt32(out var iv)) list.Add(iv);
            }
            return list;
        }

        s.State = GetStr("state", "idle");
        s.Stage = GetStr("stage");
        s.StageDetail = GetStr("stageDetail");
        s.StageIndex = GetInt("stageIndex") ?? 0;
        s.StageTotal = GetInt("stageTotal") ?? 5;
        s.StartedUtc = GetStr("startedUtc");
        s.UpdatedUtc = GetStr("updatedUtc");
        s.ElapsedSec = GetInt("elapsedSec") ?? 0;
        s.EtaSec = GetInt("etaSec");
        s.Step = GetInt("step") ?? 0;
        s.TotalSteps = GetInt("totalSteps") ?? 0;
        s.Epoch = GetDbl("epoch") ?? 0;
        s.TotalEpochs = GetDbl("totalEpochs") ?? 0;
        s.ProgressPct = GetDbl("progressPct") ?? 0;
        s.Loss = GetDbl("loss");
        s.StartLoss = GetDbl("startLoss");
        s.BestLoss = GetDbl("bestLoss");
        s.EvalLoss = GetDbl("evalLoss");
        s.LearningRate = GetDbl("learningRate");
        s.GradNorm = GetDbl("gradNorm");
        s.TrainTokensPerSec = GetDbl("trainTokensPerSec") ?? 0;
        s.SamplesPerSec = GetDbl("samplesPerSec") ?? 0;
        s.LossHistory = GetDblList("lossHistory");
        s.EvalLossHistory = GetDblList("evalLossHistory");
        s.DatasetRows = GetInt("datasetRows") ?? 0;
        s.HoldoutRows = GetInt("holdoutRows") ?? 0;
        s.AdapterVersion = GetStr("adapterVersion");
        s.BaseModelLabel = GetStr("baseModelLabel");
        s.LoraConfigSummary = GetStr("loraConfigSummary");
        s.DownloadGb = GetDbl("downloadGb") ?? 0;
        s.DownloadTotalGb = GetDbl("downloadTotalGb") ?? 0;
        s.BaselineScore = GetDbl("baselineScore");
        s.BaseIntelligenceScore = GetDbl("baseIntelligenceScore");
        s.CurrentIntelligenceScore = GetDbl("currentIntelligenceScore");
        if (TryProp("intelligenceBreakdown", out var ib) && ib.ValueKind == JsonValueKind.Object)
        {
            s.IntelligenceBreakdown = new IntelligenceBreakdown
            {
                Coding = ib.TryGetProperty("coding", out var c1) && c1.TryGetDouble(out var v1) ? Math.Round(v1, 1) : 0,
                KnowledgeWork = ib.TryGetProperty("knowledgeWork", out var c2) && c2.TryGetDouble(out var v2) ? Math.Round(v2, 1) : 0,
                Science = ib.TryGetProperty("science", out var c3) && c3.TryGetDouble(out var v3) ? Math.Round(v3, 1) : 0,
                General = ib.TryGetProperty("general", out var c4) && c4.TryGetDouble(out var v4) ? Math.Round(v4, 1) : 0
            };
        }
        s.LogTail = GetStrList("logTail");
        s.LastResult = GetStr("lastResult");
        s.LastScore = GetDbl("lastScore");
        s.ActiveVersion = GetStr("activeVersion", "base");
        s.Pid = GetInt("pid") ?? 0;
        s.ContinuousEnabled = GetBool("continuousEnabled", false);
        s.StopRequested = GetBool("stopRequested", false);
        s.Round = GetInt("round") ?? 0;
        s.PromotedCount = GetInt("promotedCount") ?? 0;
        s.ImprovedSincePromote = GetInt("improvedSincePromote") ?? 0;
        s.TestingLoss = GetDbl("testingLoss");
        s.BaseTestingLoss = GetDbl("baseTestingLoss");
        s.BestTestingLoss = GetDbl("bestTestingLoss");
        s.LiveTestingLoss = GetDbl("liveTestingLoss");
        s.TestingLossHistory = GetDblList("testingLossHistory");
        s.TestingLossStepIndices = GetIntList("testingLossStepIndices");
        s.TestRows = GetInt("testRows") ?? 0;
        s.DiskFreedGb = GetDbl("diskFreedGb") ?? 0;
        s.OllamaQwenTags = GetInt("ollamaQwenTags") ?? 1;
        s.ActiveModelDigest = GetStr("activeModelDigest");
        s.WeightDecay = GetDbl("weightDecay");
        s.RoundSteps = GetInt("roundSteps");
        s.ReuseFraction = GetDbl("reuseFraction");
        if (TryProp("fit", out var fitEl) && fitEl.ValueKind == JsonValueKind.Object)
        {
            try
            {
                s.Fit = JsonSerializer.Deserialize<FitStatusModel>(fitEl.GetRawText());
            }
            catch { s.Fit = null; }
        }
        if (TryProp("fitTimeline", out var ftEl) && ftEl.ValueKind == JsonValueKind.Array)
        {
            var list = new List<FitTimelinePointModel>();
            foreach (var item in ftEl.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.Object) continue;
                try
                {
                    var pt = JsonSerializer.Deserialize<FitTimelinePointModel>(item.GetRawText());
                    if (pt != null && !string.IsNullOrWhiteSpace(pt.State))
                    {
                        pt.Confidence = Math.Clamp(pt.Confidence, 0.0, 1.0);
                        list.Add(pt);
                    }
                }
                catch { }
            }
            s.FitTimeline = list;
        }
        return s;
    }

    internal static void NormalizeTrainingStatus(TrainingStatus status)
    {
        status.State ??= "idle";
        status.Stage ??= "";
        status.StageDetail ??= "";
        if (status.StageTotal <= 0) status.StageTotal = 5;
        status.StartedUtc ??= "";
        status.UpdatedUtc ??= "";
        status.AdapterVersion ??= "";
        status.BaseModelLabel ??= "";
        status.LoraConfigSummary ??= "";
        status.LastResult ??= "";
        status.ActiveVersion = string.IsNullOrWhiteSpace(status.ActiveVersion) ? "base" : status.ActiveVersion;
        status.ActiveModelDigest ??= "";
        status.LossHistory ??= new List<double>();
        status.EvalLossHistory ??= new List<double>();
        status.TestingLossHistory ??= new List<double>();
        status.TestingLossStepIndices ??= new List<int>();
        status.LogTail ??= new List<string>();
        status.FitTimeline ??= new List<FitTimelinePointModel>();
        if (status.Fit != null)
        {
            status.Fit.State = string.IsNullOrWhiteSpace(status.Fit.State) ? "warming_up" : status.Fit.State;
            status.Fit.Severity = string.IsNullOrWhiteSpace(status.Fit.Severity) ? "neutral" : status.Fit.Severity;
            status.Fit.Explanation ??= "";
            status.Fit.Confidence = Math.Clamp(status.Fit.Confidence, 0.0, 1.0);
        }
    }

    private static List<string> ReadNewestTrainingLogTail(int maxLines = 16)
    {
        var result = new List<string>();
        try
        {
            if (!Directory.Exists(TrainingLogsDir)) return result;

            FileInfo? newest = null;
            foreach (var path in Directory.EnumerateFiles(TrainingLogsDir, "train-*.log"))
            {
                var fi = new FileInfo(path);
                if (newest == null || fi.LastWriteTimeUtc > newest.LastWriteTimeUtc)
                {
                    newest = fi;
                }
            }

            if (newest == null || newest.Length == 0) return result;

            using var fs = new FileStream(newest.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            const long maxTailBytes = 32 * 1024;
            bool seeked = fs.Length > maxTailBytes;
            if (seeked)
            {
                fs.Seek(-maxTailBytes, SeekOrigin.End);
            }

            using var sr = new StreamReader(fs, Encoding.UTF8, detectEncodingFromByteOrderMarks: !seeked);
            if (seeked)
            {
                _ = sr.ReadLine(); // Discard partial line after seek
            }

            var queue = new Queue<string>(maxLines + 1);
            string? line;
            while ((line = sr.ReadLine()) != null)
            {
                var trimmed = line.TrimEnd('\r', '\n');
                if (string.IsNullOrWhiteSpace(trimmed)) continue;
                if (queue.Count >= maxLines) queue.Dequeue();
                queue.Enqueue(trimmed);
            }
            result.AddRange(queue);
        }
        catch { }
        return result;
    }

    private static void SweepLingeringTrainingPython()
    {
        try
        {
            const string script =
                "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" -ErrorAction SilentlyContinue | " +
                "Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('A:\\qwen4-lora\\scripts\\', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | " +
                "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
            var encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(script));
            var psi = new ProcessStartInfo
            {
                FileName = "powershell.exe",
                Arguments = $"-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand {encoded}",
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            using var p = Process.Start(psi);
            p?.WaitForExit(5000);
        }
        catch { }
    }

    private static void WriteTrainingStatusFile(TrainingStatus status)
    {
        try
        {
            var dir = Path.GetDirectoryName(TrainingStatusPath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            var json = JsonSerializer.Serialize(status, new JsonSerializerOptions { WriteIndented = true });
            var tmp = TrainingStatusPath + ".monitor.tmp";
            File.WriteAllText(tmp, json, new UTF8Encoding(false));
            File.Move(tmp, TrainingStatusPath, overwrite: true);
        }
        catch { }
    }

    private static bool IsProcessAlive(int pid)
    {
        if (pid <= 0) return false;
        try
        {
            using var p = Process.GetProcessById(pid);
            return !p.HasExited;
        }
        catch
        {
            return false;
        }
    }

    internal (string HttpStatus, string JsonBody) HandleTrainStart(bool autoResume = false)
    {
        lock (_trainLock)
        {
            var current = ReadTrainingStatus();
            int existingPid = current.Pid ?? 0;
            bool isRunning = (string.Equals(current.State, "running", StringComparison.OrdinalIgnoreCase)
                              || string.Equals(current.State, "evaluating", StringComparison.OrdinalIgnoreCase))
                             && existingPid > 0 && IsProcessAlive(existingPid);

            if (!isRunning && _launchedTrainPid > 0 && IsProcessAlive(_launchedTrainPid))
            {
                isRunning = true;
                existingPid = _launchedTrainPid;
            }

            if (isRunning)
            {
                WriteContinuousModeEnabled(true);
                return ("409 Conflict", JsonSerializer.Serialize(new { ok = false, error = "Training already running", pid = existingPid }));
            }

            if (!File.Exists(TrainingScriptPath))
            {
                return ("404 Not Found", JsonSerializer.Serialize(new { ok = false, error = $"Training script not found: {TrainingScriptPath}" }));
            }

            try
            {
                WriteContinuousModeEnabled(true);
                try { if (File.Exists(StopFlagPath)) File.Delete(StopFlagPath); } catch { }

                if (!autoResume && File.Exists(ContinuousMetricsPath))
                {
                    try
                    {
                        using var mdoc = JsonDocument.Parse(File.ReadAllText(ContinuousMetricsPath, Encoding.UTF8));
                        var mr = mdoc.RootElement;
                        double? btl = mr.TryGetProperty("baseTestingLoss", out var p1) && p1.TryGetDouble(out var v1) ? v1 : current.BaseTestingLoss;
                        double? ltl = mr.TryGetProperty("liveTestingLoss", out var p2) && p2.TryGetDouble(out var v2) ? v2 : current.LiveTestingLoss;
                        int pc = mr.TryGetProperty("promotedCount", out var p3) && p3.TryGetInt32(out var v3) ? v3 : current.PromotedCount;
                        double dfg = mr.TryGetProperty("diskFreedGb", out var p4) && p4.TryGetDouble(out var v4) ? v4 : current.DiskFreedGb;
                        var resetObj = new Dictionary<string, object?>
                        {
                            ["round"] = 0,
                            ["globalStep"] = 0,
                            ["baseTestingLoss"] = btl,
                            ["liveTestingLoss"] = ltl,
                            ["bestTestingLoss"] = ltl,
                            ["improvedSincePromote"] = 0,
                            ["worseStreak"] = 0,
                            ["lossHistory"] = Array.Empty<double>(),
                            ["testingLossHistory"] = Array.Empty<double>(),
                            ["testingLossStepIndices"] = Array.Empty<int>(),
                            ["promotedCount"] = pc,
                            ["diskFreedGb"] = dfg,
                            ["startLoss"] = null,
                            ["bestTrainLoss"] = null,
                            ["currentLr"] = null,
                            ["currentWeightDecay"] = null,
                            ["currentRoundSteps"] = null,
                            ["currentReuseFraction"] = null,
                            ["fit"] = null
                        };
                        var tmpM = ContinuousMetricsPath + ".tmp";
                        File.WriteAllText(tmpM, JsonSerializer.Serialize(resetObj, new JsonSerializerOptions { WriteIndented = true }), new UTF8Encoding(false));
                        File.Move(tmpM, ContinuousMetricsPath, overwrite: true);
                    }
                    catch { }
                }

                var psi = new ProcessStartInfo
                {
                    FileName = "powershell.exe",
                    Arguments = $"-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{TrainingScriptPath}\" -Force -Continuous",
                    WorkingDirectory = Directory.Exists(TrainingWorkDir) ? TrainingWorkDir : Environment.CurrentDirectory,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                var proc = Process.Start(psi);
                if (proc == null)
                {
                    return ("500 Internal Server Error", "{\"ok\":false,\"error\":\"Failed to start training process\"}");
                }

                _launchedTrainPid = proc.Id;
                var nowIso = DateTimeOffset.UtcNow.ToString("o");
                var next = new TrainingStatus
                {
                    State = "running",
                    Stage = "starting",
                    StageDetail = autoResume ? "Auto-resumed continuous rsLoRA pipeline after ServerPC startup..." : "Launching continuous rsLoRA pipeline...",
                    StageIndex = 1,
                    StageTotal = 5,
                    StartedUtc = nowIso,
                    UpdatedUtc = nowIso,
                    ElapsedSec = 0,
                    EtaSec = null,
                    Step = 0,
                    TotalSteps = 0,
                    Epoch = 0,
                    TotalEpochs = 0,
                    ProgressPct = 0,
                    Loss = null,
                    StartLoss = null,
                    BestLoss = null,
                    EvalLoss = null,
                    LearningRate = null,
                    GradNorm = null,
                    TrainTokensPerSec = 0,
                    SamplesPerSec = 0,
                    LossHistory = new List<double>(),
                    EvalLossHistory = new List<double>(),
                    TestingLoss = current.LiveTestingLoss ?? current.TestingLoss,
                    BaseTestingLoss = current.BaseTestingLoss,
                    BestTestingLoss = current.LiveTestingLoss ?? current.BestTestingLoss,
                    LiveTestingLoss = current.LiveTestingLoss,
                    TestingLossHistory = new List<double>(),
                    TestingLossStepIndices = new List<int>(),
                    TestRows = current.TestRows,
                    PromotedCount = current.PromotedCount,
                    DiskFreedGb = current.DiskFreedGb,
                    OllamaQwenTags = current.OllamaQwenTags > 0 ? current.OllamaQwenTags : 1,
                    ActiveModelDigest = current.ActiveModelDigest ?? "",
                    ContinuousEnabled = true,
                    StopRequested = false,
                    DatasetRows = 0,
                    HoldoutRows = current.HoldoutRows,
                    AdapterVersion = "",
                    BaseModelLabel = "",
                    LoraConfigSummary = "",
                    DownloadGb = 0,
                    DownloadTotalGb = 0,
                    BaselineScore = current.BaselineScore,
                    BaseIntelligenceScore = current.BaseIntelligenceScore,
                    CurrentIntelligenceScore = current.CurrentIntelligenceScore,
                    IntelligenceBreakdown = current.IntelligenceBreakdown,
                    LogTail = new List<string>(),
                    LastResult = current.LastResult ?? "",
                    LastScore = current.LastScore,
                    ActiveVersion = string.IsNullOrWhiteSpace(current.ActiveVersion) ? "base" : current.ActiveVersion,
                    Pid = proc.Id
                };
                WriteTrainingStatusFile(next);
                return ("200 OK", JsonSerializer.Serialize(new { ok = true, pid = proc.Id, state = "running", continuousEnabled = true, autoResume }));
            }
            catch (Exception ex)
            {
                return ("500 Internal Server Error", JsonSerializer.Serialize(new { ok = false, error = ex.Message }));
            }
        }
    }

    internal (string HttpStatus, string JsonBody) HandleTrainStop(bool force = false)
    {
        lock (_trainLock)
        {
            WriteContinuousModeEnabled(false);

            var current = ReadTrainingStatus();
            int pid = current.Pid ?? 0;
            if (pid <= 0 || !IsProcessAlive(pid))
            {
                pid = (_launchedTrainPid > 0 && IsProcessAlive(_launchedTrainPid)) ? _launchedTrainPid : 0;
            }

            bool wasActiveState = string.Equals(current.State, "running", StringComparison.OrdinalIgnoreCase)
                || string.Equals(current.State, "evaluating", StringComparison.OrdinalIgnoreCase);

            if (!force && pid > 0 && IsProcessAlive(pid))
            {
                try
                {
                    var dir = Path.GetDirectoryName(StopFlagPath);
                    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                    File.WriteAllText(StopFlagPath, DateTimeOffset.UtcNow.ToString("o"), new UTF8Encoding(false));
                }
                catch { }

                current.ContinuousEnabled = false;
                current.StopRequested = true;
                current.Stage = "stopping";
                current.StageDetail = "Stopping after current step & finalizing best adapter...";
                current.UpdatedUtc = DateTimeOffset.UtcNow.ToString("o");
                WriteTrainingStatusFile(current);
                return ("200 OK", JsonSerializer.Serialize(new { ok = true, graceful = true, state = "stopping", pid }));
            }

            if (pid <= 0 && !wasActiveState)
            {
                _launchedTrainPid = 0;
                try { if (File.Exists(StopFlagPath)) File.Delete(StopFlagPath); } catch { }
                current.ContinuousEnabled = false;
                current.StopRequested = false;
                WriteTrainingStatusFile(current);
                return ("200 OK", "{\"ok\":true,\"state\":\"stopped\",\"disarmed\":true}");
            }

            if (pid > 0)
            {
                try
                {
                    using var proc = Process.GetProcessById(pid);
                    proc.Kill(entireProcessTree: true);
                }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
                catch (Exception ex)
                {
                    SweepLingeringTrainingPython();
                    return ("500 Internal Server Error", JsonSerializer.Serialize(new { ok = false, error = ex.Message }));
                }
            }

            SweepLingeringTrainingPython();
            try { if (File.Exists(StopFlagPath)) File.Delete(StopFlagPath); } catch { }

            _launchedTrainPid = 0;
            int finalElapsed = current.ElapsedSec;
            if (!string.IsNullOrWhiteSpace(current.StartedUtc) &&
                DateTimeOffset.TryParse(
                    current.StartedUtc,
                    CultureInfo.InvariantCulture,
                    DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                    out var startedDto))
            {
                finalElapsed = Math.Max(finalElapsed, Math.Max(0, (int)(DateTimeOffset.UtcNow - startedDto).TotalSeconds));
            }

            var updated = new TrainingStatus
            {
                State = "stopped",
                Stage = "stopped",
                StageDetail = force ? "Force stopped by user" : "Stopped by user",
                StageIndex = current.StageIndex,
                StageTotal = current.StageTotal > 0 ? current.StageTotal : 5,
                StartedUtc = current.StartedUtc ?? "",
                UpdatedUtc = DateTimeOffset.UtcNow.ToString("o"),
                ElapsedSec = finalElapsed,
                EtaSec = null,
                Step = current.Step,
                TotalSteps = current.TotalSteps,
                Epoch = current.Epoch,
                TotalEpochs = current.TotalEpochs,
                ProgressPct = current.ProgressPct,
                Loss = current.Loss,
                StartLoss = current.StartLoss,
                BestLoss = current.BestLoss,
                EvalLoss = current.EvalLoss,
                TestingLoss = current.TestingLoss,
                BaseTestingLoss = current.BaseTestingLoss,
                BestTestingLoss = current.BestTestingLoss,
                LiveTestingLoss = current.LiveTestingLoss,
                TestingLossHistory = current.TestingLossHistory ?? new List<double>(),
                TestingLossStepIndices = current.TestingLossStepIndices ?? new List<int>(),
                TestRows = current.TestRows,
                Round = current.Round,
                PromotedCount = current.PromotedCount,
                ImprovedSincePromote = current.ImprovedSincePromote,
                DiskFreedGb = current.DiskFreedGb,
                OllamaQwenTags = current.OllamaQwenTags,
                ActiveModelDigest = current.ActiveModelDigest ?? "",
                ContinuousEnabled = false,
                StopRequested = false,
                LearningRate = current.LearningRate,
                GradNorm = current.GradNorm,
                TrainTokensPerSec = current.TrainTokensPerSec,
                SamplesPerSec = current.SamplesPerSec,
                LossHistory = current.LossHistory ?? new List<double>(),
                EvalLossHistory = current.EvalLossHistory ?? new List<double>(),
                DatasetRows = current.DatasetRows,
                HoldoutRows = current.HoldoutRows,
                AdapterVersion = current.AdapterVersion ?? "",
                BaseModelLabel = current.BaseModelLabel ?? "",
                LoraConfigSummary = current.LoraConfigSummary ?? "",
                DownloadGb = current.DownloadGb,
                DownloadTotalGb = current.DownloadTotalGb,
                BaselineScore = current.BaselineScore,
                BaseIntelligenceScore = current.BaseIntelligenceScore,
                CurrentIntelligenceScore = current.CurrentIntelligenceScore,
                IntelligenceBreakdown = current.IntelligenceBreakdown,
                LogTail = current.LogTail ?? new List<string>(),
                LastResult = force ? "Force stopped by user" : "Stopped by user",
                LastScore = current.LastScore,
                ActiveVersion = string.IsNullOrWhiteSpace(current.ActiveVersion) ? "base" : current.ActiveVersion,
                Pid = 0
            };
            WriteTrainingStatusFile(updated);

            _ = Task.Run(RecoverOllamaAfterStopAsync);

            return ("200 OK", JsonSerializer.Serialize(new { ok = true, stoppedPid = pid, state = "stopped" }));
        }
    }

    private int _ollamaRecoveryInFlight = 0;
    private int _prewarmInFlight = 0;
    private int _ollamaOfflineStreak = 0;
    private DateTime _lastRecoveryAttemptUtc = DateTime.MinValue;
    private DateTime _lastPrewarmAttemptUtc = DateTime.MinValue;
    private readonly HttpClient _prewarmHttp = new() { Timeout = TimeSpan.FromSeconds(90) };

    private bool IsTrainingOrQuietLocked()
    {
        if (TelemetryStore.IsQuietHours()) return true;
        try
        {
            var ts = ReadTrainingStatus();
            var st = (ts.State ?? "idle").Trim().ToLowerInvariant();
            if (ts.ContinuousEnabled || st == "running" || st == "evaluating") return true;
        }
        catch { }
        return false;
    }

    private async Task PrewarmQwen4Async()
    {
        if (IsTrainingOrQuietLocked()) return;
        if ((DateTime.UtcNow - _lastPrewarmAttemptUtc).TotalSeconds < 90) return;
        if (Interlocked.CompareExchange(ref _prewarmInFlight, 1, 0) != 0) return;
        _lastPrewarmAttemptUtc = DateTime.UtcNow;
        try
        {
            const string bodyJson = "{\"model\":\"qwen4-35b-a3b:iq4xs\",\"prompt\":\"\",\"keep_alive\":\"60m\"}";
            using var content = new StringContent(bodyJson, Encoding.UTF8, "application/json");
            using var resp = await _prewarmHttp.PostAsync("http://127.0.0.1:11434/api/generate", content);
        }
        catch { }
        finally
        {
            Interlocked.Exchange(ref _prewarmInFlight, 0);
        }
    }

    private async Task RecoverOllamaAfterStopAsync()
    {
        if (IsTrainingOrQuietLocked()) return;
        if (Interlocked.CompareExchange(ref _ollamaRecoveryInFlight, 1, 0) != 0) return;
        _lastRecoveryAttemptUtc = DateTime.UtcNow;
        try
        {
            bool alreadyUp = false;
            try
            {
                using var resp = await _http.GetAsync("http://127.0.0.1:11434/api/tags");
                alreadyUp = resp.IsSuccessStatusCode;
            }
            catch { }

            if (!alreadyUp)
            {
                var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                var ollamaCliExe = Path.Combine(localAppData, "Programs", "Ollama", "ollama.exe");
                var ollamaAppExe = Path.Combine(localAppData, "Programs", "Ollama", "ollama app.exe");

                static ProcessStartInfo MakeServePsi(string fileName)
                {
                    var psi = new ProcessStartInfo
                    {
                        FileName = fileName,
                        Arguments = "serve",
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        WindowStyle = ProcessWindowStyle.Hidden
                    };
                    psi.Environment["OLLAMA_HOST"] = "0.0.0.0:11434";
                    return psi;
                }

                try
                {
                    if (File.Exists(ollamaCliExe))
                        Process.Start(MakeServePsi(ollamaCliExe))?.Dispose();
                    else
                        Process.Start(MakeServePsi("ollama"))?.Dispose();
                }
                catch { }

                for (int i = 0; i < 10; i++)
                {
                    await Task.Delay(1000);
                    try
                    {
                        using var verifyResp = await _http.GetAsync("http://127.0.0.1:11434/api/tags");
                        if (verifyResp.IsSuccessStatusCode) { alreadyUp = true; break; }
                    }
                    catch { }
                }

                if (!alreadyUp && File.Exists(ollamaAppExe))
                {
                    try
                    {
                        Process.Start(new ProcessStartInfo
                        {
                            FileName = ollamaAppExe,
                            WorkingDirectory = Path.GetDirectoryName(ollamaAppExe) ?? "",
                            UseShellExecute = true
                        })?.Dispose();
                        for (int i = 0; i < 8; i++)
                        {
                            await Task.Delay(1000);
                            try
                            {
                                using var verifyResp = await _http.GetAsync("http://127.0.0.1:11434/api/tags");
                                if (verifyResp.IsSuccessStatusCode) { alreadyUp = true; break; }
                            }
                            catch { }
                        }
                    }
                    catch { }
                }
            }

            if (alreadyUp && !IsTrainingOrQuietLocked())
            {
                _ = Task.Run(PrewarmQwen4Async);
            }
        }
        catch { }
        finally
        {
            Interlocked.Exchange(ref _ollamaRecoveryInFlight, 0);
        }
    }

    private GpuInfo _lastValidGpu = new();
    private int _gpuMissStreak = 0;

    private async Task HardwarePollLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await RefreshHardwareOnceAsync();
                _store.SampleTick(_latestGpu);

                if (!IsTrainingOrQuietLocked())
                {
                    if (!_ollamaOnline)
                    {
                        _ollamaOfflineStreak++;
                        if (_ollamaOfflineStreak >= 10 && (DateTime.UtcNow - _lastRecoveryAttemptUtc).TotalSeconds >= 30)
                        {
                            _ollamaOfflineStreak = 0;
                            _ = Task.Run(RecoverOllamaAfterStopAsync);
                        }
                    }
                    else
                    {
                        _ollamaOfflineStreak = 0;
                        if (_latestModels.Count == 0 && _latestGpu.Available && _latestGpu.VramTotalMb >= 20000 &&
                            (DateTime.UtcNow - _lastPrewarmAttemptUtc).TotalSeconds >= 90)
                        {
                            _ = Task.Run(PrewarmQwen4Async);
                        }
                    }
                }
                else
                {
                    _ollamaOfflineStreak = 0;
                }
            }
            catch { }
            try { await Task.Delay(1000, ct); } catch { break; }
        }
    }

    public async Task RefreshHardwareOnceAsync()
    {
        try
        {
            var resp = await _http.GetStringAsync("http://127.0.0.1:11434/api/ps");
            _ollamaOnline = true;
            _latestModels = ParseOllamaPs(resp);
        }
        catch
        {
            _ollamaOnline = false;
            _latestModels = new();
        }
        var queried = QueryNvidiaSmi();
        if (queried.Available)
        {
            _lastValidGpu = queried;
            _gpuMissStreak = 0;
            _latestGpu = queried;
        }
        else
        {
            _gpuMissStreak++;
            _latestGpu = (_lastValidGpu.Available && _gpuMissStreak <= 3) ? _lastValidGpu : queried;
        }
    }

    public static List<OllamaModelInfo> ParseOllamaPs(string json)
    {
        var list = new List<OllamaModelInfo>();
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.TryGetProperty("models", out var models) && models.ValueKind == JsonValueKind.Array)
            {
                foreach (var m in models.EnumerateArray())
                {
                    var name = m.TryGetProperty("name", out var n) ? n.GetString() ?? "" : "";
                    long vramBytes = m.TryGetProperty("size_vram", out var sv) && sv.TryGetInt64(out var svVal) ? svVal : 0;
                    int ctx = m.TryGetProperty("context_length", out var cl) && cl.TryGetInt32(out var clVal) ? clVal : 0;
                    list.Add(new OllamaModelInfo { Name = name, SizeVramMb = vramBytes / (1024 * 1024), ContextLength = ctx });
                }
            }
        }
        catch { }
        return list;
    }

    private static GpuInfo QueryNvidiaSmi()
    {
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = "nvidia-smi",
                Arguments = "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits",
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            using var proc = Process.Start(psi);
            if (proc == null) return new GpuInfo();
            var output = proc.StandardOutput.ReadToEnd();
            if (!proc.WaitForExit(2500))
            {
                try { proc.Kill(); } catch { }
                return new GpuInfo();
            }
            var line = output
                .Split(new[] { "\r\n", "\n" }, StringSplitOptions.RemoveEmptyEntries)
                .FirstOrDefault()?.Trim();
            if (string.IsNullOrWhiteSpace(line)) return new GpuInfo();
            var parts = line.Split(',');
            if (parts.Length < 5) return new GpuInfo();
            return new GpuInfo
            {
                Available = true,
                Name = parts[0].Trim(),
                UtilizationPct = double.TryParse(parts[1].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var u) ? (int)Math.Round(u) : 0,
                VramUsedMb = double.TryParse(parts[2].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var vu) ? (int)Math.Round(vu) : 0,
                VramTotalMb = double.TryParse(parts[3].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var vt) ? (int)Math.Round(vt) : 0,
                TempC = double.TryParse(parts[4].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var t) ? Math.Round(t, 1) : 0.0
            };
        }
        catch
        {
            return new GpuInfo();
        }
    }

    private async Task AcceptLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested && _listener != null)
        {
            try
            {
                var client = await _listener.AcceptTcpClientAsync(ct);
                _ = Task.Run(() => HandleClientAsync(client), ct);
            }
            catch { break; }
        }
    }

    private async Task HandleClientAsync(TcpClient client)
    {
        using (client)
        {
            client.ReceiveTimeout = 2000;
            client.SendTimeout = 2000;
            try
            {
                using var stream = client.GetStream();
                var reqText = await ReadHttpRequestAsync(stream);
                if (string.IsNullOrEmpty(reqText)) return;

                var headerEnd = reqText.IndexOf("\r\n\r\n", StringComparison.Ordinal);
                var headerPart = headerEnd >= 0 ? reqText[..headerEnd] : reqText;
                var bodyPart = headerEnd >= 0 ? reqText[(headerEnd + 4)..] : "";
                var firstLine = headerPart.Split("\r\n")[0];
                var parts = firstLine.Split(' ');
                if (parts.Length < 2) return;
                var method = parts[0];
                var path = parts[1];

                if (method == "GET" && (path == "/stats" || path == "/"))
                {
                    var json = JsonSerializer.Serialize(GetSnapshot());
                    await WriteResponseAsync(stream, "200 OK", json);
                }
                else if (method == "GET" && path == "/train/loss-history")
                {
                    var json = JsonSerializer.Serialize(_lossHistory.GetSnapshot());
                    await WriteResponseAsync(stream, "200 OK", json);
                }
                else if (method == "POST" && path == "/ingest/start")
                {
                    var ev = JsonSerializer.Deserialize<TelemetryEvent>(bodyPart);
                    if (ev != null) _store.RecordStart(ev);
                    await WriteResponseAsync(stream, "200 OK", "{\"ok\":true}");
                }
                else if (method == "POST" && path == "/ingest/sample")
                {
                    try
                    {
                        var inboxPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "local-aide", "state", "training-inbox.jsonl");
                        Directory.CreateDirectory(Path.GetDirectoryName(inboxPath)!);
                        if (!string.IsNullOrWhiteSpace(bodyPart))
                            File.AppendAllText(inboxPath, bodyPart.Trim() + Environment.NewLine, new UTF8Encoding(false));
                    }
                    catch { }
                    await WriteResponseAsync(stream, "200 OK", "{\"ok\":true}");
                }
                else if (method == "POST" && path == "/ingest/tick")
                {
                    var ev = JsonSerializer.Deserialize<TelemetryEvent>(bodyPart);
                    if (ev != null) _store.RecordTick(ev);
                    await WriteResponseAsync(stream, "200 OK", "{\"ok\":true}");
                }
                else if (method == "POST" && path == "/ingest/finish")
                {
                    var ev = JsonSerializer.Deserialize<TelemetryEvent>(bodyPart);
                    if (ev != null) _store.RecordFinish(ev, persistToDisk: true);
                    await WriteResponseAsync(stream, "200 OK", "{\"ok\":true}");
                }
                else if (method == "POST" && path == "/train/start")
                {
                    var (status, json) = HandleTrainStart();
                    await WriteResponseAsync(stream, status, json);
                }
                else if (method == "POST" && path.StartsWith("/train/stop", StringComparison.OrdinalIgnoreCase))
                {
                    bool force = path.Contains("force=1", StringComparison.OrdinalIgnoreCase)
                                 || path.Contains("force=true", StringComparison.OrdinalIgnoreCase);
                    var (status, json) = HandleTrainStop(force);
                    await WriteResponseAsync(stream, status, json);
                }
                else
                {
                    await WriteResponseAsync(stream, "404 Not Found", "{\"error\":\"not found\"}");
                }
            }
            catch { }
        }
    }

    private static async Task<string> ReadHttpRequestAsync(NetworkStream stream)
    {
        var ms = new MemoryStream();
        var buf = new byte[4096];
        int contentLength = 0;
        int headerEnd = -1;
        while (true)
        {
            int n = await stream.ReadAsync(buf, 0, buf.Length);
            if (n <= 0) break;
            ms.Write(buf, 0, n);
            var text = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
            if (headerEnd < 0)
            {
                headerEnd = text.IndexOf("\r\n\r\n", StringComparison.Ordinal);
                if (headerEnd >= 0)
                {
                    foreach (var line in text[..headerEnd].Split("\r\n"))
                    {
                        if (line.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase))
                            int.TryParse(line["Content-Length:".Length..].Trim(), out contentLength);
                    }
                }
            }
            if (headerEnd >= 0)
            {
                int bodyBytes = (int)ms.Length - Encoding.UTF8.GetByteCount(text[..(headerEnd + 4)]);
                if (bodyBytes >= contentLength) return text;
            }
            if (ms.Length > 256 * 1024) break;
        }
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    private static async Task WriteResponseAsync(NetworkStream stream, string status, string json)
    {
        var bodyBytes = Encoding.UTF8.GetBytes(json);
        var header = $"HTTP/1.1 {status}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {bodyBytes.Length}\r\nConnection: close\r\n\r\n";
        var headerBytes = Encoding.ASCII.GetBytes(header);
        await stream.WriteAsync(headerBytes, 0, headerBytes.Length);
        await stream.WriteAsync(bodyBytes, 0, bodyBytes.Length);
    }

    public void Dispose()
    {
        _cts.Cancel();
        try { _listener?.Stop(); } catch { }
        _http.Dispose();
        _prewarmHttp.Dispose();
        _cts.Dispose();
    }
}
