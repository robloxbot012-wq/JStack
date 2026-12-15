using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using LocalAideMonitor.Models;

namespace LocalAideMonitor.Services;

public sealed class TelemetryStore
{
    private readonly object _lock = new();
    private readonly string _stateDir;
    private readonly string _telemetryPath;
    private readonly string _usageLogPath;
    private readonly string _slotsDir;

    private readonly Dictionary<string, ActiveJob> _activeJobs = new();
    private readonly List<TelemetryEvent> _events = new();
    private readonly HashSet<string> _seenKeys = new();
    private readonly Queue<double> _tpsSeries = new();
    private readonly Queue<double> _gpuSeries = new();
    private readonly Queue<double> _vramSeries = new();
    private const int SeriesCapacity = 120;
    private long _lastTelemetryFileLen = -1;
    private long _lastUsageFileLen = -1;

    public TelemetryStore(string stateDir)
    {
        _stateDir = stateDir;
        _telemetryPath = Path.Combine(stateDir, "telemetry.jsonl");
        _usageLogPath = Path.Combine(stateDir, "usage.log");
        _slotsDir = Path.Combine(stateDir, "slots");
        Directory.CreateDirectory(stateDir);
        for (int i = 0; i < SeriesCapacity; i++)
        {
            _tpsSeries.Enqueue(0);
            _gpuSeries.Enqueue(0);
            _vramSeries.Enqueue(0);
        }
        ReloadFromDisk();
    }

    public void RecordTick(string jobId, double liveTps, string? summary = null)
    {
        if (string.IsNullOrWhiteSpace(jobId)) return;
        lock (_lock)
        {
            if (_activeJobs.TryGetValue(jobId, out var job))
            {
                job.LiveTps = Math.Max(0, Math.Round(liveTps, 1));
                if (!string.IsNullOrWhiteSpace(summary)) job.Summary = summary;
            }
        }
    }

    public void SampleTick(GpuInfo gpu)
    {
        lock (_lock)
        {
            var now = DateTime.UtcNow;
            double liveTps = _activeJobs.Values.Sum(j => j.LiveTps);
            if (liveTps <= 0.05)
            {
                var last = _events.LastOrDefault(e => e.TokensPerSec > 0.1);
                if (last != null && DateTimeOffset.TryParse(last.Ts, out var dto) && (now - dto.UtcDateTime).TotalSeconds <= 2.5)
                {
                    liveTps = last.TokensPerSec;
                }
            }
            EnqueueCapped(_tpsSeries, Math.Round(liveTps, 1));
            EnqueueCapped(_gpuSeries, gpu.Available ? gpu.UtilizationPct : 0);
            double vramPct = (gpu.Available && gpu.VramTotalMb > 0) ? Math.Round(gpu.VramUsedMb * 100.0 / gpu.VramTotalMb, 1) : 0;
            EnqueueCapped(_vramSeries, vramPct);
        }
    }

    private static void EnqueueCapped(Queue<double> q, double val)
    {
        q.Enqueue(val);
        while (q.Count > SeriesCapacity) q.Dequeue();
    }

    public void RecordStart(TelemetryEvent ev)
    {
        if (string.IsNullOrWhiteSpace(ev.JobId)) ev.JobId = Guid.NewGuid().ToString("N")[..12];
        lock (_lock)
        {
            _activeJobs[ev.JobId] = new ActiveJob
            {
                JobId = ev.JobId,
                Slot = ev.Slot,
                SourceHost = string.IsNullOrWhiteSpace(ev.SourceHost) ? Environment.MachineName : ev.SourceHost,
                Mode = string.IsNullOrWhiteSpace(ev.Mode) ? "prompt" : ev.Mode,
                Summary = string.IsNullOrWhiteSpace(ev.Summary) ? "Running local task..." : ev.Summary,
                StartedUtc = DateTime.UtcNow
            };
        }
    }

