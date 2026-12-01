import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import crypto from 'node:crypto';

interface ExecSession {
  id: string;
  command: string;
  cwd: string;
  child: ChildProcessWithoutNullStreams;
  outputChunks: string[];
  outputBytes: number;
  exited: boolean;
  exitCode: number | null;
  startedAt: number;
}

const MAX_BUFFER_BYTES = 64 * 1024;
const MAX_SESSIONS = 12;

const globalForExec = globalThis as typeof globalThis & {
  __mcpExecSessions?: Map<string, ExecSession>;
};

function getSessions(): Map<string, ExecSession> {
  if (!globalForExec.__mcpExecSessions) {
    globalForExec.__mcpExecSessions = new Map<string, ExecSession>();
  }
  return globalForExec.__mcpExecSessions;
}

function killProcessTree(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): void {
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fallback to direct child kill if process group no longer exists.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore if already exited.
  }
}

export function cleanupAllExecSessions(): void {
  const sessions = getSessions();
  for (const [id, session] of sessions.entries()) {
    if (!session.exited) {
      killProcessTree(session.child, 'SIGTERM');
      const pid = session.child.pid;
      const child = session.child;
      setTimeout(() => {
        if (!session.exited && pid) {
          killProcessTree(child, 'SIGKILL');
        }
      }, 500).unref();
    }
    sessions.delete(id);
  }
}

export function buildSanitizedEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {NODE_ENV: sourceEnv.NODE_ENV};
  for (const [key, val] of Object.entries(sourceEnv)) {
    if (val === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper === 'GEMINI_API_KEY' ||
      upper.includes('SECRET') ||
      upper.includes('PASSWORD') ||
      upper.includes('PRIVATE_KEY') ||
      upper.endsWith('_TOKEN')
    ) {
      continue;
    }
    safe[key] = val;
  }
  return safe;
}

function appendChunk(session: ExecSession, text: string) {
  if (!text) return;
  const bytes = Buffer.byteLength(text, 'utf8');
  session.outputChunks.push(text);
  session.outputBytes += bytes;
  while (session.outputBytes > MAX_BUFFER_BYTES && session.outputChunks.length > 1) {
    const removed = session.outputChunks.shift();
    if (removed) {
      session.outputBytes -= Buffer.byteLength(removed, 'utf8');
    }
  }
}

function drainOutput(session: ExecSession): string {
  const combined = session.outputChunks.join('');
  session.outputChunks = [];
  session.outputBytes = 0;
  return combined;
}

export async function runExecCommand(input: {
  command: string;
  cwd: string;
  yieldTimeMs?: number;
  timeoutMs?: number;
}): Promise<{
  sessionId: string | null;
  exited: boolean;
  exitCode: number | null;
  output: string;
  durationMs: number;
}> {
  const sessions = getSessions();
  // Prune exited sessions if map grows
  if (sessions.size >= MAX_SESSIONS) {
    for (const [id, sess] of sessions.entries()) {
      if (sess.exited) sessions.delete(id);
    }
  }

  const yieldTimeMs = Math.min(Math.max(input.yieldTimeMs ?? 5000, 100), 30000);
  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? 15000, 500), 60000);
  const startedAt = Date.now();
  const id = crypto.randomBytes(6).toString('hex');

  const child = spawn('/bin/bash', ['-lc', input.command], {
    cwd: input.cwd,
    env: buildSanitizedEnv(process.env),
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const session: ExecSession = {
    id,
    command: input.command,
    cwd: input.cwd,
    child,
    outputChunks: [],
    outputBytes: 0,
    exited: false,
    exitCode: null,
    startedAt,
  };
  sessions.set(id, session);

  child.stdout.on('data', (buf: Buffer) => {
    appendChunk(session, buf.toString('utf8'));
  });
  child.stderr.on('data', (buf: Buffer) => {
    appendChunk(session, buf.toString('utf8'));
  });

  const exitPromise = new Promise<void>((resolve) => {
    child.on('close', (code) => {
      session.exited = true;
      session.exitCode = code;
      resolve();
    });
    child.on('error', (err) => {
      appendChunk(session, `\n[spawn error] ${err.message}\n`);
      session.exited = true;
      session.exitCode = 1;
      resolve();
    });
  });

  const killTimer = setTimeout(() => {
    if (!session.exited) {
      appendChunk(session, `\n[exec timeout after ${timeoutMs}ms]\n`);
      killProcessTree(child, 'SIGTERM');
      setTimeout(() => {
        if (!session.exited) {
          killProcessTree(child, 'SIGKILL');
        }
      }, 1000).unref();
    }
  }, timeoutMs);
  killTimer.unref();

  await Promise.race([
    exitPromise,
    new Promise<void>((resolve) => setTimeout(resolve, yieldTimeMs)),
  ]);

  if (session.exited) {
    clearTimeout(killTimer);
    sessions.delete(id);
  }

  return {
    sessionId: session.exited ? null : id,
    exited: session.exited,
    exitCode: session.exitCode,
    output: drainOutput(session),
    durationMs: Date.now() - startedAt,
  };
}

export async function sendWriteStdin(input: {
  sessionId: string;
  chars?: string;
  yieldTimeMs?: number;
}): Promise<{
  sessionId: string | null;
  exited: boolean;
  exitCode: number | null;
  output: string;
}> {
  const sessions = getSessions();
  const session = sessions.get(input.sessionId);
  if (!session) {
    throw new Error(`Active exec session "${input.sessionId}" not found.`);
  }

  if (input.chars && !session.exited) {
    session.child.stdin.write(input.chars);
  }

  const yieldTimeMs = Math.min(Math.max(input.yieldTimeMs ?? 800, 50), 10000);
  if (!session.exited) {
    await Promise.race([
      new Promise<void>((resolve) => {
        session.child.once('close', () => resolve());
      }),
      new Promise<void>((resolve) => setTimeout(resolve, yieldTimeMs)),
    ]);
  }

  const output = drainOutput(session);
  if (session.exited) {
    sessions.delete(input.sessionId);
  }

  return {
    sessionId: session.exited ? null : session.id,
    exited: session.exited,
    exitCode: session.exitCode,
    output,
  };
}
