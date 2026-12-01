import fs from 'node:fs/promises';
import path from 'node:path';

export interface PatchOperationResult {
  type: 'add' | 'update' | 'delete';
  path: string;
  movedTo?: string;
  hunksApplied?: number;
}

export interface ApplyPatchSummary {
  applied: PatchOperationResult[];
}

interface ParsedFilePatch {
  type: 'add' | 'update' | 'delete';
  filePath: string;
  moveTo?: string;
  addLines?: string[];
  hunks?: Array<{
    contextHeader?: string;
    lines: Array<{kind: ' ' | '-' | '+'; text: string}>;
  }>;
}

export function parseCodexPatch(patchText: string): ParsedFilePatch[] {
  const normalized = patchText.replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');

  let startIdx = rawLines.findIndex((l) => l.trim() === '*** Begin Patch');
  let endIdx = rawLines.findIndex((l) => l.trim() === '*** End Patch');

  if (startIdx === -1) {
    startIdx = -1;
    endIdx = rawLines.length;
  } else if (endIdx === -1 || endIdx <= startIdx) {
    throw new Error('Patch missing "*** End Patch" terminator.');
  }

  const lines = rawLines.slice(startIdx + 1, endIdx);
  const operations: ParsedFilePatch[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.startsWith('*** Add File: ')) {
      const filePath = line.slice('*** Add File: '.length).trim();
      i += 1;
      const addLines: string[] = [];
      while (i < lines.length && !lines[i].startsWith('*** ')) {
        const current = lines[i];
        if (current.startsWith('+')) {
          addLines.push(current.slice(1));
        } else if (current === '') {
          // ignore trailing blank separator
        } else {
          throw new Error(
            `Expected "+" prefix in Add File block for ${filePath}, got "${current}"`,
          );
        }
        i += 1;
      }
      operations.push({type: 'add', filePath, addLines});
      continue;
    }

    if (line.startsWith('*** Delete File: ')) {
      const filePath = line.slice('*** Delete File: '.length).trim();
      operations.push({type: 'delete', filePath});
      i += 1;
      continue;
    }

    if (line.startsWith('*** Update File: ')) {
      const filePath = line.slice('*** Update File: '.length).trim();
      i += 1;
      let moveTo: string | undefined;
      if (i < lines.length && lines[i].startsWith('*** Move to: ')) {
        moveTo = lines[i].slice('*** Move to: '.length).trim();
        i += 1;
      }

      const hunks: NonNullable<ParsedFilePatch['hunks']> = [];
      let currentHunk:
        | {contextHeader?: string; lines: Array<{kind: ' ' | '-' | '+'; text: string}>}
        | null = null;

      while (i < lines.length && !lines[i].startsWith('*** ')) {
        const cur = lines[i];
        if (cur.startsWith('@@')) {
          if (currentHunk && currentHunk.lines.length > 0) {
            hunks.push(currentHunk);
          }
          currentHunk = {
            contextHeader: cur.slice(2).trim() || undefined,
            lines: [],
          };
          i += 1;
          continue;
        }

        if (
          cur.startsWith(' ') ||
          cur.startsWith('-') ||
          cur.startsWith('+')
        ) {
          if (!currentHunk) {
            currentHunk = {lines: []};
          }
          currentHunk.lines.push({
            kind: cur[0] as ' ' | '-' | '+',
            text: cur.slice(1),
          });
          i += 1;
          continue;
        }

        if (cur === '\\ No newline at end of file' || cur === '') {
          i += 1;
          continue;
        }

        throw new Error(
          `Unexpected line in Update File block (${filePath}): "${cur}"`,
        );
      }

      if (currentHunk && currentHunk.lines.length > 0) {
        hunks.push(currentHunk);
      }

      if (hunks.length === 0 && !moveTo) {
        throw new Error(`No patch hunks found for ${filePath}.`);
      }

      operations.push({type: 'update', filePath, moveTo, hunks});
      continue;
    }

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    throw new Error(`Unsupported patch directive: "${line}"`);
  }

  if (operations.length === 0) {
    throw new Error('Patch contains zero file operations.');
  }

  return operations;
}

