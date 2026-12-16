using System;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using LocalAideMonitor.Domain;
using LocalAideMonitor.Models;
using LocalAideMonitor.Motion;
using LocalAideMonitor.Services;
using Microsoft.Win32;

namespace LocalAideMonitor.Views;

public partial class SettingsSheet : UserControl
{
    private readonly SpringChannel _slideY;
    private SettingsStore? _settingsStore;
    private CloudTelemetryCoordinator? _cloudCoord;
    private AppSettings _working = AppSettings.Default;

    public event Action? Closed;

    public SettingsSheet()
    {
        InitializeComponent();
        _slideY = new SpringChannel(20.0, y => SheetTranslate.Y = y, SpringSpec.UiDefault, 0.05, 0.05);
        Visibility = Visibility.Collapsed;
    }

    public void Open(SettingsStore store, CloudTelemetryCoordinator cloudCoord)
    {
        _settingsStore = store;
        _cloudCoord = cloudCoord;
        _working = store.LoadSettings();

        var secrets = store.LoadSecrets();
        GeminiKeyBox.Password = secrets.GeminiApiKey;
        XaiKeyBox.Password = secrets.XaiApiKey;

        SavingsInBox.Text = _working.LocalSavingsInputRatePer1M.ToString("0.00", CultureInfo.InvariantCulture);
        SavingsOutBox.Text = _working.LocalSavingsOutputRatePer1M.ToString("0.00", CultureInfo.InvariantCulture);
        CloudIntervalBox.Text = _working.CloudRefreshIntervalSeconds.ToString(CultureInfo.InvariantCulture);
        GhIntervalBox.Text = _working.GitHubRefreshIntervalSeconds.ToString(CultureInfo.InvariantCulture);
        FeedbackText.Text = "";

        UpdateCsvStatusText();
        Visibility = Visibility.Visible;
        _slideY.SetImmediate(24.0);
        _slideY.SetTarget(0.0, SpringSpec.UiDefault);
    }

    public void Dismiss()
    {
        Visibility = Visibility.Collapsed;
        Closed?.Invoke();
    }

    public void TriggerCursorCsvImport(SettingsStore store, CloudTelemetryCoordinator cloudCoord)
    {
        _settingsStore = store;
        _cloudCoord = cloudCoord;
        _working = store.LoadSettings();
        ImportCsvInternal();
    }

    private void UpdateCsvStatusText()
    {
        if (_working.ImportedCursorRowCount > 0 && _working.LastCursorCsvImportedUtc.HasValue)
        {
            CsvStatusText.Text = $"Imported {_working.ImportedCursorRowCount:N0} exact rows from {_working.LastCursorCsvFileName} ({_working.LastCursorCsvImportedUtc.Value.ToLocalTime():g}).";
        }
        else
        {
            CsvStatusText.Text = "No CSV imported yet (using estimated local tracking DB).";
        }
    }

    private void ImportCsv_Click(object sender, RoutedEventArgs e) => ImportCsvInternal();

    private void ImportCsvInternal()
    {
        if (_settingsStore == null) return;
        var dlg = new OpenFileDialog
        {
            Title = "Import Cursor Usage CSV",
            Filter = "CSV files (*.csv)|*.csv|All files (*.*)|*.*"
        };
        if (dlg.ShowDialog() != true) return;

        try
        {
            string csv = File.ReadAllText(dlg.FileName);
            var parsed = CursorCsvParser.ParseCsv(csv);
            if (parsed.Count == 0)
            {
                FeedbackText.SetResourceReference(TextBlock.ForegroundProperty, "SignalWarning");
                FeedbackText.Text = "No valid Cursor usage rows found in selected CSV.";
                return;
            }

            _settingsStore.SaveImportedCursorRecords(parsed);
            _working = _working with
            {
                LastCursorCsvFileName = Path.GetFileName(dlg.FileName),
                LastCursorCsvImportedUtc = DateTimeOffset.UtcNow,
                ImportedCursorRowCount = parsed.Count
            };
            _settingsStore.SaveSettings(_working);
            UpdateCsvStatusText();

            FeedbackText.SetResourceReference(TextBlock.ForegroundProperty, "SignalLocal");
            FeedbackText.Text = $"Imported {parsed.Count:N0} exact Cursor rows.";
            if (_cloudCoord != null) _ = _cloudCoord.RefreshAsync();
        }
        catch (Exception ex)
        {
            FeedbackText.SetResourceReference(TextBlock.ForegroundProperty, "SignalDanger");
            FeedbackText.Text = $"CSV import error: {ex.Message}";
        }
    }

    private void ClearCsv_Click(object sender, RoutedEventArgs e)
    {
        if (_settingsStore == null) return;
        _settingsStore.SaveImportedCursorRecords(Array.Empty<UsageRecord>());
        _working = _working with
        {
            LastCursorCsvFileName = "",
            LastCursorCsvImportedUtc = null,
            ImportedCursorRowCount = 0
        };
        _settingsStore.SaveSettings(_working);
        UpdateCsvStatusText();
        FeedbackText.Text = "Cleared imported Cursor CSV rows.";
        if (_cloudCoord != null) _ = _cloudCoord.RefreshAsync();
    }

    private void RebuildCache_Click(object sender, RoutedEventArgs e)
    {
        if (_cloudCoord == null) return;
        _cloudCoord.ClearCache();
        _ = _cloudCoord.RefreshAsync();
        FeedbackText.SetResourceReference(TextBlock.ForegroundProperty, "SignalLocal");
        FeedbackText.Text = "Rebuilding cloud cache in background...";
    }

    private void SaveAndClose_Click(object sender, RoutedEventArgs e)
    {
        if (_settingsStore != null)
        {
            decimal.TryParse(SavingsInBox.Text, NumberStyles.Number, CultureInfo.InvariantCulture, out decimal sIn);
            decimal.TryParse(SavingsOutBox.Text, NumberStyles.Number, CultureInfo.InvariantCulture, out decimal sOut);
            int.TryParse(CloudIntervalBox.Text, NumberStyles.Integer, CultureInfo.InvariantCulture, out int cInt);
            int.TryParse(GhIntervalBox.Text, NumberStyles.Integer, CultureInfo.InvariantCulture, out int gInt);

            _working = _working with
            {
                LocalSavingsInputRatePer1M = sIn > 0 ? sIn : _working.LocalSavingsInputRatePer1M,
                LocalSavingsOutputRatePer1M = sOut > 0 ? sOut : _working.LocalSavingsOutputRatePer1M,
                CloudRefreshIntervalSeconds = Math.Clamp(cInt > 0 ? cInt : 60, 15, 3600),
                GitHubRefreshIntervalSeconds = Math.Clamp(gInt > 0 ? gInt : 600, 60, 7200)
            };
            _settingsStore.SaveSettings(_working);
            _settingsStore.SaveSecrets(new ApiSecrets
            {
                GeminiApiKey = GeminiKeyBox.Password.Trim(),
                XaiApiKey = XaiKeyBox.Password.Trim()
            });
            if (_cloudCoord != null) _ = _cloudCoord.RefreshAsync();
        }
        Dismiss();
    }

    private void Cancel_Click(object sender, RoutedEventArgs e) => Dismiss();
    private void Scrim_MouseLeftButtonDown(object sender, MouseButtonEventArgs e) => Dismiss();
    private void SheetCard_MouseLeftButtonDown(object sender, MouseButtonEventArgs e) => e.Handled = true;
}
