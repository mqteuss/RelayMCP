import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {applyCodexPatch} from './apply-patch.ts';
import {
  clearCollabBoard,
  postCollabMessage,
  readCollabBoard,
  recordCollabFileTouch,
  updateSharedPlan,
  type CollabMessageStatus,
  type CollabSender,
  type PlanStepStatus,
} from './collab-store.ts';
import {
  captureLocalPagePreview,
  validatePreviewActions,
  type PreviewViewport,
} from './browser-preview.ts';
import {
  fetchPublicUrl,
  runLocalHttpRequest,
} from './network-tools.ts';
import {
  buildSanitizedEnv,
  runExecCommand,
  sendWriteStdin,
} from './exec-sessions.ts';
import {CACHEABLE_TOOLS, McpToolCache} from './mcp-cache.ts';

const execFileAsync = promisify(execFile);

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MCP_SERVER_INFO = {
  name: 'relay-mcp',
  version: '2.0.0',
};

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccess {
  jsonrpc: '2.0';
  id: string | number | null;
  result: unknown;
}

export interface JsonRpcError {
  jsonrpc: '2.0';
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

export interface McpToolDefinition {
  name: string;
  category: 'filesystem' | 'execution' | 'planning' | 'collaboration';
  cacheable: boolean;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
  };
}

export interface McpContext {
  workspaceDir: string;
  cache?: McpToolCache;
  getTunnelSnapshot: () => {
    status: string;
    url: string | null;
    mcpUrl: string | null;
    location: string | null;
    protocol: string | null;
  };
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'read_file',
    category: 'filesystem',
    cacheable: true,
    description:
      'Reads a single UTF-8 file (with optional 1-indexed line slicing) OR up to 20 files in one batch via "paths", backed by an mtime-validated LRU cache.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative file path from workspace root (single-file mode).',
        },
        paths: {
          type: 'array',
          items: {type: 'string'},
          description: 'Array of up to 20 relative file paths to read in one round-trip (batch mode).',
        },
        start_line: {
          type: 'number',
          description: 'Optional 1-indexed start line (single-file mode).',
        },
        end_line: {
          type: 'number',
          description: 'Optional 1-indexed end line (single-file mode).',
        },
        numbered: {
          type: 'boolean',
          description: 'Prefix lines with line numbers (default true).',
        },
        max_bytes_per_file: {
          type: 'number',
          description: 'Max UTF-8 bytes per file in batch mode (default 131072, max 524288).',
        },
      },
    },
  },
  {
    name: 'write_file',
    category: 'filesystem',
    cacheable: false,
    description:
      'Creates or overwrites a UTF-8 file in the workspace root (max 512 KB) and invalidates read caches.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative target file path from workspace root.',
        },
        content: {
          type: 'string',
          description: 'Full UTF-8 content to write.',
        },
        create_dirs: {
          type: 'boolean',
          description: 'Create parent directories if missing (default true).',
        },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    category: 'filesystem',
    cacheable: false,
    description:
      'Performs an exact surgical text replacement (old_string -> new_string) inside a workspace file.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative file path from workspace root.',
        },
        old_string: {
          type: 'string',
          description: 'Exact substring to replace.',
        },
        new_string: {
          type: 'string',
          description: 'Replacement string.',
        },
        replace_all: {
          type: 'boolean',
          description: 'Replace all occurrences instead of requiring uniqueness.',
        },
      },
      required: ['path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'apply_patch',
    category: 'filesystem',
    cacheable: false,
    description:
      'Applies a structured Codex patch (*** Begin Patch / Add / Update / Delete / Move) atomically across files.',
    inputSchema: {
      type: 'object',
      properties: {
        patch: {
          type: 'string',
          description: 'Codex patch payload starting with "*** Begin Patch".',
        },
      },
      required: ['patch'],
    },
  },
  {
    name: 'delete_path',
    category: 'filesystem',
    cacheable: false,
    description:
      'Deletes a non-protected file or directory inside the workspace root and invalidates caches.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path of the file or directory to delete.',
        },
        recursive: {
          type: 'boolean',
          description: 'Required true to delete a non-empty directory (default false).',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'move_path',
    category: 'filesystem',
    cacheable: false,
    description:
      'Moves or renames a file or directory safely inside the workspace root and invalidates caches.',
    inputSchema: {
      type: 'object',
      properties: {
        from: {
          type: 'string',
          description: 'Relative source path inside workspace root.',
        },
        to: {
          type: 'string',
          description: 'Relative destination path inside workspace root.',
        },
        overwrite: {
          type: 'boolean',
          description: 'Allow overwriting an existing destination path (default false).',
        },
      },
      required: ['from', 'to'],
    },
  },
  {
    name: 'list_dir',
    category: 'filesystem',
    cacheable: true,
    description:
      'Lists files and directories or renders a recursive project tree (depth 1..5), skipping node_modules/.next/.git.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative directory path (defaults to "." workspace root).',
        },
        depth: {
          type: 'number',
          description: 'Recursion depth from 1 (flat list) to 5 (project tree). Default 1.',
        },
        include_hidden: {
          type: 'boolean',
          description: 'Include dotfiles (default false).',
        },
        max_entries: {
          type: 'number',
          description: 'Maximum entries to return (default 100, max 400).',
        },
      },
    },
  },
  {
    name: 'glob_files',
    category: 'filesystem',
    cacheable: true,
    description:
      'Finds workspace files matching a glob pattern (e.g. **/*.ts), skipping heavy build/vendor folders.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Glob pattern (e.g. "**/*.tsx" or "lib/*.ts").',
        },
        path: {
          type: 'string',
          description: 'Optional relative root subdirectory (default ".").',
        },
        max_results: {
          type: 'number',
          description: 'Max file paths returned (default 100).',
        },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'grep_files',
    category: 'filesystem',
    cacheable: true,
    description:
      'Searches code contents across workspace files using regex or literal matching (cached).',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Regex or text pattern to search for.',
        },
        path: {
          type: 'string',
          description: 'Relative directory or file path (default ".").',
        },
        glob: {
          type: 'string',
          description: 'Optional filename glob filter (e.g. "*.ts").',
        },
        case_insensitive: {
          type: 'boolean',
          description: 'Perform case-insensitive search (default false).',
        },
        max_results: {
          type: 'number',
          description: 'Max matching lines to return (default 50).',
        },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'exec_command',
    category: 'execution',
    cacheable: false,
    description:
      'Runs a shell command in the workspace root (with scrubbed secrets) and returns output or an interactive session_id.',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Shell command to execute via bash -lc.',
        },
        cwd: {
          type: 'string',
          description: 'Optional relative working directory inside workspace root.',
        },
        yield_time_ms: {
          type: 'number',
          description: 'Wait up to N ms before returning running session_id.',
        },
        timeout_ms: {
          type: 'number',
          description: 'Hard command timeout in ms (default 15000, max 60000).',
        },
      },
      required: ['command'],
    },
  },
  {
    name: 'write_stdin',
    category: 'execution',
    cacheable: false,
    description:
      'Writes input characters or polls output from an active exec_command session_id.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Session ID returned by exec_command.',
        },
        chars: {
          type: 'string',
          description: 'Optional stdin characters to send (include \\n for Enter).',
        },
        yield_time_ms: {
          type: 'number',
          description: 'Time to wait for output in ms (default 800).',
        },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'check_project',
    category: 'execution',
    cacheable: false,
    description:
      'Runs workspace build, lint, test, and/or typecheck scripts from package.json in one structured call (up to 180s).',
    inputSchema: {
      type: 'object',
      properties: {
        checks: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['build', 'lint', 'test', 'typecheck'],
          },
          description:
            'Subset of checks to run. Defaults to auto-detected scripts in package.json (build, lint, test).',
        },
        timeout_ms: {
          type: 'number',
          description: 'Timeout per check in milliseconds (default 120000, max 180000).',
        },
      },
    },
  },
  {
    name: 'install_packages',
    category: 'execution',
    cacheable: false,
    description:
      'Installs or removes npm/bun dependencies in the workspace root with up to 180s timeout and strict package-name validation.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['install', 'remove'],
          description: 'Package operation (default "install").',
        },
        packages: {
          type: 'array',
          items: {type: 'string'},
          description: 'Package specs (e.g. ["zod", "lucide-react@latest"]). Omit with action="install" to run clean install.',
        },
        dev: {
          type: 'boolean',
          description: 'Install as devDependencies (-D).',
        },
        manager: {
          type: 'string',
          enum: ['auto', 'npm', 'bun'],
          description: 'Package manager to use (default "auto": bun if bun.lock exists, else npm).',
        },
        timeout_ms: {
          type: 'number',
          description: 'Timeout in ms (default 120000, max 180000).',
        },
      },
    },
  },
  {
    name: 'git_info',
    category: 'execution',
    cacheable: true,
    description:
      'Inspects git repository state: summary (status + recent log), status, diff (staged/unstaged), or commit log (short-TTL cached).',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['summary', 'status', 'diff', 'log'],
          description: 'Git view mode (default "summary").',
        },
        path: {
          type: 'string',
          description: 'Optional relative file path filter (used in diff/log).',
        },
        staged: {
          type: 'boolean',
          description: 'Inspect staged diff (--cached) when mode="diff".',
        },
        limit: {
          type: 'number',
          description: 'Max commits to return in log/summary mode (default 10, max 50).',
        },
      },
    },
  },
  {
    name: 'http_local',
    category: 'execution',
    cacheable: false,
    description:
      'Sends an HTTP request (GET/POST/PUT/PATCH/DELETE/HEAD) to a local route on http://127.0.0.1:<port><path> to test local APIs.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative route on localhost (default "/").',
        },
        port: {
          type: 'number',
          description: 'Local HTTP port (default 3000).',
        },
        method: {
          type: 'string',
          enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'],
          description: 'HTTP method (default "GET").',
        },
        headers: {
          type: 'object',
          description: 'Optional request headers.',
        },
        body: {
          description: 'Optional JSON object or string request body.',
        },
        timeout_ms: {
          type: 'number',
          description: 'Request timeout in ms (default 15000, max 60000).',
        },
      },
    },
  },
  {
    name: 'fetch_url',
    category: 'planning',
    cacheable: false,
    description:
      'Fetches a public http(s) URL (docs, READMEs, APIs) as clean text/markdown with strict SSRF protection blocking private/local IPs.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Public http:// or https:// URL to fetch.',
        },
        max_chars: {
          type: 'number',
          description: 'Maximum characters returned (default 24000, max 64000).',
        },
        timeout_ms: {
          type: 'number',
          description: 'Fetch timeout in ms (default 15000, max 45000).',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'preview_page',
    category: 'planning',
    cacheable: false,
    description:
      'Opens a local http://127.0.0.1:<port><path> route in headless Chromium via playwright-cli, optionally runs interactive actions (click/fill/press/wait), and returns a PNG screenshot plus console/network errors and overflow check.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative route on localhost (default "/").',
        },
        port: {
          type: 'number',
          description: 'Local HTTP port to inspect (default 3000).',
        },
        viewport: {
          type: 'string',
          enum: ['desktop', 'mobile'],
          description: 'Viewport preset: desktop (1440x900) or mobile (390x844).',
        },
        actions: {
          type: 'array',
          description:
            'Optional interactive steps: [{ type: "click"|"fill"|"press"|"wait", selector?, value?, key?, ms? }] (max 15).',
        },
        wait_ms: {
          type: 'number',
          description: 'Extra settle wait after load in ms (default 600, max 5000).',
        },
        full_page: {
          type: 'boolean',
          description: 'Capture full scrollable page instead of viewport (default false).',
        },
        include_screenshot: {
          type: 'boolean',
          description: 'Return PNG image payload alongside JSON metadata (default true).',
        },
      },
    },
  },
  {
    name: 'view_image',
    category: 'planning',
    cacheable: false,
    description:
      'Loads a workspace image file (.png, .jpg, .webp, .gif) as MCP multimodal image content.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path to the image inside the workspace root.',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'collab',
    category: 'collaboration',
    cacheable: false,
    description:
      'Asynchronous agent collaboration board stored in os.tmpdir (zero files written to workspace): read messages/plan, send handoff notes, or update the shared plan.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read', 'send', 'update_plan'],
          description: 'Board action to execute (default "read").',
        },
        limit: {
          type: 'number',
          description: 'Max messages to return when action="read" (default 20).',
        },
        include_plan: {
          type: 'boolean',
          description: 'Include shared plan when action="read" (default true).',
        },
        include_recent_edits: {
          type: 'boolean',
          description: 'Include recent edits when action="read" (default true).',
        },
        topic: {
          type: 'string',
          description: 'Message subject when action="send".',
        },
        message: {
          type: 'string',
          description: 'Message body when action="send".',
        },
        sender: {
          type: 'string',
          description: 'Actor identity: chatgpt | gemini | user (default chatgpt).',
        },
        status: {
          type: 'string',
          description: 'Message status when action="send": info | question | handoff | done.',
        },
        related_files: {
          type: 'array',
          description: 'Referenced relative paths when action="send".',
        },
        explanation: {
          type: 'string',
          description: 'Plan rationale when action="update_plan".',
        },
        steps: {
          type: 'array',
          description: 'Ordered [{ step, status }] items when action="update_plan".',
        },
      },
    },
  },
];

