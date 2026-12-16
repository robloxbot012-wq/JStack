using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using LocalAideMonitor.Domain;
using LocalAideMonitor.Models;

namespace LocalAideMonitor.Services.Collectors;

public sealed class GrokCollector : IUsageCollector
{
    private readonly string? _sessionsOverride;

    public GrokCollector(string? sessionsDir = null, string? trackingDbPath = null)
    {
        _sessionsOverride = sessionsDir;
        _ = trackingDbPath;
    }

    public string Name => "Grok CLI";

    public Task<CollectResult> CollectAsync(AppSettings settings, IncrementalCacheStore cache, CancellationToken ct)
    {
        var records = new List<UsageRecord>();
        var warnings = new List<string>();

        string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        string sessionsDir = !string.IsNullOrWhiteSpace(_sessionsOverride) ? _sessionsOverride
            : !string.IsNullOrWhiteSpace(settings.GrokSessionsPath) ? settings.GrokSessionsPath
            : Path.Combine(home, ".grok", "sessions");

        var coveredConversationIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        if (Directory.Exists(sessionsDir))
        {
            var usageFiles = new List<string>();
            try
            {
                // Enumerate strictly 2 levels: sessions\<encoded-cwd>\<session-id>\usage.json (avoids scanning 11,500+ .log/.lock files)
                foreach (string cwdDir in Directory.EnumerateDirectories(sessionsDir))
                {
                    foreach (string sessDir in Directory.EnumerateDirectories(cwdDir))
                    {
                        string u = Path.Combine(sessDir, "usage.json");
                        if (File.Exists(u)) usageFiles.Add(u);
                    }
                }
            }
            catch (Exception ex)
            {
                warnings.Add($"Grok sessions scan failed: {ex.Message}");
            }

            var existingPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (string usagePath in usageFiles)
            {
                ct.ThrowIfCancellationRequested();
                existingPaths.Add(usagePath);

                string? sessionFolder = Path.GetDirectoryName(usagePath);
                string? sessionIdFromPath = sessionFolder != null ? Path.GetFileName(sessionFolder) : null;
                if (!string.IsNullOrWhiteSpace(sessionIdFromPath))
                    coveredConversationIds.Add(sessionIdFromPath);

                try
                {
                    var fi = new FileInfo(usagePath);
                    if (fi.Length == 0) continue;

                    if (cache.TryGetFresh(usagePath, fi.LastWriteTimeUtc.Ticks, fi.Length, out var cached))
                    {
                        records.AddRange(IncrementalCacheStore.MaterializeRecords(cached, "gk-c"));
                        continue;
                    }

                    string summaryPath = sessionFolder != null ? Path.Combine(sessionFolder, "summary.json") : "";
                    var (project, fallbackTs) = ReadSummaryMetadata(summaryPath, sessionFolder);

                    var buckets = ParseUsageFile(usagePath, project, fallbackTs);
                    cache.Put(usagePath, fi.LastWriteTimeUtc.Ticks, fi.Length, buckets);
                    records.AddRange(IncrementalCacheStore.MaterializeRecords(buckets, "gk"));
                }
                catch (OperationCanceledException) { throw; }
                catch (Exception ex)
                {
                    warnings.Add($"Grok usage.json skipped ({sessionIdFromPath}): {ex.Message}");
                }
            }

            cache.PruneMissing(sessionsDir, existingPaths);
        }

        // 100% real data only: Grok usage.json already provides exact per-turn tokens and costUsdTicks.
        // Do not fabricate heuristic token counts from ai-code-tracking.db.
        return Task.FromResult(new CollectResult(records, warnings));
    }

