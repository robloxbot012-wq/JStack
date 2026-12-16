using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using LocalAideMonitor.Models;
using LocalAideMonitor.Services;

namespace LocalAideMonitor.Views;

public partial class LocalView : UserControl
{
    private static readonly HttpClient _trainHttp = new() { Timeout = TimeSpan.FromSeconds(5) };

    private StatsPoller? _poller;
    private StatsSnapshot _lastSnap = new();
    private LossHistoryWindow? _lossHistoryWindow;
    private LocalSubView _subView = LocalSubView.Inference;
    private bool _trainRequestInFlight;
    private bool _wasTrainingActive;
    private string _lastAutoExportedDigest = "";
    private string _lastTrainingRunId = "";
    private bool _userOverrodeToInference;
    private bool _persistedContinuous;

    public LocalView()
    {
        InitializeComponent();
        SubViewSegmented.SetItems("Inference", "Training", "Loss Graph");
        SubViewSegmented.SelectionChanged += idx =>
        {
            var next = idx switch
            {
                1 => LocalSubView.Training,
                2 => LocalSubView.LossGraph,
                _ => LocalSubView.Inference
            };
            SetSubView(next, userInitiated: true);
        };
        TrainingPanel.PopOutLossGraphRequested += OpenPopOutLossGraph;
        EmbeddedLossView.PopOutRequested += OpenPopOutLossGraph;
    }

    public void AttachPoller(StatsPoller poller)
    {
        _poller = poller;
        EmbeddedLossView.AttachPoller(poller);
        _persistedContinuous = StatsPoller.LoadPersistedContinuousMode();
        if (_persistedContinuous)
        {
            _subView = LocalSubView.Training;
            SubViewSegmented.SelectIndex(1, raiseEvent: false);
        }
        ApplySubView();
    }

    public void SetSubView(LocalSubView subView, bool userInitiated = false)
    {
        _subView = subView;
        if (userInitiated && subView == LocalSubView.Inference)
        {
            var tState = (_lastSnap.TrainingStatus?.State ?? "idle").Trim().ToLowerInvariant();
            if (tState == "running" || tState == "evaluating")
                _userOverrodeToInference = true;
        }
        else if (subView == LocalSubView.Training)
        {
            _userOverrodeToInference = false;
        }

        int idx = subView switch
        {
            LocalSubView.Training => 1,
            LocalSubView.LossGraph => 2,
            _ => 0
        };
        SubViewSegmented.SelectIndex(idx, raiseEvent: false);
        ApplySubView();

        if (subView == LocalSubView.Inference) InferencePanel.DrawCharts(_lastSnap);
        else if (subView == LocalSubView.Training) TrainingPanel.Render(_lastSnap);
        else
        {
            EmbeddedLossView.RenderFromStore();
            _ = EmbeddedLossView.RefreshFromServerAsync();
        }
    }

