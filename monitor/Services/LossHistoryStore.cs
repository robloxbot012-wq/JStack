using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using LocalAideMonitor.Models;

namespace LocalAideMonitor.Services;

public sealed class SavedLossSession
{
    [JsonPropertyName("sessionId")] public string SessionId { get; set; } = "";
    [JsonPropertyName("startedUtc")] public string StartedUtc { get; set; } = "";
    [JsonPropertyName("updatedUtc")] public string UpdatedUtc { get; set; } = "";
    [JsonPropertyName("version")] public string Version { get; set; } = "";
    [JsonPropertyName("loraConfig")] public string LoraConfig { get; set; } = "";
    [JsonPropertyName("round")] public int Round { get; set; }
    [JsonPropertyName("promoted")] public bool Promoted { get; set; }
    [JsonPropertyName("aaScore")] public double? AaScore { get; set; }
    [JsonPropertyName("trainLosses")] public List<double> TrainLosses { get; set; } = new();
    [JsonPropertyName("testLosses")] public List<double> TestLosses { get; set; } = new();
    [JsonPropertyName("testStepIndices")] public List<int> TestStepIndices { get; set; } = new();
}

public sealed class SavedLossHistory
{
    [JsonPropertyName("schemaVersion")] public int SchemaVersion { get; set; } = 1;
    [JsonPropertyName("updatedUtc")] public string UpdatedUtc { get; set; } = "";
    [JsonPropertyName("sessions")] public List<SavedLossSession> Sessions { get; set; } = new();
}

public sealed class CombinedTestPoint
{
    public int GlobalIndex { get; init; }
    public double Loss { get; init; }
    public string SessionLabel { get; init; } = "";
    public int SessionIndex { get; init; }
    public int EvalIndexInSession { get; init; }
}

public sealed class SessionBoundaryMarker
{
    public int GlobalIndex { get; init; }
    public string Label { get; init; } = "";
    public bool Promoted { get; init; }
    public double? AaScore { get; init; }
}

public sealed class FitDiagnosis
{
    public string Status { get; init; } = "Waiting for data";
    public string Severity { get; init; } = "neutral"; // healthy | warn | danger | info | neutral
    public string Explanation { get; init; } = "Run training to collect training and testing loss curves.";
    public double? LatestTrainRaw { get; init; }
    public double? LatestTrainSmoothed { get; init; }
    public double? StartTrainSmoothed { get; init; }
    public double? LatestTestLoss { get; init; }
    public double? StartTestLoss { get; init; }
    public double? BestTestLoss { get; init; }
    public int BestTestGlobalStep { get; init; }
    public double? GapTestMinusTrain { get; init; }
    public int TotalTrainSteps { get; init; }
    public int TotalTestEvals { get; init; }
    public int SessionCount { get; init; }
}

public sealed class CombinedLossSeries
{
    public List<double> RawTrainLosses { get; init; } = new();
    public List<double> SmoothedTrainLosses { get; init; } = new();
    public List<CombinedTestPoint> TestPoints { get; init; } = new();
    public List<SessionBoundaryMarker> SessionBoundaries { get; init; } = new();
    public List<string> StepSessionLabels { get; init; } = new();
    public FitDiagnosis Diagnosis { get; init; } = new();
}

public sealed class LossHistoryStore
{
    private readonly object _lock = new();
    private readonly string _storagePath;
    private SavedLossHistory _history = new();

    public string StoragePath => _storagePath;

