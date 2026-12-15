using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Linq;
using System.Net.Http;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Shapes;
using LocalAideMonitor.Models;
using LocalAideMonitor.Services;

namespace LocalAideMonitor;

public partial class MainWindow : Window
{
    private readonly StatsPoller _poller;
    private StatsSnapshot _lastSnap = new();
    private static readonly HttpClient _trainHttp = new() { Timeout = TimeSpan.FromSeconds(5) };
    private bool _trainRequestInFlight;

    public MainWindow(StatsPoller poller)
    {
        InitializeComponent();
        _poller = poller;
        _poller.SnapshotUpdated += snap => Dispatcher.Invoke(() => RenderSnapshot(snap));
    }

    protected override void OnClosing(CancelEventArgs e)
    {
        e.Cancel = true;
        Hide();
    }

    private void MiniBarButton_Click(object sender, RoutedEventArgs e)
    {
        (System.Windows.Application.Current as App)?.ToggleMiniBar();
    }

    private async void RefreshButton_Click(object sender, RoutedEventArgs e)
    {
        await _poller.PollOnceAsync();
    }

    private async void TrainNowButton_Click(object sender, RoutedEventArgs e)
    {
        if (_trainRequestInFlight) return;
        _trainRequestInFlight = true;
        TrainNowButton.IsEnabled = false;
        try
        {
            var state = (_lastSnap.TrainingStatus?.State ?? "idle").ToLowerInvariant();
            bool isRunning = state == "running" || state == "evaluating";
            string endpoint = isRunning ? "/train/stop" : "/train/start";
            var hosts = ResolveTargetHosts();
            string? lastError = null;

            foreach (var host in hosts)
            {
                try
                {
                    using var req = new HttpRequestMessage(HttpMethod.Post, $"http://{host}:11435{endpoint}");
                    using var resp = await _trainHttp.SendAsync(req);
                    if (resp.IsSuccessStatusCode || (int)resp.StatusCode == 409)
                    {
                        lastError = null;
                        break;
                    }
                    lastError = $"HTTP {(int)resp.StatusCode}";
                }
                catch (Exception ex)
                {
                    lastError = ex.Message;
                }
            }

            if (lastError != null)
            {
                TrainNowButton.ToolTip = $"Request failed: {lastError}";
            }

            await _poller.PollOnceAsync();
        }
        finally
        {
            _trainRequestInFlight = false;
            TrainNowButton.IsEnabled = true;
        }
    }

    private List<string> ResolveTargetHosts()
    {
        if (_poller.IsServerHostMode)
        {
            return new List<string> { "127.0.0.1" };
        }

        var hosts = new List<string>();
        var src = _lastSnap.Source ?? "";
        int openParen = src.IndexOf('(');
        int closeParen = src.IndexOf(')', openParen + 1);
        if (openParen >= 0 && closeParen > openParen + 1)
        {
            var parsed = src.Substring(openParen + 1, closeParen - openParen - 1).Trim();
            if (!string.IsNullOrWhiteSpace(parsed)) hosts.Add(parsed);
        }

        if (!hosts.Contains("192.168.137.1")) hosts.Add("192.168.137.1");
        if (!hosts.Contains("192.168.1.29")) hosts.Add("192.168.1.29");
        return hosts;
    }

