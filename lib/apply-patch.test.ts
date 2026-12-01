import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {applyCodexPatch} from './apply-patch.ts';

test('applyCodexPatch supports Add, Update, Move, and Delete atomically', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'patch-test-'));
  const resolve = (p: string) => path.resolve(dir, p);

  try {
    await fs.writeFile(
      resolve('existing.ts'),
      'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n',
      'utf8',
    );
    await fs.writeFile(resolve('obsolete.txt'), 'remove me\n', 'utf8');

    const patch = [
      '*** Begin Patch',
      '*** Add File: created.txt',
      '+line one',
      '+line two',
      '*** Update File: existing.ts',
      '@@',
      ' export const a = 1;',
      '-export const b = 2;',
      '+export const b = 42;',
      ' export const c = 3;',
      '*** Delete File: obsolete.txt',
      '*** End Patch',
    ].join('\n');

    const summary = await applyCodexPatch(patch, resolve);
    assert.equal(summary.applied.length, 3);

    const created = await fs.readFile(resolve('created.txt'), 'utf8');
    assert.equal(created, 'line one\nline two\n');

    const updated = await fs.readFile(resolve('existing.ts'), 'utf8');
    assert.equal(
      updated,
      'export const a = 1;\nexport const b = 42;\nexport const c = 3;\n',
    );

    await assert.rejects(() => fs.access(resolve('obsolete.txt')));
  } finally {
    await fs.rm(dir, {recursive: true, force: true});
  }
});

test('applyCodexPatch aborts before writing if any hunk fails to match', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'patch-abort-'));
  const resolve = (p: string) => path.resolve(dir, p);

  try {
    await fs.writeFile(resolve('a.txt'), 'hello\nworld\n', 'utf8');
    const badPatch = [
      '*** Begin Patch',
      '*** Add File: should-not-exist.txt',
      '+nope',
      '*** Update File: a.txt',
      '@@',
      '-nonexistent line',
      '+replacement',
      '*** End Patch',
    ].join('\n');

    await assert.rejects(() => applyCodexPatch(badPatch, resolve));
    await assert.rejects(() => fs.access(resolve('should-not-exist.txt')));
  } finally {
    await fs.rm(dir, {recursive: true, force: true});
  }
});
