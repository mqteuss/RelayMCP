import test from 'node:test';
import assert from 'node:assert/strict';
import {McpToolCache} from './mcp-cache.ts';

test('McpToolCache caches in Variant B, invalidates on fingerprint mismatch and mutation, and bypasses in Variant A', () => {
  const cache = new McpToolCache(10);

  assert.equal(cache.getVariant(), 'B');
  assert.deepEqual(cache.get('read_file', 'k1', '100:50'), {hit: false});

  cache.set('read_file', 'k1', {content: 'hello'}, '100:50');
  assert.deepEqual(cache.get('read_file', 'k1', '100:50'), {
    hit: true,
    value: {content: 'hello'},
  });

  // Fingerprint mismatch invalidates entry automatically
  assert.deepEqual(cache.get('read_file', 'k1', '200:55'), {hit: false});

  // Re-populate and invalidate via mutating tool
  cache.set('grep_files', 'g1', {matches: []});
  assert.equal(cache.get('grep_files', 'g1').hit, true);
  const cleared = cache.invalidateOnMutation('apply_patch');
  assert.equal(cleared, 1);
  assert.equal(cache.get('grep_files', 'g1').hit, false);

  // Variant A bypasses cache completely
  cache.setVariant('A');
  cache.set('list_dir', 'd1', {entries: []});
  assert.equal(cache.get('list_dir', 'd1').hit, false);
});

test('McpToolCache tracks A/B metrics and computes hit rate', () => {
  const cache = new McpToolCache(10);
  cache.recordExecution('grep_files', 'A', 40, 'bypass');
  cache.recordExecution('grep_files', 'B', 30, 'miss');
  cache.recordExecution('grep_files', 'B', 1, 'hit');
  cache.recordExecution('grep_files', 'B', 1, 'hit');

  const stats = cache.getStats();
  assert.equal(stats.totalHits, 2);
  assert.equal(stats.totalMisses, 1);
  assert.equal(stats.hitRatePercent, 66.7);
  assert.ok(stats.estimatedSavedMs > 0);
});
