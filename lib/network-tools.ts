import dns from 'node:dns/promises';
import net from 'node:net';

export interface LocalHttpOptions {
  path?: string;
  port?: number;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
}

export interface LocalHttpResult {
  url: string;
  method: string;
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
  durationMs: number;
}

export interface FetchPublicUrlOptions {
  url: string;
  maxChars?: number;
  timeoutMs?: number;
}

export interface FetchPublicUrlResult {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  truncated: boolean;
  text: string;
  durationMs: number;
}

const ALLOWED_LOCAL_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const MAX_LOCAL_BODY_CHARS = 64 * 1024;
const MAX_PUBLIC_FETCH_BYTES = 2 * 1024 * 1024;

export function buildLocalHttpUrl(rawPath = '/', rawPort = 3000): string {
  const port =
    Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
      ? rawPort
      : 3000;
  const trimmed = (rawPath || '/').trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    throw new Error(
      'Argument "path" must be a relative route (e.g. "/api/health"), not an external URL.',
    );
  }
  const normalizedPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return `http://127.0.0.1:${port}${normalizedPath}`;
}

export async function runLocalHttpRequest(
  options: LocalHttpOptions = {},
): Promise<LocalHttpResult> {
  const started = performance.now();
  const url = buildLocalHttpUrl(options.path, options.port);
  const method = (options.method || 'GET').toUpperCase();
  if (!ALLOWED_LOCAL_METHODS.has(method)) {
    throw new Error(
      `Unsupported HTTP method "${method}". Allowed: ${Array.from(ALLOWED_LOCAL_METHODS).join(', ')}`,
    );
  }

  const timeoutMs = Math.min(Math.max(Math.floor(options.timeoutMs ?? 15_000), 500), 60_000);
  const headers: Record<string, string> = {};
  if (options.headers && typeof options.headers === 'object') {
    for (const [k, v] of Object.entries(options.headers)) {
      if (typeof v === 'string') headers[k] = v;
    }
  }

  let bodyStr: string | undefined;
  if (options.body !== undefined && method !== 'GET' && method !== 'HEAD') {
    if (typeof options.body === 'string') {
      bodyStr = options.body;
    } else {
      bodyStr = JSON.stringify(options.body);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json';
      }
    }
  }

  const res = await fetch(url, {
    method,
    headers,
    body: bodyStr,
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });

  const rawText = await res.text();
  const truncated = rawText.length > MAX_LOCAL_BODY_CHARS;
  const responseHeaders: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    responseHeaders[key] = value;
  });

  return {
    url,
    method,
    status: res.status,
    ok: res.ok,
    headers: responseHeaders,
    body: truncated ? `${rawText.slice(0, MAX_LOCAL_BODY_CHARS)}\n...(truncated)` : rawText,
    truncated,
    durationMs: Math.round((performance.now() - started) * 100) / 100,
  };
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return isPrivateIpv4(mapped);
  }
  if (/^(fc|fd)[0-9a-f]{2}:/.test(lower)) return true; // unique local
  if (/^fe[89ab][0-9a-f]:/.test(lower)) return true; // link-local
  if (lower.startsWith('ff')) return true; // multicast
  return false;
}

export function isBlockedHostOrIp(hostOrIp: string): boolean {
  const normalized = hostOrIp.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!normalized) return true;

  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal') ||
    normalized === 'metadata.google.internal'
  ) {
    return true;
  }

  const ipVersion = net.isIP(normalized);
  if (ipVersion === 4) return isPrivateIpv4(normalized);
  if (ipVersion === 6) return isPrivateIpv6(normalized);
  return false;
}

export function htmlToCleanText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|section|article|header|footer|li|tr|h[1-6]|pre|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http:// and https:// URLs are allowed.');
  }
  if (isBlockedHostOrIp(parsed.hostname)) {
    throw new Error(`Access to private or local host "${parsed.hostname}" is blocked.`);
  }

  if (net.isIP(parsed.hostname) === 0) {
    const records = await dns.lookup(parsed.hostname, {all: true});
    if (records.length === 0) {
      throw new Error(`Unable to resolve host "${parsed.hostname}".`);
    }
    for (const rec of records) {
      if (isBlockedHostOrIp(rec.address)) {
        throw new Error(
          `Host "${parsed.hostname}" resolves to a blocked private/local IP (${rec.address}).`,
        );
      }
    }
  }
  return parsed;
}

export async function fetchPublicUrl(
  options: FetchPublicUrlOptions,
): Promise<FetchPublicUrlResult> {
  const started = performance.now();
  const maxChars = Math.min(Math.max(Math.floor(options.maxChars ?? 24_000), 500), 64_000);
  const timeoutMs = Math.min(Math.max(Math.floor(options.timeoutMs ?? 15_000), 1000), 45_000);

  let currentUrl = await assertSafePublicUrl(options.url);
  let res: Response | null = null;

  for (let hop = 0; hop <= 4; hop++) {
    res = await fetch(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'RelayMCP/2.0',
        Accept: 'text/markdown, text/plain, application/json, text/html;q=0.9, */*;q=0.5',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) break;
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = await assertSafePublicUrl(nextUrl);
      continue;
    }
    break;
  }

  if (!res) {
    throw new Error('Failed to fetch URL.');
  }

  const contentLength = Number(res.headers.get('content-length') ?? 0);
  if (contentLength > MAX_PUBLIC_FETCH_BYTES) {
    throw new Error('Remote response exceeds 2 MB safety limit.');
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_PUBLIC_FETCH_BYTES) {
    throw new Error('Remote response exceeds 2 MB safety limit.');
  }

  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  const rawText = buf.toString('utf8');
  const cleaned = contentType.toLowerCase().includes('text/html')
    ? htmlToCleanText(rawText)
    : rawText;
  const truncated = cleaned.length > maxChars;

  return {
    url: options.url,
    finalUrl: currentUrl.toString(),
    status: res.status,
    contentType,
    truncated,
    text: truncated ? `${cleaned.slice(0, maxChars)}\n...(truncated)` : cleaned,
    durationMs: Math.round((performance.now() - started) * 100) / 100,
  };
}
