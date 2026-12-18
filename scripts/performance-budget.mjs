#!/usr/bin/env node
// Medición local: node scripts/performance-budget.mjs base.json candidata.json
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const BUDGET = Object.freeze({ sessionP95Ms: 150, attentionP95Ms: 3000, webglMax: 2, cpuRegression: 0.10, ramRegression: 0.10, cpuNoise: 1, ramNoiseMiB: 50 });

function number(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`${name}: se requiere un número finito no negativo`);
  return value;
}
export function p95(values, name = 'latencia') {
  if (!Array.isArray(values) || values.length < 20) throw new Error(`${name}: se requieren al menos 20 muestras`);
  const ordered = values.map((v, i) => number(v, `muestra ${i + 1}`)).sort((a, b) => a - b);
  return ordered[Math.ceil(0.95 * ordered.length) - 1];
}
function median(values, name) {
  if (!Array.isArray(values) || values.length < 5) throw new Error(`${name}: se requieren al menos 5 muestras`);
  const ordered = values.map((v, i) => number(v, `${name} ${i + 1}`)).sort((a, b) => a - b);
  return ordered[Math.floor(ordered.length / 2)];
}
function webglMax(values, name) {
  if (!Array.isArray(values) || values.length < 5) throw new Error(`${name}: se requieren al menos 5 mediciones`);
  return Math.max(...values.map((v, i) => number(v, `${name} ${i + 1}`)));
}
export function evaluate(base, candidate) {
  for (const [name, run] of [['base', base], ['candidata', candidate]]) {
    if (!run || typeof run.mac !== 'string' || !run.mac.trim()) throw new Error(`${name}: falta identificador del Mac`);
    if (run.sessions !== 12 || run.liveSessions !== 8) throw new Error(`${name}: escenario requerido: 12 sesiones, 8 vivas`);
  }
  if (base.mac !== candidate.mac) throw new Error('Las mediciones deben hacerse en el mismo Mac');
  if (base.version !== '1.4.4') throw new Error('La base debe ser 1.4.4');
  if (typeof candidate.version !== 'string' || !candidate.version.trim() || candidate.version === base.version) throw new Error('La versión candidata debe diferir de 1.4.4');
  const b = { switch: p95(base.sessionSwitchMs, 'Cambio de sesión base'), attention: p95(base.attentionMs, 'Atención base'), cpu: median(base.idleCpuPercent, 'CPU base'), ram: median(base.idleRamMiB, 'RAM base'), webgl: webglMax(base.webglContexts, 'WebGL base') };
  const c = { switch: p95(candidate.sessionSwitchMs, 'Cambio de sesión candidata'), attention: p95(candidate.attentionMs, 'Atención candidata'), cpu: median(candidate.idleCpuPercent, 'CPU candidata'), ram: median(candidate.idleRamMiB, 'RAM candidata'), webgl: webglMax(candidate.webglContexts, 'WebGL candidata') };
  const checks = [
    ['Cambio de sesión p95', c.switch, `< ${BUDGET.sessionP95Ms} ms`, c.switch < BUDGET.sessionP95Ms],
    ['Atención p95', c.attention, `≤ ${BUDGET.attentionP95Ms} ms`, c.attention <= BUDGET.attentionP95Ms],
    ['WebGL activos', c.webgl, `≤ ${BUDGET.webglMax}`, c.webgl <= BUDGET.webglMax],
    ['CPU en reposo', c.cpu, `≤ base + max(10 %, 1 punto)`, c.cpu <= b.cpu + Math.max(b.cpu * BUDGET.cpuRegression, BUDGET.cpuNoise)],
    ['RAM en reposo', c.ram, `≤ base + max(10 %, 50 MiB)`, c.ram <= b.ram + Math.max(b.ram * BUDGET.ramRegression, BUDGET.ramNoiseMiB)],
  ];
  return { checks, pass: checks.every(([, , , ok]) => ok), base: b, candidate: c };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4) throw new Error('Uso: node scripts/performance-budget.mjs base.json candidata.json');
    const result = evaluate(...process.argv.slice(2).map(file => JSON.parse(readFileSync(file, 'utf8'))));
    console.log('| Métrica | Medida | Presupuesto | Estado |\n|---|---:|---|---|');
    for (const [name, value, limit, ok] of result.checks) console.log(`| ${name} | ${value} | ${limit} | ${ok ? 'cumple' : 'incumple'} |`);
    if (!result.pass) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