    private void RenderTrainingControls(TrainingStatus? ts)
    {
        var state = (ts?.State ?? "idle").Trim().ToLowerInvariant();
        var stage = (ts?.Stage ?? "").Trim();
        var activeVer = string.IsNullOrWhiteSpace(ts?.ActiveVersion) ? "base" : ts!.ActiveVersion;
        var lastResult = ts?.LastResult ?? "";
        var scoreStr = ts?.LastScore.HasValue == true ? $"{ts.LastScore.Value:0.##}" : "—";

        if (state == "running" || state == "evaluating")
        {
            TrainNowButton.Content = "Stop Training";
            TrainNowButton.Background = new SolidColorBrush(Color.FromRgb(61, 29, 32));
            TrainNowButton.BorderBrush = (Brush)FindResource("AccentRed");
            TrainNowButton.Foreground = (Brush)FindResource("AccentRed");

            TrainingStagePill.Visibility = Visibility.Visible;
            TrainingStageLabel.Text = FormatTrainingStage(stage, state);
            if (state == "evaluating")
            {
                TrainingStagePill.Background = new SolidColorBrush(Color.FromRgb(46, 32, 64));
                TrainingStageDot.Fill = (Brush)FindResource("AccentPurple");
                TrainingStageLabel.Foreground = (Brush)FindResource("AccentPurple");
            }
            else
            {
                TrainingStagePill.Background = new SolidColorBrush(Color.FromRgb(27, 42, 66));
                TrainingStageDot.Fill = (Brush)FindResource("AccentBlue");
                TrainingStageLabel.Foreground = (Brush)FindResource("AccentBlue");
            }
        }
        else if (state == "promoted")
        {
            TrainNowButton.Content = "Promoted";
            TrainNowButton.Background = new SolidColorBrush(Color.FromRgb(27, 58, 38));
            TrainNowButton.BorderBrush = (Brush)FindResource("AccentGreen");
            TrainNowButton.Foreground = (Brush)FindResource("AccentGreen");
            TrainingStagePill.Visibility = Visibility.Collapsed;
        }
        else if (state == "failed")
        {
            TrainNowButton.Content = "Failed - Retry";
            TrainNowButton.Background = new SolidColorBrush(Color.FromRgb(59, 46, 17));
            TrainNowButton.BorderBrush = (Brush)FindResource("AccentAmber");
            TrainNowButton.Foreground = (Brush)FindResource("AccentAmber");
            TrainingStagePill.Visibility = Visibility.Visible;
            TrainingStagePill.Background = new SolidColorBrush(Color.FromRgb(59, 46, 17));
            TrainingStageDot.Fill = (Brush)FindResource("AccentAmber");
            TrainingStageLabel.Foreground = (Brush)FindResource("AccentAmber");
            var errShort = string.IsNullOrWhiteSpace(lastResult) ? "Training failed" : lastResult.Replace("\r", " ").Replace("\n", " ");
            if (errShort.Length > 44) errShort = errShort[..41] + "...";
            TrainingStageLabel.Text = errShort;
        }
        else
        {
            TrainNowButton.Content = "Train Now";
            TrainNowButton.Background = new SolidColorBrush(Color.FromRgb(23, 37, 56));
            TrainNowButton.BorderBrush = (Brush)FindResource("AccentBlue");
            TrainNowButton.Foreground = (Brush)FindResource("AccentBlue");
            TrainingStagePill.Visibility = Visibility.Collapsed;
        }

        var tipLines = new List<string> { $"LoRA Training • State: {state} • Active: {activeVer} • Score: {scoreStr}" };
        if (!string.IsNullOrWhiteSpace(lastResult)) tipLines.Add(lastResult);
        TrainNowButton.ToolTip = string.Join("\n", tipLines);
    }

    private static string FormatTrainingStage(string stage, string state)
    {
        return stage.ToLowerInvariant() switch
        {
            "starting" => "Starting...",
            "init" => "Initializing",
            "freeing_vram" => "Freeing VRAM",
            "prepare_dataset" => "Preparing Data",
            "train_lora" => "Training LoRA",
            "export_adapter" => "Exporting GGUF",
            "eval_and_promote" => "Evaluating",
            "finalize" => "Finalizing",
            "" => state == "evaluating" ? "Evaluating" : "Training",
            _ => stage
        };
    }

    private void Charts_SizeChanged(object sender, SizeChangedEventArgs e)
    {
        DrawAllCharts(_lastSnap);
    }

