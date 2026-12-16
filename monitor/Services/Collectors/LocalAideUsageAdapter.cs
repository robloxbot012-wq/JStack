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

public sealed class LocalAideUsageAdapter : IUsageCollector
{
    private readonly string _telemetryPath;

    public LocalAideUsageAdapter(string? telemetryPath = null)
    {
        _telemetryPath = telemetryPath ?? Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            "local-aide", "state", "telemetry.jsonl");
    }

    public string Name => "Local-Aide";

    public Task<CollectResult> CollectAsync(AppSettings settings, IncrementalCacheStore cache, CancellationToken ct)
    {
        var records = new List<UsageRecord>();
        var warnings = new List<string>();

        if (!File.Exists(_telemetryPath))
            return Task.FromResult(new CollectResult(records, warnings));

        try
        {
            var fi = new FileInfo(_telemetryPath);
            if (cache.TryGetFresh(_telemetryPath, fi.LastWriteTimeUtc.Ticks, fi.Length, out var cached))
            {
                return Task.FromResult(new CollectResult(
                    IncrementalCacheStore.MaterializeRecords(cached, "la-cache"),
                    warnings));
            }

            var buckets = new Dictionary<(long Hour, string Model, bool CacheHit), BucketAcc>();
            using var fs = new FileStream(_telemetryPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var sr = new StreamReader(fs);

            string? line;
            while ((line = sr.ReadLine()) != null)
            {
                ct.ThrowIfCancellationRequested();
                if (string.IsNullOrWhiteSpace(line)) continue;
                try
                {
                    using var doc = JsonDocument.Parse(line);
                    var root = doc.RootElement;

                    string status = root.TryGetProperty("status", out var st) ? (st.GetString() ?? "done") : "done";
                    if (status.Contains("error", StringComparison.OrdinalIgnoreCase) || status.Contains("fail", StringComparison.OrdinalIgnoreCase))
                        continue;

                    string tsStr = root.TryGetProperty("ts", out var tsEl) ? (tsEl.GetString() ?? "") : "";
                    if (!DateTimeOffset.TryParse(tsStr, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var ts))
                        continue;

                    string model = root.TryGetProperty("model", out var mEl) ? (mEl.GetString() ?? "qwen4-35b-a3b:iq4xs") : "qwen4-35b-a3b:iq4xs";
                    long promptTokens = root.TryGetProperty("promptTokens", out var pEl) && pEl.ValueKind == JsonValueKind.Number ? pEl.GetInt64() : 0;
                    long completionTokens = root.TryGetProperty("completionTokens", out var cEl) && cEl.ValueKind == JsonValueKind.Number ? cEl.GetInt64() : 0;
                    bool cacheHit = root.TryGetProperty("cacheHit", out var chEl) && chEl.ValueKind == JsonValueKind.True;

                    long hour = IncrementalCacheStore.ToHourBucketUnixSec(ts);
                    var key = (hour, model, cacheHit);
                    if (!buckets.TryGetValue(key, out var acc))
                    {
                        acc = new BucketAcc();
                        buckets[key] = acc;
                    }
                    // Never double-count cache hits: promptTokens move into CacheReadTokens when cacheHit == true.
                    if (cacheHit) acc.CacheRead += Math.Max(0, promptTokens);
                    else acc.UncachedIn += Math.Max(0, promptTokens);
                    acc.Output += Math.Max(0, completionTokens);
                    acc.Requests++;
                }
                catch
                {
                }
            }

            var cachedBuckets = new List<CachedFileBucket>(buckets.Count);
            foreach (var (key, acc) in buckets)
            {
                var (family, canonical) = ModelNormalizer.Normalize(key.Model, AiTool.LocalAide);
                cachedBuckets.Add(new CachedFileBucket(
                    HourBucketUnixSec: key.Hour,
                    Tool: AiTool.LocalAide,
                    Family: family,
                    RawModelId: key.Model,
                    CanonicalModelName: canonical,
                    ProjectName: "Local-Aide",
                    UncachedInputTokens: acc.UncachedIn,
                    CacheReadTokens: acc.CacheRead,
                    OutputTokens: acc.Output,
                    RequestCount: acc.Requests,
                    ExactCostUsd: 0m,
                    EstimatedCostUsd: 0m,
                    Provenance: DataProvenance.Exact));
            }

            cache.Put(_telemetryPath, fi.LastWriteTimeUtc.Ticks, fi.Length, cachedBuckets);
            records.AddRange(IncrementalCacheStore.MaterializeRecords(cachedBuckets, "la"));
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception ex)
        {
            warnings.Add($"Local-Aide telemetry scan error: {ex.Message}");
        }

        return Task.FromResult(new CollectResult(records, warnings));
    }

    private sealed class BucketAcc
    {
        public long UncachedIn;
        public long CacheRead;
        public long Output;
        public int Requests;
    }
}