    public void RenderSnapshot(StatsSnapshot s)
    {
        _lastSnap = s;
        EmbeddedLossView.NotifyLiveUpdate();
        _lossHistoryWindow?.NotifyLiveUpdate();

        var promoDigest = (s.TrainingStatus?.ActiveModelDigest ?? "").Trim();
        if (!string.IsNullOrEmpty(promoDigest))
        {
            if (string.IsNullOrEmpty(_lastAutoExportedDigest))
                _lastAutoExportedDigest = promoDigest;
            else if (!string.Equals(_lastAutoExportedDigest, promoDigest, StringComparison.Ordinal))
            {
                _lastAutoExportedDigest = promoDigest;
                string verTag = string.IsNullOrWhiteSpace(s.TrainingStatus?.ActiveVersion) ? "promoted" : s.TrainingStatus!.ActiveVersion;
                if (_lossHistoryWindow != null && _lossHistoryWindow.IsVisible)
                    _lossHistoryWindow.ExportPng(verTag);
                else if (EmbeddedLossView.IsVisible)
                    EmbeddedLossView.ExportPngToFile(verTag);
            }
        }

        var ts = s.TrainingStatus ?? new TrainingStatus();
        var tState = (ts.State ?? "idle").Trim().ToLowerInvariant();
        bool isActive = tState == "running" || tState == "evaluating";
        string runId = ts.StartedUtc ?? "";

        if (isActive)
        {
            bool isNewRun = !string.IsNullOrEmpty(runId) && !string.Equals(runId, _lastTrainingRunId, StringComparison.Ordinal);
            bool transitionedIntoActive = !_wasTrainingActive;
            if (isNewRun) { _lastTrainingRunId = runId; _userOverrodeToInference = false; }
            if ((transitionedIntoActive || isNewRun) && !_userOverrodeToInference && _subView != LocalSubView.LossGraph)
            {
                _subView = LocalSubView.Training;
                SubViewSegmented.SelectIndex(1, raiseEvent: false);
            }
        }
        else
        {
            _userOverrodeToInference = false;
            if (!string.IsNullOrEmpty(runId)) _lastTrainingRunId = runId;
        }
        _wasTrainingActive = isActive;
        ApplySubView();

        bool hostReachable = (s.Source ?? "").StartsWith("serverpc", StringComparison.OrdinalIgnoreCase);

        if (s.QuietHours)
        {
            StatusPill.Background = (Brush)FindResource("TintWarningBg");
            StatusDot.Fill = (Brush)FindResource("SignalWarning");
            StatusLabel.Foreground = (Brush)FindResource("SignalWarning");
            StatusLabel.Text = "Quiet Hours (00:30–06:00)";
        }
        else if (isActive)
        {
            StatusPill.Background = (Brush)FindResource("TintBlueBg");
            StatusDot.Fill = (Brush)FindResource("AccentPrimary");
            StatusLabel.Foreground = (Brush)FindResource("AccentPrimary");
            StatusLabel.Text = "ServerPC Training";
        }
        else if (s.ServerOnline)
        {
            StatusPill.Background = (Brush)FindResource("TintLocalBg");
            StatusDot.Fill = (Brush)FindResource("SignalLocal");
            StatusLabel.Foreground = (Brush)FindResource("SignalLocal");
            StatusLabel.Text = "ServerPC Online";
        }
        else if (hostReachable)
        {
            StatusPill.Background = (Brush)FindResource("TintWarningBg");
            StatusDot.Fill = (Brush)FindResource("SignalWarning");
            StatusLabel.Foreground = (Brush)FindResource("SignalWarning");
            StatusLabel.Text = "Ollama Paused";
        }
        else
        {
            StatusPill.Background = (Brush)FindResource("TintDangerBg");
            StatusDot.Fill = (Brush)FindResource("SignalDanger");
            StatusLabel.Foreground = (Brush)FindResource("SignalDanger");
            StatusLabel.Text = "ServerPC Offline";
        }

        string gpuName = s.Gpu.Available ? s.Gpu.Name : "GPU unavailable";
        string loadedStr = s.LoadedModels.Count > 0
            ? string.Join(", ", s.LoadedModels.Select(m => $"{m.Name} ({m.SizeVramMb / 1024.0:0.0}GB)"))
            : "Idle in VRAM";
        SubtitleText.Text = $"{s.Source}  •  {gpuName}  •  {loadedStr}";

        RenderTrainingControls(ts);
        InferencePanel.Render(s);
        TrainingPanel.Render(s);
    }

    private void ApplySubView()
    {
        InferencePanel.Visibility = _subView == LocalSubView.Inference ? Visibility.Visible : Visibility.Collapsed;
        TrainingPanel.Visibility = _subView == LocalSubView.Training ? Visibility.Visible : Visibility.Collapsed;
        EmbeddedLossView.Visibility = _subView == LocalSubView.LossGraph ? Visibility.Visible : Visibility.Collapsed;
    }