    private void RenderSnapshot(StatsSnapshot s)
    {
        _lastSnap = s;

        // Status pill
        if (s.QuietHours)
        {
            StatusPill.Background = new SolidColorBrush(Color.FromRgb(59, 46, 17));
            StatusDot.Fill = (Brush)FindResource("AccentAmber");
            StatusLabel.Foreground = (Brush)FindResource("AccentAmber");
            StatusLabel.Text = "Quiet Hours (00:30–06:00)";
        }
        else if (s.ServerOnline)
        {
            StatusPill.Background = new SolidColorBrush(Color.FromRgb(27, 58, 38));
            StatusDot.Fill = (Brush)FindResource("AccentGreen");
            StatusLabel.Foreground = (Brush)FindResource("AccentGreen");
            StatusLabel.Text = "ServerPC Online";
        }
        else
        {
            StatusPill.Background = new SolidColorBrush(Color.FromRgb(64, 24, 28));
            StatusDot.Fill = (Brush)FindResource("AccentRed");
            StatusLabel.Foreground = (Brush)FindResource("AccentRed");
            StatusLabel.Text = "ServerPC Offline";
        }

        string gpuName = s.Gpu.Available ? s.Gpu.Name : "GPU unavailable";
        string loadedStr = s.LoadedModels.Count > 0
            ? string.Join(", ", s.LoadedModels.Select(m => $"{m.Name} ({m.SizeVramMb / 1024.0:0.1}GB)"))
            : "Idle in VRAM";
        SubtitleText.Text = $"{s.Source}  •  {gpuName}  •  {loadedStr}";

        // KPI cards
        KpiTps.Text = $"{s.CurrentTps:0.0}";
        double lastJobTps = s.RecentJobs.FirstOrDefault(r => r.TokensPerSec > 0.1)?.TokensPerSec ?? 0;
        KpiTpsSub.Text = $"Last {lastJobTps:0.0} • Avg {s.AvgTps:0.0} • Peak {s.PeakTps:0.0}";
        KpiSlots.Text = $"{s.ActiveSlots} / {s.MaxSlots}";
        KpiModelSub.Text = s.LoadedModels.FirstOrDefault()?.Name ?? "qwen4-35b-a3b:iq4xs";
        KpiSaved.Text = FormatCount(s.TotalTokensSaved);
        KpiSavedSub.Text = $"Today: {FormatCount(s.TodayTokensSaved)} • {s.TotalCalls} calls";

        KpiGpu.Text = s.Gpu.Available ? $"{s.Gpu.UtilizationPct}%" : "—";
        KpiTemp.Text = (s.Gpu.Available && s.Gpu.TempC > 0.1) ? $"{s.Gpu.TempC:0.0}°C" : "";
        KpiGpuSub.Text = s.Gpu.Available
            ? $"VRAM {s.Gpu.VramUsedMb / 1024.0:0.1}/{s.Gpu.VramTotalMb / 1024.0:0.1}GB • Cache {s.CacheHitRatePct:0.0}%"
            : $"Cache hit: {s.CacheHitRatePct:0.0}%";

        TpsChartLabel.Text = $"Now {s.CurrentTps:0.1} • Peak {s.PeakTps:0.1} tok/s";
        double vramPct = (s.Gpu.Available && s.Gpu.VramTotalMb > 0) ? (s.Gpu.VramUsedMb * 100.0 / s.Gpu.VramTotalMb) : 0;
        GpuChartLabel.Text = $"GPU {(s.Gpu.Available ? s.Gpu.UtilizationPct : 0)}% • VRAM {vramPct:0.0}%";

        DrawAllCharts(s);
        RenderActiveTasks(s);
        RenderModeBreakdown(s.ModeBreakdown);
        RenderRecentJobs(s.RecentJobs);
        RenderTrainingControls(s.TrainingStatus);
    }

    private void DrawAllCharts(StatsSnapshot s)
    {
        double tpsMax = Math.Max(20, (s.TpsHistory.Count > 0 ? s.TpsHistory.Max() : 0) * 1.18);
        DrawHighFidelityChart(
            TpsCanvas,
            s.TpsHistory,
            null,
            tpsMax,
            Color.FromRgb(63, 185, 80),
            Color.FromRgb(88, 166, 255),
            "t/s");

        DrawHighFidelityChart(
            GpuCanvas,
            s.GpuHistory,
            s.VramHistory,
            100.0,
            Color.FromRgb(88, 166, 255),
            Color.FromRgb(188, 140, 255),
            "%");
    }

