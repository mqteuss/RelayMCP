import {execFile} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);

export type PreviewViewport = 'desktop' | 'mobile';

export interface PreviewAction {
  type: 'click' | 'fill' | 'press' | 'wait';
  selector?: string;
  value?: string;
  key?: string;
  ms?: number;
}

export interface PreviewPageOptions {
  path?: string;
  port?: number;
  viewport?: PreviewViewport;
  waitMs?: number;
  fullPage?: boolean;
  includeScreenshot?: boolean;
  actions?: PreviewAction[];
}

export interface PreviewPageResult {
  url: string;
  viewport: {preset: PreviewViewport; width: number; height: number};
  title: string | null;
  horizontalOverflow: boolean;
  actionsExecuted: number;
  consoleOutput: string;
  failedNetworkRequests: string[];
  durationMs: number;
  screenshotBase64: string | null;
  screenshotBytes: number;
}

export function buildLocalPreviewUrl(
  rawPath = '/',
  rawPort = 3000,
): string {
  const port =
    Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
      ? rawPort
      : 3000;
  const trimmed = (rawPath || '/').trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    throw new Error(
      'Argument "path" must be a relative route (e.g. "/" or "/_tunnel"), not an external URL.',
    );
  }
  const normalizedPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return `http://127.0.0.1:${port}${normalizedPath}`;
}

export function resolveViewportDimensions(
  preset: PreviewViewport = 'desktop',
): {preset: PreviewViewport; width: number; height: number} {
  if (preset === 'mobile') {
    return {preset: 'mobile', width: 390, height: 844};
  }
  return {preset: 'desktop', width: 1440, height: 900};
}

export function validatePreviewActions(raw: unknown): PreviewAction[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  if (raw.length > 15) {
    throw new Error('Argument "actions" supports at most 15 steps per preview call.');
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`Action at index ${idx} must be an object.`);
    }
    const rec = item as Record<string, unknown>;
    const type = rec.type;
    if (type === 'click') {
      if (typeof rec.selector !== 'string' || !rec.selector.trim()) {
        throw new Error(`Action ${idx} (click) requires a non-empty "selector".`);
      }
      return {type: 'click', selector: rec.selector.trim()};
    }
    if (type === 'fill') {
      if (typeof rec.selector !== 'string' || !rec.selector.trim()) {
        throw new Error(`Action ${idx} (fill) requires a non-empty "selector".`);
      }
      if (typeof rec.value !== 'string') {
        throw new Error(`Action ${idx} (fill) requires a string "value".`);
      }
      return {type: 'fill', selector: rec.selector.trim(), value: rec.value};
    }
    if (type === 'press') {
      const key =
        typeof rec.key === 'string' && rec.key.trim()
          ? rec.key.trim()
          : typeof rec.value === 'string' && rec.value.trim()
            ? rec.value.trim()
            : '';
      if (!key) {
        throw new Error(`Action ${idx} (press) requires a non-empty "key".`);
      }
      return {type: 'press', key};
    }
    if (type === 'wait') {
      const ms =
        typeof rec.ms === 'number' && rec.ms >= 0
          ? Math.min(Math.floor(rec.ms), 5000)
          : 500;
      return {type: 'wait', ms};
    }
    throw new Error(
      `Unsupported action type "${String(type)}" at index ${idx}. Use click | fill | press | wait.`,
    );
  });
}

function parsePlaywrightEvalResult(stdout: string): string | null {
  const match = stdout.match(/### Result\s*\n([\s\S]*?)(?:\n### |\s*$)/);
  return match ? match[1].trim() : null;
}

function parsePlaywrightConsole(stdout: string): string {
  const result = parsePlaywrightEvalResult(stdout);
  if (result) return result;
  return stdout.trim() || 'Total messages: 0 (Errors: 0, Warnings: 0)';
}

function parseFailedNetworkLines(stdout: string): string[] {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('###') && !l.startsWith('```'));
  return lines
    .filter((l) => /\b([45]\d{2}|ERR_|FAILED|net::)\b/i.test(l))
    .slice(0, 20);
}

