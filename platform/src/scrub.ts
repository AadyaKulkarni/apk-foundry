// Best-effort removal of common secrets from build output before it is stored.
const PATTERNS: [RegExp, string][] = [
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, '[redacted]'],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, '[redacted]'],
  [/\bAIza[0-9A-Za-z_-]{35}/g, '[redacted]'],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted]'],
  [/(\/\/[^/\s:@]+:)[^/\s@]+@/g, '$1[redacted]@'],
  [/\b((?:password|passwd|secret|token|api[_-]?key)["']?\s*[=:]\s*["']?)[^\s"',;]{4,}/gi, '$1[redacted]'],
  [/\b(authorization:\s*(?:bearer|basic|token)\s+)\S+/gi, '$1[redacted]'],
];

const MAX_LINE = 2000;

/** Stateful, because a private key spans several lines. */
export function scrubber(): (line: string) => string {
  let insideKey = false;
  return (line) => {
    if (insideKey) {
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(line)) insideKey = false;
      return '[redacted]';
    }
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line)) {
      insideKey = !/-----END [A-Z ]*PRIVATE KEY-----/.test(line);
      return '[redacted]';
    }
    let clean = line.slice(0, MAX_LINE).replace(/[\r\n\0]/g, '');
    for (const [pattern, replacement] of PATTERNS) clean = clean.replace(pattern, replacement);
    return clean;
  };
}
