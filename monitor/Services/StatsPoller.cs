using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.NetworkInformation;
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
    private readonly HttpClient _http;
    private readonly HttpClient _syncHttp;
    private readonly CancellationTokenSource _cts = new();
    private LanStatsServer? _hostServer;
    private readonly string[] _remoteHosts = { "192.168.137.1", "192.168.1.29" };
    private readonly string _localTelemetryPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
        "local-aide", "state", "telemetry.jsonl");
    private readonly string _configPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
        "local-aide", "config.json");
    private long _lastSyncedFileLen = -1;
    private int _syncedLineCount = 0;
    private int _syncInFlight = 0;
    private int _pollInFlight = 0;
    private int _consecutiveRemoteFailures = 0;
    private StatsSnapshot? _lastRemoteSnap;
    private DateTime _lastRemoteSnapUtc = DateTime.MinValue;
    private string? _remoteGatewayUrl;
    private string? _remoteGatewayToken;
    private DateTime _lastConfigLoadUtc = DateTime.MinValue;

    public event Action<StatsSnapshot>? SnapshotUpdated;
    public bool IsServerHostMode => _hostServer != null;
    public StatsSnapshot Latest { get; private set; } = new();

    public StatsPoller(TelemetryStore localStore)
    {
        _localStore = localStore;
        _http = CreateFreshHttpClient(TimeSpan.FromMilliseconds(2500));
        _syncHttp = CreateFreshHttpClient(TimeSpan.FromSeconds(4));
        RefreshRemoteConfigIfNeeded();
    }

    private static HttpClient CreateFreshHttpClient(TimeSpan timeout)
    {
        var handler = new SocketsHttpHandler
        {
            PooledConnectionLifetime = TimeSpan.FromSeconds(20),
            PooledConnectionIdleTimeout = TimeSpan.FromSeconds(10),
            ConnectTimeout = TimeSpan.FromMilliseconds(1200)
        };
        return new HttpClient(handler, disposeHandler: true) { Timeout = timeout };
    }

    private void RefreshRemoteConfigIfNeeded()
    {
        if ((DateTime.UtcNow - _lastConfigLoadUtc).TotalSeconds < 30) return;
        _lastConfigLoadUtc = DateTime.UtcNow;
        try
        {
            string? url = Environment.GetEnvironmentVariable("LOCAL_AIDE_URL");
            string? tok = Environment.GetEnvironmentVariable("LOCAL_AIDE_TOKEN");
            if ((string.IsNullOrWhiteSpace(url) || string.IsNullOrWhiteSpace(tok)) && File.Exists(_configPath))
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(_configPath, Encoding.UTF8));
                if (string.IsNullOrWhiteSpace(url) && doc.RootElement.TryGetProperty("remoteUrl", out var u) && u.ValueKind == JsonValueKind.String)
                    url = u.GetString();
                if (string.IsNullOrWhiteSpace(tok) && doc.RootElement.TryGetProperty("remoteToken", out var t) && t.ValueKind == JsonValueKind.String)
                    tok = t.GetString();
            }
            _remoteGatewayUrl = string.IsNullOrWhiteSpace(url) ? null : url.Trim().TrimEnd('/');
            _remoteGatewayToken = string.IsNullOrWhiteSpace(tok) ? null : tok.Trim();
        }
        catch { }
    }

    public void Start()
    {
        TryPromoteToHostMode();
        NetworkChange.NetworkAvailabilityChanged += OnNetworkChanged;
        NetworkChange.NetworkAddressChanged += OnNetworkChanged;
        _ = Task.Run(() => PollLoopAsync(_cts.Token));
    }

    private void OnNetworkChanged(object? sender, EventArgs e)
    {
        if (_cts.IsCancellationRequested) return;
        _ = Task.Run(async () =>
        {
            try
            {
                await Task.Delay(500, _cts.Token);
                await PollOnceAsync();
            }
            catch { }
        });
    }

    private void TryPromoteToHostMode()
    {
        if (_hostServer != null) return;
        if (CheckPort("127.0.0.1", 11434, 250))
        {
            try
            {
                var srv = new LanStatsServer(_localStore, 11435);
                srv.Start();
                _hostServer = srv;
            }
            catch { }
        }
    }

    public async Task<StatsSnapshot> PollOnceAsync()
    {
        if (Interlocked.CompareExchange(ref _pollInFlight, 1, 0) != 0)
            return Latest;
        try
        {
            // Support ServerPC booting before Ollama finishes binding port 11434
            if (_hostServer == null)
                TryPromoteToHostMode();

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
        finally
        {
            Interlocked.Exchange(ref _pollInFlight, 0);
        }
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
                    _consecutiveRemoteFailures = 0;
                    remote.Source = $"serverpc-lan ({host})";
                    _lastRemoteSnap = remote;
                    _lastRemoteSnapUtc = DateTime.UtcNow;
                    TriggerBackgroundTelemetrySync(host);
                    return remote;
                }
            }
            catch { }
        }

        // Optional HTTPS cloud gateway fallback (when off-LAN)
        RefreshRemoteConfigIfNeeded();
        if (!string.IsNullOrWhiteSpace(_remoteGatewayUrl))
        {
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Get, $"{_remoteGatewayUrl}/stats");
                if (!string.IsNullOrWhiteSpace(_remoteGatewayToken))
                    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _remoteGatewayToken);
                using var resp = await _http.SendAsync(req);
                if (resp.IsSuccessStatusCode)
                {
                    var json = await resp.Content.ReadAsStringAsync();
                    var remote = JsonSerializer.Deserialize<StatsSnapshot>(json);
                    if (remote != null)
                    {
                        _consecutiveRemoteFailures = 0;
                        remote.Source = "serverpc-cloud";
                        _lastRemoteSnap = remote;
                        _lastRemoteSnapUtc = DateTime.UtcNow;
                        return remote;
                    }
                }
            }
            catch { }
        }

        _consecutiveRemoteFailures++;
        if (_lastRemoteSnap != null && _consecutiveRemoteFailures < 3 && (DateTime.UtcNow - _lastRemoteSnapUtc).TotalSeconds < 6)
        {
            return _lastRemoteSnap;
        }

        // Fallback: ServerPC monitor isn't reachable — poll Ollama /api/ps directly + show local telemetry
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

    private void TriggerBackgroundTelemetrySync(string host)
    {
        if (Interlocked.CompareExchange(ref _syncInFlight, 1, 0) != 0) return;
        _ = Task.Run(async () =>
        {
            try { await SyncUnsentLocalTelemetryAsync(host); }
            catch { }
            finally { Interlocked.Exchange(ref _syncInFlight, 0); }
        });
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
            if (_lastSyncedFileLen < 0 && _syncedLineCount == 0 && lines.Length > 25)
            {
                // Cold boot: only sync the recent tail so reboot never floods ServerPC with hundreds of old lines
                _syncedLineCount = lines.Length - 25;
            }
            if (lines.Length < _syncedLineCount) _syncedLineCount = 0;
            for (int i = _syncedLineCount; i < lines.Length; i++)
            {
                if (_cts.IsCancellationRequested) return;
                var line = lines[i].Trim();
                if (string.IsNullOrEmpty(line)) continue;
                using var body = new StringContent(line, Encoding.UTF8, "application/json");
                using var resp = await _syncHttp.PostAsync($"http://{host}:11435/ingest/finish", body);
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
        NetworkChange.NetworkAvailabilityChanged -= OnNetworkChanged;
        NetworkChange.NetworkAddressChanged -= OnNetworkChanged;
        _cts.Cancel();
        _hostServer?.Dispose();
        _http.Dispose();
        _syncHttp.Dispose();
        _cts.Dispose();
    }
}
