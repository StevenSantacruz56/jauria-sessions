/** Pulso link request ids (1.4.1): the historical id when it fits Pulso's 80-character identifier, a versioned SHA-256 otherwise. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { legacyLinkRequestId, linkRequestId, PULSO_ID_MAX, PULSO_ID_PATTERN } from '../src/pulso-link-id.ts';

// Real shapes from a profile: provider-<uuid> sessions (42–45) and uuid-like project ids (33–44).
const session = `claude-${'3f2a9c4e-1b7d-4e8a-9c3f-5d6e7f8a9b0c'}`;
const project = 'pulso-project-2b4c6d8e-0f1a-4b3c-9d5e-7f8a';
const item = 'item-9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b';

test('short ids keep the pre-1.4.1 format exactly (confirmed receipts still match)', async () => {
  assert.equal(await linkRequestId('resume', 'claude-1', 'project', 'p0'), 'resume-link-claude-1-project-p0');
  assert.equal(await linkRequestId('resume', 'claude-1', 'item', 'item-7'), 'resume-link-claude-1-item-item-7');
  assert.equal(await linkRequestId('new-session', 'terminal-1', 'project', 'p0'), 'new-session-link-terminal-1-p0');
  // Exactly at the limit is still the historical id.
  const pad = 'x'.repeat(PULSO_ID_MAX - 'resume-link-s-project-'.length);
  assert.equal(await linkRequestId('resume', 's', 'project', pad), `resume-link-s-project-${pad}`);
});

test('real-length ids give a valid Pulso identifier', async () => {
  for (const [op, target, id] of [['resume', 'project', project], ['resume', 'item', item], ['new-session', 'project', project]] as const) {
    assert.ok(legacyLinkRequestId(op, session, target, id).length > PULSO_ID_MAX, 'the historical id was too long');
    const value = await linkRequestId(op, session, target, id);
    assert.ok(value.length <= PULSO_ID_MAX, value);
    assert.match(value, PULSO_ID_PATTERN);
    assert.match(value, op === 'resume' ? /^rl1-[0-9a-f]{64}$/ : /^nl1-[0-9a-f]{64}$/);
    const expected = createHash('sha256').update(JSON.stringify([op, session, target, id])).digest('hex');
    assert.equal(value.slice(4), expected);
  }
});

test('stable, and different for different operations, targets and destinations', async () => {
  const a = await linkRequestId('resume', session, 'project', project);
  assert.equal(await linkRequestId('resume', session, 'project', project), a);
  const others = await Promise.all([
    linkRequestId('resume', session, 'item', project),
    linkRequestId('resume', session, 'project', `${project}x`),
    linkRequestId('resume', `${session}x`, 'project', project),
    linkRequestId('new-session', session, 'project', project),
  ]);
  assert.equal(new Set([a, ...others]).size, 5);
});