    public void RecordFinish(TelemetryEvent ev, bool persistToDisk)
    {
        if (string.IsNullOrWhiteSpace(ev.Ts)) ev.Ts = DateTimeOffset.UtcNow.ToString("o");
        if (string.IsNullOrWhiteSpace(ev.JobId)) ev.JobId = Guid.NewGuid().ToString("N")[..12];
        lock (_lock)
        {
            _activeJobs.Remove(ev.JobId);
            var key = $"{ev.JobId}|{ev.Ts}|{ev.Mode}";
            if (_seenKeys.Add(key))
            {
                _events.Add(ev);
                if (persistToDisk)
                {
                    try
                    {
                        File.AppendAllText(_telemetryPath, JsonSerializer.Serialize(ev) + Environment.NewLine);
                        _lastTelemetryFileLen = new FileInfo(_telemetryPath).Length;
                    }
                    catch { }
                }
            }
        }
    }

    public void ReloadFromDisk()
    {
        lock (_lock)
        {
            if (File.Exists(_telemetryPath))
            {
                var len = new FileInfo(_telemetryPath).Length;
                if (len != _lastTelemetryFileLen)
                {
                    _lastTelemetryFileLen = len;
                    try
                    {
                        using var fs = new FileStream(_telemetryPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                        using var sr = new StreamReader(fs);
                        string? line;
                        while ((line = sr.ReadLine()) != null)
                        {
                            if (string.IsNullOrWhiteSpace(line)) continue;
                            try
                            {
                                var ev = JsonSerializer.Deserialize<TelemetryEvent>(line);
                                if (ev == null) continue;
                                var key = $"{ev.JobId}|{ev.Ts}|{ev.Mode}";
                                if (_seenKeys.Add(key)) _events.Add(ev);
                            }
                            catch { }
                        }
                    }
                    catch { }
                }
            }

            // Backfill legacy usage.log lines if telemetry.jsonl is still empty
            if (_events.Count == 0 && File.Exists(_usageLogPath))
            {
                var len = new FileInfo(_usageLogPath).Length;
                if (len != _lastUsageFileLen)
                {
                    _lastUsageFileLen = len;
                    try
                    {
                        using var fs = new FileStream(_usageLogPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                        using var sr = new StreamReader(fs);
                        string? line;
                        int idx = 0;
                        while ((line = sr.ReadLine()) != null)
                        {
                            var parts = line.Split('\t');
                            if (parts.Length < 5) continue;
                            long.TryParse(parts[4], out var pBytes);
                            long rBytes = parts.Length >= 6 && long.TryParse(parts[5], out var rb) ? rb : 0;
                            var rawMode = parts[3];
                            bool cacheHit = rawMode.StartsWith("cache-hit:") || rawMode.StartsWith("reuse:");
                            var mode = rawMode.Contains(':') ? rawMode.Split(':')[1] : rawMode;
                            var ev = new TelemetryEvent
                            {
                                Ts = parts[0],
                                JobId = $"legacy-{idx++}",
                                SourceHost = parts[1],
                                TargetHost = parts[2],
                                Mode = mode,
                                Summary = $"{mode} task (usage.log)",
                                PromptTokens = Math.Max(1, pBytes / 4),
                                CompletionTokens = Math.Max(1, rBytes / 4),
                                CacheHit = cacheHit,
                                Status = "done"
                            };
                            var key = $"{ev.JobId}|{ev.Ts}|{ev.Mode}";
                            if (_seenKeys.Add(key)) _events.Add(ev);
                        }
                    }
                    catch { }
                }
            }
        }
    }

    public static bool IsQuietHours() => AppConfig.Load().IsInQuietHours();

    public StatsSnapshot BuildSnapshot(string source, string serverHost, bool serverOnline, GpuInfo gpu, List<OllamaModelInfo> loadedModels)
    {
        ReloadFromDisk();
        lock (_lock)
        {
            var now = DateTime.UtcNow;
            foreach (var staleId in _activeJobs.Where(kv => (now - kv.Value.StartedUtc).TotalMinutes > 15).Select(kv => kv.Key).ToList())
                _activeJobs.Remove(staleId);

            var activeList = _activeJobs.Values
                .OrderBy(j => j.Slot)
                .Select(j => new ActiveJob
                {
                    JobId = j.JobId,
                    Slot = j.Slot,
                    SourceHost = j.SourceHost,
                    Mode = j.Mode,
                    Summary = j.Summary,
                    StartedUtc = j.StartedUtc,
                    ElapsedSec = Math.Max(0, (int)(now - j.StartedUtc).TotalSeconds),
                    LiveTps = j.LiveTps
                })
                .ToList();

            // Also check slot lock files if activeJobs is empty
            int lockCount = 0;
            if (Directory.Exists(_slotsDir))
            {
                try { lockCount = Directory.GetFiles(_slotsDir, "slot-*.lock").Length; } catch { }
            }

            var tpsEvents = _events.Where(e => e.TokensPerSec > 0.1).ToList();
            var tpsHistory = _tpsSeries.ToList();
            var gpuHistory = _gpuSeries.ToList();
            var vramHistory = _vramSeries.ToList();
            int effectiveActive = Math.Max(activeList.Count, lockCount);
            double streamingTps = activeList.Sum(j => j.LiveTps);
            double lastTps = tpsEvents.Count > 0 ? Math.Round(tpsEvents[^1].TokensPerSec, 1) : 0;
            bool recentlyActive = tpsEvents.Count > 0 && DateTimeOffset.TryParse(tpsEvents[^1].Ts, out var lastDto) && (now - lastDto.UtcDateTime).TotalSeconds <= 3.0;
            double currentTps = streamingTps > 0.1 ? Math.Round(streamingTps, 1) : ((effectiveActive > 0 || recentlyActive) ? lastTps : 0);
            double avgTps = tpsEvents.Count > 0 ? Math.Round(tpsEvents.Average(e => e.TokensPerSec), 1) : 0;
            double peakTps = Math.Max(tpsEvents.Count > 0 ? Math.Round(tpsEvents.Max(e => e.TokensPerSec), 1) : 0, tpsHistory.Count > 0 ? tpsHistory.Max() : 0);

            var todayUtc8 = now.AddHours(8).Date;
            long todaySaved = 0;
            long totalSaved = 0;
            int cacheHits = 0;
            var modeMap = new Dictionary<string, (int count, long saved)>(StringComparer.OrdinalIgnoreCase);

            foreach (var ev in _events)
            {
                long saved = ev.PromptTokens + ev.CompletionTokens;
                totalSaved += saved;
                if (ev.CacheHit) cacheHits++;
                if (DateTimeOffset.TryParse(ev.Ts, out var dto) && dto.ToOffset(TimeSpan.FromHours(8)).Date == todayUtc8)
                    todaySaved += saved;

                var m = string.IsNullOrWhiteSpace(ev.Mode) ? "prompt" : ev.Mode;
                if (!modeMap.TryGetValue(m, out var cur)) cur = (0, 0);
                modeMap[m] = (cur.count + 1, cur.saved + saved);
            }

            int totalCalls = _events.Count;
            double hitRate = totalCalls > 0 ? Math.Round((cacheHits * 100.0) / totalCalls, 1) : 0;

            return new StatsSnapshot
            {
                GeneratedUtc = now,
                Source = source,
                ServerOnline = serverOnline,
                QuietHours = IsQuietHours(),
                ServerHost = serverHost,
                MaxSlots = AppConfig.Load().MaxSlots,
                ActiveSlots = Math.Max(activeList.Count, lockCount),
                CurrentTps = currentTps,
                AvgTps = avgTps,
                PeakTps = peakTps,
                TpsHistory = tpsHistory,
                GpuHistory = gpuHistory,
                VramHistory = vramHistory,
                TotalCalls = totalCalls,
                CacheHits = cacheHits,
                CacheHitRatePct = hitRate,
                TodayTokensSaved = todaySaved,
                TotalTokensSaved = totalSaved,
                Gpu = gpu,
                LoadedModels = loadedModels,
                ActiveJobs = activeList,
                ModeBreakdown = modeMap
                    .OrderByDescending(kv => kv.Value.count)
                    .Take(8)
                    .Select(kv => new ModeStat { Mode = kv.Key, Count = kv.Value.count, TokensSaved = kv.Value.saved })
                    .ToList(),
                RecentJobs = _events.AsEnumerable().Reverse().Take(40).ToList()
            };
        }
    }
}
