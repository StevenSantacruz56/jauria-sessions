import assert from 'node:assert/strict';
import test from 'node:test';
import { createClaudeTrustLookup, trustNotice } from '../src/claude-trust.ts';

test('Claude warning distinguishes an untrusted folder from an unconfirmed one', () => {
  assert.equal(trustNotice('claude', 'untrusted'), 'Claude no confía en esta carpeta; su statusLine puede no funcionar.');
  assert.match(trustNotice('claude', 'unknown')!, /No se pudo confirmar la confianza/);
  assert.equal(trustNotice('claude', 'trusted'), null);
  assert.equal(trustNotice('codex', 'untrusted'), null);
  assert.equal(trustNotice('claude', 'session'), null, 'the home folder asks in the terminal: no warning');
});

test('native trust lookup caches reads and treats an absent command as unknown', async () => {
  const reads: string[] = []; let paints = 0;
  const lookup = createClaudeTrustLookup(async cwd => { reads.push(cwd); if (cwd === '/old') throw new Error('unknown command'); return 'untrusted'; }, () => paints++);
  assert.equal(lookup.value('/work'), 'unknown');
  assert.equal(await lookup.check('/work'), 'untrusted');
  assert.equal(lookup.value('/work'), 'untrusted');
  assert.equal(await lookup.check('/old'), 'unknown');
  assert.deepEqual(reads, ['/work', '/old']);
  const home = createClaudeTrustLookup(async () => 'session', () => {});
  assert.equal(await home.check('/home'), 'session', 'the home folder state reaches the window');
  assert.equal(paints, 2);
});

test('show returns immediately when a trust read never settles', () => {
  let reads = 0;
  const lookup = createClaudeTrustLookup(() => { reads++; return new Promise(() => {}); }, () => {});
  assert.equal(lookup.show('/work'), 'unknown');
  assert.equal(reads, 1);
});

test('show checks a cached folder again when it returns to the screen', async () => {
  let native: 'trusted' | 'untrusted' = 'untrusted';
  const lookup = createClaudeTrustLookup(async () => native, () => {});
  assert.equal(lookup.show('/work'), 'unknown');
  assert.equal(await lookup.check('/work'), 'untrusted');
  native = 'trusted';
  assert.equal(lookup.show('/work'), 'untrusted');
  assert.equal(await lookup.check('/work'), 'trusted');
  native = 'untrusted';
  lookup.show('/work');
  assert.equal(await lookup.check('/work'), 'untrusted');
});
