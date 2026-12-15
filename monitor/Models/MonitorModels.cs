using System;
using System.Collections.Generic;
using System.Text.Json.Serialization;

namespace LocalAideMonitor.Models;

public sealed class TelemetryEvent
{
    [JsonPropertyName("ts")] public string Ts { get; set; } = "";
    [JsonPropertyName("jobId")] public string JobId { get; set; } = "";
    [JsonPropertyName("slot")] public int Slot { get; set; }
    [JsonPropertyName("sourceHost")] public string SourceHost { get; set; } = "";
    [JsonPropertyName("targetHost")] public string TargetHost { get; set; } = "";
    [JsonPropertyName("model")] public string Model { get; set; } = "";
    [JsonPropertyName("mode")] public string Mode { get; set; } = "prompt";
    [JsonPropertyName("summary")] public string Summary { get; set; } = "";
    [JsonPropertyName("promptTokens")] public long PromptTokens { get; set; }
    [JsonPropertyName("completionTokens")] public long CompletionTokens { get; set; }
    [JsonPropertyName("tokensPerSec")] public double TokensPerSec { get; set; }
    [JsonPropertyName("durationMs")] public long DurationMs { get; set; }
    [JsonPropertyName("cacheHit")] public bool CacheHit { get; set; }
    [JsonPropertyName("status")] public string Status { get; set; } = "done";
}

public sealed class ActiveJob
{
    [JsonPropertyName("jobId")] public string JobId { get; set; } = "";
    [JsonPropertyName("slot")] public int Slot { get; set; }
    [JsonPropertyName("sourceHost")] public string SourceHost { get; set; } = "";
    [JsonPropertyName("mode")] public string Mode { get; set; } = "";
    [JsonPropertyName("summary")] public string Summary { get; set; } = "";
    [JsonPropertyName("startedUtc")] public DateTime StartedUtc { get; set; }
    [JsonPropertyName("elapsedSec")] public int ElapsedSec { get; set; }
    [JsonPropertyName("liveTps")] public double LiveTps { get; set; }
}

public sealed class GpuInfo
{
    [JsonPropertyName("available")] public bool Available { get; set; }
    [JsonPropertyName("name")] public string Name { get; set; } = "Unavailable";
    [JsonPropertyName("utilizationPct")] public int UtilizationPct { get; set; }
    [JsonPropertyName("vramUsedMb")] public int VramUsedMb { get; set; }
    [JsonPropertyName("vramTotalMb")] public int VramTotalMb { get; set; }
    [JsonPropertyName("tempC")] public double TempC { get; set; }
}

public sealed class OllamaModelInfo
{
    [JsonPropertyName("name")] public string Name { get; set; } = "";
    [JsonPropertyName("sizeVramMb")] public long SizeVramMb { get; set; }
    [JsonPropertyName("contextLength")] public int ContextLength { get; set; }
}

public sealed class ModeStat
{
    [JsonPropertyName("mode")] public string Mode { get; set; } = "";
    [JsonPropertyName("count")] public int Count { get; set; }
    [JsonPropertyName("tokensSaved")] public long TokensSaved { get; set; }
}

public sealed class TrainingStatus
{
    [JsonPropertyName("state")] public string State { get; set; } = "idle";
    [JsonPropertyName("stage")] public string Stage { get; set; } = "";
    [JsonPropertyName("startedUtc")] public string StartedUtc { get; set; } = "";
    [JsonPropertyName("lastResult")] public string LastResult { get; set; } = "";
    [JsonPropertyName("lastScore")] public double? LastScore { get; set; }
    [JsonPropertyName("activeVersion")] public string ActiveVersion { get; set; } = "base";
    [JsonPropertyName("pid")] public int? Pid { get; set; } = 0;
}

public sealed class StatsSnapshot
{
    [JsonPropertyName("generatedUtc")] public DateTime GeneratedUtc { get; set; } = DateTime.UtcNow;
    [JsonPropertyName("source")] public string Source { get; set; } = "local";
    [JsonPropertyName("serverOnline")] public bool ServerOnline { get; set; }
    [JsonPropertyName("quietHours")] public bool QuietHours { get; set; }
    [JsonPropertyName("serverHost")] public string ServerHost { get; set; } = "";
    [JsonPropertyName("maxSlots")] public int MaxSlots { get; set; } = 3;
    [JsonPropertyName("activeSlots")] public int ActiveSlots { get; set; }
    [JsonPropertyName("currentTps")] public double CurrentTps { get; set; }
    [JsonPropertyName("avgTps")] public double AvgTps { get; set; }
    [JsonPropertyName("peakTps")] public double PeakTps { get; set; }
    [JsonPropertyName("tpsHistory")] public List<double> TpsHistory { get; set; } = new();
    [JsonPropertyName("gpuHistory")] public List<double> GpuHistory { get; set; } = new();
    [JsonPropertyName("vramHistory")] public List<double> VramHistory { get; set; } = new();
    [JsonPropertyName("totalCalls")] public int TotalCalls { get; set; }
    [JsonPropertyName("cacheHits")] public int CacheHits { get; set; }
    [JsonPropertyName("cacheHitRatePct")] public double CacheHitRatePct { get; set; }
    [JsonPropertyName("todayTokensSaved")] public long TodayTokensSaved { get; set; }
    [JsonPropertyName("totalTokensSaved")] public long TotalTokensSaved { get; set; }
    [JsonPropertyName("gpu")] public GpuInfo Gpu { get; set; } = new();
    [JsonPropertyName("loadedModels")] public List<OllamaModelInfo> LoadedModels { get; set; } = new();
    [JsonPropertyName("activeJobs")] public List<ActiveJob> ActiveJobs { get; set; } = new();
    [JsonPropertyName("modeBreakdown")] public List<ModeStat> ModeBreakdown { get; set; } = new();
    [JsonPropertyName("recentJobs")] public List<TelemetryEvent> RecentJobs { get; set; } = new();
    [JsonPropertyName("trainingStatus")] public TrainingStatus TrainingStatus { get; set; } = new();
}
