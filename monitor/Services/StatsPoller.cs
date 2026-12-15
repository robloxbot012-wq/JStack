using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using LocalAideMonitor.Models;

namespace LocalAideMonitor.Services;

public sealed class StatsPoller : IDisposable
{
    private readonly TelemetryStore _localStore;
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromMilliseconds(1400) };
    private readonly CancellationTokenSource _cts = new();
    private LanStatsServer? _hostServer;
    private readonly string[] _remoteHosts = { "192.168.137.1", "192.168.1.29" };
    private readonly string _localTelemetryPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
        "local-aide", "state", "telemetry.jsonl");
    private long _lastSyncedFileLen = -1;
    private int _syncedLineCount = 0;

    public event Action<StatsSnapshot>? SnapshotUpdated;
    public bool IsServerHostMode => _hostServer != null;
    public StatsSnapshot Latest { get; private set; } = new();

    public StatsPoller(TelemetryStore localStore)
    {
        _localStore = localStore;
    }

    public void Start()
    {
        if (CheckPort("127.0.0.1", 11434, 250))
        {
            _hostServer = new LanStatsServer(_localStore, 11435);
            _hostServer.Start();
        }
        _ = Task.Run(() => PollLoopAsync(_cts.Token));
    }

    public async Task<StatsSnapshot> PollOnceAsync()
    {
        StatsSnapshot snap;
        if (_hostServer != null)
        {
            snap = _hostServer.GetSnapshot();
        }
        else
        {
            snap = await FetchFromServerPcOrFallbackAsync();
        }
        Latest = snap;
        SnapshotUpdated?.Invoke(snap);
        return snap;
    }

    private async Task PollLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try { await PollOnceAsync(); } catch { }
            try { await Task.Delay(1000, ct); } catch { break; }
        }
    }

    private async Task<StatsSnapshot> FetchFromServerPcOrFallbackAsync()
    {
        foreach (var host in _remoteHosts)
        {
            try
            {
                var json = await _http.GetStringAsync($"http://{host}:11435/stats");
                var remote = JsonSerializer.Deserialize<StatsSnapshot>(json);
                if (remote != null)
                {
                    await SyncUnsentLocalTelemetryAsync(host);
                    remote.Source = $"serverpc-lan ({host})";
                    return remote;
                }
            }
            catch { }
        }

        // Fallback: ServerPC monitor isn't running yet — poll Ollama /api/ps directly + show local telemetry
        bool ollamaUp = false;
        string activeHost = "192.168.137.1";
        var models = new List<OllamaModelInfo>();
        foreach (var host in _remoteHosts)
        {
            try
            {
                var psJson = await _http.GetStringAsync($"http://{host}:11434/api/ps");
                ollamaUp = true;
                activeHost = host;
                models = LanStatsServer.ParseOllamaPs(psJson);
                break;
            }
            catch { }
        }
        _localStore.SampleTick(new GpuInfo());
        return _localStore.BuildSnapshot($"local-fallback ({activeHost})", activeHost, ollamaUp, new GpuInfo(), models);
    }

    private async Task SyncUnsentLocalTelemetryAsync(string host)
    {
        try
        {
            if (!File.Exists(_localTelemetryPath)) return;
            long len = new FileInfo(_localTelemetryPath).Length;
            if (len == _lastSyncedFileLen) return;
            string[] lines;
            using (var fs = new FileStream(_localTelemetryPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            using (var sr = new StreamReader(fs, Encoding.UTF8))
            {
                var content = await sr.ReadToEndAsync();
                lines = content.Split(new[] { "\r\n", "\n" }, StringSplitOptions.RemoveEmptyEntries);
            }
            if (lines.Length < _syncedLineCount) _syncedLineCount = 0;
            for (int i = _syncedLineCount; i < lines.Length; i++)
            {
                var line = lines[i].Trim();
                if (string.IsNullOrEmpty(line)) continue;
                using var body = new StringContent(line, Encoding.UTF8, "application/json");
                using var resp = await _http.PostAsync($"http://{host}:11435/ingest/finish", body);
                if (!resp.IsSuccessStatusCode) return;
                _syncedLineCount = i + 1;
            }
            _lastSyncedFileLen = len;
        }
        catch { }
    }

    private static bool CheckPort(string host, int port, int timeoutMs)
    {
        try
        {
            using var client = new TcpClient();
            var ar = client.BeginConnect(host, port, null, null);
            if (!ar.AsyncWaitHandle.WaitOne(timeoutMs, false)) return false;
            client.EndConnect(ar);
            return true;
        }
        catch { return false; }
    }

    public void Dispose()
    {
        _cts.Cancel();
        _hostServer?.Dispose();
        _http.Dispose();
        _cts.Dispose();
    }
}
