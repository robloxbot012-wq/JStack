using System.Linq;
using LocalAideMonitor.Domain;
using LocalAideMonitor.Models;
using Xunit;

namespace LocalAideMonitor.Tests;

public sealed class CursorCsvParserTests
{
    [Fact]
    public void ParseCsv_HandlesQuotedModelAndDollarCost()
    {
        const string csv =
            "Date,Kind,Model,Max Mode,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens,Total Tokens,Cost\n" +
            "2026-12-15T14:22:10Z,Included,claude-sonnet-4,No,\"1,200\",800,\"14,000\",450,\"16,450\",$0.025\n" +
            "2026-12-15T15:00:00Z,Errored,grok-4.7,No,0,0,0,0,0,$0.00";

        var rows = CursorCsvParser.ParseCsv(csv);
        var row = Assert.Single(rows);
        Assert.Equal(AiTool.Cursor, row.Tool);
        Assert.Equal(ModelFamily.Claude, row.Family);
        Assert.Equal(2000L, row.UncachedInputTokens);
        Assert.Equal(14000L, row.CacheReadTokens);
        Assert.Equal(450L, row.OutputTokens);
        Assert.Equal(0.025m, row.ExactCostUsd);
        Assert.Equal(DataProvenance.Exact, row.Provenance);
    }
}