    private void DrawHighFidelityChart(
        Canvas canvas,
        List<double> primary,
        List<double>? secondary,
        double yMax,
        Color primaryColor,
        Color secondaryColor,
        string unit)
    {
        canvas.Children.Clear();
        double totalW = canvas.ActualWidth;
        double totalH = canvas.ActualHeight;
        if (totalW < 60 || totalH < 40) return;

        double padL = 38;
        double padR = 8;
        double padT = 8;
        double padB = 18;
        double plotW = totalW - padL - padR;
        double plotH = totalH - padT - padB;
        if (plotW < 20 || plotH < 20) return;

        var gridStroke = new SolidColorBrush(Color.FromArgb(38, 139, 148, 158));
        var labelBrush = (Brush)FindResource("TextSecondary");

        // Horizontal gridlines & Y-axis labels (0%, 50%, 100%)
        double[] yFracs = { 0.0, 0.5, 1.0 };
        foreach (double f in yFracs)
        {
            double y = padT + plotH * (1.0 - f);
            canvas.Children.Add(new Line
            {
                X1 = padL, X2 = padL + plotW, Y1 = y, Y2 = y,
                Stroke = gridStroke, StrokeThickness = 1,
                StrokeDashArray = f == 0 ? null : new DoubleCollection { 3, 4 }
            });
            double val = yMax * f;
            var lbl = new TextBlock
            {
                Text = unit == "%" ? $"{val:0}%" : $"{val:0}",
                FontFamily = new FontFamily("Consolas"),
                FontSize = 9.5,
                Foreground = labelBrush,
                Width = padL - 5,
                TextAlignment = TextAlignment.Right
            };
            Canvas.SetLeft(lbl, 0);
            Canvas.SetTop(lbl, y - 6);
            canvas.Children.Add(lbl);
        }

        // Vertical time gridlines & X-axis labels (-2m, -1m, now)
        (double frac, string text)[] xTicks = { (0.0, "-2m"), (0.5, "-1m"), (1.0, "now") };
        foreach (var (frac, text) in xTicks)
        {
            double x = padL + plotW * frac;
            if (frac > 0 && frac < 1)
            {
                canvas.Children.Add(new Line
                {
                    X1 = x, X2 = x, Y1 = padT, Y2 = padT + plotH,
                    Stroke = gridStroke, StrokeThickness = 1,
                    StrokeDashArray = new DoubleCollection { 2, 4 }
                });
            }
            var xl = new TextBlock
            {
                Text = text,
                FontFamily = new FontFamily("Consolas"),
                FontSize = 9.5,
                Foreground = labelBrush
            };
            Canvas.SetLeft(xl, frac == 1.0 ? x - 20 : (frac == 0.0 ? x : x - 12));
            Canvas.SetTop(xl, padT + plotH + 3);
            canvas.Children.Add(xl);
        }

        // Secondary overlay curve (e.g. VRAM %)
        if (secondary != null && secondary.Count >= 2)
        {
            var secPts = MapPoints(secondary, padL, padT, plotW, plotH, yMax);
            var secGeo = BuildSmoothPath(secPts, false, 0);
            canvas.Children.Add(new Path
            {
                Data = secGeo,
                Stroke = new SolidColorBrush(Color.FromArgb(180, secondaryColor.R, secondaryColor.G, secondaryColor.B)),
                StrokeThickness = 1.4,
                StrokeDashArray = new DoubleCollection { 4, 3 }
            });
        }

        if (primary == null || primary.Count < 2)
        {
            var waitLbl = new TextBlock
            {
                Text = primary == null || primary.Count == 0 ? "Waiting for real samples..." : $"Collecting real samples ({primary.Count}s)...",
                Foreground = labelBrush,
                FontSize = 11
            };
            Canvas.SetLeft(waitLbl, padL + 8);
            Canvas.SetTop(waitLbl, padT + plotH / 2 - 8);
            canvas.Children.Add(waitLbl);
            return;
        }

        var pts = MapPoints(primary, padL, padT, plotW, plotH, yMax);

        // Smooth area fill
        var areaGeo = BuildSmoothPath(pts, true, padT + plotH);
        var grad = new LinearGradientBrush { StartPoint = new Point(0, 0), EndPoint = new Point(0, 1) };
        grad.GradientStops.Add(new GradientStop(Color.FromArgb(95, primaryColor.R, primaryColor.G, primaryColor.B), 0.0));
        grad.GradientStops.Add(new GradientStop(Color.FromArgb(20, primaryColor.R, primaryColor.G, primaryColor.B), 0.75));
        grad.GradientStops.Add(new GradientStop(Color.FromArgb(0, primaryColor.R, primaryColor.G, primaryColor.B), 1.0));
        canvas.Children.Add(new Path { Data = areaGeo, Fill = grad });

        // Smooth stroke curve
        var lineGeo = BuildSmoothPath(pts, false, 0);
        canvas.Children.Add(new Path
        {
            Data = lineGeo,
            Stroke = new SolidColorBrush(primaryColor),
            StrokeThickness = 2.0,
            StrokeLineJoin = PenLineJoin.Round,
            StrokeStartLineCap = PenLineCap.Round,
            StrokeEndLineCap = PenLineCap.Round
        });

        // Glowing live endpoint dot
        var lastPt = pts[^1];
        var halo = new Ellipse
        {
            Width = 10, Height = 10,
            Fill = new SolidColorBrush(Color.FromArgb(80, primaryColor.R, primaryColor.G, primaryColor.B))
        };
        Canvas.SetLeft(halo, lastPt.X - 5);
        Canvas.SetTop(halo, lastPt.Y - 5);
        canvas.Children.Add(halo);

        var dot = new Ellipse
        {
            Width = 5, Height = 5,
            Fill = new SolidColorBrush(primaryColor)
        };
        Canvas.SetLeft(dot, lastPt.X - 2.5);
        Canvas.SetTop(dot, lastPt.Y - 2.5);
        canvas.Children.Add(dot);
    }

