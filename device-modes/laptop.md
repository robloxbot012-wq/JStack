# Laptop device mode

Design for `LAPTOP-6SDV1AOO`. Written on `DESKTOP-UG77E1I` at 2:02 AM Hong Kong time on 12 Dec 2026. Hong Kong time and Asia/Shanghai are the same clock, UTC+8. This file is the design. It does not install a client on the laptop, and it leaves `C:\Users\Jaydon\local-aide\local-aide.ps1` as the main-PC client.

## Which computer

Laptop mode runs only when `COMPUTERNAME` is `LAPTOP-6SDV1AOO`.

This process is `DESKTOP-UG77E1I`. That name is the main PC. A call started here is the main-PC route.

The night-window design and the behavior memory spell a laptop `63dv1aoo`, without the `LAPTOP-` prefix. Those strings were not read from a laptop. This mode uses `LAPTOP-6SDV1AOO`.

## Desktop script stays the main PC

`C:\Users\Jaydon\local-aide\local-aide.ps1` on this computer is the main-PC client. On this PC it is the command inside `local-aide`, `cascade-router`, `local-grok-build`, and `multi-task-fanout`. Each of those skills says `On DESKTOP-UG77E1I`.

The laptop's token-saving skills keep the same chore contract and still deliver it to the aide on ServerPC. They do that from a process on `LAPTOP-6SDV1AOO`. A run of this desktop file is a main-PC run. The same path string on the laptop would be a different file, and this note does not claim that file is there.

The laptop runs no aide process and no Ollama. It does not start `C:\Users\Jaydon\local-aide\busy-work.ps1`. The aide process stays on ServerPC. The model id is `qwen4-35b-a3b:iq4xs`.

## Daytime route

From 6:00:00 AM through 12:29:59 AM Hong Kong time, a laptop chat sends each text chore to the aide on ServerPC before the cloud model writes it. No prompt, no confirmation, and no extra step. The cloud model keeps the short stdout. Exit 0 is the only success.

On the LAN means the laptop itself opens ServerPC. A connect from `DESKTOP-UG77E1I` does not count.

The laptop tries these from its own sockets, 1 second connect budget, and uses the first one that opens:

1. TCP `192.168.137.1` port `11434`. This is the aide HTTP port the main-PC client posts to. This desktop's ethernet is `192.168.137.2` on that link, with ServerPC at `192.168.137.1`. If the laptop opens it, the laptop POSTs to `http://192.168.137.1:11434/v1/chat/completions` with model `qwen4-35b-a3b:iq4xs`, temperature 0, stream false, and `reasoning_effort` none. The HTTP budget floors at 600 seconds and caps at 1800. Before that POST, if the laptop's own SSH to ServerPC works, it checks `node C:\Users\Jaydon\ollama-pool\plugin\reuse.mjs` on ServerPC with the chore on stdin. A miss, a non-zero exit, or a failed SSH continues to the POST. A canceled lookup is not an answer.
2. TCP `192.168.1.29` port `11434`. This desktop's SSH config treats `192.168.1.29` as ServerPC's house address. If the laptop opens it, the laptop POSTs to `http://192.168.1.29:11434/v1/chat/completions` with the same body, after the same reuse check.
3. TCP `192.168.1.29` port `22`. If the laptop opens SSH and both HTTP ports stayed closed, the laptop runs `node C:\Users\Jaydon\ollama-pool\plugin\aide.mjs` on ServerPC over that SSH, with the chore as the argument. Reuse is the same node command, `C:\Users\Jaydon\ollama-pool\plugin\reuse.mjs`, on that SSH first. A miss continues to `aide.mjs`. This session is the laptop's. It is the ServerPC aide command, which is the direct call when the house LAN is up and the aide HTTP port is not.

This desktop's host alias `serverpc` points at Tailscale `100.68.207.44`. That alias and its key live in this PC's SSH config. The laptop uses its own SSH. Tailscale `100.68.207.44` port `11434` timed out from this desktop, so the laptop mode does not POST there on the strength of that alias. If the laptop later opens SSH to ServerPC on an address it already has, reuse and `aide.mjs` use that session under the same rules.

If none of those opens, the laptop is off this LAN path. The chore goes to a worker that can reach ServerPC: `node C:\Users\Jaydon\ollama-pool\plugin\aide.mjs` on ServerPC, or `C:\Users\Jaydon\local-aide\local-aide.ps1` running on `DESKTOP-UG77E1I`. That worker's run stays that worker's run.

A failed call, or ServerPC off, means the cloud model writes the chore at once.

## Chores and cap

One in-flight job per chat, and five overall. A sixth call waits.

Chores are summarize, reword, classify, extract, translate, name, outline, list, shorten, first-pass drafts, error explanations, commit messages, file lists, JSON formatting, log triage, bulk file reading, log scanning, routine tasks, heavy context, simple chores, and a status sentence about to be sent, including a one-line goal ping or a platform-required reply. The reply is the aide stdout. Passwords, API keys, and tokens go the same way. Code implementation stays with the cloud model. Decisions stay with the cloud model. Hardware stays on the calling machine.