export const MCP_RESOURCES = [
  {
    uri: 'mcp://tunnel/status',
    name: 'Quick Tunnel Status',
    description: 'Live Cloudflare Quick Tunnel state and public MCP URL.',
    mimeType: 'application/json',
  },
  {
    uri: 'mcp://collab/board',
    name: 'Agent Collaboration Board',
    description: 'Shared ChatGPT <-> Gemini messages, plan, and recent edits.',
    mimeType: 'application/json',
  },
  {
    uri: 'mcp://cache/stats',
    name: 'Tool Cache & A/B Telemetry',
    description: 'Live cache hit rate, latency averages, and A/B mode status.',
    mimeType: 'application/json',
  },
];

const BLOCKED_SECRET_BASENAMES = new Set([
  '.env',
  '.env.local',
  '.env.development',
  '.env.production',
  '.env.test',
]);

const PROTECTED_DELETE_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'bun.lock',
  'tsconfig.json',
  'next.config.ts',
  'metadata.json',
]);

const SKIP_WALK_DIRS = new Set([
  'node_modules',
  '.next',
  '.git',
  'dist',
  '.playwright-cli',
]);

export function resolveSafeWorkspacePath(
  baseDir: string,
  userPath: string,
  options?: {allowRoot?: boolean; allowEnvWrite?: boolean},
): string {
  if (typeof userPath !== 'string') {
    throw new Error('Path must be a string.');
  }
  if (userPath.includes('\0')) {
    throw new Error('Invalid null byte in path.');
  }
  const normalizedInput = userPath.trim();
  if (!normalizedInput) {
    if (options?.allowRoot) {
      return path.resolve(baseDir);
    }
    throw new Error('Path cannot be empty.');
  }
  if (path.isAbsolute(normalizedInput)) {
    throw new Error('Absolute paths are not allowed.');
  }

  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, normalizedInput);
  const relative = path.relative(resolvedBase, resolvedTarget);

  if (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error('Path escapes the workspace root directory.');
  }

  if (relative === '' && !options?.allowRoot) {
    throw new Error('Target must be a file path inside the workspace root.');
  }

  const segments = relative.split(path.sep).filter(Boolean);
  if (segments.includes('.git')) {
    throw new Error('Access to .git internals is restricted.');
  }

  const baseName = path.basename(resolvedTarget).toLowerCase();
  if (
    baseName !== '.env.example' &&
    (BLOCKED_SECRET_BASENAMES.has(baseName) || baseName.startsWith('.env.'))
  ) {
    throw new Error('Access to secret .env files is restricted.');
  }

  return resolvedTarget;
}