    private static List<Point> MapPoints(List<double> values, double padL, double padT, double plotW, double plotH, double yMax)
    {
        const int windowSize = 120;
        var pts = new List<Point>(values.Count);
        int offset = Math.Max(0, windowSize - values.Count);
        for (int i = 0; i < values.Count; i++)
        {
            double x = padL + (offset + i) * (plotW / (windowSize - 1));
            double clamped = Math.Max(0, Math.Min(yMax, values[i]));
            double y = padT + plotH - (clamped / yMax) * plotH;
            pts.Add(new Point(x, y));
        }
        return pts;
    }

    // Catmull-Rom to cubic Bezier spline for smooth high-fidelity curves
    private static PathGeometry BuildSmoothPath(List<Point> pts, bool closedArea, double baselineY)
    {
        var fig = new PathFigure { StartPoint = pts[0], IsClosed = closedArea };
        var segPts = new PointCollection();
        double tension = 0.18;
        for (int i = 0; i < pts.Count - 1; i++)
        {
            var p0 = i > 0 ? pts[i - 1] : pts[i];
            var p1 = pts[i];
            var p2 = pts[i + 1];
            var p3 = i + 2 < pts.Count ? pts[i + 2] : pts[i + 1];

            double c1x = p1.X + (p2.X - p0.X) * tension;
            double c1y = Math.Min(baselineY > 0 ? baselineY : double.MaxValue, p1.Y + (p2.Y - p0.Y) * tension);
            double c2x = p2.X - (p3.X - p1.X) * tension;
            double c2y = Math.Min(baselineY > 0 ? baselineY : double.MaxValue, p2.Y - (p3.Y - p1.Y) * tension);

            segPts.Add(new Point(c1x, c1y));
            segPts.Add(new Point(c2x, c2y));
            segPts.Add(p2);
        }
        fig.Segments.Add(new PolyBezierSegment(segPts, true));
        if (closedArea)
        {
            fig.Segments.Add(new LineSegment(new Point(pts[^1].X, baselineY), false));
            fig.Segments.Add(new LineSegment(new Point(pts[0].X, baselineY), false));
        }
        var geo = new PathGeometry();
        geo.Figures.Add(fig);
        return geo;
    }

