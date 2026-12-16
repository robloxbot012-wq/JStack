using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.Linq;
using System.Net.Http;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Shapes;
using LocalAideMonitor.Models;
using LocalAideMonitor.Services;

namespace LocalAideMonitor;

public partial class MainWindow : Window
{
    private readonly StatsPoller _poller;
    private StatsSnapshot _lastSnap = new();
    private LossHistoryWindow? _lossHistoryWindow;
    private static readonly HttpClient _trainHttp = new() { Timeout = TimeSpan.FromSeconds(5) };
    private bool _trainRequestInFlight;

    // View toggle & auto-switch state
    private bool _isTrainingView;
    private bool _isLossGraphView;
    private bool _wasTrainingActive;
    private string _lastAutoExportedDigest = "";
    private string _lastTrainingRunId = "";
    private bool _userOverrodeToInference;
    private bool _persistedContinuous;
    private double _lastProgressPct;
    private string _lastProgressState = "idle";
    private string _lastLogFingerprint = "";
    private string _lastRunDetailsFingerprint = "";
    private string _lastActiveTasksFingerprint = "";
    private string _lastRecentJobsFingerprint = "";

    private static void SetText(TextBox tb, string value)
    {
        if (!string.Equals(tb.Text, value, StringComparison.Ordinal))
            tb.Text = value;
    }

    private TextBox CreateSelectableBox(
        string text,
        Brush foreground,
        double fontSize,
        FontFamily? fontFamily = null,
        FontWeight? fontWeight = null,
        HorizontalAlignment hAlign = HorizontalAlignment.Left,
        TextWrapping wrap = TextWrapping.NoWrap,
        Thickness? margin = null,
        string? tooltip = null)
    {
        var tb = new TextBox
        {
            Style = (Style)FindResource("SelectableText"),
            Text = text,
            Foreground = foreground,
            FontSize = fontSize,
            HorizontalAlignment = hAlign,
            VerticalAlignment = VerticalAlignment.Center,
            TextWrapping = wrap,
            Margin = margin ?? new Thickness(0),
            ToolTip = string.IsNullOrEmpty(tooltip) ? null : tooltip
        };
        if (fontFamily != null) tb.FontFamily = fontFamily;
        if (fontWeight.HasValue) tb.FontWeight = fontWeight.Value;
        return tb;
    }

    // Cached frozen brushes for zero-GC 1Hz updates
    private static readonly Brush SegActiveBg = Freeze(new SolidColorBrush(Color.FromRgb(36, 45, 59)));
    private static readonly Brush SegActiveBorder = Freeze(new SolidColorBrush(Color.FromRgb(56, 68, 87)));
    private static readonly Brush StageDoneBg = Freeze(new SolidColorBrush(Color.FromRgb(20, 42, 28)));
    private static readonly Brush StageActiveBlueBg = Freeze(new SolidColorBrush(Color.FromRgb(23, 37, 56)));
    private static readonly Brush StageActivePurpleBg = Freeze(new SolidColorBrush(Color.FromRgb(37, 26, 56)));
    private static readonly Brush StageFailedBg = Freeze(new SolidColorBrush(Color.FromRgb(54, 25, 29)));
    private static readonly Brush StageStoppedBg = Freeze(new SolidColorBrush(Color.FromRgb(53, 42, 18)));
    private static readonly Brush RowDividerBrush = Freeze(new SolidColorBrush(Color.FromRgb(31, 38, 49)));
    private static readonly Brush TrainBarActiveBrush = CreateTrainBarGradient();

    private static T Freeze<T>(T freezable) where T : Freezable
    {
        if (freezable.CanFreeze) freezable.Freeze();
        return freezable;
    }

    private static Brush CreateTrainBarGradient()
    {
        var g = new LinearGradientBrush { StartPoint = new Point(0, 0.5), EndPoint = new Point(1, 0.5) };
        g.GradientStops.Add(new GradientStop(Color.FromRgb(88, 166, 255), 0.0));
        g.GradientStops.Add(new GradientStop(Color.FromRgb(188, 140, 255), 1.0));
        g.Freeze();
        return g;
    }

