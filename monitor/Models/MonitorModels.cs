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

public sealed class IntelligenceBreakdown
{
    [JsonPropertyName("coding")] public double Coding { get; set; }
    [JsonPropertyName("knowledgeWork")] public double KnowledgeWork { get; set; }
    [JsonPropertyName("science")] public double Science { get; set; }
    [JsonPropertyName("general")] public double General { get; set; }
}

public sealed class TrainingStatus
{
    [JsonPropertyName("state")] public string State { get; set; } = "idle";
    [JsonPropertyName("stage")] public string Stage { get; set; } = "";
    [JsonPropertyName("stageDetail")] public string StageDetail { get; set; } = "";
    [JsonPropertyName("stageIndex")] public int StageIndex { get; set; }
    [JsonPropertyName("stageTotal")] public int StageTotal { get; set; } = 5;
    [JsonPropertyName("startedUtc")] public string StartedUtc { get; set; } = "";
    [JsonPropertyName("updatedUtc")] public string UpdatedUtc { get; set; } = "";
    [JsonPropertyName("elapsedSec")] public int ElapsedSec { get; set; }
    [JsonPropertyName("etaSec")] public int? EtaSec { get; set; }
    [JsonPropertyName("step")] public int Step { get; set; }
    [JsonPropertyName("totalSteps")] public int TotalSteps { get; set; }
    [JsonPropertyName("epoch")] public double Epoch { get; set; }
    [JsonPropertyName("totalEpochs")] public double TotalEpochs { get; set; }
    [JsonPropertyName("progressPct")] public double ProgressPct { get; set; }
    [JsonPropertyName("loss")] public double? Loss { get; set; }
    [JsonPropertyName("startLoss")] public double? StartLoss { get; set; }
    [JsonPropertyName("bestLoss")] public double? BestLoss { get; set; }
    [JsonPropertyName("evalLoss")] public double? EvalLoss { get; set; }
    [JsonPropertyName("learningRate")] public double? LearningRate { get; set; }
    [JsonPropertyName("gradNorm")] public double? GradNorm { get; set; }
    [JsonPropertyName("trainTokensPerSec")] public double TrainTokensPerSec { get; set; }
    [JsonPropertyName("samplesPerSec")] public double SamplesPerSec { get; set; }
    [JsonPropertyName("lossHistory")] public List<double> LossHistory { get; set; } = new();
    [JsonPropertyName("evalLossHistory")] public List<double> EvalLossHistory { get; set; } = new();
    [JsonPropertyName("datasetRows")] public int DatasetRows { get; set; }
    [JsonPropertyName("holdoutRows")] public int HoldoutRows { get; set; }
    [JsonPropertyName("adapterVersion")] public string AdapterVersion { get; set; } = "";
    [JsonPropertyName("baseModelLabel")] public string BaseModelLabel { get; set; } = "";
    [JsonPropertyName("loraConfigSummary")] public string LoraConfigSummary { get; set; } = "";
    [JsonPropertyName("downloadGb")] public double DownloadGb { get; set; }
    [JsonPropertyName("downloadTotalGb")] public double DownloadTotalGb { get; set; }
    [JsonPropertyName("baselineScore")] public double? BaselineScore { get; set; }
    [JsonPropertyName("baseIntelligenceScore")] public double? BaseIntelligenceScore { get; set; }
    [JsonPropertyName("currentIntelligenceScore")] public double? CurrentIntelligenceScore { get; set; }
    [JsonPropertyName("intelligenceBreakdown")] public IntelligenceBreakdown? IntelligenceBreakdown { get; set; }
    [JsonPropertyName("logTail")] public List<string> LogTail { get; set; } = new();
    [JsonPropertyName("lastResult")] public string LastResult { get; set; } = "";
    [JsonPropertyName("lastScore")] public double? LastScore { get; set; }
    [JsonPropertyName("activeVersion")] public string ActiveVersion { get; set; } = "base";
    [JsonPropertyName("pid")] public int? Pid { get; set; } = 0;
    [JsonPropertyName("continuousEnabled")] public bool ContinuousEnabled { get; set; }
    [JsonPropertyName("stopRequested")] public bool StopRequested { get; set; }
    [JsonPropertyName("round")] public int Round { get; set; }
    [JsonPropertyName("promotedCount")] public int PromotedCount { get; set; }
    [JsonPropertyName("improvedSincePromote")] public int ImprovedSincePromote { get; set; }
    [JsonPropertyName("testingLoss")] public double? TestingLoss { get; set; }
    [JsonPropertyName("baseTestingLoss")] public double? BaseTestingLoss { get; set; }
    [JsonPropertyName("bestTestingLoss")] public double? BestTestingLoss { get; set; }
    [JsonPropertyName("liveTestingLoss")] public double? LiveTestingLoss { get; set; }
    [JsonPropertyName("testingLossHistory")] public List<double> TestingLossHistory { get; set; } = new();
    [JsonPropertyName("testingLossStepIndices")] public List<int> TestingLossStepIndices { get; set; } = new();
    [JsonPropertyName("testRows")] public int TestRows { get; set; }
    [JsonPropertyName("diskFreedGb")] public double DiskFreedGb { get; set; }
    [JsonPropertyName("ollamaQwenTags")] public int OllamaQwenTags { get; set; } = 0;
    [JsonPropertyName("activeModelDigest")] public string ActiveModelDigest { get; set; } = "";
}

public sealed class StatsSnapshot
{
    [JsonPropertyName("generatedUtc")] public DateTime GeneratedUtc { get; set; } = DateTime.UtcNow;
    [JsonPropertyName("source")] public string Source { get; set; } = "local";
    [JsonPropertyName("serverOnline")] public bool ServerOnline { get; set; }
    [JsonPropertyName("quietHours")] public bool QuietHours { get; set; }
    [JsonPropertyName("serverHost")] public string ServerHost { get; set; } = "";
    [JsonPropertyName("maxSlots")] public int MaxSlots { get; set; } = 4;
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