    private void RenderActiveTasks(StatsSnapshot s)
    {
        var jobs = s.ActiveJobs ?? new List<ActiveJob>();
        var ts = s.TrainingStatus;
        var trainState = (ts?.State ?? "idle").Trim().ToLowerInvariant();
        bool isTraining = trainState == "running" || trainState == "evaluating";
        bool untrackedGpuBusy = jobs.Count == 0 && !isTraining && s.Gpu.Available && s.Gpu.UtilizationPct >= 15;

        int taskCount = jobs.Count + (isTraining ? 1 : 0);
        if (taskCount > 0)
        {
            CurrentTasksBadge.Text = isTraining && jobs.Count == 0
                ? "Training active"
                : $"{taskCount} running";
            CurrentTasksBadge.Foreground = (Brush)FindResource(isTraining ? "AccentBlue" : "AccentGreen");
        }
        else if (untrackedGpuBusy)
        {
            CurrentTasksBadge.Text = $"GPU {s.Gpu.UtilizationPct}% (external)";
            CurrentTasksBadge.Foreground = (Brush)FindResource("AccentAmber");
        }
        else
        {
            CurrentTasksBadge.Text = "Idle";
            CurrentTasksBadge.Foreground = (Brush)FindResource("TextSecondary");
        }

        ActiveTasksPanel.Children.Clear();
        if (taskCount == 0 && !untrackedGpuBusy)
        {
            ActiveTasksPanel.Children.Add(new TextBlock
            {
                Text = "All 3 local worker slots are idle.",
                Foreground = (Brush)FindResource("TextSecondary"),
                FontSize = 12,
                Margin = new Thickness(0, 6, 0, 0)
            });
            return;
        }

        if (isTraining && ts != null)
        {
            int elapsed = 0;
            if (DateTimeOffset.TryParse(ts.StartedUtc, out var dto))
                elapsed = Math.Max(0, (int)(DateTimeOffset.UtcNow - dto).TotalSeconds);
            string stageText = FormatTrainingStage(ts.Stage ?? "", trainState);

            var tCard = new Border
            {
                Background = new SolidColorBrush(Color.FromRgb(23, 37, 56)),
                BorderBrush = (Brush)FindResource("AccentBlue"),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(7),
                Padding = new Thickness(10, 6, 10, 6),
                Margin = new Thickness(0, 0, 0, 5)
            };
            var tTop = new DockPanel();
            var tRight = new TextBlock
            {
                Text = $"GPU {s.Gpu.UtilizationPct}% • {elapsed}s",
                FontFamily = new FontFamily("Consolas"),
                FontSize = 11,
                Foreground = (Brush)FindResource("AccentBlue"),
                HorizontalAlignment = System.Windows.HorizontalAlignment.Right,
                Margin = new Thickness(10, 0, 0, 0)
            };
            DockPanel.SetDock(tRight, Dock.Right);
            tTop.Children.Add(tRight);
            tTop.Children.Add(new TextBlock
            {
                Text = $"TRAINING • Qwen4 LoRA  —  {stageText}",
                FontSize = 12,
                FontWeight = FontWeights.SemiBold,
                Foreground = (Brush)FindResource("AccentBlue"),
                TextTrimming = TextTrimming.CharacterEllipsis
            });
            tCard.Child = tTop;
            ActiveTasksPanel.Children.Add(tCard);
        }

        foreach (var j in jobs)
        {
            var card = new Border
            {
                Background = (Brush)FindResource("BgCardAlt"),
                BorderBrush = (Brush)FindResource("BorderHairline"),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(7),
                Padding = new Thickness(10, 6, 10, 6),
                Margin = new Thickness(0, 0, 0, 5)
            };
            var top = new DockPanel();
            var right = new TextBlock
            {
                Text = j.LiveTps > 0.1 ? $"{j.LiveTps:0.1} t/s • {j.ElapsedSec}s" : $"prefill • {j.ElapsedSec}s",
                FontFamily = new FontFamily("Consolas"),
                FontSize = 11,
                Foreground = j.LiveTps > 0.1 ? (Brush)FindResource("AccentGreen") : (Brush)FindResource("AccentBlue"),
                HorizontalAlignment = System.Windows.HorizontalAlignment.Right,
                Margin = new Thickness(10, 0, 0, 0)
            };
            DockPanel.SetDock(right, Dock.Right);
            top.Children.Add(right);

            bool isLocalAgent = string.Equals(j.Mode, "local-agent", StringComparison.OrdinalIgnoreCase);
            string labelText = isLocalAgent
                ? $"Slot {j.Slot} • LOCAL AGENT • {j.Summary}"
                : $"Slot {j.Slot} • {j.Mode.ToUpperInvariant()} • {j.SourceHost}  —  {j.Summary}";
            top.Children.Add(new TextBlock
            {
                Text = labelText,
                FontSize = 12,
                Foreground = isLocalAgent ? (Brush)FindResource("AccentGreen") : (Brush)FindResource("TextPrimary"),
                TextTrimming = TextTrimming.CharacterEllipsis
            });
            card.Child = top;
            ActiveTasksPanel.Children.Add(card);
        }

        if (untrackedGpuBusy)
        {
            string modelHint = s.LoadedModels.FirstOrDefault()?.Name ?? "ServerPC GPU";
            var gCard = new Border
            {
                Background = (Brush)FindResource("BgCardAlt"),
                BorderBrush = (Brush)FindResource("AccentAmber"),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(7),
                Padding = new Thickness(10, 6, 10, 6),
                Margin = new Thickness(0, 0, 0, 5)
            };
            var gTop = new DockPanel();
            var gRight = new TextBlock
            {
                Text = $"GPU {s.Gpu.UtilizationPct}% • {s.Gpu.VramUsedMb / 1024.0:0.1}GB VRAM",
                FontFamily = new FontFamily("Consolas"),
                FontSize = 11,
                Foreground = (Brush)FindResource("AccentAmber"),
                HorizontalAlignment = System.Windows.HorizontalAlignment.Right,
                Margin = new Thickness(10, 0, 0, 0)
            };
            DockPanel.SetDock(gRight, Dock.Right);
            gTop.Children.Add(gRight);
            gTop.Children.Add(new TextBlock
            {
                Text = $"GPU ACTIVE • {modelHint}  —  Direct / untracked GPU workload running",
                FontSize = 12,
                Foreground = (Brush)FindResource("AccentAmber"),
                TextTrimming = TextTrimming.CharacterEllipsis
            });
            gCard.Child = gTop;
            ActiveTasksPanel.Children.Add(gCard);
        }
    }