    public MainWindow(StatsPoller poller)
    {
        InitializeComponent();
        _poller = poller;
        EmbeddedLossView.AttachPoller(_poller);
        EmbeddedLossView.PopOutRequested += OpenPopOutLossGraph;
        _persistedContinuous = StatsPoller.LoadPersistedContinuousMode();
        if (_persistedContinuous)
        {
            _isTrainingView = true;
            TrainNowButton.Content = "Stop Training";
            TrainNowButton.Background = new SolidColorBrush(Color.FromRgb(61, 29, 32));
            TrainNowButton.BorderBrush = (Brush)FindResource("AccentRed");
            TrainNowButton.Foreground = (Brush)FindResource("AccentRed");
        }
        ApplyViewMode();
        _poller.SnapshotUpdated += snap => Dispatcher.BeginInvoke(new Action(() => RenderSnapshot(snap)));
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

    private void OpenSavedLossGraphButton_Click(object sender, RoutedEventArgs e) => OpenPopOutLossGraph();

    private void OpenPopOutLossGraph()
    {
        if (_lossHistoryWindow == null || !_lossHistoryWindow.IsLoaded)
        {
            _lossHistoryWindow = new LossHistoryWindow(_poller)
            {
                Owner = this
            };
            _lossHistoryWindow.Closed += (_, _) => _lossHistoryWindow = null;
            _lossHistoryWindow.Show();
        }
        else
        {
            if (_lossHistoryWindow.WindowState == WindowState.Minimized)
                _lossHistoryWindow.WindowState = WindowState.Normal;
            _lossHistoryWindow.Activate();
            _lossHistoryWindow.NotifyLiveUpdate();
        }
    }

    private async void RefreshButton_Click(object sender, RoutedEventArgs e)
    {
        await _poller.PollOnceAsync();
    }

    private void InferenceViewButton_Click(object sender, RoutedEventArgs e)
    {
        _isTrainingView = false;
        _isLossGraphView = false;
        var tState = (_lastSnap.TrainingStatus?.State ?? "idle").Trim().ToLowerInvariant();
        if (tState == "running" || tState == "evaluating")
        {
            _userOverrodeToInference = true;
        }
        ApplyViewMode();
        DrawAllCharts(_lastSnap);
    }

    private void TrainingViewButton_Click(object sender, RoutedEventArgs e)
    {
        _isTrainingView = true;
        _isLossGraphView = false;
        _userOverrodeToInference = false;
        ApplyViewMode();
        RenderTrainingDashboard(_lastSnap);
        DrawAllCharts(_lastSnap);
    }

    private void LossGraphViewButton_Click(object sender, RoutedEventArgs e)
    {
        _isLossGraphView = true;
        _isTrainingView = false;
        ApplyViewMode();
        EmbeddedLossView.RenderFromStore();
        _ = EmbeddedLossView.RefreshFromServerAsync();
    }

    private void ApplyViewMode()
    {
        InferenceGrid.Visibility = (!_isTrainingView && !_isLossGraphView) ? Visibility.Visible : Visibility.Collapsed;
        TrainingGrid.Visibility = (_isTrainingView && !_isLossGraphView) ? Visibility.Visible : Visibility.Collapsed;
        LossGraphGrid.Visibility = _isLossGraphView ? Visibility.Visible : Visibility.Collapsed;

        var textPrimary = (Brush)FindResource("TextPrimary");
        var textSecondary = (Brush)FindResource("TextSecondary");

        void StyleTab(Button btn, bool active)
        {
            btn.Background = active ? SegActiveBg : Brushes.Transparent;
            btn.BorderBrush = active ? SegActiveBorder : Brushes.Transparent;
            btn.Foreground = active ? textPrimary : textSecondary;
        }

        StyleTab(InferenceViewButton, !_isTrainingView && !_isLossGraphView);
        StyleTab(TrainingViewButton, _isTrainingView && !_isLossGraphView);
        StyleTab(LossGraphViewButton, _isLossGraphView);

        var tState = (_lastSnap.TrainingStatus?.State ?? "idle").Trim().ToLowerInvariant();
        bool isActive = tState == "running" || tState == "evaluating";
        TrainingTabDot.Visibility = isActive ? Visibility.Visible : Visibility.Collapsed;
        if (isActive)
        {
            TrainingTabDot.Fill = (Brush)FindResource(tState == "evaluating" ? "AccentPurple" : "AccentBlue");
        }
    }

    private async void TrainNowButton_Click(object sender, RoutedEventArgs e)
    {
        if (_trainRequestInFlight) return;
        _trainRequestInFlight = true;
        TrainNowButton.IsEnabled = false;
        try
        {
            var ts = _lastSnap.TrainingStatus;
            var state = (ts?.State ?? "idle").Trim().ToLowerInvariant();
            bool monitorConnected = _poller.IsServerHostMode
                || (_lastSnap.Source ?? "").StartsWith("serverpc", StringComparison.OrdinalIgnoreCase);
            bool isRunning = state == "running" || state == "evaluating";
            bool isContinuousArmed = ts?.ContinuousEnabled == true || (!monitorConnected && _persistedContinuous);
            bool isFinalizing = ts?.StopRequested == true && isRunning;

            string endpoint;
            bool startingNew = false;
            bool nextPersisted = _persistedContinuous;

            if (isFinalizing)
            {
                endpoint = "/train/stop?force=1";
                nextPersisted = false;
            }
            else if (isContinuousArmed || isRunning)
            {
                endpoint = "/train/stop";
                nextPersisted = false;
            }
            else
            {
                endpoint = "/train/start";
                startingNew = true;
                nextPersisted = true;
                _userOverrodeToInference = false;
            }

            _persistedContinuous = nextPersisted;
            StatsPoller.SavePersistedContinuousMode(nextPersisted);

            var hosts = ResolveTargetHosts();
            string? lastError = null;
            bool anyOk = false;

            if (_poller.IsServerHostMode)
            {
                if (_poller.TryLocalHostTrainAction(startingNew, isFinalizing, out var localErr))
                {
                    anyOk = true;
                }
                else
                {
                    lastError = localErr;
                }
            }
            else
            {
                foreach (var host in hosts)
                {
                    try
                    {
                        using var req = new HttpRequestMessage(HttpMethod.Post, $"http://{host}:11435{endpoint}");
                        using var resp = await _trainHttp.SendAsync(req);
                        if (resp.IsSuccessStatusCode || (int)resp.StatusCode == 409)
                        {
                            lastError = null;
                            anyOk = true;
                            break;
                        }
                        lastError = $"HTTP {(int)resp.StatusCode}";
                    }
                    catch (Exception ex)
                    {
                        lastError = ex.Message;
                    }
                }
            }

            if (lastError != null && !anyOk)
            {
                if (startingNew)
                {
                    _persistedContinuous = false;
                    StatsPoller.SavePersistedContinuousMode(false);
                }
                TrainNowButton.ToolTip = $"Request failed: {lastError}";
            }
            else if (startingNew && anyOk)
            {
                _isTrainingView = true;
                ApplyViewMode();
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
        if (!hosts.Contains("100.68.207.44")) hosts.Add("100.68.207.44");
        return hosts;
    }

    private void RenderTrainingControls(TrainingStatus? ts)
    {
        var state = (ts?.State ?? "idle").Trim().ToLowerInvariant();
        var stage = (ts?.Stage ?? "").Trim();
        var activeVer = string.IsNullOrWhiteSpace(ts?.ActiveVersion) ? "base" : ts!.ActiveVersion;
        var lastResult = ts?.LastResult ?? "";
        var scoreStr = ts?.LastScore.HasValue == true ? $"{ts.LastScore.Value:0.##}" : "—";

        bool monitorConnected = _poller.IsServerHostMode
            || (_lastSnap.Source ?? "").StartsWith("serverpc", StringComparison.OrdinalIgnoreCase);

        if (monitorConnected && ts != null)
        {
            _persistedContinuous = ts.ContinuousEnabled;
            StatsPoller.SavePersistedContinuousMode(ts.ContinuousEnabled);
        }

        bool isRunning = state == "running" || state == "evaluating";
        bool continuousArmed = (ts?.ContinuousEnabled == true) || (!monitorConnected && _persistedContinuous);
        bool isFinalizing = (ts?.StopRequested == true) && isRunning;

        if (isFinalizing)
        {
            TrainNowButton.Content = "Finalizing... (Force Stop)";
            TrainNowButton.Background = new SolidColorBrush(Color.FromRgb(59, 46, 17));
            TrainNowButton.BorderBrush = (Brush)FindResource("AccentAmber");
            TrainNowButton.Foreground = (Brush)FindResource("AccentAmber");

            TrainingStagePill.Visibility = Visibility.Visible;
            TrainingStagePill.Background = new SolidColorBrush(Color.FromRgb(59, 46, 17));
            TrainingStageDot.Fill = (Brush)FindResource("AccentAmber");
            TrainingStageLabel.Foreground = (Brush)FindResource("AccentAmber");
            TrainingStageLabel.Text = "Finalizing & Promoting...";
        }
        else if (continuousArmed || isRunning)
        {
            TrainNowButton.Content = "Stop Training";
            TrainNowButton.Background = new SolidColorBrush(Color.FromRgb(61, 29, 32));
            TrainNowButton.BorderBrush = (Brush)FindResource("AccentRed");
            TrainNowButton.Foreground = (Brush)FindResource("AccentRed");

            TrainingStagePill.Visibility = Visibility.Visible;
            TrainingStageLabel.Text = isRunning ? FormatTrainingStage(stage, state) : "Continuous Armed (Resuming...)";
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
            TrainNowButton.Content = "Train Now";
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
            "freeing_vram" or "free_vram" => "Freeing VRAM",
            "prepare_dataset" or "dataset" => "Preparing Data",
            "downloading_model" or "download_model" => "Downloading Base Model",
            "train_lora" or "training" => "Training LoRA",
            "export_adapter" or "merge_gguf" or "merge" => "Exporting GGUF",
            "eval_and_promote" or "evaluating" => "Evaluating",
            "finalize" => "Finalizing",
            "" => state == "evaluating" ? "Evaluating" : "Training",
            _ => stage
        };
    }

    private static int ResolveStageIndex(TrainingStatus ts)
    {
        if (ts.StageIndex >= 1 && ts.StageIndex <= 5) return ts.StageIndex;
        var st = (ts.Stage ?? "").Trim().ToLowerInvariant();
        return st switch
        {
            "starting" or "init" or "freeing_vram" or "free_vram" => 1,
            "prepare_dataset" or "dataset" => 2,
            "downloading_model" or "download_model" or "train_lora" or "training" => 3,
            "export_adapter" or "merge_gguf" or "merge" or "export" => 4,
            "eval_and_promote" or "evaluating" or "finalize" or "promote" => 5,
            _ => 0
        };
    }

    private void Charts_SizeChanged(object sender, SizeChangedEventArgs e)
    {
        DrawAllCharts(_lastSnap);
    }

    private void TrainProgressTrack_SizeChanged(object sender, SizeChangedEventArgs e)
    {
        UpdateTrainingProgressBar(_lastProgressPct, _lastProgressState, animate: false);
    }

    private void RenderSnapshot(StatsSnapshot s)
    {
        _lastSnap = s;
        EmbeddedLossView.NotifyLiveUpdate();
        _lossHistoryWindow?.NotifyLiveUpdate();

        // Auto-save a crisp PNG snapshot whenever a newly promoted model digest is detected
        var promoDigest = (s.TrainingStatus?.ActiveModelDigest ?? "").Trim();
        if (!string.IsNullOrEmpty(promoDigest))
        {
            if (string.IsNullOrEmpty(_lastAutoExportedDigest))
            {
                _lastAutoExportedDigest = promoDigest;
            }
            else if (!string.Equals(_lastAutoExportedDigest, promoDigest, StringComparison.Ordinal))
            {
                _lastAutoExportedDigest = promoDigest;
                string verTag = string.IsNullOrWhiteSpace(s.TrainingStatus?.ActiveVersion)
                    ? "promoted"
                    : s.TrainingStatus!.ActiveVersion;
                if (_lossHistoryWindow != null && _lossHistoryWindow.IsVisible)
                    _lossHistoryWindow.ExportPng(verTag);
                else if (EmbeddedLossView.IsVisible)
                    EmbeddedLossView.ExportPngToFile(verTag);
            }
        }

        // Auto-switch view when training enters active state (respecting manual Inference override per run)
        var ts = s.TrainingStatus ?? new TrainingStatus();
        var tState = (ts.State ?? "idle").Trim().ToLowerInvariant();
        bool isActive = tState == "running" || tState == "evaluating";
        string runId = ts.StartedUtc ?? "";

        if (isActive)
        {
            bool isNewRun = !string.IsNullOrEmpty(runId) && !string.Equals(runId, _lastTrainingRunId, StringComparison.Ordinal);
            bool transitionedIntoActive = !_wasTrainingActive;

            if (isNewRun)
            {
                _lastTrainingRunId = runId;
                _userOverrodeToInference = false;
            }

            if ((transitionedIntoActive || isNewRun) && !_userOverrodeToInference)
            {
                _isTrainingView = true;
            }
        }
        else
        {
            _userOverrodeToInference = false;
            if (!string.IsNullOrEmpty(runId))
            {
                _lastTrainingRunId = runId;
            }
        }
        _wasTrainingActive = isActive;
        ApplyViewMode();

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
            ? string.Join(", ", s.LoadedModels.Select(m => $"{m.Name} ({m.SizeVramMb / 1024.0:0.0}GB)"))
            : "Idle in VRAM";
        SetText(SubtitleText, $"{s.Source}  •  {gpuName}  •  {loadedStr}");

        // Inference KPI cards
        SetText(KpiTps, $"{s.CurrentTps:0.0}");
        double lastJobTps = s.RecentJobs.FirstOrDefault(r => r.TokensPerSec > 0.1)?.TokensPerSec ?? 0;
        SetText(KpiTpsSub, $"Last {lastJobTps:0.0} • Avg {s.AvgTps:0.0} • Peak {s.PeakTps:0.0}");
        SetText(KpiSlots, $"{s.ActiveSlots} / {s.MaxSlots}");
        SetText(KpiModelSub, s.LoadedModels.FirstOrDefault()?.Name ?? "No model in VRAM");
        SetText(KpiSaved, FormatCount(s.TotalTokensSaved));
        SetText(KpiSavedSub, $"Today: {FormatCount(s.TodayTokensSaved)} • {s.TotalCalls} calls");

        SetText(KpiGpu, s.Gpu.Available ? $"{s.Gpu.UtilizationPct}%" : "—");
        SetText(KpiTemp, (s.Gpu.Available && s.Gpu.TempC > 0.1) ? $"{s.Gpu.TempC:0.0}°C" : "");
        SetText(KpiGpuSub, s.Gpu.Available
            ? $"VRAM {s.Gpu.VramUsedMb / 1024.0:0.0}/{s.Gpu.VramTotalMb / 1024.0:0.0}GB • Cache {s.CacheHitRatePct:0.0}%"
            : $"Cache hit: {s.CacheHitRatePct:0.0}%");

        TpsChartLabel.Text = $"Now {s.CurrentTps:0.0} • Peak {s.PeakTps:0.0} tok/s";
        double vramPct = (s.Gpu.Available && s.Gpu.VramTotalMb > 0) ? (s.Gpu.VramUsedMb * 100.0 / s.Gpu.VramTotalMb) : 0;
        GpuChartLabel.Text = $"GPU {(s.Gpu.Available ? s.Gpu.UtilizationPct : 0)}% • VRAM {vramPct:0.0}%";

        RenderTrainingControls(ts);
        RenderTrainingDashboard(s);
        DrawAllCharts(s);
        RenderActiveTasks(s);
        RenderModeBreakdown(s.ModeBreakdown);
        RenderRecentJobs(s.RecentJobs);
    }

    private void RenderTrainingDashboard(StatsSnapshot s)
    {
        var ts = s.TrainingStatus ?? new TrainingStatus();
        var tState = (ts.State ?? "idle").Trim().ToLowerInvariant();
        bool isActive = tState == "running" || tState == "evaluating";
        var lossHist = ts.LossHistory ?? new List<double>();

        // 1. TRAINING LOSS KPI
        double? curLoss = ts.Loss ?? (lossHist.Count > 0 ? lossHist[^1] : null);
        double? startLoss = ts.StartLoss ?? (lossHist.Count > 0 ? lossHist[0] : null);
        double? bestLoss = ts.BestLoss ?? (lossHist.Count > 0 ? lossHist.Min() : null);

        TrainKpiLoss.Text = curLoss.HasValue ? $"{curLoss.Value:0.000}" : "—";
        TrainKpiLoss.Foreground = (Brush)FindResource(curLoss.HasValue ? "AccentPurple" : "TextSecondary");

        if (curLoss.HasValue && startLoss.HasValue && startLoss.Value > 0.0001 && lossHist.Count >= 2)
        {
            double pctChange = (curLoss.Value - startLoss.Value) / startLoss.Value * 100.0;
            if (pctChange <= -0.1)
            {
                TrainKpiLossDelta.Text = $"↓ {Math.Abs(pctChange):0.#}%";
                TrainKpiLossDelta.Foreground = (Brush)FindResource("AccentGreen");
            }
            else if (pctChange >= 0.1)
            {
                TrainKpiLossDelta.Text = $"↑ {pctChange:0.#}%";
                TrainKpiLossDelta.Foreground = (Brush)FindResource("AccentAmber");
            }
            else
            {
                TrainKpiLossDelta.Text = "";
            }
        }
        else
        {
            TrainKpiLossDelta.Text = "";
        }

        string startLossStr = startLoss.HasValue ? $"{startLoss.Value:0.000}" : "—";
        string bestLossStr = bestLoss.HasValue ? $"{bestLoss.Value:0.000}" : "—";
        TrainKpiLossSub.Text = $"Start {startLossStr} → Best {bestLossStr}";

        // 2. TESTING LOSS KPI
        var testHist = ts.TestingLossHistory ?? new List<double>();
        double? curTestLoss = ts.TestingLoss ?? (testHist.Count > 0 ? testHist[^1] : ts.LiveTestingLoss);
        double? refBaseTest = ts.BaseTestingLoss ?? ts.LiveTestingLoss ?? (testHist.Count > 0 ? testHist[0] : null);
        double? bestTestLoss = ts.BestTestingLoss ?? (testHist.Count > 0 ? testHist.Min() : curTestLoss);

        TrainKpiTestLoss.Text = curTestLoss.HasValue ? $"{curTestLoss.Value:0.000}" : "—";
        TrainKpiTestLoss.Foreground = curTestLoss.HasValue
            ? new SolidColorBrush(Color.FromRgb(57, 208, 216))
            : (Brush)FindResource("TextSecondary");

        if (curTestLoss.HasValue && refBaseTest.HasValue && Math.Abs(curTestLoss.Value - refBaseTest.Value) >= 0.0005)
        {
            double diffTest = curTestLoss.Value - refBaseTest.Value;
            TrainKpiTestLossDelta.Text = diffTest < 0 ? $"↓ {Math.Abs(diffTest):0.000}" : $"↑ +{diffTest:0.000}";
            TrainKpiTestLossDelta.Foreground = (Brush)FindResource(diffTest < 0 ? "AccentGreen" : "AccentRed");
        }
        else
        {
            TrainKpiTestLossDelta.Text = "";
        }

        string baseTestStr = refBaseTest.HasValue ? $"{refBaseTest.Value:0.000}" : "—";
        string bestTestStr = bestTestLoss.HasValue ? $"{bestTestLoss.Value:0.000}" : "—";
        string testRowsStr = ts.TestRows > 0 ? $"{ts.TestRows} tests" : "frozen test";
        TrainKpiTestLossSub.Text = $"Base {baseTestStr} → Best {bestTestStr} • {testRowsStr}";

        // 3. ROUND & STEP KPI
        double pct = Math.Clamp(ts.ProgressPct, 0, 100);
        if (pct <= 0.01 && ts.DownloadTotalGb > 0 && ts.Step == 0)
        {
            pct = Math.Clamp(ts.DownloadGb / ts.DownloadTotalGb * 100.0, 0, 100);
        }
        else if (pct <= 0.01 && ts.TotalSteps > 0 && ts.Step > 0)
        {
            pct = Math.Clamp(ts.Step * 100.0 / ts.TotalSteps, 0, 100);
        }
        else if (pct <= 0.01 && (tState == "promoted" || tState == "completed" || tState == "done"))
        {
            pct = 100.0;
        }

        if (ts.DownloadTotalGb > 0 && ts.Step == 0)
        {
            TrainKpiStep.Text = $"{ts.DownloadGb:0.0} / {ts.DownloadTotalGb:0.0} GB";
            TrainKpiStep.Foreground = (Brush)FindResource("AccentBlue");
        }
        else if (ts.Round > 0 && ts.TotalSteps > 0)
        {
            TrainKpiStep.Text = $"R{ts.Round} • {ts.Step}/{ts.TotalSteps}";
            TrainKpiStep.Foreground = (Brush)FindResource("AccentBlue");
        }
        else if (ts.TotalSteps > 0)
        {
            TrainKpiStep.Text = $"Step {ts.Step} / {ts.TotalSteps}";
            TrainKpiStep.Foreground = (Brush)FindResource("AccentBlue");
        }
        else if (ts.Step > 0)
        {
            TrainKpiStep.Text = $"Step {ts.Step}";
            TrainKpiStep.Foreground = (Brush)FindResource("AccentBlue");
        }
        else
        {
            TrainKpiStep.Text = ts.Round > 0 ? $"Round {ts.Round}" : "—";
            TrainKpiStep.Foreground = (Brush)FindResource(ts.Round > 0 ? "AccentBlue" : "TextSecondary");
        }

        string etaStr = FormatDuration(ts.EtaSec);
        TrainKpiStepSub.Text = $"Promoted {ts.PromotedCount} • {pct:0.#}% • ETA {etaStr}";

        // 3. TRAIN SPEED & LR KPI
        if (ts.TrainTokensPerSec > 0.05)
        {
            TrainKpiSpeed.Text = $"{ts.TrainTokensPerSec:0.0}";
            TrainKpiSpeedUnit.Text = " tok/s";
            TrainKpiSpeed.Foreground = (Brush)FindResource("AccentGreen");
        }
        else if (ts.SamplesPerSec > 0.001)
        {
            TrainKpiSpeed.Text = $"{ts.SamplesPerSec:0.00}";
            TrainKpiSpeedUnit.Text = " it/s";
            TrainKpiSpeed.Foreground = (Brush)FindResource("AccentGreen");
        }
        else
        {
            TrainKpiSpeed.Text = "—";
            TrainKpiSpeedUnit.Text = "";
            TrainKpiSpeed.Foreground = (Brush)FindResource("TextSecondary");
        }

        // 4. INTELLIGENCE INDEX (AA-STYLE 0-100) KPI
        if (ts.CurrentIntelligenceScore.HasValue)
        {
            double curI = ts.CurrentIntelligenceScore.Value;
            TrainKpiIntel.Text = $"{curI:0.0}";
            TrainKpiIntel.Foreground = curI >= 75 ? (Brush)FindResource("AccentGreen") : (Brush)FindResource("AccentBlue");
            if (ts.BaseIntelligenceScore.HasValue)
            {
                double deltaI = curI - ts.BaseIntelligenceScore.Value;
                string sign = deltaI >= 0 ? "+" : "";
                TrainKpiIntelDelta.Text = $"{sign}{deltaI:0.0}";
                TrainKpiIntelDelta.Foreground = deltaI > 0.05
                    ? (Brush)FindResource("AccentGreen")
                    : (deltaI < -0.05 ? (Brush)FindResource("AccentAmber") : (Brush)FindResource("TextSecondary"));
            }
            else
            {
                TrainKpiIntelDelta.Text = "";
            }
        }
        else
        {
            TrainKpiIntel.Text = "—";
            TrainKpiIntel.Foreground = (Brush)FindResource("TextSecondary");
            TrainKpiIntelDelta.Text = "";
        }
        string baseIntelStr = ts.BaseIntelligenceScore.HasValue ? $"{ts.BaseIntelligenceScore.Value:0.0}" : "—";
        string pillarStr = ts.IntelligenceBreakdown != null
            ? $"C:{ts.IntelligenceBreakdown.Coding:0} W:{ts.IntelligenceBreakdown.KnowledgeWork:0} S:{ts.IntelligenceBreakdown.Science:0} G:{ts.IntelligenceBreakdown.General:0}"
            : "4-pillar AA";
        TrainKpiIntelSub.Text = $"Base {baseIntelStr}/100 • {pillarStr}";

        string lrStr = FormatLearningRate(ts.LearningRate);
        string gradStr = ts.GradNorm.HasValue ? $"{ts.GradNorm.Value:0.00}" : "—";
        TrainKpiSpeedSub.Text = $"LR {lrStr} • Grad {gradStr}";

        // 4. SERVERPC GPU KPI (KEPT!)
        double vramPct = (s.Gpu.Available && s.Gpu.VramTotalMb > 0) ? (s.Gpu.VramUsedMb * 100.0 / s.Gpu.VramTotalMb) : 0;
        TrainKpiGpu.Text = s.Gpu.Available ? $"{s.Gpu.UtilizationPct}%" : "—";
        TrainKpiTemp.Text = (s.Gpu.Available && s.Gpu.TempC > 0.1) ? $"{s.Gpu.TempC:0.0}°C" : "";
        TrainKpiGpuSub.Text = s.Gpu.Available
            ? $"VRAM {s.Gpu.VramUsedMb / 1024.0:0.0}/{s.Gpu.VramTotalMb / 1024.0:0.0}GB • {vramPct:0.0}%"
            : "GPU telemetry unavailable";

        // Chart headers
        string nowLossStr = curLoss.HasValue ? $"{curLoss.Value:0.000}" : "—";
        string nowTestStr = curTestLoss.HasValue ? $"{curTestLoss.Value:0.000}" : "—";
        TrainLossChartLabel.Text = $"Train {nowLossStr} • Test {nowTestStr} (Best {bestTestStr})";
        TrainGpuChartLabel.Text = $"GPU {(s.Gpu.Available ? s.Gpu.UtilizationPct : 0)}% • VRAM {vramPct:0.0}%";

        // Row 3: TRAINING PIPELINE Card
        int stageTotal = ts.StageTotal > 0 ? ts.StageTotal : 5;
        int stageIdx = ResolveStageIndex(ts);

        if (tState == "running")
        {
            TrainPipelineBadge.Text = $"Stage {Math.Max(1, stageIdx)} / {stageTotal} • RUNNING";
            TrainPipelineBadge.Foreground = (Brush)FindResource("AccentBlue");
        }
        else if (tState == "evaluating")
        {
            TrainPipelineBadge.Text = $"Stage {Math.Max(1, stageIdx)} / {stageTotal} • EVALUATING";
            TrainPipelineBadge.Foreground = (Brush)FindResource("AccentPurple");
        }
        else if (tState == "promoted")
        {
            TrainPipelineBadge.Text = "PROMOTED • 100%";
            TrainPipelineBadge.Foreground = (Brush)FindResource("AccentGreen");
        }
        else if (tState == "completed")
        {
            TrainPipelineBadge.Text = "COMPLETED • 100%";
            TrainPipelineBadge.Foreground = (Brush)FindResource("AccentGreen");
        }
        else if (tState == "failed")
        {
            TrainPipelineBadge.Text = stageIdx > 0 ? $"FAILED AT STAGE {stageIdx} / {stageTotal}" : "FAILED";
            TrainPipelineBadge.Foreground = (Brush)FindResource("AccentRed");
        }
        else if (tState == "stopped")
        {
            TrainPipelineBadge.Text = stageIdx > 0 ? $"STOPPED AT STAGE {stageIdx} / {stageTotal}" : "STOPPED";
            TrainPipelineBadge.Foreground = (Brush)FindResource("AccentAmber");
        }
        else
        {
            TrainPipelineBadge.Text = "Idle";
            TrainPipelineBadge.Foreground = (Brush)FindResource("TextSecondary");
        }

        UpdateStageBadges(stageIdx, tState);
        UpdateTrainingProgressBar(pct, tState, animate: _isTrainingView);

        string detailText = !string.IsNullOrWhiteSpace(ts.StageDetail)
            ? ts.StageDetail
            : (isActive
                ? FormatTrainingStage(ts.Stage ?? "", tState)
                : (!string.IsNullOrWhiteSpace(ts.LastResult)
                    ? ts.LastResult
                    : "Idle — click Train Now to start a LoRA training run."));
        TrainStageDetailText.Text = detailText;
        TrainStageDetailText.ToolTip = detailText;

        int elapsedSec = ts.ElapsedSec;
        if (isActive && elapsedSec <= 0 && !string.IsNullOrWhiteSpace(ts.StartedUtc) &&
            DateTimeOffset.TryParse(ts.StartedUtc, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var startedDto))
        {
            elapsedSec = Math.Max(0, (int)(DateTimeOffset.UtcNow - startedDto).TotalSeconds);
        }
        string elapsedStr = elapsedSec > 0 ? FormatDuration(elapsedSec) : "0s";
        TrainTimingText.Text = $"Elapsed {elapsedStr} • ETA {etaStr} • {pct:0.#}%";

        // Row 4: Bottom Split
        RenderRunDetails(ts, tState);
        RenderTrainingLogs(ts);
    }

    private void UpdateStageBadges(int stageIdx, string tState)
    {
        var badges = new[] { StageBadge1, StageBadge2, StageBadge3, StageBadge4, StageBadge5 };
        var dots = new[] { StageDot1, StageDot2, StageDot3, StageDot4, StageDot5 };
        var texts = new[] { StageText1, StageText2, StageText3, StageText4, StageText5 };

        var bgPending = (Brush)FindResource("BgCardAlt");
        var borderPending = (Brush)FindResource("BorderHairline");
        var textPending = (Brush)FindResource("TextSecondary");
        var accentGreen = (Brush)FindResource("AccentGreen");
        var accentBlue = (Brush)FindResource("AccentBlue");
        var accentPurple = (Brush)FindResource("AccentPurple");
        var accentRed = (Brush)FindResource("AccentRed");
        var accentAmber = (Brush)FindResource("AccentAmber");

        for (int i = 0; i < 5; i++)
        {
            int num = i + 1;
            Brush bg = bgPending;
            Brush border = borderPending;
            Brush fg = textPending;

            if (tState == "promoted" || tState == "completed")
            {
                bool done = stageIdx <= 0 || num <= stageIdx || stageIdx >= 5;
                if (done)
                {
                    bg = StageDoneBg;
                    border = accentGreen;
                    fg = accentGreen;
                }
            }
            else if (tState == "running" || tState == "evaluating")
            {
                int activeNum = Math.Max(1, stageIdx);
                if (num < activeNum)
                {
                    bg = StageDoneBg;
                    border = accentGreen;
                    fg = accentGreen;
                }
                else if (num == activeNum)
                {
                    bool usePurple = tState == "evaluating" || activeNum == 5;
                    bg = usePurple ? StageActivePurpleBg : StageActiveBlueBg;
                    border = usePurple ? accentPurple : accentBlue;
                    fg = usePurple ? accentPurple : accentBlue;
                }
            }
            else if (tState == "failed")
            {
                int failNum = Math.Max(1, stageIdx);
                if (num < failNum)
                {
                    bg = StageDoneBg;
                    border = accentGreen;
                    fg = accentGreen;
                }
                else if (num == failNum)
                {
                    bg = StageFailedBg;
                    border = accentRed;
                    fg = accentRed;
                }
            }
            else if (tState == "stopped" && stageIdx > 0)
            {
                if (num < stageIdx)
                {
                    bg = StageDoneBg;
                    border = accentGreen;
                    fg = accentGreen;
                }
                else if (num == stageIdx)
                {
                    bg = StageStoppedBg;
                    border = accentAmber;
                    fg = accentAmber;
                }
            }

            badges[i].Background = bg;
            badges[i].BorderBrush = border;
            dots[i].Fill = fg;
            texts[i].Foreground = fg;
        }
    }

    private void UpdateTrainingProgressBar(double pct, string tState, bool animate)
    {
        _lastProgressPct = Math.Clamp(pct, 0, 100);
        _lastProgressState = tState;

        TrainProgressFill.Background = tState switch
        {
            "promoted" or "completed" => (Brush)FindResource("AccentGreen"),
            "failed" => (Brush)FindResource("AccentRed"),
            "stopped" => (Brush)FindResource("AccentAmber"),
            "running" or "evaluating" => TrainBarActiveBrush,
            _ => (Brush)FindResource("BorderHairline")
        };

        double innerW = Math.Max(0, TrainProgressTrack.ActualWidth - 2);
        double targetW = innerW * (_lastProgressPct / 100.0);
        if (_lastProgressPct > 0.1 && targetW < 6 && innerW >= 6) targetW = 6;

        if (animate && innerW > 0 && Math.Abs(TrainProgressFill.Width - targetW) > 1.0)
        {
            var anim = new DoubleAnimation
            {
                To = targetW,
                Duration = TimeSpan.FromMilliseconds(180),
                EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut }
            };
            TrainProgressFill.BeginAnimation(WidthProperty, anim);
        }
        else
        {
            TrainProgressFill.BeginAnimation(WidthProperty, null);
            TrainProgressFill.Width = targetW;
        }
    }

    private void RenderRunDetails(TrainingStatus ts, string tState)
    {
        string baseModel = string.IsNullOrWhiteSpace(ts.BaseModelLabel) ? "—" : ts.BaseModelLabel;
        string loraCfg = string.IsNullOrWhiteSpace(ts.LoraConfigSummary) ? "—" : ts.LoraConfigSummary;
        string datasetStr = (ts.DatasetRows > 0 || ts.HoldoutRows > 0)
            ? $"{ts.DatasetRows:N0} train / {ts.HoldoutRows:N0} holdout"
            : "—";
        string candidateVer = string.IsNullOrWhiteSpace(ts.AdapterVersion) ? "—" : ts.AdapterVersion;
        string activeVer = string.IsNullOrWhiteSpace(ts.ActiveVersion) ? "base" : ts.ActiveVersion;
        string baseScoreStr = ts.BaselineScore.HasValue ? $"{ts.BaselineScore.Value:0.##}" : "—";
        string lastScoreStr = ts.LastScore.HasValue ? $"{ts.LastScore.Value:0.##}" : "—";
        string baseIntelVal = ts.BaseIntelligenceScore.HasValue ? $"{ts.BaseIntelligenceScore.Value:0.0}" : "—";
        string curIntelVal = ts.CurrentIntelligenceScore.HasValue ? $"{ts.CurrentIntelligenceScore.Value:0.0}" : "—";
        string intelPillars = ts.IntelligenceBreakdown != null
            ? $"Code {ts.IntelligenceBreakdown.Coding:0} • Work {ts.IntelligenceBreakdown.KnowledgeWork:0} • Sci {ts.IntelligenceBreakdown.Science:0} • Gen {ts.IntelligenceBreakdown.General:0}"
            : "—";
        string lastResult = string.IsNullOrWhiteSpace(ts.LastResult) ? "—" : ts.LastResult.Replace("\r", " ").Replace("\n", " ");
        string contModeStr = ts.StopRequested
            ? "Stopping & Finalizing Best..."
            : (ts.ContinuousEnabled ? $"Armed Across Reboots (Round {ts.Round})" : "Off (Manual)");
        string testLossDetail = ts.TestingLoss.HasValue
            ? $"{ts.TestingLoss.Value:0.000} • Best {(ts.BestTestingLoss ?? ts.TestingLoss.Value):0.000} • Live {(ts.LiveTestingLoss ?? ts.BaseTestingLoss ?? ts.TestingLoss.Value):0.000}"
            : (ts.LiveTestingLoss.HasValue ? $"Live {ts.LiveTestingLoss.Value:0.000}" : "—");
        string tagsStr = ts.OllamaQwenTags > 0 ? ts.OllamaQwenTags.ToString(CultureInfo.InvariantCulture) : "—";
        string storageDetail = $"Freed {ts.DiskFreedGb:0.00} GB • Ollama Qwen4 tags: {tagsStr}";
        string shortDigest = string.IsNullOrWhiteSpace(ts.ActiveModelDigest)
            ? ""
            : " @" + (ts.ActiveModelDigest.Replace("sha256:", "") is { Length: > 10 } ds ? ds[..10] : ts.ActiveModelDigest);
        string syncDetail = $"{activeVer}{shortDigest}";

        string fp = $"{tState}|{baseModel}|{loraCfg}|{datasetStr}|{candidateVer}|{syncDetail}|{contModeStr}|{testLossDetail}|{storageDetail}|{baseScoreStr}|{lastScoreStr}|{baseIntelVal}|{curIntelVal}|{intelPillars}|{lastResult}";
        if (fp == _lastRunDetailsFingerprint && RunDetailsPanel.Children.Count > 0) return;
        _lastRunDetailsFingerprint = fp;

        RunDetailsPanel.Children.Clear();

        var textPrimary = (Brush)FindResource("TextPrimary");
        var textSecondary = (Brush)FindResource("TextSecondary");
        var accentBlue = (Brush)FindResource("AccentBlue");
        var accentPurple = (Brush)FindResource("AccentPurple");
        var accentGreen = (Brush)FindResource("AccentGreen");
        var accentAmber = (Brush)FindResource("AccentAmber");
        var accentRed = (Brush)FindResource("AccentRed");
        var accentCyan = new SolidColorBrush(Color.FromRgb(57, 208, 216));

        string scoreDisplay;
        Brush scoreBrush;
        if (ts.BaselineScore.HasValue && ts.LastScore.HasValue)
        {
            double delta = ts.LastScore.Value - ts.BaselineScore.Value;
            string sign = delta >= 0 ? "+" : "";
            scoreDisplay = $"{baseScoreStr} → {lastScoreStr} ({sign}{delta:0.##})";
            scoreBrush = delta > 0.001 ? accentGreen : (delta < -0.001 ? accentAmber : textPrimary);
        }
        else if (ts.BaselineScore.HasValue || ts.LastScore.HasValue)
        {
            scoreDisplay = $"{baseScoreStr} → {lastScoreStr}";
            scoreBrush = textPrimary;
        }
        else
        {
            scoreDisplay = "— → —";
            scoreBrush = textSecondary;
        }

        Brush resultBrush = tState switch
        {
            "promoted" or "completed" or "done" => accentGreen,
            "failed" => accentRed,
            "stopped" => accentAmber,
            _ => lastResult == "—" ? textSecondary : textPrimary
        };

        string intelDisplay = (ts.BaseIntelligenceScore.HasValue && ts.CurrentIntelligenceScore.HasValue)
            ? $"{baseIntelVal} → {curIntelVal} / 100 ({(ts.CurrentIntelligenceScore.Value - ts.BaseIntelligenceScore.Value >= 0 ? "+" : "")}{ts.CurrentIntelligenceScore.Value - ts.BaseIntelligenceScore.Value:0.0})"
            : $"{baseIntelVal} → {curIntelVal} / 100";
        Brush intelBrush = (ts.BaseIntelligenceScore.HasValue && ts.CurrentIntelligenceScore.HasValue)
            ? ((ts.CurrentIntelligenceScore.Value - ts.BaseIntelligenceScore.Value) > 0.05
                ? accentGreen
                : ((ts.CurrentIntelligenceScore.Value - ts.BaseIntelligenceScore.Value) < -0.05 ? accentAmber : accentBlue))
            : textSecondary;

        AddDetailRow("Continuous Mode", contModeStr, ts.ContinuousEnabled ? accentGreen : (ts.StopRequested ? accentAmber : textSecondary), showDivider: true);
        AddDetailRow("Base Model", baseModel, baseModel == "—" ? textSecondary : textPrimary, showDivider: true);
        AddDetailRow("LoRA Config", loraCfg, loraCfg == "—" ? textSecondary : textPrimary, showDivider: true);
        AddDetailRow("Streaming & Test", ts.TestRows > 0 ? $"{datasetStr} • {ts.TestRows} frozen test" : datasetStr, datasetStr == "—" && ts.TestRows == 0 ? textSecondary : textPrimary, showDivider: true);
        AddDetailRow("Testing Loss", testLossDetail, ts.TestingLoss.HasValue ? accentCyan : textSecondary, showDivider: true);
        AddDetailRow("Candidate Version", candidateVer, candidateVer == "—" ? textSecondary : accentPurple, showDivider: true);
        AddDetailRow("Local-Aide Sync", syncDetail, activeVer == "base" ? accentBlue : accentGreen, showDivider: true);
        AddDetailRow("Storage & Ollama", storageDetail, accentBlue, showDivider: true);
        AddDetailRow("Intelligence (AA)", intelDisplay, intelBrush, showDivider: true);
        AddDetailRow("AA Pillars (25% ea)", intelPillars, intelPillars == "—" ? textSecondary : textPrimary, showDivider: true);
        AddDetailRow("Probe Score", scoreDisplay, scoreBrush, showDivider: true);
        AddDetailRow("Last Result", lastResult, resultBrush, showDivider: false);
    }

    private void AddDetailRow(string label, string value, Brush valueBrush, bool showDivider)
    {
        var rowGrid = new Grid();
        rowGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        rowGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        var keyTb = CreateSelectableBox(
            label,
            (Brush)FindResource("TextSecondary"),
            11.5,
            margin: new Thickness(0, 0, 10, 0));
        Grid.SetColumn(keyTb, 0);

        var valTb = CreateSelectableBox(
            value,
            valueBrush,
            11.5,
            fontFamily: new FontFamily("Consolas"),
            hAlign: HorizontalAlignment.Right,
            tooltip: value);
        Grid.SetColumn(valTb, 1);

        rowGrid.Children.Add(keyTb);
        rowGrid.Children.Add(valTb);

        var container = new Border
        {
            BorderBrush = showDivider ? RowDividerBrush : Brushes.Transparent,
            BorderThickness = showDivider ? new Thickness(0, 0, 0, 1) : new Thickness(0),
            Padding = new Thickness(0, 5, 0, 5),
            Child = rowGrid
        };
        RunDetailsPanel.Children.Add(container);
    }

    private void RenderTrainingLogs(TrainingStatus ts)
    {
        var lines = ts.LogTail ?? new List<string>();
        string updatedHint = "";
        if (!string.IsNullOrWhiteSpace(ts.UpdatedUtc) &&
            DateTimeOffset.TryParse(ts.UpdatedUtc, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var dto))
        {
            updatedHint = $" • {dto.ToLocalTime():HH:mm:ss}";
        }
        TrainLogMetaText.Text = $"{lines.Count} line{(lines.Count == 1 ? "" : "s")}{updatedHint}";

        string fingerprint = string.Join("\n", lines);
        if (fingerprint == _lastLogFingerprint && TrainLogBox.Document.Blocks.Count > 0)
        {
            return;
        }
        _lastLogFingerprint = fingerprint;

        bool stickToBottom = TrainLogBox.ExtentHeight <= TrainLogBox.ViewportHeight + 1
            || (TrainLogBox.ExtentHeight - TrainLogBox.ViewportHeight - TrainLogBox.VerticalOffset) < 28;

        var doc = new FlowDocument
        {
            PagePadding = new Thickness(2),
            FontFamily = new FontFamily("Consolas"),
            FontSize = 11.5
        };

        if (lines.Count == 0)
        {
            var emptyP = new Paragraph(new Run("No training logs yet. Start a run to stream live output.")
            {
                Foreground = (Brush)FindResource("TextSecondary")
            })
            {
                Margin = new Thickness(0)
            };
            doc.Blocks.Add(emptyP);
            TrainLogBox.Document = doc;
            return;
        }

        var textPrimary = (Brush)FindResource("TextPrimary");
        var accentRed = (Brush)FindResource("AccentRed");
        var accentBlue = (Brush)FindResource("AccentBlue");
        var accentGreen = (Brush)FindResource("AccentGreen");

        foreach (var rawLine in lines)
        {
            var line = rawLine ?? "";
            Brush lineBrush = ClassifyLogLineBrush(line, accentRed, accentGreen, accentBlue, textPrimary);
            var para = new Paragraph(new Run(line) { Foreground = lineBrush })
            {
                Margin = new Thickness(0, 0, 0, 2),
                LineHeight = 16
            };
            doc.Blocks.Add(para);
        }

        TrainLogBox.Document = doc;
        if (stickToBottom)
        {
            TrainLogBox.ScrollToEnd();
        }
    }

    private static Brush ClassifyLogLineBrush(string line, Brush red, Brush green, Brush blue, Brush fallback)
    {
        if (line.Contains("ERROR", StringComparison.Ordinal)
            || line.Contains("FAIL", StringComparison.Ordinal)
            || line.Contains("Traceback", StringComparison.OrdinalIgnoreCase)
            || line.Contains("error:", StringComparison.OrdinalIgnoreCase))
        {
            return red;
        }

        if (line.Contains("loss=", StringComparison.OrdinalIgnoreCase)
            || line.Contains("Promoted", StringComparison.OrdinalIgnoreCase)
            || line.Contains("Saved", StringComparison.OrdinalIgnoreCase)
            || line.Contains("completed", StringComparison.OrdinalIgnoreCase))
        {
            return green;
        }

        if (line.Contains("[prepare_dataset]", StringComparison.OrdinalIgnoreCase)
            || line.Contains("[train_lora]", StringComparison.OrdinalIgnoreCase)
            || line.Contains("[export_adapter]", StringComparison.OrdinalIgnoreCase)
            || line.Contains("[eval_and_promote]", StringComparison.OrdinalIgnoreCase)
            || line.Contains("Stage", StringComparison.OrdinalIgnoreCase))
        {
            return blue;
        }

        return fallback;
    }

    private void DrawAllCharts(StatsSnapshot s)
    {
        if (InferenceGrid.Visibility == Visibility.Visible)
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

        if (TrainingGrid.Visibility == Visibility.Visible)
        {
            var ts = s.TrainingStatus ?? new TrainingStatus();
            var lossHist = ts.LossHistory ?? new List<double>();
            var testHist = ts.TestingLossHistory ?? new List<double>();
            List<double> plotLoss = lossHist.Count == 1
                ? new List<double> { lossHist[0], lossHist[0] }
                : lossHist;

            double maxTrain = plotLoss.Count > 0 ? plotLoss.Max() : 0.0;
            double maxTest = testHist.Count > 0 ? testHist.Max() : 0.0;
            double lossMax = Math.Max(0.2, Math.Max(maxTrain, maxTest) * 1.15);
            if (plotLoss.Count == 0 && testHist.Count == 0) lossMax = 2.5;

            (double frac, string text)[] lossXTicks = lossHist.Count >= 2
                ? new[]
                {
                    (0.0, "step 1"),
                    (0.5, $"step {Math.Max(1, lossHist.Count / 2)}"),
                    (1.0, ts.Round > 0 ? $"R{ts.Round} • {lossHist.Count} pts" : $"step {lossHist.Count}")
                }
                : (ts.Step > 0
                    ? new[] { (0.0, "step 1"), (0.5, $"step {Math.Max(1, ts.Step / 2)}"), (1.0, $"step {ts.Step}") }
                    : new[] { (0.0, "start"), (0.5, "mid"), (1.0, "now") });

            DrawHighFidelityChart(
                TrainLossCanvas,
                plotLoss,
                null,
                lossMax,
                Color.FromRgb(188, 140, 255),
                Color.FromRgb(57, 208, 216),
                "loss",
                fitToWidth: true,
                customXTicks: lossXTicks,
                emptyMessage: testHist.Count > 0 ? "" : "Waiting for training & testing loss steps...");

            // Overlaid Testing Loss curve + round point markers in cyan (#39D0D8)
            DrawTestingLossOverlay(
                TrainLossCanvas,
                testHist,
                ts.TestingLossStepIndices,
                lossHist.Count,
                lossMax,
                Color.FromRgb(57, 208, 216));

            DrawHighFidelityChart(
                TrainGpuCanvas,
                s.GpuHistory,
                s.VramHistory,
                100.0,
                Color.FromRgb(88, 166, 255),
                Color.FromRgb(188, 140, 255),
                "%");
        }
    }

    private static void DrawTestingLossOverlay(
        Canvas canvas,
        List<double> testHist,
        List<int>? stepIndices,
        int trainPointCount,
        double yMax,
        Color testColor)
    {
        if (testHist.Count == 0) return;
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

        var pts = new List<Point>(testHist.Count);
        bool useStepMap = stepIndices != null && stepIndices.Count == testHist.Count && trainPointCount >= 2;
        for (int i = 0; i < testHist.Count; i++)
        {
            double fracX = useStepMap
                ? Math.Clamp(stepIndices![i] / Math.Max(1.0, trainPointCount - 1.0), 0.0, 1.0)
                : (testHist.Count == 1 ? 0.5 : (double)i / (testHist.Count - 1));
            double normY = yMax > 0 ? Math.Clamp(testHist[i] / yMax, 0.0, 1.0) : 0.0;
            pts.Add(new Point(padL + fracX * plotW, padT + (1.0 - normY) * plotH));
        }

        if (pts.Count >= 2)
        {
            var geo = BuildSmoothPath(pts, false, 0);
            canvas.Children.Add(new Path
            {
                Data = geo,
                Stroke = new SolidColorBrush(Color.FromArgb(220, testColor.R, testColor.G, testColor.B)),
                StrokeThickness = 2.0,
                StrokeDashArray = new DoubleCollection { 5, 3 }
            });
        }

        var fillBrush = new SolidColorBrush(testColor);
        foreach (var pt in pts)
        {
            var marker = new Ellipse { Width = 6, Height = 6, Fill = fillBrush };
            Canvas.SetLeft(marker, pt.X - 3);
            Canvas.SetTop(marker, pt.Y - 3);
            canvas.Children.Add(marker);
        }
    }

    private void DrawHighFidelityChart(
        Canvas canvas,
        List<double> primary,
        List<double>? secondary,
        double yMax,
        Color primaryColor,
        Color secondaryColor,
        string unit,
        bool fitToWidth = false,
        (double frac, string text)[]? customXTicks = null,
        string? emptyMessage = null)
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
            string yLabel = unit switch
            {
                "%" => $"{val:0}%",
                "loss" => yMax >= 10 ? $"{val:0.0}" : $"{val:0.00}",
                _ => $"{val:0}"
            };
            var lbl = new TextBlock
            {
                Text = yLabel,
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

        // Vertical gridlines & X-axis labels
        var xTicks = customXTicks ?? new[] { (0.0, "-2m"), (0.5, "-1m"), (1.0, "now") };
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
            if (frac >= 0.99)
            {
                xl.Width = 64;
                xl.TextAlignment = TextAlignment.Right;
                Canvas.SetLeft(xl, x - 64);
            }
            else if (frac <= 0.01)
            {
                Canvas.SetLeft(xl, x);
            }
            else
            {
                xl.Width = 64;
                xl.TextAlignment = TextAlignment.Center;
                Canvas.SetLeft(xl, x - 32);
            }
            Canvas.SetTop(xl, padT + plotH + 3);
            canvas.Children.Add(xl);
        }

        // Secondary overlay curve (e.g. VRAM %)
        if (secondary != null && secondary.Count >= 2)
        {
            var secPts = MapPoints(secondary, padL, padT, plotW, plotH, yMax, fitToWidth);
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
            string msg = emptyMessage ?? (primary == null || primary.Count == 0
                ? "Waiting for real samples..."
                : $"Collecting real samples ({primary.Count}s)...");
            var waitLbl = new TextBlock
            {
                Text = msg,
                Foreground = labelBrush,
                FontSize = 11
            };
            Canvas.SetLeft(waitLbl, padL + 8);
            Canvas.SetTop(waitLbl, padT + plotH / 2 - 8);
            canvas.Children.Add(waitLbl);
            return;
        }

        var pts = MapPoints(primary, padL, padT, plotW, plotH, yMax, fitToWidth);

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

    private static List<Point> MapPoints(List<double> values, double padL, double padT, double plotW, double plotH, double yMax, bool fitToWidth = false)
    {
        var pts = new List<Point>(values.Count);
        if (values.Count == 0) return pts;

        if (fitToWidth)
        {
            double denom = Math.Max(1, values.Count - 1);
            for (int i = 0; i < values.Count; i++)
            {
                double x = padL + i * (plotW / denom);
                double clamped = Math.Max(0, Math.Min(yMax, values[i]));
                double y = padT + plotH - (clamped / yMax) * plotH;
                pts.Add(new Point(x, y));
            }
            return pts;
        }

        const int windowSize = 120;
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

        int taskCount = jobs.Count + (isTraining ? 1 : 0);
        if (taskCount > 0)
        {
            CurrentTasksBadge.Text = isTraining && jobs.Count == 0
                ? "Training active"
                : $"{taskCount} running";
            CurrentTasksBadge.Foreground = (Brush)FindResource(isTraining ? "AccentBlue" : "AccentGreen");
        }
        else
        {
            CurrentTasksBadge.Text = "Idle";
            CurrentTasksBadge.Foreground = (Brush)FindResource("TextSecondary");
        }

        string activeFp = $"{trainState}|{ts?.Stage}|{ts?.ElapsedSec}|{(isTraining ? s.Gpu.UtilizationPct : 0)}|" +
            string.Join(";", jobs.Select(j => $"{j.JobId}:{j.LiveTps:0.0}:{j.ElapsedSec}:{j.Summary}"));
        if (activeFp == _lastActiveTasksFingerprint && ActiveTasksPanel.Children.Count > 0) return;
        _lastActiveTasksFingerprint = activeFp;

        ActiveTasksPanel.Children.Clear();
        if (taskCount == 0)
        {
            ActiveTasksPanel.Children.Add(CreateSelectableBox(
                $"All {Math.Max(1, s.MaxSlots)} local worker slots are idle.",
                (Brush)FindResource("TextSecondary"),
                12,
                margin: new Thickness(0, 6, 0, 0)));
            return;
        }

        if (isTraining && ts != null)
        {
            int elapsed = ts.ElapsedSec;
            if (elapsed <= 0 && DateTimeOffset.TryParse(ts.StartedUtc, out var dto))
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
            var tRight = CreateSelectableBox(
                $"GPU {s.Gpu.UtilizationPct}% • {FormatDuration(elapsed)}",
                (Brush)FindResource("AccentBlue"),
                11,
                fontFamily: new FontFamily("Consolas"),
                hAlign: HorizontalAlignment.Right,
                margin: new Thickness(10, 0, 0, 0));
            DockPanel.SetDock(tRight, Dock.Right);
            tTop.Children.Add(tRight);
            tTop.Children.Add(CreateSelectableBox(
                $"TRAINING • Qwen4 LoRA  —  {stageText}",
                (Brush)FindResource("AccentBlue"),
                12,
                fontWeight: FontWeights.SemiBold));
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
            var right = CreateSelectableBox(
                j.LiveTps > 0.1 ? $"{j.LiveTps:0.0} t/s • {j.ElapsedSec}s" : $"prefill • {j.ElapsedSec}s",
                j.LiveTps > 0.1 ? (Brush)FindResource("AccentGreen") : (Brush)FindResource("AccentBlue"),
                11,
                fontFamily: new FontFamily("Consolas"),
                hAlign: HorizontalAlignment.Right,
                margin: new Thickness(10, 0, 0, 0));
            DockPanel.SetDock(right, Dock.Right);
            top.Children.Add(right);

            bool isLocalAgent = string.Equals(j.Mode, "local-agent", StringComparison.OrdinalIgnoreCase);
            string labelText = isLocalAgent
                ? $"Slot {j.Slot} • LOCAL AGENT • {j.Summary}"
                : $"Slot {j.Slot} • {j.Mode.ToUpperInvariant()} • {j.SourceHost}  —  {j.Summary}";
            top.Children.Add(CreateSelectableBox(
                labelText,
                isLocalAgent ? (Brush)FindResource("AccentGreen") : (Brush)FindResource("TextPrimary"),
                12,
                tooltip: labelText));
            card.Child = top;
            ActiveTasksPanel.Children.Add(card);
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
                HorizontalAlignment = HorizontalAlignment.Right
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
                HorizontalAlignment = HorizontalAlignment.Left,
                Width = Math.Max(8, 220.0 * m.Count / maxCount)
            };
            barBg.Child = barFill;
            block.Children.Add(barBg);
            ModeBreakdownPanel.Children.Add(block);
        }
    }

    private static bool IsFailedJobStatus(string? status)
    {
        if (string.IsNullOrWhiteSpace(status)) return false;
        var s = status.Trim().ToLowerInvariant();
        return s != "done" && s != "ok" && s != "success" && s != "completed";
    }

    private void RenderRecentJobs(List<TelemetryEvent> jobs)
    {
        var top25 = jobs.Take(25).ToList();
        var nowUtc = DateTimeOffset.UtcNow;
        var ages = top25.Select(ev => FormatTimeAgo(ev.Ts, nowUtc)).ToList();
        string fp = string.Join(";", top25.Select((ev, i) => $"{ev.JobId}:{ev.Ts}:{ev.Status}:{ev.Summary}:{ev.TokensPerSec:0.0}:{ages[i]}"));
        if (fp == _lastRecentJobsFingerprint && RecentJobsPanel.Children.Count > 0) return;
        _lastRecentJobsFingerprint = fp;

        RecentJobsPanel.Children.Clear();
        if (top25.Count == 0)
        {
            RecentJobsPanel.Children.Add(CreateSelectableBox(
                "No completed jobs yet.",
                (Brush)FindResource("TextSecondary"),
                12));
            return;
        }
        var mono = new FontFamily("Consolas");
        var redBrush = (Brush)FindResource("AccentRed");
        var redBadgeBg = new SolidColorBrush(Color.FromRgb(64, 24, 28));
        for (int i = 0; i < top25.Count; i++)
        {
            var ev = top25[i];
            bool failed = IsFailedJobStatus(ev.Status);
            string ageText = ages[i];
            string exactLocal = DateTimeOffset.TryParse(ev.Ts, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var dto)
                ? dto.ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss")
                : ev.Ts;

            var row = new Grid { Margin = new Thickness(0, 0, 0, 6) };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(66) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(88) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(68) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(62) });

            var badge = new Border
            {
                Background = failed ? redBadgeBg : (ev.CacheHit ? new SolidColorBrush(Color.FromRgb(59, 46, 17)) : (Brush)FindResource("BgCardAlt")),
                CornerRadius = new CornerRadius(4),
                Padding = new Thickness(6, 2, 6, 2),
                HorizontalAlignment = HorizontalAlignment.Left
            };
            badge.Child = new TextBlock
            {
                Text = failed ? "failed" : (ev.CacheHit ? "cache" : ev.Mode),
                FontFamily = mono,
                FontSize = 10.5,
                Foreground = failed ? redBrush : (ev.CacheHit ? (Brush)FindResource("AccentAmber") : (Brush)FindResource("AccentBlue"))
            };
            Grid.SetColumn(badge, 0);

            string rawSum = string.IsNullOrWhiteSpace(ev.Summary) ? $"{ev.Mode} ({ev.SourceHost})" : ev.Summary;
            string sumText = failed && !rawSum.StartsWith("[FAILED]", StringComparison.OrdinalIgnoreCase)
                ? $"[FAILED] {rawSum}"
                : rawSum;
            var sum = CreateSelectableBox(
                sumText,
                failed ? redBrush : (Brush)FindResource("TextPrimary"),
                12,
                margin: new Thickness(6, 0, 8, 0),
                tooltip: failed ? $"Status: {ev.Status}\n{sumText}" : sumText);
            Grid.SetColumn(sum, 1);

            long savedTok = Math.Max(0, ev.PromptTokens + ev.CompletionTokens);
            string savedText = savedTok > 0 ? $"+{FormatCount(savedTok)} saved" : "0 saved";
            string savedTip = ev.CacheHit
                ? $"Saved {savedTok:N0} cloud tokens (exact cache hit)"
                : (string.Equals(ev.Model, "zero-llm-parser", StringComparison.OrdinalIgnoreCase)
                    ? $"Saved {savedTok:N0} cloud tokens (zero-LLM local outline)"
                    : $"Saved {savedTok:N0} cloud tokens ({ev.PromptTokens:N0} prompt + {ev.CompletionTokens:N0} output)");
            var toks = CreateSelectableBox(
                savedText,
                failed ? redBrush : (savedTok > 0 ? (Brush)FindResource("AccentPurple") : (Brush)FindResource("TextSecondary")),
                11,
                fontFamily: mono,
                hAlign: HorizontalAlignment.Right,
                tooltip: savedTip);
            Grid.SetColumn(toks, 2);

            var spd = CreateSelectableBox(
                ev.TokensPerSec > 0.1 ? $"{ev.TokensPerSec:0.0} t/s" : $"{ev.DurationMs}ms",
                failed ? redBrush : (ev.TokensPerSec > 0.1 ? (Brush)FindResource("AccentGreen") : (Brush)FindResource("TextSecondary")),
                11,
                fontFamily: mono,
                hAlign: HorizontalAlignment.Right);
            Grid.SetColumn(spd, 3);

            var ago = CreateSelectableBox(
                ageText,
                failed ? redBrush : (Brush)FindResource("TextSecondary"),
                11,
                fontFamily: mono,
                hAlign: HorizontalAlignment.Right,
                tooltip: exactLocal);
            Grid.SetColumn(ago, 4);

            row.Children.Add(badge);
            row.Children.Add(sum);
            row.Children.Add(toks);
            row.Children.Add(spd);
            row.Children.Add(ago);
            RecentJobsPanel.Children.Add(row);
        }
    }

    private static string FormatTimeAgo(string ts, DateTimeOffset nowUtc)
    {
        if (string.IsNullOrWhiteSpace(ts)) return "—";
        if (!DateTimeOffset.TryParse(ts, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var dto))
            return "—";
        var delta = nowUtc - dto.ToUniversalTime();
        if (delta.TotalSeconds < 5) return "just now";
        if (delta.TotalSeconds < 60) return $"{(int)delta.TotalSeconds}s ago";
        if (delta.TotalMinutes < 60) return $"{(int)delta.TotalMinutes}m ago";
        if (delta.TotalHours < 24) return $"{(int)delta.TotalHours}h ago";
        return $"{(int)delta.TotalDays}d ago";
    }

    private static string FormatDuration(int? seconds)
    {
        if (!seconds.HasValue || seconds.Value <= 0) return "—";
        int s = seconds.Value;
        int h = s / 3600;
        int m = (s % 3600) / 60;
        int rem = s % 60;
        if (h > 0) return $"{h}h {m:D2}m";
        if (m > 0) return $"{m}m {rem:D2}s";
        return $"{rem}s";
    }

    private static string FormatLearningRate(double? lr)
    {
        if (!lr.HasValue || lr.Value <= 0) return "—";
        if (lr.Value < 0.01) return lr.Value.ToString("0.0e-0", CultureInfo.InvariantCulture);
        return lr.Value.ToString("0.####", CultureInfo.InvariantCulture);
    }

    public static string FormatCount(long n)
    {
        if (n >= 1_000_000) return $"{n / 1_000_000.0:0.00}M";
        if (n >= 1_000) return $"{n / 1_000.0:0.0}k";
        return n.ToString();
    }
}