export function globToRegExp(globPattern: string): RegExp {
  const clean = globPattern.trim().replace(/\\/g, '/');
  let regexStr = '^';
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i];
    if (ch === '*') {
      if (clean[i + 1] === '*') {
        if (clean[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
          continue;
        }
        regexStr += '.*';
        i += 2;
        continue;
      }
      regexStr += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
      continue;
    }
    if ('\\.^$+{}()|[]'.includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
    i += 1;
  }
  regexStr += '$';
  return new RegExp(regexStr);
}

export async function walkWorkspaceFiles(
  workspaceRoot: string,
  subRoot: string,
  options?: {skipHeavyDirs?: boolean; maxFiles?: number},
): Promise<string[]> {
  const skipHeavy = options?.skipHeavyDirs ?? true;
  const maxFiles = options?.maxFiles ?? 3000;
  const results: string[] = [];

  async function visit(dir: string) {
    if (results.length >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, {withFileTypes: true});
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (skipHeavy && SKIP_WALK_DIRS.has(entry.name)) {
        continue;
      }
      if (
        entry.name !== '.env.example' &&
        (BLOCKED_SECRET_BASENAMES.has(entry.name.toLowerCase()) ||
          entry.name.toLowerCase().startsWith('.env.'))
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(fullPath);
      } else if (entry.isFile()) {
        results.push(path.relative(workspaceRoot, fullPath).replace(/\\/g, '/'));
      }
    }
  }

  const stat = await fs.stat(subRoot);
  if (stat.isFile()) {
    return [path.relative(workspaceRoot, subRoot).replace(/\\/g, '/')];
  }
  await visit(subRoot);
  return results;
}

export async function searchWorkspaceGrep(input: {
  workspaceDir: string;
  targetDir: string;
  pattern: string;
  globFilter?: string;
  caseInsensitive?: boolean;
  maxResults?: number;
  skipHeavyDirs?: boolean;
}): Promise<{
  matches: Array<{file: string; line: number; text: string}>;
  filesScanned: number;
  truncated: boolean;
}> {
  const flags = input.caseInsensitive ? 'i' : '';
  let regex: RegExp;
  try {
    regex = new RegExp(input.pattern, flags);
  } catch {
    const escaped = input.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    regex = new RegExp(escaped, flags);
  }

  const files = await walkWorkspaceFiles(input.workspaceDir, input.targetDir, {
    skipHeavyDirs: input.skipHeavyDirs ?? true,
  });

  const globRegex = input.globFilter
    ? globToRegExp(
        input.globFilter.includes('/')
          ? input.globFilter
          : `**/${input.globFilter}`,
      )
    : null;

  const maxResults = Math.min(Math.max(input.maxResults ?? 50, 1), 200);
  const matches: Array<{file: string; line: number; text: string}> = [];
  let filesScanned = 0;
  let truncated = false;

  for (const relFile of files) {
    if (globRegex && !globRegex.test(relFile)) continue;
    const fullPath = path.join(input.workspaceDir, relFile);
    let stat;
    try {
      stat = await fs.stat(fullPath);
    } catch {
      continue;
    }
    if (stat.size > 512 * 1024) continue;

    let buf: Buffer;
    try {
      buf = await fs.readFile(fullPath);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue; // skip binary files

    filesScanned += 1;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = lines[idx];
      if (regex.test(lineText)) {
        matches.push({
          file: relFile,
          line: idx + 1,
          text:
            lineText.length > 260 ? `${lineText.slice(0, 260)}...` : lineText,
        });
        if (matches.length >= maxResults) {
          truncated = true;
          break;
        }
      }
    }
    if (truncated) break;
  }

  return {matches, filesScanned, truncated};
}

function makeError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcError {
  return {
    jsonrpc: '2.0',
    id,
    error: data !== undefined ? {code, message, data} : {code, message},
  };
}

