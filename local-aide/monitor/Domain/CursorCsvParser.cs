using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using LocalAideMonitor.Models;

namespace LocalAideMonitor.Domain;

public static class CursorCsvParser
{
    public static IReadOnlyList<UsageRecord> ParseCsv(string csvText)
    {
        var records = new List<UsageRecord>();
        if (string.IsNullOrWhiteSpace(csvText)) return records;

        using var reader = new StringReader(csvText);
        string? headerLine = reader.ReadLine();
        if (headerLine == null) return records;

        var headers = SplitCsvRow(headerLine);
        var col = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        for (int i = 0; i < headers.Count; i++)
            col[headers[i].Trim()] = i;

        int idxDate = FindCol(col, "Date", "Timestamp", "Created At");
        int idxModel = FindCol(col, "Model");
        int idxInWithCache = FindCol(col, "Input (w/ Cache Write)", "Input With Cache Write");
        int idxInNoCache = FindCol(col, "Input (w/o Cache Write)", "Input Without Cache Write", "Input Tokens");
        int idxCacheRead = FindCol(col, "Cache Read", "Cache Read Tokens");
        int idxOutput = FindCol(col, "Output Tokens", "Output");
        int idxTotal = FindCol(col, "Total Tokens");
        int idxCost = FindCol(col, "Cost", "Cost (USD)", "Total Cost");
        int idxKind = FindCol(col, "Kind", "Type");
        int idxCloudAgent = FindCol(col, "Cloud Agent ID", "CloudAgentId");

        if (idxDate < 0 || idxModel < 0) return records;

        string? line;
        int rowIndex = 0;
        while ((line = reader.ReadLine()) != null)
        {
            rowIndex++;
            if (string.IsNullOrWhiteSpace(line)) continue;
            var cells = SplitCsvRow(line);
            string dateRaw = GetCell(cells, idxDate);
            if (!DateTimeOffset.TryParse(dateRaw, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var ts))
                continue;

            string kind = GetCell(cells, idxKind);
            if (kind.Contains("Errored", StringComparison.OrdinalIgnoreCase) && GetLong(cells, idxOutput) == 0)
                continue;

            string rawModel = GetCell(cells, idxModel);
            string cloudAgentId = GetCell(cells, idxCloudAgent);
            // Cloud Agent ID marks this Cursor / Grok cloud environment.
            // Stay on AiTool.Cursor so the existing Cursor card includes these tokens.
            // Project "Here" separates them from local "Cursor IDE" rows.
            bool isHere = IsCloudEnvironmentId(cloudAgentId);
            var (family, canonical) = ModelNormalizer.Normalize(rawModel, AiTool.Cursor);

            long inWithCache = GetLong(cells, idxInWithCache);
            long inNoCache = GetLong(cells, idxInNoCache);
            long uncachedInput = inWithCache + inNoCache;
            long cacheRead = GetLong(cells, idxCacheRead);
            long output = GetLong(cells, idxOutput);
            long totalCol = GetLong(cells, idxTotal);

            if (uncachedInput == 0 && cacheRead == 0 && output == 0 && totalCol > 0)
                uncachedInput = totalCol;

            decimal? exactCost = TryGetCost(GetCell(cells, idxCost));
            decimal estCost = exactCost ?? PricingTable.EstimateCostUsd(rawModel, family, uncachedInput, cacheRead, output);

            string sourceId = isHere
                ? $"cursor-cloud:{cloudAgentId}:{ts.ToUnixTimeMilliseconds()}:{rawModel}:{uncachedInput}:{cacheRead}:{output}:{rowIndex}"
                : $"cursor-csv:{ts.ToUnixTimeMilliseconds()}:{rawModel}:{uncachedInput}:{cacheRead}:{output}:{rowIndex}";
            records.Add(new UsageRecord(
                TimestampUtc: ts,
                Tool: AiTool.Cursor,
                Family: family,
                RawModelId: rawModel,
                CanonicalModelName: canonical,
                ProjectName: isHere ? "Here" : "Cursor IDE",
                UncachedInputTokens: Math.Max(0, uncachedInput),
                CacheReadTokens: Math.Max(0, cacheRead),
                OutputTokens: Math.Max(0, output),
                RequestCount: 1,
                ExactCostUsd: exactCost,
                EstimatedCostUsd: estCost,
                Provenance: DataProvenance.Exact,
                SourceId: sourceId));
        }

        return records;
    }

    private static bool IsCloudEnvironmentId(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return false;
        string id = raw.Trim();
        return !id.Equals("-", StringComparison.Ordinal)
            && !id.Equals("n/a", StringComparison.OrdinalIgnoreCase)
            && !id.Equals("none", StringComparison.OrdinalIgnoreCase)
            && !id.Equals("null", StringComparison.OrdinalIgnoreCase);
    }

    private static int FindCol(Dictionary<string, int> col, params string[] names)
    {
        foreach (var n in names)
        {
            if (col.TryGetValue(n, out int idx)) return idx;
        }
        return -1;
    }

    private static string GetCell(List<string> cells, int idx)
        => idx >= 0 && idx < cells.Count ? cells[idx].Trim() : string.Empty;

    private static long GetLong(List<string> cells, int idx)
    {
        string s = GetCell(cells, idx).Replace(",", "");
        return long.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out long v) ? v : 0L;
    }

    private static decimal? TryGetCost(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        string clean = raw.Replace("$", "").Replace(",", "").Trim();
        return decimal.TryParse(clean, NumberStyles.Number, CultureInfo.InvariantCulture, out decimal d) ? d : null;
    }

    private static List<string> SplitCsvRow(string line)
    {
        var result = new List<string>();
        var sb = new StringBuilder();
        bool inQuotes = false;
        for (int i = 0; i < line.Length; i++)
        {
            char c = line[i];
            if (inQuotes)
            {
                if (c == '"')
                {
                    if (i + 1 < line.Length && line[i + 1] == '"')
                    {
                        sb.Append('"');
                        i++;
                    }
                    else
                    {
                        inQuotes = false;
                    }
                }
                else
                {
                    sb.Append(c);
                }
            }
            else
            {
                if (c == '"') inQuotes = true;
                else if (c == ',') { result.Add(sb.ToString()); sb.Clear(); }
                else sb.Append(c);
            }
        }
        result.Add(sb.ToString());
        return result;
    }
}