    private void RenderModeBreakdown(List<ModeStat> modes)
    {
        ModeBreakdownPanel.Children.Clear();
        if (modes.Count == 0)
        {
            ModeBreakdownPanel.Children.Add(new TextBlock
            {
                Text = "No tool usage recorded yet.",
                Foreground = (Brush)FindResource("TextSecondary"),
                FontSize = 12
            });
            return;
        }
        int maxCount = Math.Max(1, modes.Max(m => m.Count));
        foreach (var m in modes)
        {
            var block = new StackPanel { Margin = new Thickness(0, 0, 0, 9) };
            var header = new DockPanel();
            header.Children.Add(new TextBlock { Text = m.Mode, FontSize = 12, FontWeight = FontWeights.Medium, Foreground = (Brush)FindResource("TextPrimary") });
            var right = new TextBlock
            {
                Text = $"{m.Count} ({FormatCount(m.TokensSaved)} tok)",
                FontFamily = new FontFamily("Consolas"),
                FontSize = 11,
                Foreground = (Brush)FindResource("TextSecondary"),
                HorizontalAlignment = System.Windows.HorizontalAlignment.Right
            };
            DockPanel.SetDock(right, Dock.Right);
            header.Children.Add(right);
            block.Children.Add(header);

            var barBg = new Border { Background = (Brush)FindResource("BgCardAlt"), Height = 6, CornerRadius = new CornerRadius(3), Margin = new Thickness(0, 4, 0, 0) };
            var barFill = new Border
            {
                Background = (Brush)FindResource("AccentBlue"),
                Height = 6,
                CornerRadius = new CornerRadius(3),
                HorizontalAlignment = System.Windows.HorizontalAlignment.Left,
                Width = Math.Max(8, 220.0 * m.Count / maxCount)
            };
            barBg.Child = barFill;
            block.Children.Add(barBg);
            ModeBreakdownPanel.Children.Add(block);
        }
    }

