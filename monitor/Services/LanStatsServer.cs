using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using LocalAideMonitor.Models;

namespace LocalAideMonitor.Services;

public sealed class LanStatsServer : IDisposable
{
    private readonly TelemetryStore _store;
    private readonly int _port;
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(2) };
    private readonly CancellationTokenSource _cts = new();
    private TcpListener? _listener;

    private GpuInfo _latestGpu = new();
    private List<OllamaModelInfo> _latestModels = new();
    private bool _ollamaOnline;

    public LanStatsServer(TelemetryStore store, int port = 11435)
    {
        _store = store;
        _port = port;
    }

    public bool IsRunning => _listener != null;

    public void Start()
    {
        try
        {
            _listener = new TcpListener(IPAddress.Any, _port);
            _listener.Start();
            _ = Task.Run(() => AcceptLoopAsync(_cts.Token));
        }
        catch
        {
            _listener = null;
        }
        _ = Task.Run(() => HardwarePollLoopAsync(_cts.Token));
    }

    public StatsSnapshot GetSnapshot()
    {
        return _store.BuildSnapshot("serverpc-host", Environment.MachineName, _ollamaOnline, _latestGpu, _latestModels);
    }

    private async Task HardwarePollLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            await RefreshHardwareOnceAsync();
            _store.SampleTick(_latestGpu);
            try { await Task.Delay(1000, ct); } catch { break; }
        }
    }

    public async Task RefreshHardwareOnceAsync()
    {
        try
        {
            var resp = await _http.GetStringAsync("http://127.0.0.1:11434/api/ps");
            _ollamaOnline = true;
            _latestModels = ParseOllamaPs(resp);
        }
        catch
        {
            _ollamaOnline = false;
            _latestModels = new();
        }
        _latestGpu = QueryNvidiaSmi();
    }

    public static List<OllamaModelInfo> ParseOllamaPs(string json)
    {
        var list = new List<OllamaModelInfo>();
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.TryGetProperty("models", out var models) && models.ValueKind == JsonValueKind.Array)
            {
                foreach (var m in models.EnumerateArray())
                {
                    var name = m.TryGetProperty("name", out var n) ? n.GetString() ?? "" : "";
                    long vramBytes = m.TryGetProperty("size_vram", out var sv) && sv.TryGetInt64(out var svVal) ? svVal : 0;
                    int ctx = m.TryGetProperty("context_length", out var cl) && cl.TryGetInt32(out var clVal) ? clVal : 0;
                    list.Add(new OllamaModelInfo { Name = name, SizeVramMb = vramBytes / (1024 * 1024), ContextLength = ctx });
                }
            }
        }
        catch { }
        return list;
    }

    private static GpuInfo QueryNvidiaSmi()
    {
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = "nvidia-smi",
                Arguments = "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits",
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            using var proc = Process.Start(psi);
            if (proc == null) return new GpuInfo();
            var line = proc.StandardOutput.ReadLine();
            proc.WaitForExit(1500);
            if (string.IsNullOrWhiteSpace(line)) return new GpuInfo();
            var parts = line.Split(',');
            if (parts.Length < 5) return new GpuInfo();
            return new GpuInfo
            {
                Available = true,
                Name = parts[0].Trim(),
                UtilizationPct = int.TryParse(parts[1].Trim(), out var u) ? u : 0,
                VramUsedMb = int.TryParse(parts[2].Trim(), out var vu) ? vu : 0,
                VramTotalMb = int.TryParse(parts[3].Trim(), out var vt) ? vt : 0,
                TempC = int.TryParse(parts[4].Trim(), out var t) ? t : 0
            };
        }
        catch
        {
            return new GpuInfo();
        }
    }

    private async Task AcceptLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested && _listener != null)
        {
            try
            {
                var client = await _listener.AcceptTcpClientAsync(ct);
                _ = Task.Run(() => HandleClientAsync(client), ct);
            }
            catch { break; }
        }
    }

    private async Task HandleClientAsync(TcpClient client)
    {
        using (client)
        {
            client.ReceiveTimeout = 2000;
            client.SendTimeout = 2000;
            try
            {
                using var stream = client.GetStream();
                var reqText = await ReadHttpRequestAsync(stream);
                if (string.IsNullOrEmpty(reqText)) return;

                var headerEnd = reqText.IndexOf("\r\n\r\n", StringComparison.Ordinal);
                var headerPart = headerEnd >= 0 ? reqText[..headerEnd] : reqText;
                var bodyPart = headerEnd >= 0 ? reqText[(headerEnd + 4)..] : "";
                var firstLine = headerPart.Split("\r\n")[0];
                var parts = firstLine.Split(' ');
                if (parts.Length < 2) return;
                var method = parts[0];
                var path = parts[1];

                if (method == "GET" && (path == "/stats" || path == "/"))
                {
                    var json = JsonSerializer.Serialize(GetSnapshot());
                    await WriteResponseAsync(stream, "200 OK", json);
                }
                else if (method == "POST" && path == "/ingest/start")
                {
                    var ev = JsonSerializer.Deserialize<TelemetryEvent>(bodyPart);
                    if (ev != null) _store.RecordStart(ev);
                    await WriteResponseAsync(stream, "200 OK", "{\"ok\":true}");
                }
                else if (method == "POST" && path == "/ingest/tick")
                {
                    var ev = JsonSerializer.Deserialize<TelemetryEvent>(bodyPart);
                    if (ev != null) _store.RecordTick(ev.JobId, ev.TokensPerSec, ev.Summary);
                    await WriteResponseAsync(stream, "200 OK", "{\"ok\":true}");
                }
                else if (method == "POST" && path == "/ingest/finish")
                {
                    var ev = JsonSerializer.Deserialize<TelemetryEvent>(bodyPart);
                    if (ev != null) _store.RecordFinish(ev, persistToDisk: true);
                    await WriteResponseAsync(stream, "200 OK", "{\"ok\":true}");
                }
                else
                {
                    await WriteResponseAsync(stream, "404 Not Found", "{\"error\":\"not found\"}");
                }
            }
            catch { }
        }
    }

    private static async Task<string> ReadHttpRequestAsync(NetworkStream stream)
    {
        var ms = new MemoryStream();
        var buf = new byte[4096];
        int contentLength = 0;
        int headerEnd = -1;
        while (true)
        {
            int n = await stream.ReadAsync(buf, 0, buf.Length);
            if (n <= 0) break;
            ms.Write(buf, 0, n);
            var text = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
            if (headerEnd < 0)
            {
                headerEnd = text.IndexOf("\r\n\r\n", StringComparison.Ordinal);
                if (headerEnd >= 0)
                {
                    foreach (var line in text[..headerEnd].Split("\r\n"))
                    {
                        if (line.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase))
                            int.TryParse(line["Content-Length:".Length..].Trim(), out contentLength);
                    }
                }
            }
            if (headerEnd >= 0)
            {
                int bodyBytes = (int)ms.Length - Encoding.UTF8.GetByteCount(text[..(headerEnd + 4)]);
                if (bodyBytes >= contentLength) return text;
            }
            if (ms.Length > 256 * 1024) break;
        }
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    private static async Task WriteResponseAsync(NetworkStream stream, string status, string json)
    {
        var bodyBytes = Encoding.UTF8.GetBytes(json);
        var header = $"HTTP/1.1 {status}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {bodyBytes.Length}\r\nConnection: close\r\n\r\n";
        var headerBytes = Encoding.ASCII.GetBytes(header);
        await stream.WriteAsync(headerBytes, 0, headerBytes.Length);
        await stream.WriteAsync(bodyBytes, 0, bodyBytes.Length);
    }

    public void Dispose()
    {
        _cts.Cancel();
        try { _listener?.Stop(); } catch { }
        _http.Dispose();
        _cts.Dispose();
    }
}
