using System.Windows;
using LocalAideMonitor.Services;
using LocalAideMonitor.Theming;

namespace LocalAideMonitor;

public partial class LossHistoryWindow : Window
{
    public LossHistoryWindow(StatsPoller poller)
    {
        InitializeComponent();
        ThemeManager.Instance.RegisterWindow(this, BackdropKind.None);
        PopupLossView.AttachPoller(poller);
    }

    public void NotifyLiveUpdate()
    {
        if (!IsVisible) return;
        PopupLossView.NotifyLiveUpdate();
    }

    public string? ExportPng(string? tag = null) => PopupLossView.ExportPngToFile(tag);
}