    public LossHistoryStore(bool isServerHost)
    {
        if (isServerHost && Directory.Exists(@"A:\qwen4-lora"))
        {
            _storagePath = @"A:\qwen4-lora\state\loss-history.json";
        }
        else
        {
            _storagePath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                "local-aide", "state", "loss-history.json");
        }
        LoadFromDisk();
    }

    public SavedLossHistory GetSnapshot()
    {
        lock (_lock)
        {
            var json = JsonSerializer.Serialize(_history);
            return JsonSerializer.Deserialize<SavedLossHistory>(json) ?? new SavedLossHistory();
        }
    }

    public bool IngestTrainingStatus(TrainingStatus? ts)
    {
        if (ts == null) return false;
        var train = SanitizeDoubles(ts.LossHistory);
        var test = SanitizeDoubles(ts.TestingLossHistory);
        if (test.Count == 0 && ts.EvalLossHistory != null && ts.EvalLossHistory.Count > 0)
            test = SanitizeDoubles(ts.EvalLossHistory);

        if (train.Count == 0 && test.Count == 0) return false;

        var testSteps = NormalizeStepIndices(ts.TestingLossStepIndices, test.Count, train.Count);
        string started = (ts.StartedUtc ?? "").Trim();
        string version = !string.IsNullOrWhiteSpace(ts.AdapterVersion)
            ? ts.AdapterVersion.Trim()
            : (!string.IsNullOrWhiteSpace(ts.ActiveVersion) ? ts.ActiveVersion.Trim() : "run");
        string sessionId = !string.IsNullOrWhiteSpace(started)
            ? started
            : $"session-{version}-{train.Count}-{test.Count}";

        lock (_lock)
        {
            var existing = _history.Sessions.FirstOrDefault(s =>
                string.Equals(s.SessionId, sessionId, StringComparison.OrdinalIgnoreCase));

            // If startedUtc matches nothing, check if the latest session has the exact same prefix
            // (handles status restarts that kept the same curves without changing StartedUtc)
            if (existing == null && _history.Sessions.Count > 0)
            {
                var last = _history.Sessions[^1];
                if (IsSameOrContinuation(last, train, test))
                    existing = last;
            }

            bool changed = false;
            if (existing == null)
            {
                existing = new SavedLossSession
                {
                    SessionId = sessionId,
                    StartedUtc = string.IsNullOrWhiteSpace(started) ? DateTimeOffset.UtcNow.ToString("o") : started,
                    UpdatedUtc = DateTimeOffset.UtcNow.ToString("o"),
                    Version = version,
                    LoraConfig = (ts.LoraConfigSummary ?? "").Trim(),
                    Round = ts.Round,
                    Promoted = string.Equals(ts.State, "promoted", StringComparison.OrdinalIgnoreCase) || ts.PromotedCount > 0,
                    AaScore = ts.CurrentIntelligenceScore,
                    TrainLosses = train,
                    TestLosses = test,
                    TestStepIndices = testSteps
                };
                _history.Sessions.Add(existing);
                changed = true;
            }
            else
            {
                if (train.Count > existing.TrainLosses.Count ||
                    (train.Count == existing.TrainLosses.Count && train.Count > 0 && Math.Abs(train[^1] - existing.TrainLosses[^1]) > 1e-6))
                {
                    existing.TrainLosses = train;
                    changed = true;
                }
                if (test.Count > existing.TestLosses.Count ||
                    (test.Count == existing.TestLosses.Count && test.Count > 0 && Math.Abs(test[^1] - existing.TestLosses[^1]) > 1e-6))
                {
                    existing.TestLosses = test;
                    existing.TestStepIndices = testSteps;
                    changed = true;
                }
                if (ts.Round > existing.Round)
                {
                    existing.Round = ts.Round;
                    changed = true;
                }
                bool isPromoted = string.Equals(ts.State, "promoted", StringComparison.OrdinalIgnoreCase) || ts.PromotedCount > 0;
                if (isPromoted && !existing.Promoted)
                {
                    existing.Promoted = true;
                    changed = true;
                }
                if (!string.IsNullOrWhiteSpace(version) && !string.Equals(existing.Version, version, StringComparison.Ordinal))
                {
                    existing.Version = version;
                    changed = true;
                }
                if (ts.CurrentIntelligenceScore.HasValue && existing.AaScore != ts.CurrentIntelligenceScore)
                {
                    existing.AaScore = ts.CurrentIntelligenceScore;
                    changed = true;
                }
                if (changed)
                {
                    existing.UpdatedUtc = DateTimeOffset.UtcNow.ToString("o");
                }
            }

            if (changed)
            {
                _history.UpdatedUtc = DateTimeOffset.UtcNow.ToString("o");
                SaveToDisk();
            }
            return changed;
        }
    }

    public bool MergeFromRemote(SavedLossHistory? remote)
    {
        if (remote == null || remote.Sessions == null || remote.Sessions.Count == 0) return false;
        lock (_lock)
        {
            bool changed = false;
            foreach (var rs in remote.Sessions)
            {
                if (rs == null || string.IsNullOrWhiteSpace(rs.SessionId)) continue;
                var local = _history.Sessions.FirstOrDefault(s =>
                    string.Equals(s.SessionId, rs.SessionId, StringComparison.OrdinalIgnoreCase));
                if (local == null)
                {
                    _history.Sessions.Add(rs);
                    changed = true;
                }
                else
                {
                    if ((rs.TrainLosses?.Count ?? 0) > local.TrainLosses.Count)
                    {
                        local.TrainLosses = rs.TrainLosses ?? new List<double>();
                        changed = true;
                    }
                    if ((rs.TestLosses?.Count ?? 0) > local.TestLosses.Count)
                    {
                        local.TestLosses = rs.TestLosses ?? new List<double>();
                        local.TestStepIndices = rs.TestStepIndices ?? new List<int>();
                        changed = true;
                    }
                    if (rs.Round > local.Round) { local.Round = rs.Round; changed = true; }
                    if (rs.Promoted && !local.Promoted) { local.Promoted = true; changed = true; }
                    if (!string.IsNullOrWhiteSpace(rs.Version) && string.IsNullOrWhiteSpace(local.Version)) { local.Version = rs.Version; changed = true; }
                    if (rs.AaScore.HasValue && !local.AaScore.HasValue) { local.AaScore = rs.AaScore; changed = true; }
                }
            }
            if (changed)
            {
                _history.Sessions.Sort((a, b) => string.CompareOrdinal(a.StartedUtc, b.StartedUtc));
                _history.UpdatedUtc = DateTimeOffset.UtcNow.ToString("o");
                SaveToDisk();
            }
            return changed;
        }
    }

    public static CombinedLossSeries BuildCombinedSeries(
        SavedLossHistory history,
        bool latestOnly,
        bool promotedOnly = false,
        int movingAvgWindow = 5)
    {
        var sessions = (history.Sessions ?? new List<SavedLossSession>())
            .Where(s => (s.TrainLosses?.Count ?? 0) > 0 || (s.TestLosses?.Count ?? 0) > 0)
            .Where(s => !promotedOnly || s.Promoted)
            .OrderBy(s => s.StartedUtc, StringComparer.Ordinal)
            .ToList();

        if (latestOnly && sessions.Count > 1)
            sessions = new List<SavedLossSession> { sessions[^1] };

        var rawTrain = new List<double>();
        var stepLabels = new List<string>();
        var testPts = new List<CombinedTestPoint>();
        var boundaries = new List<SessionBoundaryMarker>();

        int offset = 0;
        for (int si = 0; si < sessions.Count; si++)
        {
            var sess = sessions[si];
            string shortVer = string.IsNullOrWhiteSpace(sess.Version) ? $"Run {si + 1}" : sess.Version;
            string dateTag = FormatShortDate(sess.StartedUtc);
            string label = string.IsNullOrWhiteSpace(dateTag) ? shortVer : $"{shortVer} ({dateTag})";

            boundaries.Add(new SessionBoundaryMarker
            {
                GlobalIndex = offset,
                Label = label,
                Promoted = sess.Promoted,
                AaScore = sess.AaScore
            });

            var sTrain = sess.TrainLosses ?? new List<double>();
            var sTest = sess.TestLosses ?? new List<double>();
            var sTestIdx = NormalizeStepIndices(sess.TestStepIndices, sTest.Count, sTrain.Count);

            for (int i = 0; i < sTrain.Count; i++)
            {
                rawTrain.Add(sTrain[i]);
                stepLabels.Add(label);
            }

            int span = Math.Max(1, sTrain.Count);
            for (int ti = 0; ti < sTest.Count; ti++)
            {
                int localStep = ti < sTestIdx.Count ? sTestIdx[ti] : Math.Min(span - 1, ti);
                testPts.Add(new CombinedTestPoint
                {
                    GlobalIndex = offset + Math.Max(0, localStep),
                    Loss = sTest[ti],
                    SessionLabel = label,
                    SessionIndex = si,
                    EvalIndexInSession = ti
                });
            }

            offset += Math.Max(sTrain.Count, sTest.Count);
        }

        var smoothed = ComputeMovingAverage(rawTrain, Math.Max(1, movingAvgWindow));
        var diag = ComputeFitDiagnosis(rawTrain, smoothed, testPts, sessions.Count);

        return new CombinedLossSeries
        {
            RawTrainLosses = rawTrain,
            SmoothedTrainLosses = smoothed,
            TestPoints = testPts,
            SessionBoundaries = boundaries,
            StepSessionLabels = stepLabels,
            Diagnosis = diag
        };
    }

    private static FitDiagnosis ComputeFitDiagnosis(
        List<double> rawTrain,
        List<double> smoothedTrain,
        List<CombinedTestPoint> testPts,
        int sessionCount)
    {
        if (rawTrain.Count == 0 && testPts.Count == 0)
        {
            return new FitDiagnosis
            {
                Status = "No Saved Loss Data",
                Severity = "neutral",
                Explanation = "Start training to record cumulative training & testing loss curves.",
                SessionCount = sessionCount
            };
        }

        double? latestRaw = rawTrain.Count > 0 ? rawTrain[^1] : null;
        double? latestSmooth = smoothedTrain.Count > 0 ? smoothedTrain[^1] : null;
        double? startSmooth = smoothedTrain.Count > 0 ? smoothedTrain[0] : null;

        double? latestTest = testPts.Count > 0 ? testPts[^1].Loss : null;
        double? startTest = testPts.Count > 0 ? testPts[0].Loss : null;
        double? bestTest = null;
        int bestStep = 0;
        foreach (var tp in testPts)
        {
            if (!bestTest.HasValue || tp.Loss < bestTest.Value)
            {
                bestTest = tp.Loss;
                bestStep = tp.GlobalIndex;
            }
        }

        double? gap = (latestTest.HasValue && latestSmooth.HasValue)
            ? latestTest.Value - latestSmooth.Value
            : null;

        string status;
        string severity;
        string explanation;

        if (testPts.Count < 2)
        {
            status = "Collecting Baseline";
            severity = "info";
            explanation = "Need at least 2 testing loss evaluations to measure generalization trend (underfitting vs. overfitting).";
        }
        else
        {
            double testRiseFromBest = latestTest!.Value - bestTest!.Value;
            double recentTestDelta = testPts[^1].Loss - testPts[^2].Loss;
            double trainDelta = (startSmooth.HasValue && latestSmooth.HasValue)
                ? (latestSmooth.Value - startSmooth.Value)
                : 0.0;

            bool trainFalling = trainDelta < -0.05;
            bool testWorseThanBest = testRiseFromBest > 0.015;
            bool testRisingRecently = recentTestDelta > 0.012;

            if (testWorseThanBest && (trainFalling || testRisingRecently))
            {
                status = "Overfitting Signal";
                severity = "danger";
                explanation = $"Testing loss rose +{testRiseFromBest:F4} above its all-time best ({bestTest.Value:F4} at step {bestStep}) while training loss kept dropping. Consider stopping or lowering learning rate.";
            }
            else if (latestTest.Value <= bestTest.Value + 0.010 && recentTestDelta < -0.005)
            {
                status = "Healthy Generalization";
                severity = "healthy";
                explanation = $"Testing loss is improving ({startTest!.Value:F4} -> {latestTest.Value:F4}, delta {latestTest.Value - startTest.Value:+0.0000;-0.0000}) alongside training loss — no overfitting detected.";
            }
            else if (Math.Abs(recentTestDelta) <= 0.008 && latestTest.Value <= bestTest.Value + 0.015)
            {
                status = "Converged / Plateau";
                severity = "info";
                explanation = $"Testing loss has stabilized near its best ({bestTest.Value:F4}, last delta {recentTestDelta:+0.0000;-0.0000}). Additional rounds show diminishing returns.";
            }
            else if (latestSmooth.HasValue && latestSmooth.Value > 2.2 && Math.Abs(trainDelta) < 0.08)
            {
                status = "Underfitting / High Loss";
                severity = "warn";
                explanation = $"Both training loss ({latestSmooth.Value:F4}) and testing loss ({latestTest.Value:F4}) remain high with little drop. More steps, slightly higher LR, or higher LoRA rank may help.";
            }
            else
            {
                status = "Learning / Monitoring";
                severity = "healthy";
                explanation = $"Testing loss is {latestTest.Value:F4} (best {bestTest.Value:F4} at step {bestStep}). Watch for testing loss turning upward while training loss keeps falling.";
            }
        }

        return new FitDiagnosis
        {
            Status = status,
            Severity = severity,
            Explanation = explanation,
            LatestTrainRaw = latestRaw,
            LatestTrainSmoothed = latestSmooth,
            StartTrainSmoothed = startSmooth,
            LatestTestLoss = latestTest,
            StartTestLoss = startTest,
            BestTestLoss = bestTest,
            BestTestGlobalStep = bestStep,
            GapTestMinusTrain = gap,
            TotalTrainSteps = rawTrain.Count,
            TotalTestEvals = testPts.Count,
            SessionCount = sessionCount
        };
    }

    private static List<double> ComputeMovingAverage(List<double> values, int window)
    {
        var result = new List<double>(values.Count);
        if (values.Count == 0) return result;
        double sum = 0;
        for (int i = 0; i < values.Count; i++)
        {
            sum += values[i];
            if (i >= window) sum -= values[i - window];
            int count = Math.Min(i + 1, window);
            result.Add(sum / count);
        }
        return result;
    }

    private static bool IsSameOrContinuation(SavedLossSession last, List<double> train, List<double> test)
    {
        if (train.Count > 0 && last.TrainLosses.Count > 0)
        {
            int check = Math.Min(3, Math.Min(train.Count, last.TrainLosses.Count));
            bool match = true;
            for (int i = 0; i < check; i++)
            {
                if (Math.Abs(train[i] - last.TrainLosses[i]) > 1e-4) { match = false; break; }
            }
            if (match) return true;
        }
        if (test.Count > 0 && last.TestLosses.Count > 0 && train.Count == 0 && last.TrainLosses.Count == 0)
        {
            return Math.Abs(test[0] - last.TestLosses[0]) < 1e-4;
        }
        return false;
    }

    private static List<double> SanitizeDoubles(List<double>? src)
    {
        var list = new List<double>();
        if (src == null) return list;
        foreach (var v in src)
        {
            if (double.IsFinite(v) && v >= 0 && v < 1000) list.Add(Math.Round(v, 5));
        }
        return list;
    }

    private static List<int> NormalizeStepIndices(List<int>? indices, int testCount, int trainCount)
    {
        var res = new List<int>(testCount);
        if (testCount == 0) return res;
        if (indices != null && indices.Count == testCount)
        {
            foreach (var idx in indices) res.Add(Math.Max(0, idx));
            return res;
        }
        int maxIdx = Math.Max(0, trainCount - 1);
        for (int i = 0; i < testCount; i++)
        {
            int mapped = testCount == 1 ? maxIdx : (int)Math.Round(i * (maxIdx / (double)(testCount - 1)));
            res.Add(mapped);
        }
        return res;
    }

    private static string FormatShortDate(string utc)
    {
        if (DateTimeOffset.TryParse(utc, out var dto))
            return dto.ToLocalTime().ToString("MM-dd HH:mm");
        return "";
    }

    private void LoadFromDisk()
    {
        try
        {
            if (!File.Exists(_storagePath)) return;
            var raw = File.ReadAllText(_storagePath, Encoding.UTF8);
            if (string.IsNullOrWhiteSpace(raw)) return;
            var loaded = JsonSerializer.Deserialize<SavedLossHistory>(raw);
            if (loaded != null && loaded.Sessions != null)
                _history = loaded;
        }
        catch { }
    }

    private void SaveToDisk()
    {
        try
        {
            var dir = Path.GetDirectoryName(_storagePath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            var json = JsonSerializer.Serialize(_history, new JsonSerializerOptions { WriteIndented = true });
            var tmp = _storagePath + ".tmp";
            File.WriteAllText(tmp, json, new UTF8Encoding(false));
            File.Move(tmp, _storagePath, overwrite: true);
        }
        catch { }
    }
}
