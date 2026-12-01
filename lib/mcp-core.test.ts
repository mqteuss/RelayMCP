import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {
  handleMcpJsonRpc,
  MCP_PROTOCOL_VERSION,
  MCP_TOOLS,
  resolveSafeWorkspacePath,
} from './mcp-core.ts';
import {McpToolCache} from './mcp-cache.ts';
import {getBoardFilePath} from './collab-store.ts';

test('MCP_TOOLS registers exactly 16 native coding and collaboration tools', () => {
  assert.equal(MCP_TOOLS.length, 16);
  const names = new Set(MCP_TOOLS.map((t) => t.name));
  for (const expected of [
    'read_file',
    'write_file',
    'edit_file',
    'apply_patch',
    'delete_file',
    'list_dir',
    'glob_files',
    'grep_files',
    'exec_command',
    'write_stdin',
    'git_status',
    'git_diff',
    'view_image',
    'update_plan',
    'collab_send_message',
    'collab_read_messages',
  ]) {
    assert.ok(names.has(expected), `Missing tool ${expected}`);
  }
});

test('resolveSafeWorkspacePath allows root when allowRoot=true and blocks traversal or secret .env files', () => {
  const base = '/tmp/mcp-root-test';
  assert.equal(
    resolveSafeWorkspacePath(base, '.', {allowRoot: true}),
    path.resolve(base),
  );
  assert.equal(
    resolveSafeWorkspacePath(base, 'app/page.tsx'),
    path.resolve(base, 'app/page.tsx'),
  );
  assert.equal(
    resolveSafeWorkspacePath(base, '.env.example'),
    path.resolve(base, '.env.example'),
  );

  assert.throws(() => resolveSafeWorkspacePath(base, '../etc/passwd'));
  assert.throws(() => resolveSafeWorkspacePath(base, '/etc/passwd'));
  assert.throws(() => resolveSafeWorkspacePath(base, '.env'));
  assert.throws(() => resolveSafeWorkspacePath(base, '.env.local'));
  assert.throws(() => resolveSafeWorkspacePath(base, '.git/config'));
});

test('handleMcpJsonRpc executes filesystem, patch, search, exec, plan, and collab tools with cache invalidation', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-16-test-'));
  const cache = new McpToolCache(50);

  const ctx = {
    workspaceDir: tmpDir,
    cache,
    getTunnelSnapshot: () => ({
      status: 'connected',
      url: 'https://demo.trycloudflare.com',
      mcpUrl: 'https://demo.trycloudflare.com/mcp',
      location: 'iad10',
      protocol: 'http2',
    }),
  };

  try {
    const init = await handleMcpJsonRpc(
      {jsonrpc: '2.0', id: 1, method: 'initialize', params: {}},
      ctx,
    );
    assert.equal(init.status, 200);
    assert.ok(init.body && 'result' in init.body);
    assert.equal(
      (init.body.result as {protocolVersion: string}).protocolVersion,
      MCP_PROTOCOL_VERSION,
    );

    const list = await handleMcpJsonRpc(
      {jsonrpc: '2.0', id: 2, method: 'tools/list'},
      ctx,
    );
    assert.ok(list.body && 'result' in list.body);
    assert.equal((list.body.result as {tools: unknown[]}).tools.length, 16);

    // write_file + read_file + cache hit
    await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'write_file',
          arguments: {
            path: 'src/hello.ts',
            content: 'export const greeting = "hello";\n',
          },
        },
      },
      ctx,
    );

    const read1 = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {name: 'read_file', arguments: {path: 'src/hello.ts'}},
      },
      ctx,
    );
    assert.equal(read1.cacheHit, false);

    const read2 = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {name: 'read_file', arguments: {path: 'src/hello.ts'}},
      },
      ctx,
    );
    assert.equal(read2.cacheHit, true);

    // edit_file invalidates cache
    await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'edit_file',
          arguments: {
            path: 'src/hello.ts',
            old_string: '"hello"',
            new_string: '"world"',
          },
        },
      },
      ctx,
    );
    assert.equal(cache.getStats().entryCount, 0);

    // apply_patch
    const patchRes = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'apply_patch',
          arguments: {
            patch: [
              '*** Begin Patch',
              '*** Update File: src/hello.ts',
              '@@',
              '-export const greeting = "world";',
              '+export const greeting = "patched";',
              '*** End Patch',
            ].join('\n'),
          },
        },
      },
      ctx,
    );
    assert.ok(patchRes.body && 'result' in patchRes.body);
    assert.equal(
      (patchRes.body.result as {isError?: boolean}).isError,
      undefined,
    );

    // grep_files + glob_files
    const grepRes = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'grep_files',
          arguments: {pattern: 'patched'},
        },
      },
      ctx,
    );
    assert.ok(grepRes.body && 'result' in grepRes.body);
    const grepText = (
      grepRes.body.result as {content: Array<{text: string}>}
    ).content[0].text;
    assert.ok(grepText.includes('src/hello.ts'));

    // exec_command scrubs GEMINI_API_KEY
    process.env.GEMINI_API_KEY = 'secret-should-not-leak';
    const execRes = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'exec_command',
          arguments: {command: 'echo "key=$GEMINI_API_KEY"'},
        },
      },
      ctx,
    );
    assert.ok(execRes.body && 'result' in execRes.body);
    const execText = (
      execRes.body.result as {content: Array<{text: string}>}
    ).content[0].text;
    assert.ok(execText.includes('key='));
    assert.ok(!execText.includes('secret-should-not-leak'));

    // view_image
    const pngTiny = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    await fs.writeFile(path.join(tmpDir, 'pixel.png'), pngTiny);
    const imgRes = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {name: 'view_image', arguments: {path: 'pixel.png'}},
      },
      ctx,
    );
    assert.ok(imgRes.body && 'result' in imgRes.body);
    const imgContent = (
      imgRes.body.result as {content: Array<{type: string; mimeType?: string}>}
    ).content;
    assert.equal(imgContent[0].type, 'image');
    assert.equal(imgContent[0].mimeType, 'image/png');

    // collab + update_plan
    await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'update_plan',
          arguments: {
            actor: 'chatgpt',
            explanation: 'Coordinating edits',
            steps: [{step: 'Patch hello.ts', status: 'completed'}],
          },
        },
      },
      ctx,
    );

    await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'collab_send_message',
          arguments: {
            sender: 'chatgpt',
            topic: 'Handoff',
            message: 'Finished patching src/hello.ts',
            status: 'handoff',
            related_files: ['src/hello.ts'],
          },
        },
      },
      ctx,
    );

    const readCollab = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {name: 'collab_read_messages', arguments: {}},
      },
      ctx,
    );
    assert.ok(readCollab.body && 'result' in readCollab.body);
    const collabText = (
      readCollab.body.result as {content: Array<{text: string}>}
    ).content[0].text;
    assert.ok(collabText.includes('Finished patching src/hello.ts'));
    assert.ok(collabText.includes('Patch hello.ts'));

    // Ensure collab storage never pollutes the target workspace directory
    await assert.rejects(fs.access(path.join(tmpDir, '.mcp-collab')));
  } finally {
    delete process.env.GEMINI_API_KEY;
    await fs.rm(getBoardFilePath(tmpDir), {force: true});
    await fs.rm(tmpDir, {recursive: true, force: true});
  }
});
