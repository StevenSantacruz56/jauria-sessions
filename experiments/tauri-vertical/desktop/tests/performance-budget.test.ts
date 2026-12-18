import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate, p95 } from '../../../../scripts/performance-budget.mjs';

const run = (version: string) => ({ mac: 'mismo Mac', version, sessions: 12, liveSessions: 8,
  sessionSwitchMs: Array(20).fill(120), attentionMs: Array(20).fill(2800),
  idleCpuPercent: Array(5).fill(10), idleRamMiB: Array(5).fill(500), webglContexts: [1, 2, 1, 2, 1] });

test('el presupuesto acepta el escenario medido dentro de límites', () => {
  assert.equal(evaluate(run('1.4.4'), run('2.0.0')).pass, true);
  assert.equal(p95([...Array(18).fill(100), 200, 200]), 200);
});
test('el presupuesto rechaza regresiones de latencia, WebGL y recursos', () => {
  const base = run('1.4.4');
  for (const patch of [{ sessionSwitchMs: Array(20).fill(150) }, { attentionMs: Array(20).fill(3001) },
    { webglContexts: Array(5).fill(3) }, { idleCpuPercent: Array(5).fill(12) }, { idleRamMiB: Array(5).fill(560) }]) {
    assert.equal(evaluate(base, { ...run('2.0.0'), ...patch }).pass, false);
  }
});
test('rechaza otra máquina, menos de 12 sesiones y muestras insuficientes', () => {
  const base = run('1.4.4'), candidate = run('2.0.0');
  assert.throws(() => evaluate(base, { ...candidate, mac: 'otro Mac' }), /mismo Mac/);
  assert.throws(() => evaluate(base, { ...candidate, liveSessions: 9 }), /12 sesiones/);
  assert.throws(() => evaluate(base, { ...candidate, sessionSwitchMs: [100] }), /20 muestras/);
});
test('rechaza una base sin latencias o WebGL y una candidata aún identificada como 1.4.4', () => {
  const base = run('1.4.4'), candidate = run('2.0.0');
  for (const key of ['sessionSwitchMs', 'attentionMs', 'webglContexts'] as const) {
    const incomplete = { ...base } as Partial<typeof base>;
    delete incomplete[key];
    assert.throws(() => evaluate(incomplete, candidate), /base/);
  }
  assert.throws(() => evaluate(base, run('1.4.4')), /candidata/);
});
