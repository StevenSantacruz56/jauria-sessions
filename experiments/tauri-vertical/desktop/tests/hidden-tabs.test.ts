/** Hidden top-bar tabs (1.4.3): persistence per profile, cleanup of ids the
 * runner no longer lists, the neighbour that takes a pane and the return on a
 * new request for the person. Synthetic in-memory storage only. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { attentionReveals, hiddenTabsKey, hiddenTabsLimit, neighborTab, pruneHiddenTabs, readHiddenTabs, saveHiddenTabs, withHiddenTab, withoutHiddenTabs } from '../src/hidden-tabs.ts';

function storage() {
  const values = new Map<string, string>(); const writes: [string, string | null][] = [];
  return { values, writes, getItem: (key: string) => values.get(key) ?? null,
    setItem(key: string, value: string) { values.set(key, value); writes.push([key, value]); },
    removeItem(key: string) { values.delete(key); writes.push([key, null]); } };
}

test('hidden tabs are remembered per profile and survive a reload; an empty set leaves nothing stored', () => {
  const s = storage();
  assert.equal(hiddenTabsKey('/p'), 'jauria:hidden-tabs:/p');
  assert.equal(hiddenTabsKey(null), null); assert.equal(hiddenTabsKey('x'.repeat(4097)), null);
  let hidden = withHiddenTab(new Set(), 'a'); hidden = withHiddenTab(hidden, 'b');
  saveHiddenTabs(s, '/p', hidden);
  assert.deepEqual([...readHiddenTabs(s, '/p')], ['a', 'b']);
  assert.deepEqual([...readHiddenTabs(s, '/otro')], [], 'another profile has its own');
  saveHiddenTabs(s, '/p', withoutHiddenTabs(hidden, ['a', 'b']));
  assert.equal(s.values.has('jauria:hidden-tabs:/p'), false);
  saveHiddenTabs(s, null, hidden); assert.equal(s.writes.length, 2, 'no profile, nothing written');
});

test('a read keeps only valid ids, bounded; storage errors are an empty set', () => {
  const s = storage(); const put = (value: unknown) => s.values.set('jauria:hidden-tabs:/p', JSON.stringify(value));
  put({ schemaVersion: 1, ids: ['ok', '', 7, 'ctl\u0007', 'x'.repeat(257), null, 'ok2'] });
  assert.deepEqual([...readHiddenTabs(s, '/p')], ['ok', 'ok2']);
  put({ schemaVersion: 2, ids: ['ok'] }); assert.equal(readHiddenTabs(s, '/p').size, 0);
  s.values.set('jauria:hidden-tabs:/p', '{roto'); assert.equal(readHiddenTabs(s, '/p').size, 0);
  put({ schemaVersion: 1, ids: Array.from({ length: hiddenTabsLimit + 5 }, (_, i) => `s${i}`) });
  const read = readHiddenTabs(s, '/p'); assert.equal(read.size, hiddenTabsLimit); assert.equal(read.has('s0'), false, 'the oldest go first');
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  assert.equal(readHiddenTabs(throwing, '/p').size, 0);
  assert.doesNotThrow(() => saveHiddenTabs(throwing, '/p', new Set(['a'])));
});

test('hide, show and prune return the same set when nothing changes', () => {
  const hidden = new Set(['a', 'b']);
  assert.equal(withHiddenTab(hidden, 'a'), hidden);
  assert.equal(withHiddenTab(hidden, ''), hidden, 'an invalid id is ignored');
  assert.equal(withoutHiddenTabs(hidden, ['z']), hidden);
  assert.equal(pruneHiddenTabs(hidden, ['a', 'b', 'c']), hidden);
  assert.deepEqual([...pruneHiddenTabs(hidden, ['b', 'c'])], ['b'], 'a session the runner no longer lists is forgotten');
  assert.deepEqual([...pruneHiddenTabs(hidden, [])], []);
});

test('the neighbour tab: right first, else left, never one shown in the other pane', () => {
  const order = ['a', 'b', 'c', 'd'];
  assert.equal(neighborTab(order, 'b'), 'c');
  assert.equal(neighborTab(order, 'd'), 'c', 'the last one takes its left neighbour');
  assert.equal(neighborTab(order, 'b', ['c']), 'd');
  assert.equal(neighborTab(order, 'd', ['c', null]), 'b');
  assert.equal(neighborTab(['a'], 'a'), null, 'no other tab: empty state');
  assert.equal(neighborTab(['a', 'b'], 'a', ['b']), null);
  assert.equal(neighborTab(order, 'z'), 'a', 'an id not in the bar takes the first usable one');
});

test('a hidden tab comes back when its session starts asking for the person, not while it keeps asking', () => {
  const seen = new Map<string, any>(); const kinds: Record<string, any> = { a: 'working', b: 'needs' };
  let hidden: ReadonlySet<string> = new Set(['a', 'b']);
  // Hidden while already asking: the baseline is recorded at hide time.
  seen.set('b', 'needs');
  assert.deepEqual(attentionReveals(hidden, seen, id => kinds[id]), []);
  kinds.a = 'needs';
  assert.deepEqual(attentionReveals(hidden, seen, id => kinds[id]), ['a']);
  hidden = withoutHiddenTabs(hidden, ['a']);
  kinds.b = 'idle'; assert.deepEqual(attentionReveals(hidden, seen, id => kinds[id]), []);
  kinds.b = 'needs'; assert.deepEqual(attentionReveals(hidden, seen, id => kinds[id]), ['b'], 'asking again brings it back');
  assert.equal(seen.has('a'), false, 'ids no longer hidden are forgotten');
  // A notice (bell) or a finished turn is not a request for the person.
  const quiet = new Map<string, any>();
  assert.deepEqual(attentionReveals(new Set(['n', 'f']), quiet, id => id === 'n' ? 'notice' : 'finished'), []);
  // After a reload nothing is known: a hidden session asking now comes back.
  assert.deepEqual(attentionReveals(new Set(['r']), new Map(), () => 'needs'), ['r']);
});
