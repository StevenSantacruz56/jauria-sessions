import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as history from '../src/history-replay.ts';
import { isClosed, isLiveStatus } from '../src/session-lifecycle.ts';

// Exercise the shell's actual read, resume and poll paths without booting Tauri or the DOM.
const source = ts.createSourceFile('main.ts', readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest);
const names = ['loadSessionHistory', 'openTerminal', 'historyPending', 'needsArchive', 'isLive', 'flushArchive',
  'continueConversation', 'poll', 'updateStatus'];
const functions = source.statements.filter(s => ts.isFunctionDeclaration(s) && s.name && names.includes(s.name.text));
assert.equal(functions.length, names.length);
const code = ts.transpile(functions.map(s => s.getText(source)).join('\n'), { target: ts.ScriptTarget.ES2022 });

function fixture(interrupted: boolean) {
  const session = { id: 'a', title: 'A', transport: 'app-server', status: interrupted ? 'interrupted' : 'running', codex: { generation: 4 } };
  const view = { session, chat: {} };
  const archive = { state: 'idle', seq: 0, failed: false, promise: undefined as Promise<void> | undefined };
  const pending = new Set<() => void>();
  const calls: string[] = [];
  const reads: PromiseWithResolvers<unknown>[] = [];
  const noop = () => {};
  const shell = {
    ...history, isClosed, isLiveStatus, Error, connected: true, connecting: false, loopVersion: 1, disposed: false,
    lazyHistory: true, archives: new Map([['a', archive]]), views: new Map([['a', view]]), deferredOpen: new Map(),
    nativeApplying: new Map(), navigationVisits: new Set(), pendingHistoryRetries: pending,
    stageView: 'terminal', activeView: () => interrupted ? view : undefined, panes: [{ id: 'a' }],
    runner: { generation: 'runner' }, statusAt: 0, STATUS_MS: 1, backgroundNativeError: undefined,
    attention: { invalidate: noop }, orchestration: { load: async () => false }, evidence: async () => {}, notice: noop, message: String, uncoverView: noop,
    $: () => ({ textContent: '' }), refresh() { for (const check of pending) check(); },
    workspaceContext: () => noop, continuationOf: () => ({ action: 'continue' }), requireSessionCapacity: noop, announce: noop,
    confirmContinuations: noop, windowAttention: {}, runnerAttention: {}, stopping: new Set(), finalStatus: isClosed, replaying: false, streamReplaying: () => true,
    streamMetadata: noop, statusPulsoRevision: () => null, pulsoPanel: null, source: null,
    ensure(s: typeof session) { view.session = s; },
    presentSession() { shell.openTerminal(view); },
    async request(op: string) {
      calls.push(op);
      if (op === 'session_events') {
        const read = Promise.withResolvers<unknown>();
        reads.push(read);
        return read.promise;
      }
      if (op === 'codex_resume') return {};
      if (op === 'status') return { generation: interrupted ? 'runner' : 'replacement',
        sessions: [{ ...session, status: 'running', codex: { generation: 5 } }] };
      throw Error(op);
    },
  } as any;
  runInNewContext(code, shell);
  return { shell, view, archive, calls, reads, pending };
}

for (const cancelAgain of [false, true]) {
  test(`Codex resume restarts a cancelled history read once (second cancellation: ${cancelAgain})`, async () => {
    const { shell, view, archive, calls, reads } = fixture(true);
    await shell.continueConversation('a');
    assert.equal(view.session.codex.generation, 5);
    assert.equal(shell.historyPending(view.session), true);
    const loading = archive.promise;
    reads[0].reject(Error('Runner no disponible'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['session_events', 'codex_resume', 'status', 'session_events']);
    if (cancelAgain) {
      view.session.codex.generation++;
      reads[1].reject(Error('Runner no disponible'));
    } else reads[1].resolve({ events: [], hasMore: false });
    await loading;
    assert.equal(reads.length, 2);
    assert.equal(archive.promise, undefined);
    assert.equal(archive.failed, cancelAgain);
    assert.equal(shell.historyPending(view.session), cancelAgain);
    assert.equal(archive.state, cancelAgain ? 'idle' : 'done');
  });
}

for (const inFlight of [false, true]) {
  test(`poll disconnect cancels background history with a ${inFlight ? 'request' : 'timer'} pending`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { shell, archive, calls, reads, pending } = fixture(false);
    const loading = shell.loadSessionHistory('a', 'background');
    if (!inFlight) {
      reads[0].reject(Error('Runner no disponible'));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(pending.size, 1);
    }
    await shell.poll(1);
    assert.equal(shell.connected, false);
    assert.equal(shell.loopVersion, 1);
    assert.equal(pending.size, 0);
    t.mock.timers.tick(500);
    if (inFlight) reads[0].resolve({ events: [], hasMore: false });
    await loading;
    assert.deepEqual(calls, ['session_events', 'status']);
    assert.notEqual(archive.state, 'done');
    assert.equal(archive.promise, undefined);
  });
}