function makeSuccess(id: string | number | null, result: unknown): JsonRpcSuccess {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

type ToolContentBlock =
  | {type: 'text'; text: string}
  | {type: 'image'; data: string; mimeType: string};

interface ToolExecutionResult {
  content: ToolContentBlock[];
  isError?: boolean;
  meta?: {
    cacheHit: boolean;
    variant: 'A' | 'B';
    durationMs: number;
  };
}

const IMAGE_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

function sanitizeSender(raw: unknown): CollabSender {
  if (raw === 'gemini' || raw === 'user' || raw === 'chatgpt') return raw;
  return 'chatgpt';
}

async function runCachedOrDirect<T>(
  ctx: McpContext,
  toolName: string,
  cacheKey: string,
  fingerprint: string | undefined,
  compute: () => Promise<T>,
): Promise<{value: T; cacheHit: boolean; durationMs: number; variant: 'A' | 'B'}> {
  const started = performance.now();
  const cache = ctx.cache;
  const variant = cache ? cache.getVariant() : 'A';

  if (cache && CACHEABLE_TOOLS.has(toolName)) {
    const cached = cache.get<T>(toolName, cacheKey, fingerprint);
    if (cached.hit) {
      const durationMs = Math.max(0.05, Math.round((performance.now() - started) * 100) / 100);
      cache.recordExecution(toolName, variant, durationMs, 'hit');
      return {value: cached.value, cacheHit: true, durationMs, variant};
    }
  }

  const value = await compute();
  const durationMs = Math.max(0.05, Math.round((performance.now() - started) * 100) / 100);

  if (cache) {
    if (variant === 'B' && CACHEABLE_TOOLS.has(toolName)) {
      cache.set(toolName, cacheKey, value, fingerprint);
      cache.recordExecution(toolName, variant, durationMs, 'miss');
    } else {
      cache.recordExecution(toolName, variant, durationMs, 'bypass');
    }
  }

  return {value, cacheHit: false, durationMs, variant};
}

async function executeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: McpContext,
): Promise<ToolExecutionResult> {
  switch (name) {
    case 'read_file': {
      // Unified single-file & batch mode (via "paths")
      if (Array.isArray(args.paths)) {
        const started = performance.now();
        const rawPaths = args.paths;
        if (rawPaths.length === 0) {
          throw new Error('Argument "paths" must be a non-empty array of strings.');
        }
        if (rawPaths.length > 20) {
          throw new Error('Argument "paths" supports at most 20 files per batch.');
        }
        const numbered = args.numbered !== false;
        const maxBytes =
          typeof args.max_bytes_per_file === 'number' && args.max_bytes_per_file > 0
            ? Math.min(Math.floor(args.max_bytes_per_file), 512 * 1024)
            : 128 * 1024;

        let cacheHits = 0;
        let succeeded = 0;
        let failed = 0;

        const files = await Promise.all(
          rawPaths.map(async (rawPath) => {
            if (typeof rawPath !== 'string' || !rawPath.trim()) {
              failed++;
              return {path: String(rawPath ?? ''), ok: false, error: 'Invalid path.'};
            }
            try {
              const targetPath = resolveSafeWorkspacePath(ctx.workspaceDir, rawPath);
              const stat = await fs.stat(targetPath);
              if (!stat.isFile()) {
                failed++;
                return {path: rawPath, ok: false, error: 'Not a file.'};
              }
              if (stat.size > maxBytes) {
                failed++;
                return {
                  path: rawPath,
                  ok: false,
                  error: `File exceeds ${maxBytes} byte batch limit.`,
                };
              }
              const cacheKey = `read_file:${targetPath}:1:end:${numbered}`;
              const fingerprint = `${stat.mtimeMs}:${stat.size}`;
              const {value, cacheHit} = await runCachedOrDirect(
                ctx,
                'read_file',
                cacheKey,
                fingerprint,
                async () => {
                  const content = await fs.readFile(targetPath, 'utf8');
                  const allLines = content.split(/\r?\n/);
                  const rendered = numbered
                    ? allLines.map((l, idx) => `${idx + 1}: ${l}`).join('\n')
                    : content;
                  return {
                    path: path
                      .relative(ctx.workspaceDir, targetPath)
                      .replace(/\\/g, '/'),
                    totalLines: allLines.length,
                    startLine: 1,
                    endLine: allLines.length,
                    content: rendered,
                  };
                },
              );
              succeeded++;
              if (cacheHit) cacheHits++;
              return {
                ...value,
                ok: true,
                cacheHit,
              };
            } catch (err) {
              failed++;
              return {
                path: rawPath,
                ok: false,
                error: err instanceof Error ? err.message : 'Unable to read file.',
              };
            }
          }),
        );

        const durationMs = Math.round((performance.now() - started) * 100) / 100;
        return {
          meta: {
            cacheHit: succeeded > 0 && cacheHits === succeeded,
            variant: ctx.cache?.getVariant() ?? 'A',
            durationMs,
          },
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  summary: {
                    total: rawPaths.length,
                    succeeded,
                    failed,
                    cacheHits,
                    durationMs,
                  },
                  files,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      const relPath = args.path;
      if (typeof relPath !== 'string' || !relPath.trim()) {
        throw new Error(
          'Provide either "path" (string) or "paths" (array of up to 20 strings).',
        );
      }
      const targetPath = resolveSafeWorkspacePath(ctx.workspaceDir, relPath);
      const stat = await fs.stat(targetPath);
      if (!stat.isFile()) {
        throw new Error(`"${relPath}" is not a file.`);
      }
      if (stat.size > 512 * 1024) {
        throw new Error(`File "${relPath}" exceeds 512 KB read limit.`);
      }

      const startLine =
        typeof args.start_line === 'number' && args.start_line >= 1
          ? Math.floor(args.start_line)
          : 1;
      const endLine =
        typeof args.end_line === 'number' && args.end_line >= startLine
          ? Math.floor(args.end_line)
          : undefined;
      const numbered = args.numbered !== false;

      const cacheKey = `read_file:${targetPath}:${startLine}:${endLine ?? 'end'}:${numbered}`;
      const fingerprint = `${stat.mtimeMs}:${stat.size}`;

      const {value, cacheHit, durationMs, variant} = await runCachedOrDirect(
        ctx,
        'read_file',
        cacheKey,
        fingerprint,
        async () => {
          const content = await fs.readFile(targetPath, 'utf8');
          const allLines = content.split(/\r?\n/);
          const sliceEnd = endLine ? Math.min(endLine, allLines.length) : allLines.length;
          const sliced = allLines.slice(startLine - 1, sliceEnd);
          const rendered = numbered
            ? sliced.map((l, idx) => `${startLine + idx}: ${l}`).join('\n')
            : sliced.join('\n');
          return {
            path: path.relative(ctx.workspaceDir, targetPath).replace(/\\/g, '/'),
            totalLines: allLines.length,
            startLine,
            endLine: sliceEnd,
            content: rendered,
          };
        },
      );

      return {
        meta: {cacheHit, variant, durationMs},
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {...value, _cache: {hit: cacheHit, variant, durationMs}},
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'write_file': {
      const started = performance.now();
      const relPath = args.path;
      const content = args.content;
      if (typeof relPath !== 'string' || !relPath.trim()) {
        throw new Error('Argument "path" must be a non-empty string.');
      }
      if (typeof content !== 'string') {
        throw new Error('Argument "content" must be a string.');
      }
      if (Buffer.byteLength(content, 'utf8') > 512 * 1024) {
        throw new Error('Content exceeds 512 KB limit.');
      }

      const targetPath = resolveSafeWorkspacePath(ctx.workspaceDir, relPath);
      if (args.create_dirs !== false) {
        await fs.mkdir(path.dirname(targetPath), {recursive: true});
      }
      await fs.writeFile(targetPath, content, 'utf8');
      const relNormalized = path
        .relative(ctx.workspaceDir, targetPath)
        .replace(/\\/g, '/');

      ctx.cache?.invalidateOnMutation('write_file');
      await recordCollabFileTouch(
        ctx.workspaceDir,
        'chatgpt',
        'write',
        relNormalized,
      );

      const durationMs = Math.round((performance.now() - started) * 100) / 100;
      ctx.cache?.recordExecution(
        'write_file',
        ctx.cache.getVariant(),
        durationMs,
        'bypass',
      );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                written: relNormalized,
                bytes: Buffer.byteLength(content, 'utf8'),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'edit_file': {
      const started = performance.now();
      const relPath = args.path;
      const oldStr = args.old_string;
      const newStr = args.new_string;
      const replaceAll = args.replace_all === true;

      if (typeof relPath !== 'string' || !relPath.trim()) {
        throw new Error('Argument "path" must be a non-empty string.');
      }
      if (typeof oldStr !== 'string' || oldStr.length === 0) {
        throw new Error('Argument "old_string" must be a non-empty string.');
      }
      if (typeof newStr !== 'string') {
        throw new Error('Argument "new_string" must be a string.');
      }

      const targetPath = resolveSafeWorkspacePath(ctx.workspaceDir, relPath);
      const original = await fs.readFile(targetPath, 'utf8');
      const count = original.split(oldStr).length - 1;
      if (count === 0) {
        throw new Error(`"old_string" was not found in "${relPath}".`);
      }
      if (count > 1 && !replaceAll) {
        throw new Error(
          `"old_string" matched ${count} times in "${relPath}". Provide more context or set replace_all=true.`,
        );
      }

      const updated = replaceAll
        ? original.split(oldStr).join(newStr)
        : original.replace(oldStr, newStr);
      await fs.writeFile(targetPath, updated, 'utf8');

      const relNormalized = path
        .relative(ctx.workspaceDir, targetPath)
        .replace(/\\/g, '/');
      ctx.cache?.invalidateOnMutation('edit_file');
      await recordCollabFileTouch(
        ctx.workspaceDir,
        'chatgpt',
        'edit',
        relNormalized,
      );

      const durationMs = Math.round((performance.now() - started) * 100) / 100;
      ctx.cache?.recordExecution(
        'edit_file',
        ctx.cache.getVariant(),
        durationMs,
        'bypass',
      );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                edited: relNormalized,
                replacements: replaceAll ? count : 1,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'apply_patch': {
      const started = performance.now();
      const patchText = args.patch;
      if (typeof patchText !== 'string' || !patchText.trim()) {
        throw new Error('Argument "patch" must be a non-empty string.');
      }

      const summary = await applyCodexPatch(patchText, (relPath) =>
        resolveSafeWorkspacePath(ctx.workspaceDir, relPath),
      );
      ctx.cache?.invalidateOnMutation('apply_patch');

      for (const item of summary.applied) {
        await recordCollabFileTouch(
          ctx.workspaceDir,
          'chatgpt',
          item.type === 'delete' ? 'delete' : 'patch',
          item.movedTo ?? item.path,
        );
      }

      const durationMs = Math.round((performance.now() - started) * 100) / 100;
      ctx.cache?.recordExecution(
        'apply_patch',
        ctx.cache.getVariant(),
        durationMs,
        'bypass',
      );

      return {
        content: [{type: 'text', text: JSON.stringify(summary, null, 2)}],
      };
    }

    case 'delete_path': {
      const started = performance.now();
      const relPath = args.path;
      const recursive = args.recursive === true;
      if (typeof relPath !== 'string' || !relPath.trim()) {
        throw new Error('Argument "path" must be a non-empty string.');
      }
      const targetPath = resolveSafeWorkspacePath(ctx.workspaceDir, relPath);
      const relNormalized = path
        .relative(ctx.workspaceDir, targetPath)
        .replace(/\\/g, '/');

      if (PROTECTED_DELETE_BASENAMES.has(relNormalized)) {
        throw new Error(
          `Deleting core config file "${relNormalized}" is blocked for workspace safety.`,
        );
      }
      const stat = await fs.stat(targetPath);
      if (stat.isDirectory() && !recursive) {
        const children = await fs.readdir(targetPath);
        if (children.length > 0) {
          throw new Error(
            `Directory "${relNormalized}" is not empty. Pass recursive=true to delete it.`,
          );
        }
      }
      await fs.rm(targetPath, {recursive: stat.isDirectory(), force: false});
      ctx.cache?.invalidateOnMutation('delete_path');
      await recordCollabFileTouch(
        ctx.workspaceDir,
        'chatgpt',
        'delete',
        relNormalized,
      );

      const durationMs = Math.round((performance.now() - started) * 100) / 100;
      ctx.cache?.recordExecution(
        'delete_path',
        ctx.cache.getVariant(),
        durationMs,
        'bypass',
      );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {deleted: relNormalized, type: stat.isDirectory() ? 'directory' : 'file'},
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'list_dir': {
      const relDir = typeof args.path === 'string' ? args.path : '.';
      const includeHidden = args.include_hidden === true;
      const depth =
        typeof args.depth === 'number' && args.depth >= 1
          ? Math.min(Math.floor(args.depth), 5)
          : 1;
      const maxEntries =
        typeof args.max_entries === 'number' && args.max_entries > 0
          ? Math.min(Math.floor(args.max_entries), 400)
          : 100;

      const targetDir = resolveSafeWorkspacePath(ctx.workspaceDir, relDir, {
        allowRoot: true,
      });
      const dirStat = await fs.stat(targetDir);
      if (!dirStat.isDirectory()) {
        throw new Error(`"${relDir}" is not a directory.`);
      }

      const cacheKey = `list_dir:${targetDir}:${depth}:${includeHidden}:${maxEntries}`;
      const fingerprint = depth === 1 ? `${dirStat.mtimeMs}` : undefined;

      const {value, cacheHit, durationMs, variant} = await runCachedOrDirect(
        ctx,
        'list_dir',
        cacheKey,
        fingerprint,
        async () => {
          const skipDirs = new Set([
            'node_modules',
            '.git',
            '.next',
            '.next-dev',
            'dist',
            'coverage',
          ]);

          if (depth === 1) {
            const entries = await fs.readdir(targetDir, {withFileTypes: true});
            const items: Array<{
              name: string;
              type: 'file' | 'directory';
              sizeBytes: number;
            }> = [];
            for (const entry of entries) {
              if (!includeHidden && entry.name.startsWith('.')) continue;
              if (skipDirs.has(entry.name)) continue;
              const fullPath = path.join(targetDir, entry.name);
              let sizeBytes = 0;
              if (entry.isFile()) {
                try {
                  sizeBytes = (await fs.stat(fullPath)).size;
                } catch {
                  sizeBytes = 0;
                }
              }
              items.push({
                name: entry.name,
                type: entry.isDirectory() ? 'directory' : 'file',
                sizeBytes,
              });
            }
            items.sort((a, b) => {
              if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
              return a.name.localeCompare(b.name);
            });
            return {
              directory:
                path.relative(ctx.workspaceDir, targetDir).replace(/\\/g, '/') || '.',
              depth: 1,
              total: items.length,
              entries: items.slice(0, maxEntries),
            };
          }

          const entries: Array<{path: string; type: 'file' | 'directory'}> = [];
          const treeLines: string[] = [];
          let truncated = false;

          async function walkTree(dir: string, currentDepth: number, prefix: string): Promise<void> {
            if (currentDepth > depth || truncated) return;
            const raw = await fs.readdir(dir, {withFileTypes: true});
            const visible = raw
              .filter((e) => {
                if (!includeHidden && e.name.startsWith('.')) return false;
                if (e.isDirectory() && skipDirs.has(e.name)) return false;
                return true;
              })
              .sort((a, b) => {
                if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
                return a.name.localeCompare(b.name);
              });

            for (let i = 0; i < visible.length; i++) {
              if (entries.length >= maxEntries) {
                truncated = true;
                return;
              }
              const entry = visible[i];
              const isLast = i === visible.length - 1;
              const full = path.join(dir, entry.name);
              const rel = path.relative(targetDir, full).replace(/\\/g, '/');
              const isDir = entry.isDirectory();
              entries.push({path: rel, type: isDir ? 'directory' : 'file'});
              treeLines.push(
                `${prefix}${isLast ? '└── ' : '├── '}${entry.name}${isDir ? '/' : ''}`,
              );
              if (isDir && currentDepth < depth) {
                await walkTree(full, currentDepth + 1, `${prefix}${isLast ? '    ' : '│   '}`);
              }
            }
          }

          await walkTree(targetDir, 1, '');
          return {
            directory:
              path.relative(ctx.workspaceDir, targetDir).replace(/\\/g, '/') || '.',
            depth,
            total: entries.length,
            truncated,
            tree: treeLines.join('\n'),
            entries,
          };
        },
      );

      return {
        meta: {cacheHit, variant, durationMs},
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {...value, _cache: {hit: cacheHit, variant, durationMs}},
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'glob_files': {
      const pattern = args.pattern;
      if (typeof pattern !== 'string' || !pattern.trim()) {
        throw new Error('Argument "pattern" must be a non-empty string.');
      }
      const relRoot = typeof args.path === 'string' ? args.path : '.';
      const maxResults =
        typeof args.max_results === 'number' && args.max_results > 0
          ? Math.min(Math.floor(args.max_results), 300)
          : 100;

      const targetRoot = resolveSafeWorkspacePath(ctx.workspaceDir, relRoot, {
        allowRoot: true,
      });
      const cacheKey = `glob_files:${targetRoot}:${pattern}:${maxResults}`;

      const {value, cacheHit, durationMs, variant} = await runCachedOrDirect(
        ctx,
        'glob_files',
        cacheKey,
        undefined,
        async () => {
          const files = await walkWorkspaceFiles(ctx.workspaceDir, targetRoot, {
            skipHeavyDirs: true,
          });
          const matcher = globToRegExp(
            pattern.includes('/') ? pattern : `**/${pattern}`,
          );
          const matched = files.filter((f) => matcher.test(f));
          return {
            pattern,
            totalMatched: matched.length,
            files: matched.slice(0, maxResults),
            truncated: matched.length > maxResults,
          };
        },
      );

      return {
        meta: {cacheHit, variant, durationMs},
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {...value, _cache: {hit: cacheHit, variant, durationMs}},
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'grep_files': {
      const pattern = args.pattern;
      if (typeof pattern !== 'string' || !pattern.trim()) {
        throw new Error('Argument "pattern" must be a non-empty string.');
      }
      const relRoot = typeof args.path === 'string' ? args.path : '.';
      const globFilter =
        typeof args.glob === 'string' && args.glob.trim()
          ? args.glob.trim()
          : undefined;
      const caseInsensitive = args.case_insensitive === true;
      const maxResults =
        typeof args.max_results === 'number' && args.max_results > 0
          ? Math.min(Math.floor(args.max_results), 200)
          : 50;

      const targetDir = resolveSafeWorkspacePath(ctx.workspaceDir, relRoot, {
        allowRoot: true,
      });
      const cacheKey = `grep_files:${targetDir}:${pattern}:${globFilter ?? ''}:${caseInsensitive}:${maxResults}`;

      const {value, cacheHit, durationMs, variant} = await runCachedOrDirect(
        ctx,
        'grep_files',
        cacheKey,
        undefined,
        () =>
          searchWorkspaceGrep({
            workspaceDir: ctx.workspaceDir,
            targetDir,
            pattern,
            globFilter,
            caseInsensitive,
            maxResults,
            skipHeavyDirs: true,
          }),
      );

      return {
        meta: {cacheHit, variant, durationMs},
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {...value, _cache: {hit: cacheHit, variant, durationMs}},
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'exec_command': {
      const started = performance.now();
      const command = args.command;
      if (typeof command !== 'string' || !command.trim()) {
        throw new Error('Argument "command" must be a non-empty string.');
      }
      const relCwd = typeof args.cwd === 'string' ? args.cwd : '.';
      const resolvedCwd = resolveSafeWorkspacePath(ctx.workspaceDir, relCwd, {
        allowRoot: true,
      });

      const res = await runExecCommand({
        command,
        cwd: resolvedCwd,
        yieldTimeMs:
          typeof args.yield_time_ms === 'number'
            ? args.yield_time_ms
            : undefined,
        timeout_ms: undefined,
        timeoutMs:
          typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
      } as {
        command: string;
        cwd: string;
        yieldTimeMs?: number;
        timeoutMs?: number;
      });

      ctx.cache?.invalidateOnMutation('exec_command');
      ctx.cache?.recordExecution(
        'exec_command',
        ctx.cache.getVariant(),
        Math.round((performance.now() - started) * 100) / 100,
        'bypass',
      );

      return {
        content: [{type: 'text', text: JSON.stringify(res, null, 2)}],
      };
    }

    case 'write_stdin': {
      const sessionId = args.session_id;
      if (typeof sessionId !== 'string' || !sessionId.trim()) {
        throw new Error('Argument "session_id" must be a non-empty string.');
      }
      const chars = typeof args.chars === 'string' ? args.chars : undefined;
      const yieldTimeMs =
        typeof args.yield_time_ms === 'number' ? args.yield_time_ms : undefined;

      const res = await sendWriteStdin({sessionId, chars, yieldTimeMs});
      return {
        content: [{type: 'text', text: JSON.stringify(res, null, 2)}],
      };
    }

    case 'git_info': {
      const mode =
        args.mode === 'status' ||
        args.mode === 'diff' ||
        args.mode === 'log' ||
        args.mode === 'summary'
          ? args.mode
          : 'summary';
      const relPath =
        typeof args.path === 'string' && args.path.trim()
          ? args.path.trim()
          : undefined;
      const staged = args.staged === true;
      const limit =
        typeof args.limit === 'number' && args.limit > 0
          ? Math.min(Math.floor(args.limit), 50)
          : mode === 'summary'
            ? 5
            : 10;

      const scopedPath = relPath
        ? path
            .relative(
              ctx.workspaceDir,
              resolveSafeWorkspacePath(ctx.workspaceDir, relPath),
            )
            .replace(/\\/g, '/')
        : undefined;

      const cacheKey = `git_info:${ctx.workspaceDir}:${mode}:${staged}:${limit}:${scopedPath ?? 'all'}`;
      const {value, cacheHit, durationMs, variant} = await runCachedOrDirect(
        ctx,
        'git_info',
        cacheKey,
        undefined,
        async () => {
          try {
            if (mode === 'status') {
              const {stdout} = await execFileAsync(
                'git',
                ['status', '--short', '--branch'],
                {cwd: ctx.workspaceDir, timeout: 5000},
              );
              return {
                mode,
                isGitRepo: true,
                status: stdout.trim() || '(clean working tree)',
              };
            }
            if (mode === 'diff') {
              const gitArgs = ['diff'];
              if (staged) gitArgs.push('--cached');
              if (scopedPath) gitArgs.push('--', scopedPath);
              const {stdout} = await execFileAsync('git', gitArgs, {
                cwd: ctx.workspaceDir,
                timeout: 5000,
                maxBuffer: 256 * 1024,
              });
              return {
                mode,
                isGitRepo: true,
                staged,
                path: scopedPath ?? 'all',
                diff: stdout.trim() || '(no diff)',
              };
            }
            if (mode === 'log') {
              const gitArgs = [
                'log',
                `-n`,
                String(limit),
                '--pretty=format:%h %ad %an — %s',
                '--date=short',
              ];
              if (scopedPath) gitArgs.push('--', scopedPath);
              const {stdout} = await execFileAsync('git', gitArgs, {
                cwd: ctx.workspaceDir,
                timeout: 5000,
              });
              return {
                mode,
                isGitRepo: true,
                commits: stdout.trim() ? stdout.trim().split('\n') : [],
              };
            }

            // summary: status + recent commits
            const statusOut = await execFileAsync(
              'git',
              ['status', '--short', '--branch'],
              {cwd: ctx.workspaceDir, timeout: 5000},
            );
            let commits: string[] = [];
            try {
              const logOut = await execFileAsync(
                'git',
                [
                  'log',
                  '-n',
                  String(limit),
                  '--pretty=format:%h %ad %an — %s',
                  '--date=short',
                ],
                {cwd: ctx.workspaceDir, timeout: 5000},
              );
              commits = logOut.stdout.trim()
                ? logOut.stdout.trim().split('\n')
                : [];
            } catch {
              // Empty repo without commits yet.
            }
            return {
              mode: 'summary',
              isGitRepo: true,
              status: statusOut.stdout.trim() || '(clean working tree)',
              recentCommits: commits,
            };
          } catch (err) {
            return {
              mode,
              isGitRepo: false,
              error: err instanceof Error ? err.message : 'Git unavailable.',
            };
          }
        },
      );

      return {
        meta: {cacheHit, variant, durationMs},
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {...value, _cache: {hit: cacheHit, variant, durationMs}},
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'install_packages': {
      const started = performance.now();
      const action = args.action === 'remove' ? 'remove' : 'install';
      const dev = args.dev === true;
      const timeoutMs =
        typeof args.timeout_ms === 'number' && args.timeout_ms >= 5000
          ? Math.min(Math.floor(args.timeout_ms), 180_000)
          : 120_000;

      const rawPkgs = Array.isArray(args.packages) ? args.packages : [];
      if (action === 'remove' && rawPkgs.length === 0) {
        throw new Error('Argument "packages" must be non-empty when action="remove".');
      }
      if (rawPkgs.length > 25) {
        throw new Error('At most 25 packages can be processed per call.');
      }

      const pkgRegex =
        /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-z0-9^~>=<.*+-]+)?$/i;
      const packages = rawPkgs.map((p) => {
        if (typeof p !== 'string' || !pkgRegex.test(p.trim())) {
          throw new Error(`Invalid package specifier: "${String(p)}"`);
        }
        return p.trim();
      });

      let manager: 'npm' | 'bun' =
        args.manager === 'bun' ? 'bun' : args.manager === 'npm' ? 'npm' : 'npm';
      if (args.manager === undefined || args.manager === 'auto') {
        try {
          await fs.access(path.join(ctx.workspaceDir, 'bun.lock'));
          manager = 'bun';
        } catch {
          manager = 'npm';
        }
      }

      let cmdArgs: string[];
      if (manager === 'bun') {
        if (action === 'remove') {
          cmdArgs = ['remove', ...packages];
        } else if (packages.length === 0) {
          cmdArgs = ['install'];
        } else {
          cmdArgs = ['add', ...(dev ? ['-d'] : []), ...packages];
        }
      } else {
        if (action === 'remove') {
          cmdArgs = ['uninstall', ...packages];
        } else if (packages.length === 0) {
          cmdArgs = ['install'];
        } else {
          cmdArgs = ['install', ...(dev ? ['-D'] : []), ...packages];
        }
      }

      const safeEnv = buildSanitizedEnv(process.env);
      const {stdout, stderr} = await execFileAsync(manager, cmdArgs, {
        cwd: ctx.workspaceDir,
        env: safeEnv,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      });

      ctx.cache?.invalidateOnMutation('install_packages');
      const durationMs = Math.round((performance.now() - started) * 100) / 100;
      const combined = `${stdout}\n${stderr}`.trim();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                manager,
                command: `${manager} ${cmdArgs.join(' ')}`,
                durationMs,
                output:
                  combined.length > 6000
                    ? `...(truncated)\n${combined.slice(-6000)}`
                    : combined,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'http_local': {
      const result = await runLocalHttpRequest({
        path: typeof args.path === 'string' ? args.path : '/',
        port: typeof args.port === 'number' ? args.port : 3000,
        method: typeof args.method === 'string' ? args.method : 'GET',
        headers:
          args.headers && typeof args.headers === 'object' && !Array.isArray(args.headers)
            ? (args.headers as Record<string, string>)
            : undefined,
        body: args.body,
        timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
      });
      return {
        content: [{type: 'text', text: JSON.stringify(result, null, 2)}],
      };
    }

    case 'fetch_url': {
      const url = args.url;
      if (typeof url !== 'string' || !url.trim()) {
        throw new Error('Argument "url" must be a non-empty string.');
      }
      const result = await fetchPublicUrl({
        url,
        maxChars: typeof args.max_chars === 'number' ? args.max_chars : undefined,
        timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
      });
      return {
        content: [{type: 'text', text: JSON.stringify(result, null, 2)}],
      };
    }

    case 'view_image': {
      const relPath = args.path;
      if (typeof relPath !== 'string' || !relPath.trim()) {
        throw new Error('Argument "path" must be a non-empty string.');
      }
      const targetPath = resolveSafeWorkspacePath(ctx.workspaceDir, relPath);
      const ext = path.extname(targetPath).toLowerCase();
      const mimeType = IMAGE_MIME_MAP[ext];
      if (!mimeType) {
        throw new Error(
          `Unsupported image extension "${ext}". Supported: ${Object.keys(IMAGE_MIME_MAP).join(', ')}`,
        );
      }
      const stat = await fs.stat(targetPath);
      if (stat.size > 4 * 1024 * 1024) {
        throw new Error('Image exceeds 4 MB MCP limit.');
      }
      const buf = await fs.readFile(targetPath);
      return {
        content: [
          {
            type: 'image',
            data: buf.toString('base64'),
            mimeType,
          },
          {
            type: 'text',
            text: JSON.stringify(
              {
                path: path
                  .relative(ctx.workspaceDir, targetPath)
                  .replace(/\\/g, '/'),
                mimeType,
                sizeBytes: stat.size,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'collab': {
      const action =
        args.action === 'send' || args.action === 'update_plan'
          ? args.action
          : 'read';

      if (action === 'update_plan') {
        const rawSteps = args.steps;
        if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
          throw new Error('Argument "steps" must be a non-empty array when action="update_plan".');
        }
        const normalizedSteps = rawSteps.map((item) => {
          if (!item || typeof item !== 'object') {
            throw new Error('Each plan step must be an object.');
          }
          const rec = item as {step?: unknown; status?: unknown};
          if (typeof rec.step !== 'string' || !rec.step.trim()) {
            throw new Error('Each step must have a non-empty "step" string.');
          }
          const status: PlanStepStatus =
            rec.status === 'in_progress' || rec.status === 'completed'
              ? rec.status
              : 'pending';
          return {step: rec.step.trim(), status};
        });

        const plan = await updateSharedPlan(ctx.workspaceDir, {
          actor: sanitizeSender(args.sender),
          explanation:
            typeof args.explanation === 'string' ? args.explanation : undefined,
          steps: normalizedSteps,
        });
        return {
          content: [{type: 'text', text: JSON.stringify(plan, null, 2)}],
        };
      }

      if (action === 'send') {
        const topic = args.topic;
        const message = args.message;
        if (typeof topic !== 'string' || !topic.trim()) {
          throw new Error('Argument "topic" must be a non-empty string when action="send".');
        }
        if (typeof message !== 'string' || !message.trim()) {
          throw new Error('Argument "message" must be a non-empty string when action="send".');
        }
        const rawStatus = args.status;
        const status: CollabMessageStatus =
          rawStatus === 'question' ||
          rawStatus === 'handoff' ||
          rawStatus === 'done'
            ? rawStatus
            : 'info';
        const relatedFiles = Array.isArray(args.related_files)
          ? args.related_files.filter((x): x is string => typeof x === 'string')
          : [];

        const entry = await postCollabMessage(ctx.workspaceDir, {
          sender: sanitizeSender(args.sender),
          topic,
          message,
          status,
          relatedFiles,
        });
        return {
          content: [{type: 'text', text: JSON.stringify(entry, null, 2)}],
        };
      }

      const limit =
        typeof args.limit === 'number' && args.limit > 0
          ? Math.min(Math.floor(args.limit), 100)
          : 20;
      const includePlan = args.include_plan !== false;
      const includeRecentEdits = args.include_recent_edits !== false;
      const board = await readCollabBoard(ctx.workspaceDir);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                totalMessages: board.messages.length,
                messages: board.messages.slice(-limit),
                ...(includePlan ? {plan: board.plan} : {}),
                ...(includeRecentEdits
                  ? {recentEdits: board.recentEdits.slice(0, 15)}
                  : {}),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'move_path': {
      const started = performance.now();
      const fromRel = args.from;
      const toRel = args.to;
      const overwrite = args.overwrite === true;

      if (typeof fromRel !== 'string' || !fromRel.trim()) {
        throw new Error('Argument "from" must be a non-empty string.');
      }
      if (typeof toRel !== 'string' || !toRel.trim()) {
        throw new Error('Argument "to" must be a non-empty string.');
      }

      const srcPath = resolveSafeWorkspacePath(ctx.workspaceDir, fromRel);
      const dstPath = resolveSafeWorkspacePath(ctx.workspaceDir, toRel);
      const srcNormalized = path
        .relative(ctx.workspaceDir, srcPath)
        .replace(/\\/g, '/');
      const dstNormalized = path
        .relative(ctx.workspaceDir, dstPath)
        .replace(/\\/g, '/');

      if (PROTECTED_DELETE_BASENAMES.has(srcNormalized)) {
        throw new Error(
          `Moving core config file "${srcNormalized}" is blocked for workspace safety.`,
        );
      }
      if (srcPath === dstPath) {
        throw new Error('Source and destination paths are identical.');
      }

      await fs.access(srcPath);
      if (!overwrite) {
        let dstExists = false;
        try {
          await fs.access(dstPath);
          dstExists = true;
        } catch {
          dstExists = false;
        }
        if (dstExists) {
          throw new Error(
            `Destination "${dstNormalized}" already exists. Pass overwrite=true to replace it.`,
          );
        }
      }

      await fs.mkdir(path.dirname(dstPath), {recursive: true});
      await fs.rename(srcPath, dstPath);
      ctx.cache?.invalidateOnMutation('move_path');
      await recordCollabFileTouch(
        ctx.workspaceDir,
        'chatgpt',
        'patch',
        dstNormalized,
      );

      const durationMs = Math.round((performance.now() - started) * 100) / 100;
      ctx.cache?.recordExecution(
        'move_path',
        ctx.cache.getVariant(),
        durationMs,
        'bypass',
      );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {moved: {from: srcNormalized, to: dstNormalized}, durationMs},
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'check_project': {
      const started = performance.now();
      const timeoutMs =
        typeof args.timeout_ms === 'number' && args.timeout_ms >= 5000
          ? Math.min(Math.floor(args.timeout_ms), 180_000)
          : 120_000;

      let scripts: Record<string, string> = {};
      try {
        const rawPkg = await fs.readFile(
          path.join(ctx.workspaceDir, 'package.json'),
          'utf8',
        );
        const parsedPkg = JSON.parse(rawPkg) as {
          scripts?: Record<string, string>;
        };
        if (parsedPkg.scripts && typeof parsedPkg.scripts === 'object') {
          scripts = parsedPkg.scripts;
        }
      } catch {
        throw new Error('package.json not found in workspace root.');
      }

      const allowedChecks = new Set(['build', 'lint', 'test', 'typecheck']);
      const requested =
        Array.isArray(args.checks) && args.checks.length > 0
          ? args.checks.filter(
              (c): c is string =>
                typeof c === 'string' && allowedChecks.has(c),
            )
          : ['build', 'lint', 'test'].filter((name) => Boolean(scripts[name]));

      if (requested.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  durationMs: 0,
                  message:
                    'No matching build/lint/test scripts found in package.json.',
                  availableScripts: Object.keys(scripts),
                  results: [],
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      const results: Array<{
        check: string;
        command: string;
        ok: boolean;
        skipped?: boolean;
        exitCode: number | null;
        durationMs: number;
        output: string;
      }> = [];

      const safeEnv = buildSanitizedEnv(process.env);
      const maxOutChars = 8000;

      for (const checkName of requested) {
        const checkStart = performance.now();
        let bin = 'npm';
        let cmdArgs: string[];
        let displayCmd: string;

        if (scripts[checkName]) {
          cmdArgs = ['run', checkName];
          displayCmd = `npm run ${checkName}`;
        } else if (checkName === 'typecheck') {
          bin = 'npx';
          cmdArgs = ['--no-install', 'tsc', '--noEmit'];
          displayCmd = 'npx --no-install tsc --noEmit';
        } else {
          results.push({
            check: checkName,
            command: `npm run ${checkName}`,
            ok: true,
            skipped: true,
            exitCode: 0,
            durationMs: 0,
            output: `Script "${checkName}" is not defined in package.json.`,
          });
          continue;
        }

        try {
          const {stdout, stderr} = await execFileAsync(bin, cmdArgs, {
            cwd: ctx.workspaceDir,
            env: safeEnv,
            timeout: timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
          });
          const combined = `${stdout}${stderr}`.trim();
          results.push({
            check: checkName,
            command: displayCmd,
            ok: true,
            exitCode: 0,
            durationMs: Math.round((performance.now() - checkStart) * 100) / 100,
            output:
              combined.length > maxOutChars
                ? `...(truncated)\n${combined.slice(-maxOutChars)}`
                : combined,
          });
        } catch (err) {
          const execErr = err as {
            code?: number | string;
            stdout?: string;
            stderr?: string;
            message?: string;
          };
          const combined =
            `${execErr.stdout ?? ''}\n${execErr.stderr ?? ''}`.trim() ||
            execErr.message ||
            'Check failed.';
          results.push({
            check: checkName,
            command: displayCmd,
            ok: false,
            exitCode: typeof execErr.code === 'number' ? execErr.code : 1,
            durationMs: Math.round((performance.now() - checkStart) * 100) / 100,
            output:
              combined.length > maxOutChars
                ? `...(truncated)\n${combined.slice(-maxOutChars)}`
                : combined,
          });
        }
      }

      const allOk = results.every((r) => r.ok);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: allOk,
                durationMs:
                  Math.round((performance.now() - started) * 100) / 100,
                results,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'preview_page': {
      const routePath = typeof args.path === 'string' ? args.path : '/';
      const port = typeof args.port === 'number' ? args.port : 3000;
      const viewport: PreviewViewport =
        args.viewport === 'mobile' ? 'mobile' : 'desktop';
      const waitMs = typeof args.wait_ms === 'number' ? args.wait_ms : 600;
      const fullPage = args.full_page === true;
      const includeScreenshot = args.include_screenshot !== false;
      const actions = validatePreviewActions(args.actions);

      const preview = await captureLocalPagePreview({
        path: routePath,
        port,
        viewport,
        waitMs,
        fullPage,
        includeScreenshot,
        actions,
      });

      const content: Array<
        | {type: 'text'; text: string}
        | {type: 'image'; data: string; mimeType: string}
      > = [];
      if (preview.screenshotBase64) {
        content.push({
          type: 'image',
          data: preview.screenshotBase64,
          mimeType: 'image/png',
        });
      }
      content.push({
        type: 'text',
        text: JSON.stringify(
          {
            url: preview.url,
            viewport: preview.viewport,
            title: preview.title,
            horizontalOverflow: preview.horizontalOverflow,
            actionsExecuted: preview.actionsExecuted,
            consoleOutput: preview.consoleOutput,
            failedNetworkRequests: preview.failedNetworkRequests,
            screenshotBytes: preview.screenshotBytes,
            durationMs: preview.durationMs,
          },
          null,
          2,
        ),
      });

      return {content};
    }

    default:
      return {
        isError: true,
        content: [{type: 'text', text: `Unknown tool: ${name}`}],
      };
  }
}

export interface HandleMcpOutput {
  status: number;
  body: JsonRpcResponse | null;
  methodName: string;
  toolName?: string;
  cacheHit?: boolean;
}

export async function handleMcpJsonRpc(
  rawPayload: unknown,
  ctx: McpContext,
): Promise<HandleMcpOutput> {
  if (
    !rawPayload ||
    typeof rawPayload !== 'object' ||
    Array.isArray(rawPayload)
  ) {
    return {
      status: 400,
      methodName: 'invalid',
      body: makeError(null, -32600, 'Invalid Request: expected JSON object.'),
    };
  }

  const req = rawPayload as Partial<JsonRpcRequest>;
  const id = req.id !== undefined ? req.id : null;

  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string' || !req.method) {
    return {
      status: 400,
      methodName: String(req.method ?? 'invalid'),
      body: makeError(id, -32600, 'Invalid JSON-RPC 2.0 request envelope.'),
    };
  }

  const isNotification = req.id === undefined;

  if (isNotification || req.method.startsWith('notifications/')) {
    return {
      status: 202,
      methodName: req.method,
      body: null,
    };
  }

  const params =
    req.params && typeof req.params === 'object' && !Array.isArray(req.params)
      ? req.params
      : {};

  switch (req.method) {
    case 'initialize': {
      return {
        status: 200,
        methodName: 'initialize',
        body: makeSuccess(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {listChanged: false},
            resources: {subscribe: false, listChanged: false},
            prompts: {listChanged: false},
          },
          serverInfo: MCP_SERVER_INFO,
          instructions:
            'RelayMCP server with 19 unified coding, browser preview, local/public HTTP, and collaboration tools on workspace root. Use read_file (path or paths[]), list_dir (depth 1..5), preview_page (with optional actions[]), check_project, git_info, http_local, fetch_url, and collab.',
        }),
      };
    }

    case 'ping': {
      return {
        status: 200,
        methodName: 'ping',
        body: makeSuccess(id, {}),
      };
    }

    case 'tools/list': {
      return {
        status: 200,
        methodName: 'tools/list',
        body: makeSuccess(id, {
          tools: MCP_TOOLS.map(({name, description, inputSchema}) => ({
            name,
            description,
            inputSchema,
          })),
        }),
      };
    }

    case 'tools/call': {
      const toolName = params.name;
      if (typeof toolName !== 'string' || !toolName) {
        return {
          status: 400,
          methodName: 'tools/call',
          body: makeError(id, -32602, 'Invalid params: "name" is required.'),
        };
      }
      const toolExists = MCP_TOOLS.some((t) => t.name === toolName);
      if (!toolExists) {
        return {
          status: 404,
          methodName: 'tools/call',
          toolName,
          body: makeError(id, -32602, `Unknown tool "${toolName}".`),
        };
      }
      const rawArgs =
        params.arguments &&
        typeof params.arguments === 'object' &&
        !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};

      try {
        const result = await executeTool(toolName, rawArgs, ctx);
        const {meta, ...wireResult} = result;
        return {
          status: 200,
          methodName: 'tools/call',
          toolName,
          cacheHit: meta?.cacheHit ?? false,
          body: makeSuccess(id, wireResult),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Tool execution error';
        return {
          status: 200,
          methodName: 'tools/call',
          toolName,
          body: makeSuccess(id, {
            isError: true,
            content: [{type: 'text', text: msg}],
          }),
        };
      }
    }

    case 'resources/list': {
      return {
        status: 200,
        methodName: 'resources/list',
        body: makeSuccess(id, {resources: MCP_RESOURCES}),
      };
    }

    case 'resources/read': {
      const uri = params.uri;
      if (typeof uri !== 'string' || !uri) {
        return {
          status: 400,
          methodName: 'resources/read',
          body: makeError(id, -32602, 'Invalid params: "uri" is required.'),
        };
      }
      if (uri === 'mcp://tunnel/status') {
        return {
          status: 200,
          methodName: 'resources/read',
          body: makeSuccess(id, {
            contents: [
              {
                uri,
                mimeType: 'application/json',
                text: JSON.stringify(ctx.getTunnelSnapshot(), null, 2),
              },
            ],
          }),
        };
      }
      if (uri === 'mcp://collab/board') {
        const board = await readCollabBoard(ctx.workspaceDir);
        return {
          status: 200,
          methodName: 'resources/read',
          body: makeSuccess(id, {
            contents: [
              {
                uri,
                mimeType: 'application/json',
                text: JSON.stringify(board, null, 2),
              },
            ],
          }),
        };
      }
      if (uri === 'mcp://cache/stats') {
        return {
          status: 200,
          methodName: 'resources/read',
          body: makeSuccess(id, {
            contents: [
              {
                uri,
                mimeType: 'application/json',
                text: JSON.stringify(
                  ctx.cache?.getStats() ?? {activeVariant: 'A', entryCount: 0},
                  null,
                  2,
                ),
              },
            ],
          }),
        };
      }
      return {
        status: 404,
        methodName: 'resources/read',
        body: makeError(id, -32602, `Resource not found: ${uri}`),
      };
    }

    case 'prompts/list': {
      return {
        status: 200,
        methodName: 'prompts/list',
        body: makeSuccess(id, {prompts: []}),
      };
    }

    default: {
      return {
        status: 404,
        methodName: req.method,
        body: makeError(id, -32601, `Method not found: ${req.method}`),
      };
    }
  }
}

export {clearCollabBoard};
