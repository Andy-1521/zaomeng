import assert from 'node:assert/strict';
import test from 'node:test';
import { isLocalDevPreviewHost } from './devPreviewUser';

test('local preview authentication accepts loopback hosts from the project and Codex worktrees', () => {
  assert.equal(isLocalDevPreviewHost('localhost'), true);
  assert.equal(isLocalDevPreviewHost('127.0.0.1'), true);
  assert.equal(isLocalDevPreviewHost('::1'), true);
  assert.equal(isLocalDevPreviewHost('zaomengai.icu'), false);
});
