/**
 * Pure control-character stripping, secret redaction, and XML delimiter escaping.
 */

const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const DB_URI_RE = /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|mssql):\/\/[^\s"'<>|]+/gi;
const PROVIDER_KEY_RE = /\b(?:sk-ant-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{25,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const AUTH_HEADER_RE = /\b(Authorization\s*:\s*(?:Bearer|Basic)\s+|Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const SECRET_ASSIGN_RE = /\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\b(\s*[:=]\s*)(?:"[^"\r\n]+"|'[^'\r\n]+'|[A-Za-z0-9_./+=~-]{6,})/gi;

const XML_BOUNDARY_RE = /<(\/?(?:workspace_context|raw_user_prompt|code_block_preview|verbatim_artifacts|file_excerpt)\b[^>]*)>/gi;

/**
 * Remove disallowed ASCII control characters while preserving tabs and newlines.
 * @param {string} text
 * @returns {string}
 */
export function stripControlChars(text) {
  return String(text ?? "").replace(CONTROL_CHARS_RE, "");
}

/**
 * Redact common secrets, credentials, and private keys from text.
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
  let out = stripControlChars(text);
  out = out.replace(PEM_KEY_RE, "[REDACTED_PRIVATE_KEY]");
  out = out.replace(DB_URI_RE, "[REDACTED_DB_URI]");
  out = out.replace(PROVIDER_KEY_RE, "[REDACTED_KEY]");
  out = out.replace(JWT_RE, "[REDACTED_JWT]");
  out = out.replace(AUTH_HEADER_RE, "$1[REDACTED_TOKEN]");
  out = out.replace(SECRET_ASSIGN_RE, "$1$2[REDACTED]");
  return out;
}

/**
 * Escape XML-like boundary tags inside untrusted prompt or workspace text.
 * @param {string} text
 * @returns {string}
 */
export function neutralizeXmlDelimiters(text) {
  return String(text ?? "").replace(XML_BOUNDARY_RE, "&lt;$1>");
}

/**
 * Redact secrets and neutralize XML prompt-injection delimiters together.
 * @param {string} text
 * @returns {string}
 */
export function sanitizeUntrustedText(text) {
  return neutralizeXmlDelimiters(redactSecrets(text));
}
