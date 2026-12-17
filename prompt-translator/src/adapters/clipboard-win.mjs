import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const CLIP_TIMEOUT_MS = 2000;
const PS_TIMEOUT_MS = 3500;

/**
 * Write text to Windows clipboard using fast UTF-16LE BOM clip.exe primary,
 * falling back to UTF-8 PowerShell STA Set-Clipboard. Never throws.
 * @param {string} text
 * @returns {Promise<import("../core/types.mjs").ClipboardResult>}
 */
export async function copyToClipboard(text) {
  const value = String(text ?? "");

  if (process.env.PROMPT_TRANSLATOR_CLIPBOARD_FAIL === "1") {
    return {
      ok: false,
      method: "forced_fail",
      error: "Clipboard disabled via PROMPT_TRANSLATOR_CLIPBOARD_FAIL",
    };
  }

  if (process.env.PROMPT_TRANSLATOR_CLIPBOARD_CAPTURE) {
    try {
      writeFileSync(process.env.PROMPT_TRANSLATOR_CLIPBOARD_CAPTURE, value, "utf8");
      return { ok: true, method: "capture_file", error: null };
    } catch (err) {
      return { ok: false, method: "capture_file", error: err?.message || "capture write failed" };
    }
  }

  if (process.platform !== "win32") {
    return { ok: false, method: "unsupported_os", error: `Unsupported platform ${process.platform}` };
  }

  const crlfText = value.replace(/\r?\n/g, "\r\n");

  // Primary: clip.exe with UTF-16LE BOM (~20ms, Unicode & CJK safe).
  try {
    const bom = Buffer.from([0xff, 0xfe]);
    const payload = Buffer.concat([bom, Buffer.from(crlfText, "utf16le")]);
    const res = spawnSync("clip.exe", [], {
      input: payload,
      timeout: CLIP_TIMEOUT_MS,
      windowsHide: true,
    });
    if (!res.error && res.status === 0) {
      return { ok: true, method: "clip.exe", error: null };
    }
  } catch {}

  // Fallback: PowerShell STA Set-Clipboard with UTF-8 stdin.
  try {
    const psCmd =
      "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); " +
      "$t = [Console]::In.ReadToEnd(); " +
      "Set-Clipboard -Value $t";
    const res = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", psCmd],
      {
        input: Buffer.from(crlfText, "utf8"),
        timeout: PS_TIMEOUT_MS,
        windowsHide: true,
      }
    );
    if (!res.error && res.status === 0) {
      return { ok: true, method: "powershell", error: null };
    }
    const errMsg = res.error?.message || res.stderr?.toString("utf8")?.trim() || `exit ${res.status}`;
    return { ok: false, method: "powershell", error: errMsg };
  } catch (err) {
    return { ok: false, method: "powershell", error: err?.message || "clipboard write failed" };
  }
}
