using System;
using System.Globalization;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using LocalAideMonitor.Domain;
using LocalAideMonitor.Models;

namespace LocalAideMonitor.Views;

public partial class GitHubView : UserControl
{
    public event Action? RefreshRequested;

    public GitHubView()
    {
        InitializeComponent();
    }

    private void RefreshGitHub_Click(object sender, RoutedEventArgs e) => RefreshRequested?.Invoke();

    public void Render(GitHubSnapshot snap, TimeWindow window, CloudDashboardSnapshot? cloudSnap = null)
    {
        GhAccountText.Text = $"@{snap.AccountLogin}";

        if (!string.IsNullOrWhiteSpace(snap.Error))
        {
            GhStatusPill.Background = (Brush)FindResource("TintWarningBg");
            GhStatusBadge.Foreground = (Brush)FindResource("SignalWarning");
            GhStatusBadge.Text = snap.IsFromCache ? "◐ Cached" : "! Offline";
            GhSyncMetaText.Text = snap.Error;
        }
        else if (snap.LastRefreshedUtc == DateTimeOffset.MinValue)
        {
            GhStatusPill.Background = (Brush)FindResource("SurfaceControl");
            GhStatusBadge.Foreground = (Brush)FindResource("TextSecondary");
            GhStatusBadge.Text = "○ Syncing";
            GhSyncMetaText.Text = "Querying gh CLI...";
        }
        else
        {
            GhStatusPill.Background = (Brush)FindResource("TintLocalBg");
            GhStatusBadge.Foreground = (Brush)FindResource("SignalLocal");
            GhStatusBadge.Text = "✓ Live";
            GhSyncMetaText.Text = $"Updated {Formatters.FormatTimeAgo(snap.LastRefreshedUtc, DateTimeOffset.UtcNow)}";
        }

        var w = snap.ByWindow[window];
        KpiPushes.Text = w.Pushes.ToString("N0");
        KpiCommits.Text = w.Commits.ToString("N0");
        KpiPrsOpened.Text = w.PrsOpened.ToString("N0");
        KpiPrsMerged.Text = w.PrsMerged.ToString("N0");
        double mergeRate = Math.Clamp(w.PrsOpened > 0 ? w.PrsMerged * 100.0 / w.PrsOpened : (w.PrsMerged > 0 ? 100.0 : 0.0), 0.0, 100.0);
        KpiMergeRate.Text = $"{mergeRate.ToString("0.#", CultureInfo.InvariantCulture)}% merge ratio";

        ContributionCalendar.Update(snap.CalendarDays, snap.TotalYearContributions);

        CadenceChart.SetGitHubCadence(
            "DAILY COMMITS & PR ACTIVITY",
            w.DailyCadence,
            $"{w.DailyCadence.Count}d window · hover bars for details");

        var aiProjects = cloudSnap?.ByWindow[window].TopProjects ?? Array.Empty<LeaderboardEntry>();
        RenderRepos(w, aiProjects);
        RenderFeed(snap);

        // Bottom GitHub Annual & Streak Summary Strip
        KpiYearContribs.Text = snap.TotalYearContributions.ToString("N0");
        var activeDates = snap.CalendarDays.Where(d => d.Count > 0).Select(d => d.Date).ToList();
        KpiActiveGhDays.Text = activeDates.Count.ToString("N0");
        var (curGh, bestGh) = UsageAggregator.ComputeStreaks(activeDates, DateOnly.FromDateTime(DateTime.Today));
        KpiGhStreak.Text = $"{curGh} day{(curGh == 1 ? "" : "s")}";
        KpiGhBestStreak.Text = $"Best: {bestGh} day{(bestGh == 1 ? "" : "s")}";
        int openPrs = snap.RecentPrs.Count(p => string.Equals(p.State, "OPEN", StringComparison.OrdinalIgnoreCase));
        KpiOpenPrs.Text = openPrs.ToString("N0");
    }

    public static bool NamesMatchProject(string repoNameWithOwner, string projectName)
    {
        if (string.IsNullOrWhiteSpace(repoNameWithOwner) || string.IsNullOrWhiteSpace(projectName)) return false;
        string repo = repoNameWithOwner.Contains('/') ? repoNameWithOwner[(repoNameWithOwner.IndexOf('/') + 1)..] : repoNameWithOwner;
        string normRepo = NormalizeSlug(repo);
        string normProj = NormalizeSlug(projectName);
        if (string.IsNullOrEmpty(normRepo) || string.IsNullOrEmpty(normProj)) return false;
        return normRepo == normProj || normRepo.Contains(normProj) || normProj.Contains(normRepo);
    }

    private static string NormalizeSlug(string s)
    {
        var chars = s.ToLowerInvariant().Where(char.IsLetterOrDigit).ToArray();
        string cleaned = new string(chars);
        if (cleaned.EndsWith("repo", StringComparison.Ordinal) && cleaned.Length > 4)
            cleaned = cleaned[..^4];
        return cleaned;
    }

