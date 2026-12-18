using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using LocalAideMonitor.Models;
using LocalAideMonitor.Motion;
using LocalAideMonitor.Services;
using LocalAideMonitor.Services.Collectors;
using LocalAideMonitor.Theming;
using Forms = System.Windows.Forms;

namespace LocalAideMonitor;

public partial class App : System.Windows.Application
{
    private Mutex? _mutex;
    private EventWaitHandle? _showEvent;
    private RegisteredWaitHandle? _showWaitHandle;
    private Forms.NotifyIcon? _trayIcon;
    private Icon? _iconGreen;
    private Icon? _iconAmber;
    private Icon? _iconRed;
    private Forms.ToolStripMenuItem? _smHeaderItem;
    private Forms.ToolStripMenuItem? _smToggleItem;
    private Forms.ToolStripMenuItem? _smSafeProfileItem;
    private Forms.ToolStripMenuItem? _smDedicatedProfileItem;
    private Forms.ToolStripMenuItem? _smRestoreFullItem;
    private Forms.ToolStripMenuItem? _smRebootItem;
    private Forms.ToolStripMenuItem? _smHealthItem;
    private ServerModeProfile _preferredServerModeProfile = ServerModeProfile.DedicatedAI;
    private int _serverModeBusy;
    private ServerModeSnapshot? _lastServerModeSnap;

    private TelemetryStore? _store;
    private StatsPoller? _poller;
    private SettingsStore? _settingsStore;
    private CloudTelemetryCoordinator? _cloudCoord;
    private GitHubCollector? _githubCollector;

    private MainWindow? _mainWindow;
    private MiniBarWindow? _miniBar;

    protected override async void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        ThemeManager.Instance.Initialize(this);

        if (e.Args.Any(a => a.Equals("--self-test", StringComparison.OrdinalIgnoreCase)))
        {
            await RunSelfTestAsync();
            return;
        }

        bool startMinimized = e.Args.Any(a => a.Equals("--minimized", StringComparison.OrdinalIgnoreCase));