function findSubsequenceIndex(
  haystack: string[],
  needle: string[],
  startSearchAt = 0,
): number {
  if (needle.length === 0) return startSearchAt;
  for (let idx = startSearchAt; idx <= haystack.length - needle.length; idx++) {
    let matched = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[idx + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return idx;
  }
  return -1;
}

export function applyHunksToText(
  originalText: string,
  hunks: NonNullable<ParsedFilePatch['hunks']>,
  filePathForError: string,
): string {
  const hadTrailingNewline = originalText.endsWith('\n');
  const lines = originalText.replace(/\r\n/g, '\n').split('\n');
  if (hadTrailingNewline && lines[lines.length - 1] === '') {
    lines.pop();
  }

  let cursor = 0;
  for (const hunk of hunks) {
    const beforeBlock = hunk.lines
      .filter((l) => l.kind === ' ' || l.kind === '-')
      .map((l) => l.text);
    const afterBlock = hunk.lines
      .filter((l) => l.kind === ' ' || l.kind === '+')
      .map((l) => l.text);

    let matchIndex = findSubsequenceIndex(lines, beforeBlock, cursor);
    if (matchIndex === -1 && cursor > 0) {
      matchIndex = findSubsequenceIndex(lines, beforeBlock, 0);
    }
    if (matchIndex === -1) {
      throw new Error(
        `Patch hunk context did not match in ${filePathForError}.`,
      );
    }

    lines.splice(matchIndex, beforeBlock.length, ...afterBlock);
    cursor = matchIndex + afterBlock.length;
  }

  const joined = lines.join('\n');
  return hadTrailingNewline || joined.length > 0 ? `${joined}\n` : joined;
}

export async function applyCodexPatch(
  patchText: string,
  resolvePath: (relPath: string) => string,
): Promise<ApplyPatchSummary> {
  const operations = parseCodexPatch(patchText);
  const stagedWrites: Array<
    | {kind: 'write'; target: string; content: string}
    | {kind: 'delete'; target: string}
  > = [];
  const applied: PatchOperationResult[] = [];

  for (const op of operations) {
    const resolvedSource = resolvePath(op.filePath);

    if (op.type === 'add') {
      const content = `${(op.addLines ?? []).join('\n')}\n`;
      stagedWrites.push({kind: 'write', target: resolvedSource, content});
      applied.push({type: 'add', path: op.filePath});
      continue;
    }

    if (op.type === 'delete') {
      await fs.access(resolvedSource);
      stagedWrites.push({kind: 'delete', target: resolvedSource});
      applied.push({type: 'delete', path: op.filePath});
      continue;
    }

    const original = await fs.readFile(resolvedSource, 'utf8');
    const updated =
      op.hunks && op.hunks.length > 0
        ? applyHunksToText(original, op.hunks, op.filePath)
        : original;

    if (op.moveTo) {
      const resolvedDest = resolvePath(op.moveTo);
      stagedWrites.push({kind: 'write', target: resolvedDest, content: updated});
      if (resolvedDest !== resolvedSource) {
        stagedWrites.push({kind: 'delete', target: resolvedSource});
      }
      applied.push({
        type: 'update',
        path: op.filePath,
        movedTo: op.moveTo,
        hunksApplied: op.hunks?.length ?? 0,
      });
    } else {
      stagedWrites.push({kind: 'write', target: resolvedSource, content: updated});
      applied.push({
        type: 'update',
        path: op.filePath,
        hunksApplied: op.hunks?.length ?? 0,
      });
    }
  }

  for (const step of stagedWrites) {
    if (step.kind === 'write') {
      await fs.mkdir(path.dirname(step.target), {recursive: true});
      await fs.writeFile(step.target, step.content, 'utf8');
    } else {
      await fs.rm(step.target, {force: false});
    }
  }

  return {applied};
}
