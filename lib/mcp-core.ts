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
import {runExecCommand, sendWriteStdin} from './exec-sessions.ts';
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
      'Reads a UTF-8 file from the workspace root with optional 1-indexed line slicing and mtime-validated cache.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative file path from workspace root (e.g. app/page.tsx).',
        },
        start_line: {
          type: 'number',
          description: 'Optional 1-indexed start line.',
        },
        end_line: {
          type: 'number',
          description: 'Optional 1-indexed end line.',
        },
        numbered: {
          type: 'boolean',
          description: 'Prefix lines with line numbers (default true).',
        },
      },
      required: ['path'],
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
    name: 'delete_file',
    category: 'filesystem',
    cacheable: false,
    description:
      'Deletes a non-critical file inside the workspace root and invalidates caches.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path of the file to delete.',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_dir',
    category: 'filesystem',
    cacheable: true,
    description:
      'Lists files and directories inside the workspace root (cached by directory mtime).',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative directory path (defaults to "." workspace root).',
        },
        include_hidden: {
          type: 'boolean',
          description: 'Include dotfiles such as .mcp-collab (default false).',
        },
        max_entries: {
          type: 'number',
          description: 'Maximum entries to return (default 100).',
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
    name: 'git_status',
    category: 'execution',
    cacheable: true,
    description:
      'Inspects git working tree status and branch summary in the workspace root (short-TTL cached).',
    inputSchema: {
      type: 'object',
      properties: {
        short: {
          type: 'boolean',
          description: 'Use short status format (default true).',
        },
      },
    },
  },
  {
    name: 'git_diff',
    category: 'execution',
    cacheable: true,
    description:
      'Returns git diff for unstaged or staged changes, optionally scoped to a file path (cached).',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Optional relative file path filter.',
        },
        staged: {
          type: 'boolean',
          description: 'Inspect staged changes (--cached) instead of working tree.',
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
    name: 'update_plan',
    category: 'planning',
    cacheable: false,
    description:
      'Updates the shared engineering plan persisted outside the workspace (in os.tmpdir) for ChatGPT, Gemini, and the user.',
    inputSchema: {
      type: 'object',
      properties: {
        explanation: {
          type: 'string',
          description: 'Optional rationale for the plan update.',
        },
        steps: {
          type: 'array',
          description: 'Ordered array of { step, status } items.',
        },
        actor: {
          type: 'string',
          description: 'Actor updating plan: chatgpt | gemini | user.',
        },
      },
      required: ['steps'],
    },
  },
  {
    name: 'collab_send_message',
    category: 'collaboration',
    cacheable: false,
    description:
      'Posts a coordination message to the shared collaboration board persisted in os.tmpdir (zero files written to workspace).',
    inputSchema: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          description: 'Short subject or task name.',
        },
        message: {
          type: 'string',
          description: 'Message content, handoff note, or question for collaborator.',
        },
        sender: {
          type: 'string',
          description: 'Sender identity: chatgpt | gemini | user (default chatgpt).',
        },
        status: {
          type: 'string',
          description: 'Message status: info | question | handoff | done.',
        },
        related_files: {
          type: 'array',
          description: 'Optional list of file paths referenced.',
        },
      },
      required: ['topic', 'message'],
    },
  },
  {
    name: 'collab_read_messages',
    category: 'collaboration',
    cacheable: false,
    description:
      'Reads messages, shared plan, and recent file edits from the ChatGPT <-> Gemini collaboration board.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Maximum recent messages to return (default 20).',
        },
        include_plan: {
          type: 'boolean',
          description: 'Include current shared plan (default true).',
        },
        include_recent_edits: {
          type: 'boolean',
          description: 'Include recent workspace file edits (default true).',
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
      const relPath = args.path;
      if (typeof relPath !== 'string' || !relPath.trim()) {
        throw new Error('Argument "path" must be a non-empty string.');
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

    case 'delete_file': {
      const started = performance.now();
      const relPath = args.path;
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
      await fs.rm(targetPath, {force: false});
      ctx.cache?.invalidateOnMutation('delete_file');
      await recordCollabFileTouch(
        ctx.workspaceDir,
        'chatgpt',
        'delete',
        relNormalized,
      );

      const durationMs = Math.round((performance.now() - started) * 100) / 100;
      ctx.cache?.recordExecution(
        'delete_file',
        ctx.cache.getVariant(),
        durationMs,
        'bypass',
      );

      return {
        content: [
          {type: 'text', text: JSON.stringify({deleted: relNormalized}, null, 2)},
        ],
      };
    }

    case 'list_dir': {
      const relDir = typeof args.path === 'string' ? args.path : '.';
      const includeHidden = args.include_hidden === true;
      const maxEntries =
        typeof args.max_entries === 'number' && args.max_entries > 0
          ? Math.min(Math.floor(args.max_entries), 300)
          : 100;

      const targetDir = resolveSafeWorkspacePath(ctx.workspaceDir, relDir, {
        allowRoot: true,
      });
      const dirStat = await fs.stat(targetDir);
      if (!dirStat.isDirectory()) {
        throw new Error(`"${relDir}" is not a directory.`);
      }

      const cacheKey = `list_dir:${targetDir}:${includeHidden}:${maxEntries}`;
      const fingerprint = `${dirStat.mtimeMs}`;

      const {value, cacheHit, durationMs, variant} = await runCachedOrDirect(
        ctx,
        'list_dir',
        cacheKey,
        fingerprint,
        async () => {
          const entries = await fs.readdir(targetDir, {withFileTypes: true});
          const items: Array<{
            name: string;
            type: 'file' | 'directory';
            sizeBytes: number;
          }> = [];
          for (const entry of entries) {
            if (!includeHidden && entry.name.startsWith('.')) continue;
            if (entry.name === 'node_modules' || entry.name === '.git') continue;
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
            total: items.length,
            entries: items.slice(0, maxEntries),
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

    case 'git_status': {
      const short = args.short !== false;
      const cacheKey = `git_status:${ctx.workspaceDir}:${short}`;
      const {value, cacheHit, durationMs, variant} = await runCachedOrDirect(
        ctx,
        'git_status',
        cacheKey,
        undefined,
        async () => {
          try {
            const flags = short
              ? ['status', '--short', '--branch']
              : ['status'];
            const {stdout} = await execFileAsync('git', flags, {
              cwd: ctx.workspaceDir,
              timeout: 5000,
            });
            return {isGitRepo: true, output: stdout.trim() || '(clean working tree)'};
          } catch (err) {
            const msg =
              err instanceof Error ? err.message : 'Git unavailable.';
            return {isGitRepo: false, output: msg};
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

    case 'git_diff': {
      const relPath =
        typeof args.path === 'string' && args.path.trim()
          ? args.path.trim()
          : undefined;
      const staged = args.staged === true;
      const scopedPath = relPath
        ? path
            .relative(
              ctx.workspaceDir,
              resolveSafeWorkspacePath(ctx.workspaceDir, relPath),
            )
            .replace(/\\/g, '/')
        : undefined;

      const cacheKey = `git_diff:${ctx.workspaceDir}:${staged}:${scopedPath ?? 'all'}`;
      const {value, cacheHit, durationMs, variant} = await runCachedOrDirect(
        ctx,
        'git_diff',
        cacheKey,
        undefined,
        async () => {
          try {
            const gitArgs = ['diff'];
            if (staged) gitArgs.push('--cached');
            if (scopedPath) gitArgs.push('--', scopedPath);
            const {stdout} = await execFileAsync('git', gitArgs, {
              cwd: ctx.workspaceDir,
              timeout: 5000,
              maxBuffer: 256 * 1024,
            });
            return {
              staged,
              path: scopedPath ?? 'all',
              diff: stdout.trim() || '(no diff)',
            };
          } catch (err) {
            return {
              staged,
              path: scopedPath ?? 'all',
              diff: err instanceof Error ? err.message : 'Git diff unavailable.',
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

    case 'update_plan': {
      const rawSteps = args.steps;
      if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
        throw new Error('Argument "steps" must be a non-empty array.');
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
        actor: sanitizeSender(args.actor),
        explanation:
          typeof args.explanation === 'string' ? args.explanation : undefined,
        steps: normalizedSteps,
      });

      return {
        content: [{type: 'text', text: JSON.stringify(plan, null, 2)}],
      };
    }

    case 'collab_send_message': {
      const topic = args.topic;
      const message = args.message;
      if (typeof topic !== 'string' || !topic.trim()) {
        throw new Error('Argument "topic" must be a non-empty string.');
      }
      if (typeof message !== 'string' || !message.trim()) {
        throw new Error('Argument "message" must be a non-empty string.');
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

    case 'collab_read_messages': {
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
            'RelayMCP server with 16 native coding & collaboration tools on workspace root. Use collab_read_messages / collab_send_message to coordinate edits asynchronously via the shared board.',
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
