using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using LocalAideMonitor.Domain;
using LocalAideMonitor.Models;

namespace LocalAideMonitor.Services.Collectors;

public sealed class CursorCollector : IUsageCollector
{
    private readonly SettingsStore _settingsStore;
    private readonly string? _dbOverride;

    public CursorCollector(SettingsStore settingsStore, string? dbPathOverride = null)
    {
        _settingsStore = settingsStore;
        _dbOverride = dbPathOverride;
    }

    public string Name => "Cursor";

    public Task<CollectResult> CollectAsync(AppSettings settings, IncrementalCacheStore cache, CancellationToken ct)
    {
        var records = new List<UsageRecord>();
        var warnings = new List<string>();

        var csvRows = _settingsStore.LoadImportedCursorRecords();
        records.AddRange(csvRows);

        // Auto-detect official Cursor Usage CSV exports dropped in Downloads (usage-events-*.csv / *cursor*usage*.csv)
        if (string.IsNullOrWhiteSpace(_dbOverride))
        {
            TryCollectAutoDetectedCsvs(records, cache, warnings, ct);
        }

        string dbPath = !string.IsNullOrWhiteSpace(_dbOverride) ? _dbOverride
            : !string.IsNullOrWhiteSpace(settings.CursorTrackingDbPath) ? settings.CursorTrackingDbPath
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cursor", "ai-tracking", "ai-code-tracking.db");

        if (!File.Exists(dbPath))
            return Task.FromResult(new CollectResult(records, warnings));

        try
        {
            var (ticks, len) = SafeSqliteReader.GetSignatureWithWal(dbPath);
            if (cache.TryGetFresh(dbPath, ticks, len, out var cached))
            {
                records.AddRange(IncrementalCacheStore.MaterializeRecords(cached, "cur-c"));
                return Task.FromResult(new CollectResult(records, warnings));
            }

            var buckets = ParseCursorTrackingDb(dbPath, ct);
            cache.Put(dbPath, ticks, len, buckets);
            records.AddRange(IncrementalCacheStore.MaterializeRecords(buckets, "cur"));
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception ex)
        {
            warnings.Add($"Cursor tracking DB scan error: {ex.Message}");
        }

        return Task.FromResult(new CollectResult(records, warnings));
    }

    public static IReadOnlyList<CachedFileBucket> ParseCursorTrackingDb(string dbPath, CancellationToken ct)
    {
        var clusters = SafeSqliteReader.ReadWithSnapshot(dbPath, conn =>
        {
            var list = new List<(long TsMs, string Model, string FileName, int HashCount)>();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = @"
                SELECT MIN(COALESCE(NULLIF(timestamp, 0), createdAt)) AS ts_ms,
                       MAX(COALESCE(model, '')) AS model,
                       MAX(COALESCE(fileName, '')) AS file_name,
                       COUNT(*) AS cnt
                FROM ai_code_hashes
                GROUP BY COALESCE(NULLIF(requestId, ''), COALESCE(conversationId, '') || ':' || CAST(COALESCE(NULLIF(timestamp, 0), createdAt) / 120000 AS TEXT))
                HAVING ts_ms > 0;";
            using var rdr = cmd.ExecuteReader();
            while (rdr.Read())
            {
                ct.ThrowIfCancellationRequested();
                long tsMs = rdr.IsDBNull(0) ? 0L : rdr.GetInt64(0);
                string model = rdr.IsDBNull(1) ? "" : rdr.GetString(1);
                string file = rdr.IsDBNull(2) ? "" : rdr.GetString(2);
                int cnt = rdr.IsDBNull(3) ? 1 : rdr.GetInt32(3);
                if (tsMs > 0)
                    list.Add((tsMs, model, file, cnt));
            }
            return list;
        });

        if (clusters == null || clusters.Count == 0)
            return Array.Empty<CachedFileBucket>();

        var accMap = new Dictionary<(long Hour, string Model, string Project), int>();
        foreach (var c in clusters)
        {
            var ts = DateTimeOffset.FromUnixTimeMilliseconds(c.TsMs);
            long hour = IncrementalCacheStore.ToHourBucketUnixSec(ts);
            string rawModel = string.IsNullOrWhiteSpace(c.Model) ? "cursor-composer" : c.Model;
            string project = ExtractProjectFromFilePath(c.FileName);

            var key = (hour, rawModel, project);
            accMap[key] = accMap.TryGetValue(key, out int prev) ? prev + 1 : 1;
        }

        // 100% real data only: Cursor's local DB records real composer ops & models, NOT token counts.
        // Tokens remain 0 until exact Cursor Usage CSV is imported in Settings.
        var result = new List<CachedFileBucket>(accMap.Count);
        foreach (var (key, reqCount) in accMap)
        {
            var (family, canonical) = ModelNormalizer.Normalize(key.Model, AiTool.Cursor);
            result.Add(new CachedFileBucket(
                HourBucketUnixSec: key.Hour,
                Tool: AiTool.Cursor,
                Family: family,
                RawModelId: key.Model,
                CanonicalModelName: canonical,
                ProjectName: key.Project,
                UncachedInputTokens: 0,
                CacheReadTokens: 0,
                OutputTokens: 0,
                RequestCount: reqCount,
                ExactCostUsd: null,
                EstimatedCostUsd: 0m,
                Provenance: DataProvenance.Exact));
        }

        return result;
    }

