using System;
using System.Collections.Generic;
using System.IO;
using System.Text.Json;
using LocalAideMonitor.Models;

namespace LocalAideMonitor.Services;

public sealed record CachedFileBucket(
    long HourBucketUnixSec,
    AiTool Tool,
    ModelFamily Family,
    string RawModelId,
    string CanonicalModelName,
    string ProjectName,
    long UncachedInputTokens,
    long CacheReadTokens,
    long OutputTokens,
    int RequestCount,
    decimal? ExactCostUsd,
    decimal EstimatedCostUsd,
    DataProvenance Provenance);

public sealed record CachedFileEntry(
    string Path,
    long LastWriteTicksUtc,
    long LengthBytes,
    int ParserVersion,
    IReadOnlyList<CachedFileBucket> Buckets);

public sealed class IncrementalCacheStore
{
    public const int CurrentParserVersion = 3;

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        WriteIndented = false
    };

    private readonly string _cachePath;
    private Dictionary<string, CachedFileEntry> _entries = new(StringComparer.OrdinalIgnoreCase);
    private bool _dirty;

    public IncrementalCacheStore(string stateDir)
    {
        _cachePath = Path.Combine(stateDir, "cloud-cache.json");
        Load();
    }

    public bool TryGetFresh(string path, long lastWriteTicksUtc, long lengthBytes, out IReadOnlyList<CachedFileBucket> buckets)
    {
        if (_entries.TryGetValue(path, out var entry)
            && entry.ParserVersion == CurrentParserVersion
            && entry.LastWriteTicksUtc == lastWriteTicksUtc
            && entry.LengthBytes == lengthBytes)
        {
            buckets = entry.Buckets;
            return true;
        }
        buckets = Array.Empty<CachedFileBucket>();
        return false;
    }

    public void Put(string path, long lastWriteTicksUtc, long lengthBytes, IReadOnlyList<CachedFileBucket> buckets)
    {
        _entries[path] = new CachedFileEntry(path, lastWriteTicksUtc, lengthBytes, CurrentParserVersion, buckets);
        _dirty = true;
    }

    public void PruneMissing(string prefix, HashSet<string> existingPaths)
    {
        var toRemove = new List<string>();
        foreach (var k in _entries.Keys)
        {
            if (k.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) && !existingPaths.Contains(k))
                toRemove.Add(k);
        }
        foreach (var k in toRemove)
        {
            _entries.Remove(k);
            _dirty = true;
        }
    }

    public void Clear()
    {
        _entries.Clear();
        _dirty = true;
        Save();
    }

    public void Save()
    {
        if (!_dirty) return;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_cachePath)!);
            var payload = new CacheEnvelope(CurrentParserVersion, new List<CachedFileEntry>(_entries.Values));
            string tmp = _cachePath + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(payload, JsonOpts));
            File.Move(tmp, _cachePath, overwrite: true);
            _dirty = false;
        }
        catch
        {
        }
    }

    private void Load()
    {
        try
        {
            if (!File.Exists(_cachePath)) return;
            var payload = JsonSerializer.Deserialize<CacheEnvelope>(File.ReadAllText(_cachePath), JsonOpts);
            if (payload == null || payload.Version != CurrentParserVersion || payload.Entries == null) return;
            foreach (var e in payload.Entries)
            {
                if (!string.IsNullOrEmpty(e.Path))
                    _entries[e.Path] = e;
            }
        }
        catch
        {
            _entries.Clear();
        }
    }

    public static IReadOnlyList<UsageRecord> MaterializeRecords(IEnumerable<CachedFileBucket> buckets, string sourcePrefix)
    {
        var list = new List<UsageRecord>();
        int idx = 0;
        foreach (var b in buckets)
        {
            idx++;
            list.Add(new UsageRecord(
                TimestampUtc: DateTimeOffset.FromUnixTimeSeconds(b.HourBucketUnixSec),
                Tool: b.Tool,
                Family: b.Family,
                RawModelId: b.RawModelId,
                CanonicalModelName: b.CanonicalModelName,
                ProjectName: b.ProjectName,
                UncachedInputTokens: b.UncachedInputTokens,
                CacheReadTokens: b.CacheReadTokens,
                OutputTokens: b.OutputTokens,
                RequestCount: b.RequestCount,
                ExactCostUsd: b.ExactCostUsd,
                EstimatedCostUsd: b.EstimatedCostUsd,
                Provenance: b.Provenance,
                SourceId: $"{sourcePrefix}:{b.HourBucketUnixSec}:{b.RawModelId}:{b.ProjectName}:{idx}"));
        }
        return list;
    }

    public static long ToHourBucketUnixSec(DateTimeOffset ts)
    {
        long sec = ts.ToUnixTimeSeconds();
        return sec - ((sec % 3600 + 3600) % 3600);
    }

    private sealed record CacheEnvelope(int Version, List<CachedFileEntry>? Entries);
}
