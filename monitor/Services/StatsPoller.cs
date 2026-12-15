using System;
using System.Collections.Generic;
using System.Net.Http;
using System.Net.Sockets;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using LocalAideMonitor.Models;

namespace LocalAideMonitor.Services;

public sealed class StatsPoller : IDisposable
{
    private readonly TelemetryStore _localStore;
    private readonly AppConfig _cfg = AppConfig.Load();
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromMilliseconds(1400) };
    private readonly CancellationTokenSource _cts = new();
    private LanStatsServer? _hostServer;

    public event Action<StatsSnapshot>? SnapshotUpdated;
    public bool IsServerHostMode => _hostServer != null;
    public StatsSnapshot Latest { get; private set; } = new();

    public StatsPoller(TelemetryStore localStore)
    {
        _localStore = localStore;
    }

    public void Start()
    {
        if (CheckPort("127.0.0.1", _cfg.OllamaPort, 250))
        {
            _hostServer = new LanStatsServer(_localStore, _cfg.TelemetryPort);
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
        var remoteHosts = _cfg.OllamaHosts.FindAll(h => h != "127.0.0.1" && h != "localhost");
        foreach (var host in remoteHosts)
        {
            try
            {
                var json = await _http.GetStringAsync($"http://{host}:{_cfg.TelemetryPort}/stats");
                var remote = JsonSerializer.Deserialize<StatsSnapshot>(json);
                if (remote != null)
                {
                    remote.Source = $"host-lan ({host})";
                    return remote;
                }
            }
            catch { }
        }

        bool ollamaUp = false;
        string activeHost = _cfg.OllamaHosts.Count > 0 ? _cfg.OllamaHosts[0] : "127.0.0.1";
        var models = new List<OllamaModelInfo>();
        foreach (var host in _cfg.OllamaHosts)
        {
            try
            {
                var psJson = await _http.GetStringAsync($"http://{host}:{_cfg.OllamaPort}/api/ps");
                ollamaUp = true;
                activeHost = host;
                models = LanStatsServer.ParseOllamaPs(psJson);
                break;
            }
            catch { }
        }
        _localStore.SampleTick(new GpuInfo());
        return _localStore.BuildSnapshot($"local ({activeHost})", activeHost, ollamaUp, new GpuInfo(), models);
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
