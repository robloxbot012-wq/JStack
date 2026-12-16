using System;
using System.Globalization;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using LocalAideMonitor.Controls;
using LocalAideMonitor.Domain;
using LocalAideMonitor.Models;

namespace LocalAideMonitor.Views;

public partial class OverviewView : UserControl
{
    public event Action<NavSection>? NavigateRequested;

    public OverviewView()
    {
        InitializeComponent();
    }

    private void OpenCloud_Click(object sender, RoutedEventArgs e) => NavigateRequested?.Invoke(NavSection.Cloud);

    public void Render(CloudDashboardSnapshot cloudSnap, GitHubSnapshot ghSnap, TimeWindow window)
    {
        var agg = cloudSnap.ByWindow[window];
        string winLabel = window switch
        {
            TimeWindow.Today => "Today",
            TimeWindow.Days7 => "7d",
            TimeWindow.Days30 => "30d",
            _ => "All-Time"
        };

        BalanceBar.Update(agg, winLabel);

        long totalIn = agg.LocalTotals.UncachedInputTokens + agg.CloudTotals.UncachedInputTokens;
        long totalCache = agg.LocalTotals.CacheReadTokens + agg.CloudTotals.CacheReadTokens;
        long totalOut = agg.LocalTotals.OutputTokens + agg.CloudTotals.OutputTokens;
        long mainGrand = totalIn + totalOut;
        long grand = totalIn + totalCache + totalOut;

        KpiTotalTokens.Text = Formatters.FormatCount(mainGrand);
        KpiTotalSplit.Text = $"In {Formatters.FormatCount(totalIn)} · Out {Formatters.FormatCount(totalOut)} · Cache {Formatters.FormatCount(totalCache)}";

        KpiCloudCost.Text = Formatters.FormatCost(agg.CloudTotals.EffectiveCostUsd, agg.CloudTotals.HasEstimatedCost);
        KpiSavedCost.Text = $"Saved ~{Formatters.FormatCost(agg.EstimatedCloudSavingsUsd)} locally";

        KpiStreak.Text = $"{agg.CurrentStreakDays} day{(agg.CurrentStreakDays == 1 ? "" : "s")}";
        KpiPeakHour.Text = $"Best: {agg.LongestStreakDays}d · Peak: {agg.PeakHourLocal:00}:00";

        var ghWin = ghSnap.ByWindow[window];
        KpiGitHubCommits.Text = $"{ghWin.Commits:N0} commit{(ghWin.Commits == 1 ? "" : "s")}";
        KpiGitHubPrs.Text = $"{ghWin.Pushes} pushes · {ghWin.PrsMerged}/{ghWin.PrsOpened} PRs merged";

        double inPct = grand > 0 ? Math.Clamp(totalIn * 100.0 / grand, 0.0, 100.0) : 0.0;
        double cachePct = grand > 0 ? Math.Clamp(totalCache * 100.0 / grand, 0.0, 100.0) : 0.0;
        double outPct = grand > 0 ? Math.Clamp(totalOut * 100.0 / grand, 0.0, 100.0) : 0.0;

        KpiUncachedTokens.Text = Formatters.FormatCount(totalIn);
        KpiUncachedShare.Text = inPct.ToString("0.0", CultureInfo.InvariantCulture) + "%";
        KpiCacheTokens.Text = Formatters.FormatCount(totalCache);
        KpiCacheShare.Text = cachePct.ToString("0.0", CultureInfo.InvariantCulture) + "%";
        KpiOutputTokens.Text = Formatters.FormatCount(totalOut);
        KpiOutputShare.Text = outPct.ToString("0.0", CultureInfo.InvariantCulture) + "%";

        RenderFavoriteModels(agg);
        PeakHoursChart.SetPeakSeries(agg.PeakTitle, agg.PeakSeries, agg.PeakSummary);
        RenderToolsAndProjects(agg, ghWin);

        // Bottom Efficiency & Volume Strip
        int locReqs = agg.LocalTotals.RequestCount;
        int cldReqs = agg.CloudTotals.RequestCount;
        int totalReqs = locReqs + cldReqs;
        KpiTotalRequests.Text = totalReqs.ToString("N0");
        KpiRequestSplit.Text = $"{locReqs:N0} local · {cldReqs:N0} cloud";

        long avgMainPerReq = totalReqs > 0 ? mainGrand / totalReqs : 0;
        KpiAvgTokPerReq.Text = Formatters.FormatCount(avgMainPerReq);

        long totalInputAll = totalIn + totalCache;
        double cacheHitRate = totalInputAll > 0 ? Math.Clamp(totalCache * 100.0 / totalInputAll, 0.0, 100.0) : 0.0;
        KpiCacheHitRate.Text = cacheHitRate.ToString("0.0", CultureInfo.InvariantCulture) + "%";

        int projCount = agg.TopProjects.Count;
        int repoCount = ghWin.TopRepos.Count;
        KpiActiveProjects.Text = (projCount + repoCount).ToString("N0");
        KpiActiveProjectsSub.Text = $"{projCount} AI project{(projCount == 1 ? "" : "s")} · {repoCount} GH repo{(repoCount == 1 ? "" : "s")}";
    }

