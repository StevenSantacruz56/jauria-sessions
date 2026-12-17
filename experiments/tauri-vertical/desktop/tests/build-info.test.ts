/** App and runner build commits (1.4.3). Pure. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCommit, commitLabel, commitsDiffer } from '../src/build-info.ts';

test('only short hex hashes, optionally -dirty; anything else is unknown', () => {
  assert.equal(buildCommit('0123456789'), '0123456789');
  assert.equal(buildCommit('ABCDEF1234-dirty'), 'abcdef1234-dirty');
  for (const bad of [undefined, null, 7, '', 'unknown', 'abc', 'xyz1234567', '0123456789 ', '0123456789-clean', 'a'.repeat(41)]) assert.equal(buildCommit(bad), 'unknown', String(bad));
  assert.equal(commitLabel('unknown'), 'commit sin registrar');
  assert.equal(commitLabel('0123456789'), 'commit 0123456789');
});

test('builds differ only when both commits are known and are not the same one', () => {
  assert.equal(commitsDiffer('0123456789', '0123456789'), false);
  assert.equal(commitsDiffer('0123456789-dirty', '0123456789'), false, 'same commit, a local change aside');
  assert.equal(commitsDiffer('0123456', '0123456789'), false, 'a shorter hash of the same commit');
  assert.equal(commitsDiffer('0123456789', 'abcdef0123'), true);
  assert.equal(commitsDiffer('unknown', 'abcdef0123'), false);
  assert.equal(commitsDiffer('0123456789', 'unknown'), false);
});