async function runPlaywright(
  session: string,
  args: string[],
  cwd: string,
  timeout = 20_000,
): Promise<string> {
  const {stdout} = await execFileAsync(
    'playwright-cli',
    [`-s=${session}`, ...args],
    {
      cwd,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  return stdout;
}

async function executePreviewAction(
  session: string,
  action: PreviewAction,
  cwd: string,
): Promise<void> {
  if (action.type === 'wait') {
    await new Promise((r) => setTimeout(r, action.ms ?? 500));
    return;
  }
  if (action.type === 'press') {
    await runPlaywright(session, ['press', action.key || 'Enter'], cwd, 10_000);
    return;
  }
  if (action.type === 'click') {
    const sel = JSON.stringify(action.selector ?? '');
    const out = await runPlaywright(
      session,
      [
        'eval',
        `() => { const el = document.querySelector(${sel}); if (!el) return "NOT_FOUND"; el.click(); return "OK"; }`,
      ],
      cwd,
      10_000,
    );
    if (parsePlaywrightEvalResult(out)?.includes('NOT_FOUND')) {
      throw new Error(`Click target not found for selector: ${action.selector}`);
    }
    return;
  }
  if (action.type === 'fill') {
    const sel = JSON.stringify(action.selector ?? '');
    const val = JSON.stringify(action.value ?? '');
    const out = await runPlaywright(
      session,
      [
        'eval',
        `() => {
          const el = document.querySelector(${sel});
          if (!el) return "NOT_FOUND";
          const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) setter.call(el, ${val}); else el.value = ${val};
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return "OK";
        }`,
      ],
      cwd,
      10_000,
    );
    if (parsePlaywrightEvalResult(out)?.includes('NOT_FOUND')) {
      throw new Error(`Fill target not found for selector: ${action.selector}`);
    }
  }
}

export async function captureLocalPagePreview(
  options: PreviewPageOptions = {},
): Promise<PreviewPageResult> {
  const started = performance.now();
  const url = buildLocalPreviewUrl(options.path, options.port);
  const viewport = resolveViewportDimensions(options.viewport);
  const waitMs = Math.min(Math.max(Math.floor(options.waitMs ?? 600), 0), 5000);
  const includeScreenshot = options.includeScreenshot !== false;
  const actions = options.actions ?? [];

  const session = `relay-${crypto.randomBytes(4).toString('hex')}`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-mcp-preview-'));
  const screenshotPath = path.join(tmpDir, 'preview.png');

  try {
    await runPlaywright(session, ['open', url], tmpDir, 25_000);
    await runPlaywright(
      session,
      ['resize', String(viewport.width), String(viewport.height)],
      tmpDir,
      10_000,
    );

    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }

    let actionsExecuted = 0;
    for (const action of actions) {
      await executePreviewAction(session, action, tmpDir);
      actionsExecuted++;
    }
    if (actionsExecuted > 0) {
      await new Promise((r) => setTimeout(r, 250));
    }

    let title: string | null = null;
    let horizontalOverflow = false;
    try {
      const evalOut = await runPlaywright(
        session,
        [
          'eval',
          '() => JSON.stringify({ title: document.title || null, horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth })',
        ],
        tmpDir,
        10_000,
      );
      const rawJson = parsePlaywrightEvalResult(evalOut);
      if (rawJson) {
        const parsedOuter = JSON.parse(rawJson) as unknown;
        const meta = (
          typeof parsedOuter === 'string' ? JSON.parse(parsedOuter) : parsedOuter
        ) as {title?: string | null; horizontalOverflow?: boolean};
        title = typeof meta.title === 'string' ? meta.title : null;
        horizontalOverflow = Boolean(meta.horizontalOverflow);
      }
    } catch {
      // Non-fatal metadata extraction error.
    }

    let consoleOutput = 'Total messages: 0 (Errors: 0, Warnings: 0)';
    try {
      const consoleStdout = await runPlaywright(
        session,
        ['console', 'warning'],
        tmpDir,
        10_000,
      );
      consoleOutput = parsePlaywrightConsole(consoleStdout);
    } catch {
      // Non-fatal console inspection error.
    }

    let failedNetworkRequests: string[] = [];
    try {
      const netStdout = await runPlaywright(session, ['network'], tmpDir, 8_000);
      failedNetworkRequests = parseFailedNetworkLines(netStdout);
    } catch {
      // Non-fatal if network subcommand unavailable.
    }

    let screenshotBase64: string | null = null;
    let screenshotBytes = 0;
    if (includeScreenshot) {
      const shotArgs = ['screenshot', `--filename=${screenshotPath}`];
      if (options.fullPage) {
        shotArgs.push('--full-page');
      }
      await runPlaywright(session, shotArgs, tmpDir, 15_000);
      const buf = await fs.readFile(screenshotPath);
      if (buf.length > 4 * 1024 * 1024) {
        throw new Error('Captured screenshot exceeds 4 MB MCP image limit.');
      }
      screenshotBase64 = buf.toString('base64');
      screenshotBytes = buf.length;
    }

    return {
      url,
      viewport,
      title,
      horizontalOverflow,
      actionsExecuted,
      consoleOutput,
      failedNetworkRequests,
      durationMs: Math.round((performance.now() - started) * 100) / 100,
      screenshotBase64,
      screenshotBytes,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new Error(
        'playwright-cli não encontrado no ambiente. preview_page requer playwright-cli instalado no PATH.',
      );
    }
    throw err;
  } finally {
    try {
      await runPlaywright(session, ['close'], tmpDir, 8_000);
    } catch {
      // Ignore close failures if browser never opened.
    }
    await fs.rm(tmpDir, {recursive: true, force: true}).catch(() => {});
  }
}
