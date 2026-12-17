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
        Assert.Equal("Cursor IDE", row.ProjectName);
    }

    [Fact]
    public void ParseCsv_SplitsCloudAgentRowsIntoThisEnvironment()
    {
        const string csv =
            "Date,User,Cloud Agent ID,Automation ID,Kind,Model,Max Mode,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens,Total Tokens,Cost\n" +
            "2026-12-17T02:00:00Z,user@example.com,,,Included,claude-sonnet-4,No,100,50,200,40,390,$0.01\n" +
            "2026-12-17T03:00:00.000Z,,bc-fdb1fb58-4726-5a4c-8467-7384ee778e95,,Included,grok-4.7,No,\"1,000\",500,\"8,000\",250,\"9,750\",$0.04\n" +
            "2026-12-17T04:00:00Z,,-,,Included,grok-4.7,No,10,0,0,5,15,$0.00\n";

        var rows = CursorCsvParser.ParseCsv(csv);
        Assert.Equal(3, rows.Count);

        var local = rows[0];
        Assert.Equal(AiTool.Cursor, local.Tool);
        Assert.Equal("Cursor IDE", local.ProjectName);
        Assert.Equal(150L, local.UncachedInputTokens);
        Assert.StartsWith("cursor-csv:", local.SourceId);

        var here = rows[1];
        Assert.Equal(AiTool.Cursor, here.Tool);
        Assert.Equal(ModelFamily.Grok, here.Family);
        Assert.Equal("Grok 4.7", here.CanonicalModelName);
        Assert.Equal("Here", here.ProjectName);
        Assert.Equal(1500L, here.UncachedInputTokens);
        Assert.Equal(8000L, here.CacheReadTokens);
        Assert.Equal(250L, here.OutputTokens);
        Assert.Equal(0.04m, here.ExactCostUsd);
        Assert.Contains("bc-fdb1fb58-4726-5a4c-8467-7384ee778e95", here.SourceId);
        Assert.StartsWith("cursor-cloud:", here.SourceId);

        Assert.Equal(AiTool.Cursor, rows[2].Tool);
        Assert.Equal("Cursor IDE", rows[2].ProjectName);
    }
}
