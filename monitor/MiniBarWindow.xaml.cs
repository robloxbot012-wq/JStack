using System;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;
using LocalAideMonitor.Models;
using LocalAideMonitor.Services;

namespace LocalAideMonitor;

public partial class MiniBarWindow : Window
{
    private readonly Action _openDashboard;

    public MiniBarWindow(StatsPoller poller, Action openDashboard)
    {
        InitializeComponent();
        _openDashboard = openDashboard;
        Left = SystemParameters.WorkArea.Right - Width - 20;
        Top = SystemParameters.WorkArea.Bottom - Height - 20;
        poller.SnapshotUpdated += snap => Dispatcher.BeginInvoke(new Action(() => UpdateMini(snap)));
    }

    private void UpdateMini(StatsSnapshot s)
    {
        MiniDot.Fill = s.QuietHours
            ? (Brush)FindResource("AccentAmber")
            : (s.ServerOnline ? (Brush)FindResource("AccentGreen") : (Brush)FindResource("AccentRed"));
        string active = s.ActiveJobs.Count > 0 ? $" • {s.ActiveJobs[0].Summary}" : "";
        MiniText.Text = $"{s.ActiveSlots}/{s.MaxSlots} slots • {s.CurrentTps:0.0} t/s • {MainWindow.FormatCount(s.TotalTokensSaved)} saved{active}";
    }

    private void Window_MouseLeftButtonDown(object sender, MouseButtonEventArgs e)
    {
        if (e.ClickCount == 1) DragMove();
    }

    private void Window_MouseDoubleClick(object sender, MouseButtonEventArgs e)
    {
        _openDashboard();
    }
}
