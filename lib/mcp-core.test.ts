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
import {
  buildLocalPreviewUrl,
  resolveViewportDimensions,
  validatePreviewActions,
} from './browser-preview.ts';

test('MCP_TOOLS registers exactly 19 unified zero-overlap tools', () => {
  assert.equal(MCP_TOOLS.length, 19);
  const names = new Set(MCP_TOOLS.map((t) => t.name));
  for (const expected of [
    'read_file',
    'write_file',
    'edit_file',
    'apply_patch',
    'move_path',
    'delete_path',
    'list_dir',
    'glob_files',
    'grep_files',
    'exec_command',
    'write_stdin',
    'check_project',
    'install_packages',
    'git_info',
    'http_local',
    'fetch_url',
    'preview_page',
    'view_image',
    'collab',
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
    assert.equal((list.body.result as {tools: unknown[]}).tools.length, 19);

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

    // unified collab tool (update_plan, send, read)
    await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'collab',
          arguments: {
            action: 'update_plan',
            sender: 'chatgpt',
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
          name: 'collab',
          arguments: {
            action: 'send',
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
        params: {name: 'collab', arguments: {action: 'read'}},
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

test('unified read_file batch, list_dir depth, delete_path, move_path, git_info, check_project, install_packages validation, and preview actions work safely', async () => {
  // SSRF protection, viewport resolution, and action validation for preview_page
  assert.equal(buildLocalPreviewUrl('/', 3000), 'http://127.0.0.1:3000/');
  assert.equal(
    buildLocalPreviewUrl('_tunnel', 3001),
    'http://127.0.0.1:3001/_tunnel',
  );
  assert.throws(() => buildLocalPreviewUrl('https://evil.example.com', 3000));
  assert.deepEqual(resolveViewportDimensions('mobile'), {
    preset: 'mobile',
    width: 390,
    height: 844,
  });
  assert.deepEqual(
    validatePreviewActions([
      {type: 'click', selector: '#themeBtn'},
      {type: 'fill', selector: 'input[name=q]', value: 'relay'},
      {type: 'press', key: 'Enter'},
      {type: 'wait', ms: 300},
    ]),
    [
      {type: 'click', selector: '#themeBtn'},
      {type: 'fill', selector: 'input[name=q]', value: 'relay'},
      {type: 'press', key: 'Enter'},
      {type: 'wait', ms: 300},
    ],
  );
  assert.throws(() => validatePreviewActions([{type: 'click'}]));
  assert.throws(() => validatePreviewActions([{type: 'eval', value: 'x'}]));

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-tools-test-'));
  const cache = new McpToolCache(50);
  const ctx = {
    workspaceDir: tmpDir,
    cache,
    getTunnelSnapshot: () => ({
      status: 'disconnected',
      url: null,
      mcpUrl: null,
      location: null,
      protocol: null,
    }),
  };

  try {
    await fs.writeFile(path.join(tmpDir, 'a.txt'), 'alpha\nline2', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'b.txt'), 'beta', 'utf8');
    await fs.mkdir(path.join(tmpDir, 'dirA/subB'), {recursive: true});
    await fs.writeFile(path.join(tmpDir, 'dirA/subB/leaf.ts'), 'export {};', 'utf8');
    await fs.writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'check-fixture',
        scripts: {
          lint: 'node -e "console.log(\'LINT_OK\')"',
          test: 'node -e "console.log(\'TEST_OK\')"',
        },
      }),
      'utf8',
    );

    // 1) read_file batch mode (cold then warm cache)
    const batch1 = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'read_file',
          arguments: {paths: ['a.txt', 'b.txt', 'missing.txt']},
        },
      },
      ctx,
    );
    assert.ok(batch1.body && 'result' in batch1.body);
    const b1Data = JSON.parse(
      (batch1.body.result as {content: Array<{text: string}>}).content[0].text,
    ) as {
      summary: {succeeded: number; failed: number; cacheHits: number};
      files: Array<{path: string; ok: boolean; content?: string}>;
    };
    assert.equal(b1Data.summary.succeeded, 2);
    assert.equal(b1Data.summary.failed, 1);
    assert.equal(b1Data.summary.cacheHits, 0);
    assert.ok(b1Data.files[0].content?.includes('1: alpha'));

    const batch2 = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: {
          name: 'read_file',
          arguments: {paths: ['a.txt', 'b.txt']},
        },
      },
      ctx,
    );
    assert.ok(batch2.body && 'result' in batch2.body);
    const b2Data = JSON.parse(
      (batch2.body.result as {content: Array<{text: string}>}).content[0].text,
    ) as {summary: {cacheHits: number}};
    assert.equal(b2Data.summary.cacheHits, 2);

    // 2) list_dir recursive tree (depth: 3)
    const treeRes = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 220,
        method: 'tools/call',
        params: {
          name: 'list_dir',
          arguments: {path: '.', depth: 3},
        },
      },
      ctx,
    );
    assert.ok(treeRes.body && 'result' in treeRes.body);
    const treeData = JSON.parse(
      (treeRes.body.result as {content: Array<{text: string}>}).content[0].text,
    ) as {depth: number; tree: string; entries: Array<{path: string}>};
    assert.equal(treeData.depth, 3);
    assert.ok(treeData.tree.includes('leaf.ts'));
    assert.ok(treeData.entries.some((e) => e.path === 'dirA/subB/leaf.ts'));

    // 3) delete_path refuses non-empty directory without recursive=true, then deletes with recursive=true
    const delNonEmpty = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 221,
        method: 'tools/call',
        params: {
          name: 'delete_path',
          arguments: {path: 'dirA'},
        },
      },
      ctx,
    );
    assert.ok(delNonEmpty.body && 'result' in delNonEmpty.body);
    assert.equal((delNonEmpty.body.result as {isError?: boolean}).isError, true);

    const delRecursive = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 222,
        method: 'tools/call',
        params: {
          name: 'delete_path',
          arguments: {path: 'dirA', recursive: true},
        },
      },
      ctx,
    );
    assert.ok(delRecursive.body && 'result' in delRecursive.body);
    assert.equal((delRecursive.body.result as {isError?: boolean}).isError, undefined);
    await assert.rejects(fs.access(path.join(tmpDir, 'dirA')));

    // 4) move_path with overwrite guard & cache invalidation
    const moveRes = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: {
          name: 'move_path',
          arguments: {from: 'a.txt', to: 'nested/a-renamed.txt'},
        },
      },
      ctx,
    );
    assert.ok(moveRes.body && 'result' in moveRes.body);
    assert.equal(
      await fs.readFile(path.join(tmpDir, 'nested/a-renamed.txt'), 'utf8'),
      'alpha\nline2',
    );
    await assert.rejects(fs.access(path.join(tmpDir, 'a.txt')));

    // 5) git_info gracefully reports non-git temp dir
    const gitRes = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 230,
        method: 'tools/call',
        params: {name: 'git_info', arguments: {mode: 'summary'}},
      },
      ctx,
    );
    assert.ok(gitRes.body && 'result' in gitRes.body);
    const gitData = JSON.parse(
      (gitRes.body.result as {content: Array<{text: string}>}).content[0].text,
    ) as {isGitRepo: boolean};
    assert.equal(gitData.isGitRepo, false);

    // 6) install_packages rejects invalid/injection package specifiers
    const badPkg = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 231,
        method: 'tools/call',
        params: {
          name: 'install_packages',
          arguments: {packages: ['lodash; rm -rf /']},
        },
      },
      ctx,
    );
    assert.ok(badPkg.body && 'result' in badPkg.body);
    assert.equal((badPkg.body.result as {isError?: boolean}).isError, true);

    const badFlagPkg = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 232,
        method: 'tools/call',
        params: {
          name: 'install_packages',
          arguments: {packages: ['--evil-flag']},
        },
      },
      ctx,
    );
    assert.ok(badFlagPkg.body && 'result' in badFlagPkg.body);
    assert.equal((badFlagPkg.body.result as {isError?: boolean}).isError, true);

    // 7) check_project auto-runs lint & test scripts
    const checkRes = await handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 24,
        method: 'tools/call',
        params: {
          name: 'check_project',
          arguments: {checks: ['lint', 'test']},
        },
      },
      ctx,
    );
    assert.ok(checkRes.body && 'result' in checkRes.body);
    const checkData = JSON.parse(
      (checkRes.body.result as {content: Array<{text: string}>}).content[0]
        .text,
    ) as {
      ok: boolean;
      results: Array<{check: string; ok: boolean; output: string}>;
    };
    assert.equal(checkData.ok, true);
    assert.equal(checkData.results.length, 2);
    assert.ok(checkData.results[0].output.includes('LINT_OK'));
    assert.ok(checkData.results[1].output.includes('TEST_OK'));
  } finally {
    await fs.rm(getBoardFilePath(tmpDir), {force: true});
    await fs.rm(tmpDir, {recursive: true, force: true});
  }
});