    private void RenderRepos(GitHubWindowStats w, System.Collections.Generic.IReadOnlyList<LeaderboardEntry> aiProjects)
    {
        ReposPanel.Children.Clear();
        if (w.TopRepos.Count == 0)
        {
            ReposPanel.Children.Add(new TextBlock { Text = "No repository activity recorded in this window.", Style = (Style)FindResource("TypeCallout") });
            return;
        }

        int maxCommits = Math.Max(1, w.TopRepos.Max(r => r.Commits + r.PrsOpened + r.Pushes));
        foreach (var repo in w.TopRepos.Take(8))
        {
            var matchedProjects = aiProjects.Where(p => NamesMatchProject(repo.NameWithOwner, p.DisplayName)).ToList();
            var sp = new StackPanel { Margin = new Thickness(0, 0, 0, 9) };
            var dp = new DockPanel();
            var right = new TextBlock
            {
                Text = $"{repo.Commits} commits · {repo.PrsMerged}/{repo.PrsOpened} PR",
                Style = (Style)FindResource("TypeCallout"),
                FontWeight = FontWeights.SemiBold
            };
            DockPanel.SetDock(right, Dock.Right);
            dp.Children.Add(right);

            var leftSp = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            leftSp.Children.Add(new TextBlock
            {
                Text = repo.NameWithOwner,
                Style = (Style)FindResource("TypeBody"),
                FontWeight = FontWeights.SemiBold,
                TextTrimming = TextTrimming.CharacterEllipsis
            });
            if (matchedProjects.Count > 0)
            {
                long aiMain = matchedProjects.Sum(p => p.MainTokens);
                int aiReqs = matchedProjects.Sum(p => p.RequestCount);
                bool hasCursor = matchedProjects.Any(p => p.PrimaryTool == AiTool.Cursor);
                string tagText = aiMain > 0
                    ? (hasCursor ? $"Cursor+AI {Formatters.FormatCount(aiMain)}" : $"AI {Formatters.FormatCount(aiMain)}")
                    : $"Cursor {aiReqs:N0} ops";
                leftSp.Children.Add(new Border
                {
                    CornerRadius = new CornerRadius(6),
                    Padding = new Thickness(6, 1, 6, 1),
                    Margin = new Thickness(8, 0, 0, 0),
                    Background = (Brush)FindResource("TintBlueBg"),
                    Child = new TextBlock
                    {
                        Text = tagText,
                        Style = (Style)FindResource("TypeCaption"),
                        Foreground = (Brush)FindResource("AccentPrimary"),
                        FontWeight = FontWeights.SemiBold
                    }
                });
            }
            dp.Children.Add(leftSp);
            sp.Children.Add(dp);

            var track = new Border { Height = 5, CornerRadius = new CornerRadius(2.5), Background = (Brush)FindResource("SurfaceControl"), Margin = new Thickness(0, 4, 0, 0) };
            track.Child = new Border
            {
                Height = 5,
                CornerRadius = new CornerRadius(2.5),
                HorizontalAlignment = HorizontalAlignment.Left,
                Background = (Brush)FindResource("SignalGitHub"),
                Width = Math.Max(8, 220.0 * (repo.Commits + repo.PrsOpened + repo.Pushes) / maxCommits)
            };
            sp.Children.Add(track);
            ReposPanel.Children.Add(sp);
        }
    }

    private void RenderFeed(GitHubSnapshot snap)
    {
        RecentFeedPanel.Children.Clear();
        var now = DateTimeOffset.UtcNow;

        foreach (var pr in snap.RecentPrs.Take(5))
        {
            string bgKey = pr.State == "MERGED" ? "TintLocalBg" : (pr.State == "OPEN" ? "TintBlueBg" : "SurfaceControl");
            string fgKey = pr.State == "MERGED" ? "SignalLocal" : (pr.State == "OPEN" ? "AccentPrimary" : "TextSecondary");
            AddFeedRow(pr.State, bgKey, fgKey, $"#{pr.Number} {pr.Title}", $"{pr.RepoName} · {Formatters.FormatTimeAgo(pr.CreatedUtc, now)}");
        }

        foreach (var push in snap.RecentPushes.Take(5))
        {
            AddFeedRow("PUSH", "TintPurpleBg", "SignalGitHub", $"{push.HeadMessage}", $"{push.RepoName} ({push.Branch}, {push.CommitCount}c) · {Formatters.FormatTimeAgo(push.TimestampUtc, now)}");
        }

        if (RecentFeedPanel.Children.Count == 0)
            RecentFeedPanel.Children.Add(new TextBlock { Text = "No recent pushes or pull requests returned.", Style = (Style)FindResource("TypeCallout") });
    }

    private void AddFeedRow(string badgeText, string bgKey, string fgKey, string title, string sub)
    {
        var row = new Grid { Margin = new Thickness(0, 0, 0, 8) };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(68) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        var badge = new Border
        {
            Background = (Brush)FindResource(bgKey),
            CornerRadius = new CornerRadius(5),
            Padding = new Thickness(6, 2, 6, 2),
            HorizontalAlignment = HorizontalAlignment.Left,
            VerticalAlignment = VerticalAlignment.Top,
            Margin = new Thickness(0, 2, 8, 0)
        };
        badge.Child = new TextBlock { Text = badgeText, Style = (Style)FindResource("TypeCaption"), Foreground = (Brush)FindResource(fgKey), FontWeight = FontWeights.SemiBold };
        Grid.SetColumn(badge, 0);

        var sp = new StackPanel();
        sp.Children.Add(new TextBlock { Text = title, Style = (Style)FindResource("TypeBody"), TextTrimming = TextTrimming.CharacterEllipsis });
        sp.Children.Add(new TextBlock { Text = sub, Style = (Style)FindResource("TypeCaption"), TextTrimming = TextTrimming.CharacterEllipsis });
        Grid.SetColumn(sp, 1);

        row.Children.Add(badge);
        row.Children.Add(sp);
        RecentFeedPanel.Children.Add(row);
    }
}