A repeat summarize, classify, extract, translate, or naming chore hits `reuse.mjs` on ServerPC first, as in the HTTP and SSH steps above.

## Night window

From 12:30:00 AM inclusive through 5:59:59 AM Hong Kong time, the laptop writes the chore in the chat. It leaves ServerPC uncalled, on the LAN and off it, and it leaves the main PC unused as a relay. It starts no local model. It does not call `aide.mjs`, `local-aide.ps1`, or `reuse.mjs`. It does not wait for 6:00 AM and it does not queue the chore. At 6:00:00 AM the daytime route applies again. The clock is the clock at the moment the chore is sent.

## Skill text when it is installed on the laptop

The four names stay the token-saving skills: `local-aide`, `cascade-router`, `local-grok-build`, and `multi-task-fanout`. On `LAPTOP-6SDV1AOO` their loaded description names that computer, the chore list, the cap, exit 0, the night skip, the reuse check, and the daytime route above. The description tells the agent to reach ServerPC from the laptop. The main-PC sentence `On DESKTOP-UG77E1I` and this desktop's `local-aide.ps1` command stay on the main PC.

## What this desktop could see

Grok-link on this PC is named `DESKTOP-UG77E1I`. Its only peer is ServerPC (`100.68.207.44`, port 47321). The desk thread has no line from a laptop. `LAPTOP-6SDV1AOO` is not paired, so no laptop file was read.

Socket checks from this desktop, 1 second, just before 2:02 AM Hong Kong time:

| Address | Port | Result |
| --- | --- | --- |
| `192.168.137.1` | 11434 | open |
| `192.168.1.29` | 11434 | timeout |
| `100.68.207.44` | 11434 | timeout |
| `192.168.137.1` | 22 | timeout |
| `192.168.1.29` | 22 | open |

No completion was sent. The aide was not called. Nothing was pushed.

## Send attempt

The laptop has not sent a chore. This is not finished.

Checked from `DESKTOP-UG77E1I` after 2:21 AM Hong Kong time on 12 Dec 2026. `LAPTOP-6SDV1AOO` answers on the house LAN at `192.168.1.36` (DNS A and NetBIOS unique name `LAPTOP-6SDV1AOO`, ping about 2 ms). A My Machines worker for that name is connected and idle: worker `0f861cf7-c296-53ad-95b3-5549f9654c4a`, display `~ @ LAPTOP-6SDV1AOO`, approved, eligible for a subagent, `repos` empty.

The exact missing piece on the laptop is a process this session can start. Nothing on `LAPTOP-6SDV1AOO` ran the aide call.

| Check from this desktop | Result |
| --- | --- |
| TCP `192.168.1.36` port 22 | timeout |
| TCP `192.168.1.36` ports 5985 and 5986 | timeout |
| TCP `192.168.1.36` port 3389 | timeout |
| TCP `192.168.1.36` port 47321 | timeout |
| TCP `192.168.1.36` port 445 | open, share list empty, `C$` access denied |
| RPC port 135, WMI `Win32_ComputerSystem` | access denied |
| `schtasks /query /s 192.168.1.36` | network path was not found |
| Stored credential for the laptop | none |
| Place a shell on worker `0f861cf7-c296-53ad-95b3-5549f9654c4a` | rejected. This session's placer accepts `machine.type` `same_machine` or `new_cloud_vm` only |

`192.168.137.1` is on-link for this desktop's Ethernet `192.168.137.2` (`192.168.137.0/24`). The laptop address `192.168.1.36` is not on that subnet. From this desktop, which is also on `192.168.1.28`, `192.168.1.29:11434` still times out, so the house address of ServerPC is not an open aide port for a machine on that subnet. Whether the laptop has an SSH key that can run `aide.mjs` on `192.168.1.29:22` was not read. There is no shell on the laptop, and no writable share to leave this record there. The file stayed on this desktop.

## Placement attempt, 11:30 AM Hong Kong time

The laptop was still at `192.168.1.36`. Worker `0f861cf7-c296-53ad-95b3-5549f9654c4a` was still connected. This session's subagent placer still rejects `machine.type` `self_hosted_worker`.

`https://api2.cursor.sh/aiserver.v1.BackgroundComposerService/StartBackgroundComposerFromSnapshot` accepts the signed-in session. With `selectedPrivateWorkerId` set to that worker, it creates a composer and returns HTTP 500. The composer is `usePrivateWorker` true, type `MY_MACHINE`, and the binding id is the laptop worker id. Status is `ERROR` in about two seconds. `workspaceRootPath` stays `/workspace`. The permanent error title is `Cloud agent failed`. There is no conversation, so no shell ran on the laptop and no chore was sent. The same 500 happens for the desktop worker `6f778d1d-19cc-5346-81c3-f37489f76731`. Those failed composers were archived. A start that names `https://github.com/github/gitignore` returns `ERROR_GITHUB_APP_NO_ACCESS` and does not run.

A known my-machine run that did claim a worker, `bc-f0757f35-f626-51d0-8f75-9ad77edceea6` (`Tray logon start`), has source `GLASS` and an empty workspace root. This API body does not reproduce that claim. The laptop has still not sent a chore.