    private void RenderFavoriteModels(WindowAggregate agg)
    {
        FavoriteModelsPanel.Children.Clear();
        if (agg.TopModels.Count == 0)
        {
            FavoriteModelsPanel.Children.Add(new TextBlock
            {
                Text = "No AI token activity recorded in this time window yet.",
                Style = (Style)FindResource("TypeCallout")
            });
            return;
        }

        long maxMain = Math.Max(1L, agg.TopModels.Max(x => x.MainTokens));
        foreach (var m in agg.TopModels.Take(6))
        {
            var row = new StackPanel { Margin = new Thickness(0, 0, 0, 10) };
            var header = new Grid();
            header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            string cacheNote = m.CacheReadTokens > 0 ? $" · Cache {Formatters.FormatCount(m.CacheReadTokens)}" : "";
            var left = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            left.Children.Add(new TextBlock { Text = m.DisplayName, Style = (Style)FindResource("TypeBody"), FontWeight = FontWeights.SemiBold });
            left.Children.Add(new TextBlock { Text = $"  ·  {m.Subtitle}{cacheNote}", Style = (Style)FindResource("TypeCallout"), VerticalAlignment = VerticalAlignment.Center });
            Grid.SetColumn(left, 0);

            var badge = new ProvenanceBadge();
            badge.SetProvenance(m.Provenance);
            badge.Margin = new Thickness(8, 0, 10, 0);
            Grid.SetColumn(badge, 1);

            string metricText = m.MainTokens > 0
                ? $"{Formatters.FormatCount(m.MainTokens)} ({Math.Clamp(m.SharePct, 0.0, 100.0).ToString("0.0", CultureInfo.InvariantCulture)}%)"
                : $"{m.RequestCount:N0} ops";
            var val = new TextBlock
            {
                Text = metricText,
                Style = (Style)FindResource("TypeBody"),
                FontWeight = FontWeights.SemiBold,
                VerticalAlignment = VerticalAlignment.Center
            };
            Grid.SetColumn(val, 2);

            header.Children.Add(left);
            header.Children.Add(badge);
            header.Children.Add(val);
            row.Children.Add(header);

            var track = new Border
            {
                Height = 6,
                CornerRadius = new CornerRadius(3),
                Background = (Brush)FindResource("SurfaceControl"),
                Margin = new Thickness(0, 5, 0, 0),
                ClipToBounds = true
            };
            string fillKey = m.Family switch
            {
                ModelFamily.QwenLocal => "SignalLocal",
                ModelFamily.Gemini => "SignalGemini",
                ModelFamily.Grok => "SignalGrok",
                _ => "SignalCursor"
            };
            track.Child = new Border
            {
                Height = 6,
                CornerRadius = new CornerRadius(3),
                HorizontalAlignment = HorizontalAlignment.Left,
                Background = (Brush)FindResource(fillKey),
                Width = m.MainTokens > 0 ? Math.Max(10, 320.0 * m.MainTokens / maxMain) : 10
            };
            row.Children.Add(track);
            FavoriteModelsPanel.Children.Add(row);
        }
    }

    private void RenderToolsAndProjects(WindowAggregate agg, GitHubWindowStats gh)
    {
        TopToolsAndProjectsPanel.Children.Clear();

        void AddRow(string label, string right, string colorKey)
        {
            var g = new DockPanel { Margin = new Thickness(0, 0, 0, 6) };
            var r = new TextBlock { Text = right, Style = (Style)FindResource("TypeBody"), FontWeight = FontWeights.SemiBold, Foreground = (Brush)FindResource(colorKey) };
            DockPanel.SetDock(r, Dock.Right);
            g.Children.Add(r);
            g.Children.Add(new TextBlock { Text = label, Style = (Style)FindResource("TypeCallout"), TextTrimming = TextTrimming.CharacterEllipsis });
            TopToolsAndProjectsPanel.Children.Add(g);
        }

        foreach (var t in agg.TopTools.Take(3))
        {
            string rightText = t.MainTokens > 0
                ? $"{Formatters.FormatCount(t.MainTokens)} ({Math.Clamp(t.SharePct, 0.0, 100.0).ToString("0.0", CultureInfo.InvariantCulture)}%)"
                : $"{t.RequestCount:N0} ops";
            AddRow($"Tool: {t.DisplayName}", rightText, "TextPrimary");
        }

        foreach (var p in agg.TopProjects.Take(2))
        {
            var matchedRepo = gh.TopRepos.FirstOrDefault(r => GitHubView.NamesMatchProject(r.NameWithOwner, p.DisplayName));
            string suffix = matchedRepo != null ? $" · GH {matchedRepo.Commits}c" : "";
            string val = p.MainTokens > 0 ? Formatters.FormatCount(p.MainTokens) : $"{p.RequestCount:N0} ops";
            AddRow($"Project: {p.DisplayName}{suffix}", val, "AccentPrimary");
        }

        if (gh.TopRepos.Count > 0)
            AddRow($"Top Repo: {gh.TopRepos[0].NameWithOwner}", $"{gh.TopRepos[0].Commits} commits", "SignalGitHub");
    }
}