    private void RenderRecentJobs(List<TelemetryEvent> jobs)
    {
        RecentJobsPanel.Children.Clear();
        if (jobs.Count == 0)
        {
            RecentJobsPanel.Children.Add(new TextBlock
            {
                Text = "No completed jobs yet.",
                Foreground = (Brush)FindResource("TextSecondary"),
                FontSize = 12
            });
            return;
        }
        foreach (var ev in jobs.Take(25))
        {
            var row = new Grid { Margin = new Thickness(0, 0, 0, 6) };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(68) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(82) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(76) });

            var badge = new Border
            {
                Background = ev.CacheHit ? new SolidColorBrush(Color.FromRgb(59, 46, 17)) : (Brush)FindResource("BgCardAlt"),
                CornerRadius = new CornerRadius(4),
                Padding = new Thickness(6, 2, 6, 2),
                HorizontalAlignment = System.Windows.HorizontalAlignment.Left
            };
            badge.Child = new TextBlock
            {
                Text = ev.CacheHit ? "cache" : ev.Mode,
                FontFamily = new FontFamily("Consolas"),
                FontSize = 10.5,
                Foreground = ev.CacheHit ? (Brush)FindResource("AccentAmber") : (Brush)FindResource("AccentBlue")
            };
            Grid.SetColumn(badge, 0);

            var sum = new TextBlock
            {
                Text = string.IsNullOrWhiteSpace(ev.Summary) ? $"{ev.Mode} ({ev.SourceHost})" : ev.Summary,
                FontSize = 12,
                Foreground = (Brush)FindResource("TextPrimary"),
                TextTrimming = TextTrimming.CharacterEllipsis,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(6, 0, 8, 0)
            };
            Grid.SetColumn(sum, 1);

            var toks = new TextBlock
            {
                Text = $"{FormatCount(ev.PromptTokens + ev.CompletionTokens)} tok",
                FontFamily = new FontFamily("Consolas"),
                FontSize = 11,
                Foreground = (Brush)FindResource("TextSecondary"),
                HorizontalAlignment = System.Windows.HorizontalAlignment.Right,
                VerticalAlignment = VerticalAlignment.Center
            };
            Grid.SetColumn(toks, 2);

            var spd = new TextBlock
            {
                Text = ev.TokensPerSec > 0.1 ? $"{ev.TokensPerSec:0.1} t/s" : $"{ev.DurationMs}ms",
                FontFamily = new FontFamily("Consolas"),
                FontSize = 11,
                Foreground = ev.TokensPerSec > 0.1 ? (Brush)FindResource("AccentGreen") : (Brush)FindResource("TextSecondary"),
                HorizontalAlignment = System.Windows.HorizontalAlignment.Right,
                VerticalAlignment = VerticalAlignment.Center
            };
            Grid.SetColumn(spd, 3);

            row.Children.Add(badge);
            row.Children.Add(sum);
            row.Children.Add(toks);
            row.Children.Add(spd);
            RecentJobsPanel.Children.Add(row);
        }
    }

    public static string FormatCount(long n)
    {
        if (n >= 1_000_000) return $"{n / 1_000_000.0:0.2}M";
        if (n >= 1_000) return $"{n / 1_000.0:0.1}k";
        return n.ToString();
    }
}
