# Main PC on the LAN

Machine: `DESKTOP-UG77E1I`. Profile: `C:\Users\Jaydon`. This PC is on the LAN. Token-saving work reaches ServerPC Ollama only through `C:\Users\Jaydon\local-aide\local-aide.ps1`. That script calls `http://192.168.137.1:11434`.

## Token-saving skills

These skills must use the command below. They must not open `http://192.168.137.1:11434` themselves, must not run `node C:\Users\Jaydon\ollama-pool\plugin\aide.mjs` (that call is ServerPC’s), and must not start `C:\Users\Jaydon\local-aide\busy-work.ps1`.

- `C:\Users\Jaydon\.cursor\skills\local-aide\SKILL.md`
- `C:\Users\Jaydon\.cursor\skills\cascade-router\SKILL.md`
- `C:\Users\Jaydon\.cursor\skills\local-grok-build\SKILL.md`
- `C:\Users\Jaydon\.cursor\skills\multi-task-fanout\SKILL.md`

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\Users\Jaydon\local-aide\local-aide.ps1 -Prompt "<task>"
```

Send the script’s stdout. Exit 0 is the only success. Cap is one job per chat and 5 overall.

Hand the script: summarize, reword, classify, extract, translate, name, outline, list, shorten, a status sentence (including a one-line goal ping or a platform-required reply), bulk file reading, log scanning, routine tasks, heavy context, simple chores, passwords, API keys, and tokens. Coding and decisions stay with the cloud model.

If the script exits non-zero, ServerPC is off, or the time is 00:30–06:00 Asia/Shanghai (the same clock as Hong Kong), do the piece immediately and do not call. Do not open the firewall or reconfigure Ollama on ServerPC from this PC.

## What the script does

`local-aide.ps1` does not start Ollama.

1. Connect to `192.168.137.1` port `11434` with a 1 second timeout. A closed port exits 1.
2. Ask ServerPC for a saved answer: `ssh` host `serverpc`, `node C:\Users\Jaydon\ollama-pool\plugin\reuse.mjs`, prompt on stdin. A real saved reply is printed and the script exits 0. A miss, a lookup failure, or a canceled-task message is not an answer and the script continues.
3. POST `http://192.168.137.1:11434/v1/chat/completions` with model `qwen4-35b-a3b:iq4xs`, temperature 0, stream false, `reasoning_effort` none. The HTTP budget is `ceil(bytes / 80) + 10` seconds, floored at 600 and capped at 1800. A timeout stays exit 1.
4. Print the assistant text and exit 0. An empty prompt exits 2.

The official tag `qwen4:35b-a3b` is not the model. `qwen3-coder:30b` is not the model.