    public static IReadOnlyList<CachedFileBucket> ParseUsageFile(
        string usagePath,
        string projectName,
        DateTimeOffset? fallbackTimestampUtc = null)
    {
        string json;
        using (var fs = new FileStream(usagePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (var sr = new StreamReader(fs))
        {
            json = sr.ReadToEnd();
        }

        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;

        DateTimeOffset rootUpdated = fallbackTimestampUtc ?? File.GetLastWriteTimeUtc(usagePath);
        if (root.TryGetProperty("updatedAt", out var uEl)
            && DateTimeOffset.TryParse(uEl.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var parsedUpdated))
        {
            rootUpdated = parsedUpdated;
        }

        var accMap = new Dictionary<(long Hour, string Model), BucketAcc>();

        if (root.TryGetProperty("turns", out var turnsEl) && turnsEl.ValueKind == JsonValueKind.Array && turnsEl.GetArrayLength() > 0)
        {
            foreach (var turn in turnsEl.EnumerateArray())
            {
                var turnTs = rootUpdated;
                if (turn.TryGetProperty("endedAt", out var endEl)
                    && DateTimeOffset.TryParse(endEl.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var parsedEnd))
                {
                    turnTs = parsedEnd;
                }

                if (turn.TryGetProperty("modelUsage", out var muEl) && muEl.ValueKind == JsonValueKind.Object)
                {
                    AccumulateModelUsage(muEl, turnTs, accMap);
                }
            }
        }
        else if (root.TryGetProperty("session", out var sessEl)
                 && sessEl.TryGetProperty("modelUsage", out var sessMu)
                 && sessMu.ValueKind == JsonValueKind.Object)
        {
            AccumulateModelUsage(sessMu, rootUpdated, accMap);
        }

        var result = new List<CachedFileBucket>(accMap.Count);
        foreach (var (key, acc) in accMap)
        {
            var (family, canonical) = ModelNormalizer.Normalize(key.Model, AiTool.GrokCli);
            bool isLocal = family == ModelFamily.QwenLocal;
            decimal estCost = isLocal ? 0m : PricingTable.EstimateCostUsd(key.Model, family, acc.UncachedIn, acc.CacheRead, acc.Output);
            decimal? exactCost = isLocal ? 0m : (acc.CostUsd > 0m ? acc.CostUsd : null);

            result.Add(new CachedFileBucket(
                HourBucketUnixSec: key.Hour,
                Tool: AiTool.GrokCli,
                Family: family,
                RawModelId: key.Model,
                CanonicalModelName: canonical,
                ProjectName: projectName,
                UncachedInputTokens: acc.UncachedIn,
                CacheReadTokens: acc.CacheRead,
                OutputTokens: acc.Output,
                RequestCount: Math.Max(1, acc.Calls),
                ExactCostUsd: exactCost,
                EstimatedCostUsd: exactCost ?? estCost,
                Provenance: DataProvenance.Exact));
        }

        return result;
    }

    private static void AccumulateModelUsage(
        JsonElement modelUsageObj,
        DateTimeOffset ts,
        Dictionary<(long Hour, string Model), BucketAcc> accMap)
    {
        long hour = IncrementalCacheStore.ToHourBucketUnixSec(ts);
        foreach (var prop in modelUsageObj.EnumerateObject())
        {
            string modelId = prop.Name;
            var stats = prop.Value;
            if (stats.ValueKind != JsonValueKind.Object) continue;

            // Empirical Grok invariant: inputTokens INCLUDES cachedReadTokens; outputTokens INCLUDES reasoningTokens.
            long totalInput = GetLong(stats, "inputTokens");
            long cachedRead = GetLong(stats, "cachedReadTokens");
            long uncachedInput = Math.Max(0L, totalInput - cachedRead);
            long output = GetLong(stats, "outputTokens");
            int calls = (int)Math.Max(1L, GetLong(stats, "modelCalls"));
            long ticks = GetLong(stats, "costUsdTicks");
            decimal costUsd = ticks > 0 ? ticks / 10_000_000_000m : 0m;

            if (uncachedInput == 0 && cachedRead == 0 && output == 0) continue;

            var key = (hour, modelId);
            if (!accMap.TryGetValue(key, out var acc))
            {
                acc = new BucketAcc();
                accMap[key] = acc;
            }
            acc.UncachedIn += uncachedInput;
            acc.CacheRead += cachedRead;
            acc.Output += output;
            acc.Calls += calls;
            acc.CostUsd += costUsd;
        }
    }

    private static (string Project, DateTimeOffset? UpdatedAt) ReadSummaryMetadata(string summaryPath, string? sessionFolder)
    {
        string? project = null;
        DateTimeOffset? updatedAt = null;

        if (!string.IsNullOrEmpty(summaryPath) && File.Exists(summaryPath))
        {
            try
            {
                using var fs = new FileStream(summaryPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                using var doc = JsonDocument.Parse(fs);
                var root = doc.RootElement;
                if (root.TryGetProperty("info", out var info) && info.TryGetProperty("cwd", out var cwdEl))
                {
                    project = CleanDirLeaf(cwdEl.GetString());
                }
                if (root.TryGetProperty("updated_at", out var uEl)
                    && DateTimeOffset.TryParse(uEl.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var dt))
                {
                    updatedAt = dt;
                }
            }
            catch
            {
            }
        }

        if (string.IsNullOrWhiteSpace(project) && sessionFolder != null)
        {
            string? encodedCwdDir = Path.GetFileName(Path.GetDirectoryName(sessionFolder));
            if (!string.IsNullOrWhiteSpace(encodedCwdDir))
                project = CleanDirLeaf(Uri.UnescapeDataString(encodedCwdDir));
        }

        return (string.IsNullOrWhiteSpace(project) ? "Grok CLI" : project, updatedAt);
    }

    private static string? CleanDirLeaf(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return null;
        string trimmed = path.Trim().TrimEnd('/', '\\');
        if (string.IsNullOrWhiteSpace(trimmed)) return null;
        int idx = Math.Max(trimmed.LastIndexOf('/'), trimmed.LastIndexOf('\\'));
        string leaf = idx >= 0 && idx < trimmed.Length - 1 ? trimmed[(idx + 1)..] : trimmed;
        if (leaf.Equals("Jaydon", StringComparison.OrdinalIgnoreCase) || leaf.EndsWith(":", StringComparison.Ordinal))
            return null;
        return leaf;
    }

    private static long GetLong(JsonElement el, string prop)
        => el.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.Number ? Math.Max(0L, v.GetInt64()) : 0L;

    private sealed class BucketAcc
    {
        public long UncachedIn;
        public long CacheRead;
        public long Output;
        public int Calls;
        public decimal CostUsd;
    }
}
