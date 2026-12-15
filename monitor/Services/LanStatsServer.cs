using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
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

    private const string TrainingStatusPath = @"A:\qwen4-lora\state\training-status.json";
    private const string TrainingScriptPath = @"A:\qwen4-lora\run-training.ps1";
    private const string TrainingWorkDir = @"A:\qwen4-lora";
    private readonly object _trainLock = new();
    private int _launchedTrainPid;
    private static readonly JsonSerializerOptions _jsonOpts = new() { PropertyNameCaseInsensitive = true };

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
        var snap = _store.BuildSnapshot("serverpc-host", Environment.MachineName, _ollamaOnline, _latestGpu, _latestModels);
        snap.TrainingStatus = ReadTrainingStatus();
        return snap;
    }

    private TrainingStatus ReadTrainingStatus()
    {
        TrainingStatus status = new();
        try
        {
            if (File.Exists(TrainingStatusPath))
            {
                using var fs = new FileStream(TrainingStatusPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                using var sr = new StreamReader(fs, Encoding.UTF8);
                var raw = sr.ReadToEnd();
                if (!string.IsNullOrWhiteSpace(raw))
                {
                    var parsed = JsonSerializer.Deserialize<TrainingStatus>(raw, _jsonOpts);
                    if (parsed != null) status = parsed;
                }
            }
        }
        catch { }

        bool isActiveState = string.Equals(status.State, "running", StringComparison.OrdinalIgnoreCase)
            || string.Equals(status.State, "evaluating", StringComparison.OrdinalIgnoreCase);

        if (isActiveState)
        {
            int pid = status.Pid ?? 0;
            if (pid > 0 && !IsProcessAlive(pid))
            {
                if (_launchedTrainPid > 0 && IsProcessAlive(_launchedTrainPid))
                {
                    status.Pid = _launchedTrainPid;
                }
                else
                {
                    status.State = "stopped";
                    status.Pid = 0;
                }
            }
        }

        return status;
    }

    private static void WriteTrainingStatusFile(TrainingStatus status)
    {
        try
        {
            var dir = Path.GetDirectoryName(TrainingStatusPath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            var json = JsonSerializer.Serialize(status, new JsonSerializerOptions { WriteIndented = true });
            var tmp = TrainingStatusPath + ".monitor.tmp";
            File.WriteAllText(tmp, json, new UTF8Encoding(false));
            File.Move(tmp, TrainingStatusPath, overwrite: true);
        }
        catch { }
    }

    private static bool IsProcessAlive(int pid)
    {
        if (pid <= 0) return false;
        try
        {
            using var p = Process.GetProcessById(pid);
            return !p.HasExited;
        }
        catch
        {
            return false;
        }
    }

    private (string HttpStatus, string JsonBody) HandleTrainStart()
    {
        lock (_trainLock)
        {
            var current = ReadTrainingStatus();
            int existingPid = current.Pid ?? 0;
            bool isRunning = (string.Equals(current.State, "running", StringComparison.OrdinalIgnoreCase)
                              || string.Equals(current.State, "evaluating", StringComparison.OrdinalIgnoreCase))
                             && existingPid > 0 && IsProcessAlive(existingPid);

            if (!isRunning && _launchedTrainPid > 0 && IsProcessAlive(_launchedTrainPid))
            {
                isRunning = true;
                existingPid = _launchedTrainPid;
            }

            if (isRunning)
            {
                return ("409 Conflict", JsonSerializer.Serialize(new { ok = false, error = "Training already running", pid = existingPid }));
            }

            if (!File.Exists(TrainingScriptPath))
            {
                return ("404 Not Found", JsonSerializer.Serialize(new { ok = false, error = $"Training script not found: {TrainingScriptPath}" }));
            }

            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "powershell.exe",
                    Arguments = $"-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{TrainingScriptPath}\" -Force",
                    WorkingDirectory = Directory.Exists(TrainingWorkDir) ? TrainingWorkDir : Environment.CurrentDirectory,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                var proc = Process.Start(psi);
                if (proc == null)
                {
                    return ("500 Internal Server Error", "{\"ok\":false,\"error\":\"Failed to start training process\"}");
                }

                _launchedTrainPid = proc.Id;
                var next = new TrainingStatus
                {
                    State = "running",
                    Stage = "starting",
                    StartedUtc = DateTimeOffset.UtcNow.ToString("o"),
                    LastResult = current.LastResult,
                    LastScore = current.LastScore,
                    ActiveVersion = string.IsNullOrWhiteSpace(current.ActiveVersion) ? "base" : current.ActiveVersion,
                    Pid = proc.Id
                };
                WriteTrainingStatusFile(next);
                return ("200 OK", JsonSerializer.Serialize(new { ok = true, pid = proc.Id, state = "running" }));
            }
            catch (Exception ex)
            {
                return ("500 Internal Server Error", JsonSerializer.Serialize(new { ok = false, error = ex.Message }));
            }
        }
    }

    private (string HttpStatus, string JsonBody) HandleTrainStop()
    {
        lock (_trainLock)
        {
            var current = ReadTrainingStatus();
            int pid = current.Pid ?? 0;
            if (pid <= 0 || !IsProcessAlive(pid))
            {
                pid = (_launchedTrainPid > 0 && IsProcessAlive(_launchedTrainPid)) ? _launchedTrainPid : 0;
            }

            if (pid <= 0)
            {
                _launchedTrainPid = 0;
                return ("409 Conflict", "{\"ok\":false,\"error\":\"No active training process\"}");
            }

            try
            {
                using var proc = Process.GetProcessById(pid);
                proc.Kill(entireProcessTree: true);
            }
            catch (ArgumentException)
            {
                _launchedTrainPid = 0;
                return ("409 Conflict", "{\"ok\":false,\"error\":\"Training process already exited\"}");
            }
            catch (Exception ex)
            {
                return ("500 Internal Server Error", JsonSerializer.Serialize(new { ok = false, error = ex.Message }));
            }

            _launchedTrainPid = 0;
            var updated = new TrainingStatus
            {
                State = "stopped",
                Stage = "stopped",
                StartedUtc = current.StartedUtc,
                LastResult = "Stopped by user",
                LastScore = current.LastScore,
                ActiveVersion = string.IsNullOrWhiteSpace(current.ActiveVersion) ? "base" : current.ActiveVersion,
                Pid = 0
            };
            WriteTrainingStatusFile(updated);
            return ("200 OK", JsonSerializer.Serialize(new { ok = true, stoppedPid = pid, state = "stopped" }));
        }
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
                UtilizationPct = double.TryParse(parts[1].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var u) ? (int)Math.Round(u) : 0,
                VramUsedMb = double.TryParse(parts[2].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var vu) ? (int)Math.Round(vu) : 0,
                VramTotalMb = double.TryParse(parts[3].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var vt) ? (int)Math.Round(vt) : 0,
                TempC = double.TryParse(parts[4].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var t) ? Math.Round(t, 1) : 0.0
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
                else if (method == "POST" && path == "/ingest/sample")
                {
                    try
                    {
                        var inboxPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "local-aide", "state", "training-inbox.jsonl");
                        Directory.CreateDirectory(Path.GetDirectoryName(inboxPath)!);
                        if (!string.IsNullOrWhiteSpace(bodyPart))
                            File.AppendAllText(inboxPath, bodyPart.Trim() + Environment.NewLine, new UTF8Encoding(false));
                    }
                    catch { }
                    await WriteResponseAsync(stream, "200 OK", "{\"ok\":true}");
                }
                else if (method == "POST" && path == "/ingest/tick")
                {
                    var ev = JsonSerializer.Deserialize<TelemetryEvent>(bodyPart);
                    if (ev != null) _store.RecordTick(ev);
                    await WriteResponseAsync(stream, "200 OK", "{\"ok\":true}");
                }
                else if (method == "POST" && path == "/ingest/finish")
                {
                    var ev = JsonSerializer.Deserialize<TelemetryEvent>(bodyPart);
                    if (ev != null) _store.RecordFinish(ev, persistToDisk: true);
                    await WriteResponseAsync(stream, "200 OK", "{\"ok\":true}");
                }
                else if (method == "POST" && path == "/train/start")
                {
                    var (status, json) = HandleTrainStart();
                    await WriteResponseAsync(stream, status, json);
                }
                else if (method == "POST" && path == "/train/stop")
                {
                    var (status, json) = HandleTrainStop();
                    await WriteResponseAsync(stream, status, json);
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
