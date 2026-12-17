using System;
using LocalAideMonitor.Models;

namespace LocalAideMonitor.Domain;

public static class ModelNormalizer
{
    public static (ModelFamily Family, string CanonicalName) Normalize(string? rawModelId, AiTool tool)
    {
        string raw = (rawModelId ?? string.Empty).Trim();
        string lower = raw.ToLowerInvariant();

        if (string.IsNullOrEmpty(lower) || lower == "unknown")
        {
            return tool switch
            {
                AiTool.LocalAide => (ModelFamily.QwenLocal, "Qwen4 35B-A3B (Local)"),
                AiTool.Cursor => (ModelFamily.Other, "Cursor Composer"),
                AiTool.GrokCli => (ModelFamily.Grok, "Grok"),
                AiTool.Antigravity => (ModelFamily.Gemini, "Antigravity Model"),
                AiTool.GeminiCli => (ModelFamily.Gemini, "Gemini"),
                _ => (ModelFamily.Other, "Unknown Model")
            };
        }

        if (lower.StartsWith("qwen4") || lower.StartsWith("qwen3") || lower.Contains(":iq4") || lower.Contains("local"))
        {
            string display = lower.Contains("qwen4-35b") ? "Qwen4 35B-A3B (Local)"
                : lower.StartsWith("qwen3:8b") ? "Qwen3 8B (Local)"
                : raw + " (Local)";
            return (ModelFamily.QwenLocal, display);
        }

        if (lower == "zero-llm-parser" || lower == "ast-parser")
            return (ModelFamily.QwenLocal, "Zero-LLM Parser (Local)");

        if (lower.StartsWith("gemini"))
        {
            string name = lower switch
            {
                "gemini-4-neon-xhigh" => "Gemini 4 Neon (xHigh)",
                "gemini-4-neon-high" => "Gemini 4 Neon (High)",
                "gemini-4-neon-medium" => "Gemini 4 Neon (Medium)",
                "gemini-4-neon-low" => "Gemini 4 Neon (Low)",
                "gemini-4-hydrogen-tiered-xhigh" => "Gemini 4 Hydrogen Tiered (xHigh)",
                "gemini-4-hydrogen-tiered-high" => "Gemini 4 Hydrogen Tiered (High)",
                "gemini-4-hydrogen-high" => "Gemini 4 Hydrogen (High)",
                "gemini-4-hydrogen-medium" => "Gemini 4 Hydrogen (Medium)",
                "gemini-4-hydrogen-low" => "Gemini 4 Hydrogen (Low)",
                "gemini-4-carbon-high" => "Gemini 4 Carbon (High)",
                "gemini-4-carbon-medium" => "Gemini 4 Carbon (Medium)",
                _ when lower.StartsWith("gemini-4-neon") => "Gemini 4 Neon",
                _ when lower.StartsWith("gemini-4-hydrogen") => "Gemini 4 Hydrogen",
                _ when lower.StartsWith("gemini-4-carbon") => "Gemini 4 Carbon",
                _ when lower.StartsWith("gemini-2.5-pro") => "Gemini 2.5 Pro",
                _ when lower.StartsWith("gemini-2.5-flash") => "Gemini 2.5 Flash",
                _ => FormatSlug(raw)
            };
            return (ModelFamily.Gemini, name);
        }

        if (lower.StartsWith("grok"))
        {
            string name = lower switch
            {
                "grok-4.7-xhigh" => "Grok 4.7 (xHigh)",
                "grok-4.7-build" => "Grok 4.7 Build",
                "grok-4.7" => "Grok 4.7",
                "grok-4.6-build" => "Grok 4.6 Build",
                "grok-4.6" => "Grok 4.6",
                _ when lower.StartsWith("grok-3-mini") => "Grok 3 Mini",
                _ when lower.StartsWith("grok-code") => "Grok Code",
                _ => FormatSlug(raw)
            };
            return (ModelFamily.Grok, name);
        }

        if (lower.StartsWith("claude"))
        {
            string name = lower.Contains("opus") ? "Claude Opus"
                : lower.Contains("sonnet") ? "Claude Sonnet"
                : lower.Contains("haiku") ? "Claude Haiku"
                : FormatSlug(raw);
            return (ModelFamily.Claude, name);
        }

        if (lower.StartsWith("gpt-") || lower.StartsWith("o1") || lower.StartsWith("o3") || lower.StartsWith("o4"))
            return (ModelFamily.OpenAi, raw.ToUpperInvariant().Replace("GPT-", "GPT-"));

        return (ModelFamily.Other, FormatSlug(raw));
    }

    public static string ToolDisplayName(AiTool tool) => tool switch
    {
        AiTool.LocalAide => "Local-Aide",
        AiTool.Antigravity => "Antigravity",
        AiTool.Cursor => "Cursor",
        AiTool.GrokCli => "Grok CLI",
        AiTool.GeminiCli => "Gemini CLI",
        _ => tool.ToString()
    };

    public static string FamilyDisplayName(ModelFamily family) => family switch
    {
        ModelFamily.QwenLocal => "Local Qwen",
        ModelFamily.Gemini => "Gemini",
        ModelFamily.Grok => "Grok",
        ModelFamily.Claude => "Claude",
        ModelFamily.OpenAi => "OpenAI",
        _ => "Other"
    };

    private static string FormatSlug(string raw)
    {
        var parts = raw.Split(new[] { '-', '_' }, StringSplitOptions.RemoveEmptyEntries);
        for (int i = 0; i < parts.Length; i++)
        {
            if (parts[i].Length > 0 && char.IsLetter(parts[i][0]))
                parts[i] = char.ToUpperInvariant(parts[i][0]) + parts[i][1..];
        }
        return string.Join(' ', parts);
    }
}
