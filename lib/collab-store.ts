import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type CollabSender = 'chatgpt' | 'gemini' | 'user';
export type CollabMessageStatus = 'info' | 'question' | 'handoff' | 'done';
export type PlanStepStatus = 'pending' | 'in_progress' | 'completed';

export interface CollabMessage {
  id: string;
  timestamp: string;
  sender: CollabSender;
  topic: string;
  message: string;
  status: CollabMessageStatus;
  relatedFiles: string[];
}

export interface SharedPlanStep {
  step: string;
  status: PlanStepStatus;
}

export interface SharedPlanState {
  updatedAt: string | null;
  updatedBy: CollabSender | null;
  explanation: string | null;
  steps: SharedPlanStep[];
}

export interface CollabFileTouch {
  id: string;
  timestamp: string;
  actor: CollabSender;
  action: 'write' | 'edit' | 'patch' | 'delete';
  path: string;
}

export interface CollabBoardState {
  messages: CollabMessage[];
  plan: SharedPlanState;
  recentEdits: CollabFileTouch[];
}

const DEFAULT_BOARD: CollabBoardState = {
  messages: [],
  plan: {
    updatedAt: null,
    updatedBy: null,
    explanation: null,
    steps: [],
  },
  recentEdits: [],
};

export function getBoardFilePath(workspaceDir: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(path.resolve(workspaceDir))
    .digest('hex')
    .slice(0, 12);
  return path.join(os.tmpdir(), `relay-mcp-collab-${hash}.json`);
}

export async function readCollabBoard(
  workspaceDir: string,
): Promise<CollabBoardState> {
  const filePath = getBoardFilePath(workspaceDir);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CollabBoardState>;
    return {
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
      plan: parsed.plan ?? {...DEFAULT_BOARD.plan},
      recentEdits: Array.isArray(parsed.recentEdits) ? parsed.recentEdits : [],
    };
  } catch {
    return {
      messages: [],
      plan: {...DEFAULT_BOARD.plan},
      recentEdits: [],
    };
  }
}

async function writeCollabBoard(
  workspaceDir: string,
  board: CollabBoardState,
): Promise<void> {
  const filePath = getBoardFilePath(workspaceDir);
  await fs.mkdir(path.dirname(filePath), {recursive: true});
  await fs.writeFile(filePath, JSON.stringify(board, null, 2), 'utf8');
}

export async function postCollabMessage(
  workspaceDir: string,
  input: {
    sender: CollabSender;
    topic: string;
    message: string;
    status?: CollabMessageStatus;
    relatedFiles?: string[];
  },
): Promise<CollabMessage> {
  const board = await readCollabBoard(workspaceDir);
  const entry: CollabMessage = {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    sender: input.sender,
    topic: input.topic.trim() || 'geral',
    message: input.message.trim(),
    status: input.status ?? 'info',
    relatedFiles: Array.isArray(input.relatedFiles)
      ? input.relatedFiles.filter((f) => typeof f === 'string' && f.trim())
      : [],
  };
  board.messages.push(entry);
  if (board.messages.length > 100) {
    board.messages = board.messages.slice(-100);
  }
  await writeCollabBoard(workspaceDir, board);
  return entry;
}

export async function updateSharedPlan(
  workspaceDir: string,
  input: {
    actor: CollabSender;
    explanation?: string;
    steps: SharedPlanStep[];
  },
): Promise<SharedPlanState> {
  const board = await readCollabBoard(workspaceDir);
  board.plan = {
    updatedAt: new Date().toISOString(),
    updatedBy: input.actor,
    explanation: input.explanation?.trim() || null,
    steps: input.steps,
  };
  await writeCollabBoard(workspaceDir, board);
  return board.plan;
}

export async function recordCollabFileTouch(
  workspaceDir: string,
  actor: CollabSender,
  action: CollabFileTouch['action'],
  filePath: string,
): Promise<void> {
  const board = await readCollabBoard(workspaceDir);
  board.recentEdits.unshift({
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    actor,
    action,
    path: filePath,
  });
  if (board.recentEdits.length > 40) {
    board.recentEdits.length = 40;
  }
  await writeCollabBoard(workspaceDir, board);
}

export async function clearCollabBoard(workspaceDir: string): Promise<void> {
  await writeCollabBoard(workspaceDir, {
    messages: [],
    plan: {
      updatedAt: null,
      updatedBy: null,
      explanation: null,
      steps: [],
    },
    recentEdits: [],
  });
}