    public static string ExtractProjectFromFilePath(string? filePath)
    {
        if (string.IsNullOrWhiteSpace(filePath)) return "Cursor Workspace";
        string norm = filePath.Replace('/', '\\').Trim();
        const string usersPrefix = @"\Users\";
        int idx = norm.IndexOf(usersPrefix, StringComparison.OrdinalIgnoreCase);
        if (idx >= 0)
        {
            string rest = norm[(idx + usersPrefix.Length)..];
            var parts = rest.Split('\\', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length >= 2)
            {
                if (parts[1].Equals("workspace", StringComparison.OrdinalIgnoreCase) && parts.Length >= 3)
                    return parts[2];
                return parts[1];
            }
        }
        return "Cursor Workspace";
    }

    private static void TryCollectAutoDetectedCsvs(
        List<UsageRecord> records,
        IncrementalCacheStore cache,
        List<string> warnings,
        CancellationToken ct)
    {
        try
        {
            string downloads = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads");
            if (!Directory.Exists(downloads)) return;

            var candidates = Directory.EnumerateFiles(downloads, "*.csv", SearchOption.TopDirectoryOnly)
                .Where(p =>
                {
                    string name = Path.GetFileName(p);
                    return name.StartsWith("usage-events", StringComparison.OrdinalIgnoreCase)
                        || (name.Contains("cursor", StringComparison.OrdinalIgnoreCase) && name.Contains("usage", StringComparison.OrdinalIgnoreCase));
                })
                .OrderByDescending(File.GetLastWriteTimeUtc)
                .Take(3)
                .ToList();

            foreach (string csvPath in candidates)
            {
                ct.ThrowIfCancellationRequested();
                var fi = new FileInfo(csvPath);
                if (!fi.Exists || fi.Length == 0) continue;

                string cacheKey = csvPath + "#cursor-csv";
                if (cache.TryGetFresh(cacheKey, fi.LastWriteTimeUtc.Ticks, fi.Length, out var cached))
                {
                    records.AddRange(IncrementalCacheStore.MaterializeRecords(cached, "cur-dl"));
                    continue;
                }

                var parsed = CursorCsvParser.ParseCsv(File.ReadAllText(csvPath));
                if (parsed.Count == 0) continue;

                var buckets = parsed.Select(r => new CachedFileBucket(
                    HourBucketUnixSec: IncrementalCacheStore.ToHourBucketUnixSec(r.TimestampUtc),
                    Tool: AiTool.Cursor,
                    Family: r.Family,
                    RawModelId: r.RawModelId,
                    CanonicalModelName: r.CanonicalModelName,
                    ProjectName: r.ProjectName,
                    UncachedInputTokens: r.UncachedInputTokens,
                    CacheReadTokens: r.CacheReadTokens,
                    OutputTokens: r.OutputTokens,
                    RequestCount: r.RequestCount,
                    ExactCostUsd: r.ExactCostUsd,
                    EstimatedCostUsd: r.EstimatedCostUsd,
                    Provenance: DataProvenance.Exact)).ToList();

                cache.Put(cacheKey, fi.LastWriteTimeUtc.Ticks, fi.Length, buckets);
                records.AddRange(parsed);
            }
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception ex)
        {
            warnings.Add($"Cursor Downloads CSV scan error: {ex.Message}");
        }
    }
}
