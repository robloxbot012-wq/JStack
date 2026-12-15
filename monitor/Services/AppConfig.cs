using System;
using System.Collections.Generic;
using System.IO;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace LocalAideMonitor.Services;

public sealed class QuietHoursConfig
{
    [JsonPropertyName("enabled")] public bool Enabled { get; set; }
    [JsonPropertyName("start")] public string Start { get; set; } = "00:30";
    [JsonPropertyName("end")] public string End { get; set; } = "06:00";
    [JsonPropertyName("utcOffsetHours")] public double UtcOffsetHours { get; set; }
}

public sealed class AppConfig
{
    [JsonPropertyName("ollamaHosts")] public List<string> OllamaHosts { get; set; } = new() { "127.0.0.1" };
    [JsonPropertyName("ollamaPort")] public int OllamaPort { get; set; } = 11434;
    [JsonPropertyName("telemetryPort")] public int TelemetryPort { get; set; } = 11435;
    [JsonPropertyName("model")] public string Model { get; set; } = "qwen2.5-coder:14b";
    [JsonPropertyName("maxSlots")] public int MaxSlots { get; set; } = 3;
    [JsonPropertyName("quietHours")] public QuietHoursConfig QuietHours { get; set; } = new();

    public static AppConfig Load()
    {
        try
        {
            var cfgPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                "local-aide", "config.json");
            if (File.Exists(cfgPath))
            {
                var loaded = JsonSerializer.Deserialize<AppConfig>(File.ReadAllText(cfgPath));
                if (loaded != null)
                {
                    if (loaded.OllamaHosts == null || loaded.OllamaHosts.Count == 0) loaded.OllamaHosts = new() { "127.0.0.1" };
                    if (loaded.OllamaPort <= 0) loaded.OllamaPort = 11434;
                    if (loaded.TelemetryPort <= 0) loaded.TelemetryPort = 11435;
                    if (loaded.MaxSlots <= 0) loaded.MaxSlots = 3;
                    loaded.QuietHours ??= new();
                    return loaded;
                }
            }
        }
        catch { }
        return new AppConfig();
    }

    public bool IsInQuietHours()
    {
        if (!QuietHours.Enabled) return false;
        var local = DateTime.UtcNow.AddHours(QuietHours.UtcOffsetHours);
        int hm = local.Hour * 100 + local.Minute;
        int start = ParseHm(QuietHours.Start, 30);
        int end = ParseHm(QuietHours.End, 600);
        return start <= end ? (hm >= start && hm < end) : (hm >= start || hm < end);
    }

    private static int ParseHm(string s, int def)
    {
        var parts = (s ?? "").Split(':');
        return parts.Length == 2 && int.TryParse(parts[0], out var h) && int.TryParse(parts[1], out var m)
            ? h * 100 + m : def;
    }
}