    public void OpenPopOutLossGraph()
    {
        if (_poller == null) return;
        if (_lossHistoryWindow == null || !_lossHistoryWindow.IsLoaded)
        {
            _lossHistoryWindow = new LossHistoryWindow(_poller) { Owner = Window.GetWindow(this) };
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

    private async void TrainNowButton_Click(object sender, RoutedEventArgs e)
    {
        if (_poller == null || _trainRequestInFlight) return;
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

            if (isFinalizing) { endpoint = "/train/stop?force=1"; nextPersisted = false; }
            else if (isContinuousArmed || isRunning) { endpoint = "/train/stop"; nextPersisted = false; }
            else { endpoint = "/train/start"; startingNew = true; nextPersisted = true; _userOverrodeToInference = false; }

            _persistedContinuous = nextPersisted;
            StatsPoller.SavePersistedContinuousMode(nextPersisted);

            var hosts = ResolveTargetHosts();
            string? lastError = null;
            bool anyOk = false;

            if (_poller.IsServerHostMode)
            {
                if (_poller.TryLocalHostTrainAction(startingNew, isFinalizing, out var localErr)) anyOk = true;
                else lastError = localErr;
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
                    catch (Exception ex) { lastError = ex.Message; }
                }
            }

            if (lastError != null && !anyOk)
            {
                if (startingNew) { _persistedContinuous = false; StatsPoller.SavePersistedContinuousMode(false); }
                TrainNowButton.ToolTip = $"Request failed: {lastError}";
            }
            else if (startingNew && anyOk)
            {
                SetSubView(LocalSubView.Training);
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
        if (_poller != null && _poller.IsServerHostMode) return new List<string> { "127.0.0.1" };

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
        if (_poller == null) return;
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
            StyleTrainBtn("Finalizing... (Force Stop)", "TintWarningBg", "SignalWarning");
            TrainingStagePill.Visibility = Visibility.Visible;
            TrainingStagePill.Background = (Brush)FindResource("TintWarningBg");
            TrainingStageDot.Fill = (Brush)FindResource("SignalWarning");
            TrainingStageLabel.Foreground = (Brush)FindResource("SignalWarning");
            TrainingStageLabel.Text = "Finalizing & Promoting...";
        }
        else if (continuousArmed || isRunning)
        {
            StyleTrainBtn("Stop Training", "TintDangerBg", "SignalDanger");
            TrainingStagePill.Visibility = Visibility.Visible;
            TrainingStageLabel.Text = isRunning ? LocalTrainingView.FormatTrainingStage(stage, state) : "Continuous Armed (Resuming...)";
            string bgKey = state == "evaluating" ? "TintPurpleBg" : "TintBlueBg";
            string fgKey = state == "evaluating" ? "SignalGitHub" : "AccentPrimary";
            TrainingStagePill.Background = (Brush)FindResource(bgKey);
            TrainingStageDot.Fill = (Brush)FindResource(fgKey);
            TrainingStageLabel.Foreground = (Brush)FindResource(fgKey);
        }
        else if (state == "promoted")
        {
            StyleTrainBtn("Train Now", "TintLocalBg", "SignalLocal");
            TrainingStagePill.Visibility = Visibility.Collapsed;
        }
        else if (state == "failed")
        {
            StyleTrainBtn("Failed - Retry", "TintWarningBg", "SignalWarning");
            TrainingStagePill.Visibility = Visibility.Visible;
            TrainingStagePill.Background = (Brush)FindResource("TintWarningBg");
            TrainingStageDot.Fill = (Brush)FindResource("SignalWarning");
            TrainingStageLabel.Foreground = (Brush)FindResource("SignalWarning");
            var errShort = string.IsNullOrWhiteSpace(lastResult) ? "Training failed" : lastResult.Replace("\r", " ").Replace("\n", " ");
            if (errShort.Length > 44) errShort = errShort[..41] + "...";
            TrainingStageLabel.Text = errShort;
        }
        else
        {
            StyleTrainBtn("Train Now", "TintBlueBg", "AccentPrimary");
            TrainingStagePill.Visibility = Visibility.Collapsed;
        }

        var tipLines = new List<string> { $"LoRA Training • State: {state} • Active: {activeVer} • Score: {scoreStr}" };
        if (!string.IsNullOrWhiteSpace(lastResult)) tipLines.Add(lastResult);
        TrainNowButton.ToolTip = string.Join("\n", tipLines);
    }

    private void StyleTrainBtn(string text, string bgKey, string fgKey)
    {
        TrainNowButton.Content = text;
        TrainNowButton.Background = (Brush)FindResource(bgKey);
        TrainNowButton.BorderBrush = (Brush)FindResource(fgKey);
        TrainNowButton.Foreground = (Brush)FindResource(fgKey);
    }
}
