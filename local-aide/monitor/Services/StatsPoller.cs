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
    private readonly LossHistoryStore _lossHistory = new(isServerHost: false);
    private readonly HttpClient _http;
    private readonly HttpClient _syncHttp;
    private readonly CancellationTokenSource _cts = new();
    private LanStatsServer? _hostServer;
    private DateTime _lastLossSyncUtc = DateTime.MinValue;
    private static readonly string[] DefaultRemoteHosts = { "192.168.137.1", "192.168.1.29" };
    private volatile string[] _remoteHosts = DefaultRemoteHosts;
    private static readonly string PrefsPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
        "local-aide", "state", "monitor-prefs.json");
    private static readonly string ClientActiveModelPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
        "local-aide", "state", "active-model.json");
    private static readonly string ClientCacheDir = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
        "local-aide", "state", "cache");
    private static readonly object PrefsLock = new();
    private static bool? _cachedPersistedContinuous;
    private static string _lastSyncedModelDigest = "";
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
    public LossHistoryStore LossHistory => _hostServer?.LossHistory ?? _lossHistory;
    public StatsSnapshot Latest { get; private set; } = new();

    public async Task<SavedLossHistory> SyncLossHistoryAsync()
    {
        if (_hostServer != null)
            return _hostServer.LossHistory.GetSnapshot();

        RefreshRemoteConfigIfNeeded();
        var hosts = _remoteHosts;
        foreach (var host in hosts)
        {
            try
            {
                var json = await _syncHttp.GetStringAsync($"http://{host}:11435/train/loss-history");
                var remote = JsonSerializer.Deserialize<SavedLossHistory>(json);
                if (remote != null)
                {
                    _lossHistory.MergeFromRemote(remote);
                    _lastLossSyncUtc = DateTime.UtcNow;
                    return _lossHistory.GetSnapshot();
                }
            }
            catch { }
        }

        if (!string.IsNullOrWhiteSpace(_remoteGatewayUrl))
        {
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Get, $"{_remoteGatewayUrl}/train/loss-history");
                if (!string.IsNullOrWhiteSpace(_remoteGatewayToken))
                    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _remoteGatewayToken);
                using var resp = await _syncHttp.SendAsync(req);
                if (resp.IsSuccessStatusCode)
                {
                    var json = await resp.Content.ReadAsStringAsync();
                    var remote = JsonSerializer.Deserialize<SavedLossHistory>(json);
                    if (remote != null)
                    {
                        _lossHistory.MergeFromRemote(remote);
                        _lastLossSyncUtc = DateTime.UtcNow;
                    }
                }
            }
            catch { }
        }
        return _lossHistory.GetSnapshot();
    }

    public bool TryLocalHostTrainAction(bool start, bool forceStop, out string error)
    {
        error = "";
        if (_hostServer == null) return false;
        var (status, body) = start
            ? _hostServer.HandleTrainStart()
            : _hostServer.HandleTrainStop(forceStop);
        if (status.StartsWith("200", StringComparison.Ordinal) || status.StartsWith("409", StringComparison.Ordinal))
            return true;
        error = $"{status}: {body}";
        return false;
    }

    public async Task<ServerModeOperationResult> ExecuteServerModeActionAsync(
        ServerModeActionKind action,
        CancellationToken ct = default)
    {
        // Strict host isolation: execute locally ONLY when running in ServerPC Host Mode.
        // Client machines (e.g., thispc) NEVER invoke local Server Mode against themselves;
        // they forward strictly to ServerPC over authenticated LAN HTTP (:11435).
        if (_hostServer != null)
        {
            var res = await _hostServer.HandleServerModeActionAsync(action, ct);
            _ = PollOnceAsync();
            return res;
        }

        RefreshRemoteConfigIfNeeded();
        var payload = JsonSerializer.Serialize(new ServerModeActionRequest { Action = action.ToString() });
        string lastError = "ServerPC unreachable over LAN (:11435).";

        foreach (var host in _remoteHosts)
        {
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Post, $"http://{host}:11435/server-mode/action");
                req.Content = new StringContent(payload, Encoding.UTF8, "application/json");
                if (!string.IsNullOrWhiteSpace(_remoteGatewayToken))
                    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _remoteGatewayToken);
                using var client = CreateFreshHttpClient(TimeSpan.FromSeconds(95));
                using var resp = await client.SendAsync(req, ct);
                var body = await resp.Content.ReadAsStringAsync(ct);
                var parsed = ServerModeController.ParseOperationResultJson(body);
                if (parsed != null)
                {
                    _ = PollOnceAsync();
                    return parsed;
                }
                lastError = $"HTTP {(int)resp.StatusCode} from {host}: {body}";
                if (resp.StatusCode == System.Net.HttpStatusCode.Unauthorized || resp.StatusCode == System.Net.HttpStatusCode.Forbidden)
                    break;
            }
            catch (Exception ex)
            {
                lastError = $"{host}: {ex.Message}";
            }
        }

        return new ServerModeOperationResult
        {
            Ok = false,
            Action = action.ToString(),
            ExitCode = 1,
            Summary = lastError
        };
    }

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

    internal static string[] ParseConfiguredHosts(JsonElement root)
    {
        if (root.ValueKind == JsonValueKind.Object &&
            root.TryGetProperty("hosts", out var hostsProp) &&
            hostsProp.ValueKind == JsonValueKind.Array)
        {
            var list = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var item in hostsProp.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.String) continue;
                var h = (item.GetString() ?? "").Trim();
                if (!string.IsNullOrWhiteSpace(h) && seen.Add(h))
                    list.Add(h);
            }
            if (list.Count > 0)
                return list.ToArray();
        }
        return DefaultRemoteHosts;
    }

    private void RefreshRemoteConfigIfNeeded()
    {
        if ((DateTime.UtcNow - _lastConfigLoadUtc).TotalSeconds < 30) return;
        _lastConfigLoadUtc = DateTime.UtcNow;
        try
        {
            string? url = Environment.GetEnvironmentVariable("LOCAL_AIDE_URL");
            string? tok = Environment.GetEnvironmentVariable("LOCAL_AIDE_TOKEN");
            string[] hosts = DefaultRemoteHosts;
            if (File.Exists(_configPath))
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(_configPath, Encoding.UTF8));
                hosts = ParseConfiguredHosts(doc.RootElement);
                if (string.IsNullOrWhiteSpace(url) && doc.RootElement.TryGetProperty("remoteUrl", out var u) && u.ValueKind == JsonValueKind.String)
                    url = u.GetString();
                if (string.IsNullOrWhiteSpace(tok) && doc.RootElement.TryGetProperty("remoteToken", out var t) && t.ValueKind == JsonValueKind.String)
                    tok = t.GetString();
            }
            _remoteHosts = hosts;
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

    public static bool LoadPersistedContinuousMode()
    {
        lock (PrefsLock)
        {
            if (_cachedPersistedContinuous.HasValue) return _cachedPersistedContinuous.Value;
            try
            {
                if (File.Exists(PrefsPath))
                {
                    using var doc = JsonDocument.Parse(File.ReadAllText(PrefsPath, Encoding.UTF8));
                    if (doc.RootElement.TryGetProperty("continuousEnabled", out var ce)
                        && (ce.ValueKind == JsonValueKind.True || ce.ValueKind == JsonValueKind.False))
                    {
                        _cachedPersistedContinuous = ce.GetBoolean();
                        return _cachedPersistedContinuous.Value;
                    }
                }
            }
            catch { }
            _cachedPersistedContinuous = false;
            return false;
        }
    }

    public static void SavePersistedContinuousMode(bool enabled)
    {
        lock (PrefsLock)
        {
            if (_cachedPersistedContinuous.HasValue && _cachedPersistedContinuous.Value == enabled) return;
            _cachedPersistedContinuous = enabled;
            try
            {
                var dir = Path.GetDirectoryName(PrefsPath);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                var json = JsonSerializer.Serialize(new
                {
                    continuousEnabled = enabled,
                    updatedUtc = DateTimeOffset.UtcNow.ToString("o")
                });
                var tmp = PrefsPath + ".tmp";
                File.WriteAllText(tmp, json, new UTF8Encoding(false));
                File.Move(tmp, PrefsPath, overwrite: true);
            }
            catch { }
        }
    }

    private static void SyncActiveModelCacheIfChanged(TrainingStatus? ts)
    {
        if (ts == null) return;
        var digest = (ts.ActiveModelDigest ?? "").Trim();
        if (string.IsNullOrEmpty(digest)) return;
        if (string.Equals(_lastSyncedModelDigest, digest, StringComparison.Ordinal)) return;

        try
        {
            string existing = "";
            if (File.Exists(ClientActiveModelPath))
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(ClientActiveModelPath, Encoding.UTF8));
                if (doc.RootElement.TryGetProperty("digest", out var d) && d.ValueKind == JsonValueKind.String)
                    existing = (d.GetString() ?? "").Trim();
            }
            _lastSyncedModelDigest = digest;
            if (string.Equals(existing, digest, StringComparison.Ordinal)) return;

            var dir = Path.GetDirectoryName(ClientActiveModelPath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            var payload = JsonSerializer.Serialize(new
            {
                model = "qwen4-35b-a3b:iq4xs",
                version = string.IsNullOrWhiteSpace(ts.ActiveVersion) ? "base" : ts.ActiveVersion,
                digest,
                syncedUtc = DateTimeOffset.UtcNow.ToString("o")
            }, new JsonSerializerOptions { WriteIndented = true });
            var tmp = ClientActiveModelPath + ".tmp";
            File.WriteAllText(tmp, payload, new UTF8Encoding(false));
            File.Move(tmp, ClientActiveModelPath, overwrite: true);

            if (Directory.Exists(ClientCacheDir))
            {
                foreach (var file in Directory.GetFiles(ClientCacheDir))
                {
                    try { File.Delete(file); } catch { }
                }
            }
        }
        catch { }
    }

    private void TryPromoteToHostMode()
    {
        if (_hostServer != null) return;
        bool isServerPc = CheckPort("127.0.0.1", 11434, 250)
                          || File.Exists(@"A:\qwen4-lora\run-training.ps1")
                          || Directory.Exists(@"A:\qwen4-lora\state");
        if (isServerPc)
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
                if ((snap.Source ?? "").StartsWith("serverpc", StringComparison.OrdinalIgnoreCase))
                {
                    SyncActiveModelCacheIfChanged(snap.TrainingStatus);
                    _lossHistory.IngestTrainingStatus(snap.TrainingStatus);
                    if ((DateTime.UtcNow - _lastLossSyncUtc).TotalSeconds >= 15)
                    {
                        _lastLossSyncUtc = DateTime.UtcNow;
                        _ = Task.Run(() => SyncLossHistoryAsync());
                    }
                }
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
        RefreshRemoteConfigIfNeeded();
        var hosts = _remoteHosts;
        foreach (var host in hosts)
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
        string activeHost = hosts.Length > 0 ? hosts[0] : "192.168.137.1";
        var models = new List<OllamaModelInfo>();
        foreach (var host in hosts)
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