        _mutex = new Mutex(true, "LocalAideMonitorSingleton", out bool createdNew);
        _showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, "LocalAideMonitorShowEvent");
        if (!createdNew)
        {
            if (!startMinimized)
            {
                try { _showEvent.Set(); } catch { }
            }
            _showEvent.Dispose();
            _mutex.Dispose();
            Shutdown(0);
            return;
        }

        _showWaitHandle = ThreadPool.RegisterWaitForSingleObject(
            _showEvent,
            (_, _) => Dispatcher.BeginInvoke(new Action(OpenDashboard)),
            null,
            Timeout.Infinite,
            false);

        var stateDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            "local-aide", "state");

        _store = new TelemetryStore(stateDir);
        _poller = new StatsPoller(_store);
        _settingsStore = new SettingsStore(stateDir);
        var settings = _settingsStore.LoadSettings();
        _cloudCoord = new CloudTelemetryCoordinator(_settingsStore);
        _githubCollector = new GitHubCollector(stateDir, settings.GitHubRefreshIntervalSeconds);

        _mainWindow = new MainWindow(_poller, _settingsStore, _cloudCoord, _githubCollector);
        _miniBar = new MiniBarWindow(_poller, OpenDashboard, _cloudCoord);

        SetupTrayIcon();
        _poller.SnapshotUpdated += snap => Dispatcher.BeginInvoke(new Action(() => UpdateTray(snap)));
        _poller.Start();
        _cloudCoord.Start();
        _githubCollector.Start();

        if (!startMinimized)
        {
            OpenDashboard();
        }
    }

    private async Task RunSelfTestAsync()
    {
        var stateDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            "local-aide", "state");
        try
        {
            var store = new TelemetryStore(stateDir);
            using var srv = new LanStatsServer(store, 11439, enableBackgroundServices: false);
            srv.Start();
            await Task.Delay(250);
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
            var json = await http.GetStringAsync("http://127.0.0.1:11439/stats");
            if (!json.Contains("\"maxSlots\":5"))
            {
                Environment.Exit(2);
                return;
            }
            var lhJson = await http.GetStringAsync("http://127.0.0.1:11439/train/loss-history");
            if (!lhJson.Contains("\"sessions\""))
            {
                Environment.Exit(3);
                return;
            }
            var smJson = await http.GetStringAsync("http://127.0.0.1:11439/server-mode/status");
            var smSnap = ServerModeController.ParseStateJson(smJson);
            if (smSnap.ParsedPhase == ServerModePhase.Unknown)
            {
                Environment.Exit(5);
                return;
            }

            // Exercise spring math convergence
            double p = 0, v = 0;
            bool settled = false;
            for (int i = 0; i < 400; i++)
            {
                var st = SpringSolver.Step(p, v, 100.0, 1.0 / 120.0, SpringSpec.UiDefault);
                p = st.Position; v = st.Velocity;
                if (st.IsSettled) { settled = true; break; }
            }
            if (!settled)
            {
                Environment.Exit(4);
                return;
            }

            // Exercise Light, Dark, and HighContrast live theme swaps + window/view initialization
            ThemeManager.Instance.ApplyThemeOverrideForTest(AppAppearance.Light);
            ThemeManager.Instance.ApplyThemeOverrideForTest(AppAppearance.HighContrast);
            ThemeManager.Instance.ApplyThemeOverrideForTest(AppAppearance.Dark);
            ThemeManager.Instance.ApplyThemeOverrideForTest(null);

            using var poller = new StatsPoller(store);
            var settingsStore = new SettingsStore(stateDir);
            using var cloudCoord = new CloudTelemetryCoordinator(settingsStore);
            await cloudCoord.RefreshAsync();
            using var ghCollector = new GitHubCollector(stateDir);

            var mw = new MainWindow(poller, settingsStore, cloudCoord, ghCollector);
            mw.NavigateTo(NavSection.Local);
            mw.NavigateTo(NavSection.Cloud);
            mw.NavigateTo(NavSection.GitHub);
            mw.NavigateTo(NavSection.Overview);
            mw.OpenSettings();

            var mb = new MiniBarWindow(poller, () => { }, cloudCoord);
            var lhw = new LossHistoryWindow(poller);

            mb.Close();
            lhw.Close();
            mw.Close();

            Environment.Exit(0);
        }
        catch (Exception ex)
        {
            var msg = $"[{DateTimeOffset.UtcNow:o}] LocalAideMonitor --self-test failed:{Environment.NewLine}{ex}{Environment.NewLine}";
            try { Console.Error.WriteLine(msg); } catch { }
            try
            {
                Directory.CreateDirectory(stateDir);
                File.WriteAllText(Path.Combine(stateDir, "self-test-error.log"), msg, new UTF8Encoding(false));
            }
            catch { }
            Environment.Exit(1);
        }
    }

    private void SetupTrayIcon()
    {
        _iconGreen = BuildStatusIcon(Color.FromArgb(63, 185, 80));
        _iconAmber = BuildStatusIcon(Color.FromArgb(210, 153, 34));
        _iconRed = BuildStatusIcon(Color.FromArgb(248, 81, 73));
        _trayIcon = new Forms.NotifyIcon
        {
            Icon = _iconGreen,
            Visible = true,
            Text = "Local-Aide Monitor — Starting..."
        };

        var menu = new Forms.ContextMenuStrip();
        menu.Items.Add("Open Dashboard", null, (_, _) => OpenDashboard());
        menu.Items.Add("Overview", null, (_, _) => OpenSection(NavSection.Overview));
        menu.Items.Add("Local LLMs & Training", null, (_, _) => OpenSection(NavSection.Local));
        menu.Items.Add("Cloud AI Analytics", null, (_, _) => OpenSection(NavSection.Cloud));
        menu.Items.Add("GitHub Activity", null, (_, _) => OpenSection(NavSection.GitHub));
        menu.Items.Add(new Forms.ToolStripSeparator());

        // Single-tray Server Mode controls (zero second NotifyIcon)
        _smHeaderItem = new Forms.ToolStripMenuItem("Server Mode: Checking...") { Enabled = false };
        _smToggleItem = new Forms.ToolStripMenuItem("Enable Server Mode", null, async (_, _) => await OnToggleServerModeClickedAsync());

        var profileMenu = new Forms.ToolStripMenuItem("Server Mode Profile");
        _smSafeProfileItem = new Forms.ToolStripMenuItem("Safe (Live, No Reboot)", null, async (_, _) =>
        {
            _preferredServerModeProfile = ServerModeProfile.Safe;
            await ExecuteTrayServerModeAsync(ServerModeActionKind.ApplySafe);
        });
        _smDedicatedProfileItem = new Forms.ToolStripMenuItem("Dedicated AI (Max Tok/s, 1 Reboot)", null, async (_, _) =>
        {
            _preferredServerModeProfile = ServerModeProfile.DedicatedAI;
            await ExecuteTrayServerModeAsync(ServerModeActionKind.ApplyDedicatedAI);
        });
        profileMenu.DropDownItems.Add(_smSafeProfileItem);
        profileMenu.DropDownItems.Add(_smDedicatedProfileItem);

        _smRestoreFullItem = new Forms.ToolStripMenuItem("Restore Full Desktop (Revert Boot Tier)", null, async (_, _) =>
            await ExecuteTrayServerModeAsync(ServerModeActionKind.RestoreFull))
        { Visible = false };
        _smRebootItem = new Forms.ToolStripMenuItem("Reboot ServerPC to Apply Kernel Tweaks...", null, (_, _) => OnRebootServerPcClicked())
        { Visible = false };
        _smHealthItem = new Forms.ToolStripMenuItem("Run Server Mode Health Check", null, (_, _) => OnRunHealthCheckClicked());

        menu.Items.Add(_smHeaderItem);
        menu.Items.Add(_smToggleItem);
        menu.Items.Add(profileMenu);
        menu.Items.Add(_smRestoreFullItem);
        menu.Items.Add(_smRebootItem);
        menu.Items.Add(_smHealthItem);

        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("Toggle Compact Mini-Bar", null, (_, _) => ToggleMiniBar());
        menu.Items.Add("Settings...", null, (_, _) => { OpenDashboard(); _mainWindow?.OpenSettings(); });
        menu.Items.Add("Refresh Now", null, async (_, _) =>
        {
            if (_poller != null) await _poller.PollOnceAsync();
            if (_cloudCoord != null) await _cloudCoord.RefreshAsync();
            if (_githubCollector != null) await _githubCollector.RefreshAsync();
        });
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("Exit", null, (_, _) => ExitApp());
        _trayIcon.ContextMenuStrip = menu;
        _trayIcon.MouseClick += (_, args) =>
        {
            if (args.Button == Forms.MouseButtons.Left) OpenDashboard();
        };
    }

    private void OpenSection(NavSection sec)
    {
        OpenDashboard();
        _mainWindow?.NavigateTo(sec);
    }

    private void UpdateTray(StatsSnapshot snap)
    {
        if (_trayIcon == null) return;
        Icon? targetIcon = snap.QuietHours
            ? _iconAmber
            : (snap.ServerOnline ? _iconGreen : _iconRed);
        if (targetIcon != null && !ReferenceEquals(_trayIcon.Icon, targetIcon))
            _trayIcon.Icon = targetIcon;

        string state = snap.QuietHours ? "Quiet" : (snap.ServerOnline ? "Online" : "Offline");
        string tip = $"Local-Aide ({state}) | {snap.ActiveSlots}/{snap.MaxSlots} slots | {snap.CurrentTps:0.0} t/s";
        _trayIcon.Text = tip.Length > 63 ? tip[..63] : tip;
        UpdateServerModeMenu(snap.ServerMode);
    }

    private void UpdateServerModeMenu(ServerModeSnapshot? sm)
    {
        _lastServerModeSnap = sm;
        if (_smHeaderItem == null || _smToggleItem == null) return;

        bool busy = Interlocked.CompareExchange(ref _serverModeBusy, 0, 0) != 0;
        if (sm == null || sm.ParsedPhase == ServerModePhase.NotInstalled)
        {
            _smHeaderItem.Text = "Server Mode: Not Installed";
            _smToggleItem.Text = "Enable Server Mode";
            _smToggleItem.Checked = false;
            _smToggleItem.Enabled = false;
            if (_smRestoreFullItem != null) _smRestoreFullItem.Visible = false;
            if (_smRebootItem != null) _smRebootItem.Visible = false;
            return;
        }

        string hostLabel = string.IsNullOrWhiteSpace(sm.MachineName) ? "ServerPC" : sm.MachineName;
        string statusText = sm.ParsedPhase switch
        {
            ServerModePhase.ServerModeSafe                      => $"Server Mode ({hostLabel}): ON - Safe",
            ServerModePhase.ServerModeDedicatedAI_Active        => $"Server Mode ({hostLabel}): ON - Dedicated AI",
            ServerModePhase.ServerModeDedicatedAI_RebootPending => $"Server Mode ({hostLabel}): ON (Reboot Pending)",
            ServerModePhase.NormalDesktop_RebootPending         => $"Server Mode ({hostLabel}): OFF (Reboot Pending)",
            ServerModePhase.Applying                            => $"Server Mode ({hostLabel}): Applying...",
            ServerModePhase.Restoring                           => $"Server Mode ({hostLabel}): Restoring...",
            ServerModePhase.Degraded                            => $"Server Mode ({hostLabel}): Degraded",
            ServerModePhase.NormalDesktop                       => $"Server Mode ({hostLabel}): OFF",
            _                                                   => $"Server Mode ({hostLabel}): {sm.Phase}"
        };

        _smHeaderItem.Text = busy ? $"Server Mode ({hostLabel}): Switching..." : statusText;
        _smToggleItem.Enabled = !busy;
        _smToggleItem.Checked = sm.Enabled;
        _smToggleItem.Text = sm.Enabled
            ? "Disable Server Mode (Restore Live Desktop)"
            : $"Enable Server Mode ({_preferredServerModeProfile})";

        if (_smSafeProfileItem != null)
        {
            _smSafeProfileItem.Checked = string.Equals(sm.ActiveProfile, "Safe", StringComparison.OrdinalIgnoreCase);
            _smSafeProfileItem.Enabled = !busy;
        }
        if (_smDedicatedProfileItem != null)
        {
            _smDedicatedProfileItem.Checked = string.Equals(sm.ActiveProfile, "DedicatedAI", StringComparison.OrdinalIgnoreCase);
            _smDedicatedProfileItem.Enabled = !busy;
        }
        if (_smRestoreFullItem != null)
        {
            _smRestoreFullItem.Visible = sm.BootTierApplied;
            _smRestoreFullItem.Enabled = !busy;
        }
        if (_smRebootItem != null)
        {
            _smRebootItem.Visible = sm.RebootPending && (_poller?.IsServerHostMode == true);
            _smRebootItem.Enabled = !busy;
        }
    }

    private async Task OnToggleServerModeClickedAsync()
    {
        bool currentlyEnabled = _lastServerModeSnap?.Enabled == true;
        ServerModeActionKind action = currentlyEnabled
            ? ServerModeActionKind.RestoreLive
            : (_preferredServerModeProfile == ServerModeProfile.Safe
                ? ServerModeActionKind.ApplySafe
                : ServerModeActionKind.ApplyDedicatedAI);
        await ExecuteTrayServerModeAsync(action);
    }

    private async Task ExecuteTrayServerModeAsync(ServerModeActionKind action)
    {
        if (_poller == null) return;
        if (Interlocked.CompareExchange(ref _serverModeBusy, 1, 0) != 0) return;
        UpdateServerModeMenu(_lastServerModeSnap);
        try
        {
            var res = await _poller.ExecuteServerModeActionAsync(action);
            if (_poller != null) await _poller.PollOnceAsync();
            var icon = res.Ok ? Forms.ToolTipIcon.Info : (res.CancelledByUser ? Forms.ToolTipIcon.Warning : Forms.ToolTipIcon.Error);
            var title = res.Ok ? "JStack Server Mode" : "JStack Server Mode Warning";
            var msg = string.IsNullOrWhiteSpace(res.Summary) ? $"Action {action} finished (exit {res.ExitCode})." : res.Summary;
            _trayIcon?.ShowBalloonTip(4500, title, msg, icon);
        }
        catch (Exception ex)
        {
            _trayIcon?.ShowBalloonTip(4500, "JStack Server Mode Error", ex.Message, Forms.ToolTipIcon.Error);
        }
        finally
        {
            Interlocked.Exchange(ref _serverModeBusy, 0);
            _ = Dispatcher.BeginInvoke(new Action(() => UpdateServerModeMenu(_poller?.Latest.ServerMode ?? _lastServerModeSnap)));
        }
    }

    private void OnRebootServerPcClicked()
    {
        if (_poller?.IsServerHostMode != true) return;
        var trainState = (_poller.Latest.TrainingStatus?.State ?? "").Trim().ToLowerInvariant();
        bool training = trainState == "running" || trainState == "evaluating";
        string warn = training
            ? "WARNING: LoRA training is currently running! Rebooting will interrupt training.\n\nReboot ServerPC now to finalize kernel/memory changes?"
            : "Reboot ServerPC now to finalize VBS/HVCI, Memory Compression, and Lock Pages changes?";
        var choice = System.Windows.MessageBox.Show(warn, "Reboot ServerPC", MessageBoxButton.YesNo, training ? MessageBoxImage.Warning : MessageBoxImage.Question);
        if (choice == MessageBoxResult.Yes)
        {
            try
            {
                Process.Start(new ProcessStartInfo("shutdown.exe", "/r /t 5 /c \"JStack Server Mode kernel tier reboot\"") { UseShellExecute = false, CreateNoWindow = true });
            }
            catch (Exception ex)
            {
                _trayIcon?.ShowBalloonTip(4500, "Reboot Failed", ex.Message, Forms.ToolTipIcon.Error);
            }
        }
    }

    private void OnRunHealthCheckClicked()
    {
        if (_poller?.IsServerHostMode != true)
        {
            _ = _poller?.PollOnceAsync();
            return;
        }
        var ctrl = new ServerModeController();
        var (toolkitRoot, _, _) = ctrl.DiscoverPaths();
        if (string.IsNullOrWhiteSpace(toolkitRoot)) return;
        string healthScript = Path.Combine(toolkitRoot, "scripts", "server-health.ps1");
        if (!File.Exists(healthScript)) return;
        try
        {
            Process.Start(new ProcessStartInfo("powershell.exe", $"-NoProfile -NoExit -ExecutionPolicy Bypass -File \"{healthScript}\"") { UseShellExecute = true });
        }
        catch { }
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool DestroyIcon(IntPtr hIcon);

    private static Icon BuildStatusIcon(Color accent)
    {
        using var bmp = new Bitmap(32, 32);
        using var g = Graphics.FromImage(bmp);
        g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        g.Clear(Color.Transparent);
        using var bg = new SolidBrush(Color.FromArgb(22, 27, 34));
        g.FillEllipse(bg, 2, 2, 28, 28);
        using var ring = new Pen(accent, 3f);
        g.DrawEllipse(ring, 4, 4, 24, 24);
        using var core = new SolidBrush(accent);
        g.FillEllipse(core, 11, 11, 10, 10);
        IntPtr hIcon = bmp.GetHicon();
        try
        {
            using var tempIcon = Icon.FromHandle(hIcon);
            return (Icon)tempIcon.Clone();
        }
        finally
        {
            DestroyIcon(hIcon);
        }
    }

    public void OpenDashboard()
    {
        if (_mainWindow == null) return;
        if (!_mainWindow.IsVisible)
            _mainWindow.Show();
        if (_mainWindow.WindowState == WindowState.Minimized)
            _mainWindow.WindowState = WindowState.Normal;
        _mainWindow.Topmost = true;
        _mainWindow.Activate();
        _mainWindow.Topmost = false;
        _mainWindow.Focus();
        if (_poller != null)
            _ = _poller.PollOnceAsync();
    }

    public void ToggleMiniBar()
    {
        if (_miniBar == null) return;
        if (_miniBar.IsVisible) _miniBar.Hide();
        else _miniBar.Show();
    }

    private void ExitApp()
    {
        if (_trayIcon != null)
        {
            _trayIcon.Visible = false;
            _trayIcon.Dispose();
        }
        _iconGreen?.Dispose();
        _iconAmber?.Dispose();
        _iconRed?.Dispose();
        _poller?.Dispose();
        _cloudCoord?.Dispose();
        _githubCollector?.Dispose();
        ThemeManager.Instance.Dispose();
        _showWaitHandle?.Unregister(null);
        _showEvent?.Dispose();
        try { _mutex?.ReleaseMutex(); } catch { }
        _mutex?.Dispose();
        Shutdown(0);
    }
}
