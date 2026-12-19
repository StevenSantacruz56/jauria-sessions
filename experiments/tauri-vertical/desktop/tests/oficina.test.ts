import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { counts, Demo, frameMs, motion, scheduler, signal, sprite, stations, summary, verdict,
  type Pose, type Scenario, type Snapshot } from '../src/oficina/model.ts';

const assets = new URL('../src/assets/oficina/64px/', import.meta.url);
const atlas = JSON.parse(readFileSync(new URL('atlas.json', assets), 'utf8'));
const [billie, magnus] = stations;
function sample(scenario: Scenario) {
  const demo = new Demo();
  let current!: Snapshot;
  const detach = demo.subscribe(next => { current = next; });
  demo.select(scenario);
  detach();
  return current.bots;
}

test('Oficina · hojas, origen, direcciones y poses del atlas original', () => {
  assert.deepEqual(stations.map(s => [s.name, s.file, s.desk]), [
    ['Billie','02-gato-gris-azul','Aduana'], ['Magnus','01-perro','Soporte'],
  ]);
  for (const { file } of stations) {
    const png = readFileSync(new URL(file+'.png', assets));
    assert.equal(png.readUInt32BE(16), atlas.columns * atlas.frameWidth);
    assert.equal(png.readUInt32BE(20), atlas.rows * atlas.frameHeight);
  }
  for (const dir of ['walk_right', 'walk_left'] as const) {
    const walk = atlas.animations[dir];
    assert.equal(frameMs, 1000 / walk.fps);
    for (let i=0; i<=walk.count; i++) {
      assert.deepEqual(sprite(dir, i, atlas.origin.x, atlas.origin.y), [64*(i%8),64*walk.row,64,64,0,0,64,64]);
    }
  }
  for (const pose of Object.keys(atlas.poses)) {
    const [x,y] = atlas.poses[pose];
    assert.deepEqual(sprite(pose as Pose, 9, 120, 220), [x*64,y*64,64,64,88,158,64,64]);
  }
});

test('Oficina · ambos recorren las dos direcciones y vuelven al reposo', () => {
  const bots = sample('work');
  for (const station of stations) {
    const at = (i: number) => motion(bots[station.bot], station, i, false);
    assert.equal(at(0).pose, station === magnus ? 'walk_left' : 'walk_right');
    assert.notEqual(at(0).pose, at(16).pose);
    assert.equal(at(32).x, at(0).x);
    assert.equal(at(32).moving, false);
    assert.equal(motion(bots[station.bot], station, 5, true).moving, false);
  }
});

test('Oficina · disponibilidad, salud y colas se conservan independientemente', () => {
  const idle = sample('mixed').aduana;
  assert.equal(idle.activity, 'idle');
  assert.deepEqual(counts(idle), ['Esperando checks · 3','Por ejecutar · 1']);
  for (const scenario of ['ci','human','checking','paused','error','stale'] as const) {
    assert.equal(motion(sample(scenario).aduana,billie,0,false).pose,'sit');
  }
  const off = sample('off').aduana;
  assert.match(summary(off), /Fuera de horario.*checks/);
  assert.equal(motion(off,billie,0,false).pose,'sleep');
  const stale = { ...sample('work').aduana, health: 'stale' as const };
  assert.equal(signal(stale),'15:20');
  assert.equal(summary(stale),'Sin señal · Última señal 15:20');
  assert.equal(motion(stale,billie,0,false).moving,false);
});

test('Oficina · el salto es un hallazgo, el error persiste y los desconocidos no celebran', () => {
  const finding = sample('finding').aduana;
  assert.equal(motion(finding,billie,3,false).pose,'jump');
  assert.ok(motion(finding,billie,3,false).y < 222);
  assert.equal(motion(finding,billie,3,true).moving,false);
  const error = { ...finding, health:'error' as const };
  for (const tick of [0,4,50]) assert.equal(motion(error,billie,tick,false).pose,'sit');
  assert.match(summary(error), /Error técnico/);
  const ok = sample('success').aduana;
  assert.equal(motion(ok,billie,0,false).pose,'greet');
  assert.equal(motion(ok,billie,8,false).moving,false);
  for (const value of ['aprobado-manual','no-aprobado','pendiente-steven','aprobado ',null,0,{},'otro']) {
    const event = verdict(value);
    assert.equal(event,'unknown');
    assert.equal(motion({ ...finding, event },billie,0,false).pose,'sit');
  }
});

test('Oficina · con movimiento reducido, resultado y caricia mantienen la pose de reposo', () => {
  const success = sample('success');
  const idle = sample('mixed');
  for (const station of stations) {
    const resting = motion(idle[station.bot], station, 0, true);
    assert.equal(resting.pose, 'sit');
    assert.equal(resting.moving, false);
    assert.deepEqual(motion(success[station.bot], station, 0, true), resting);
    assert.deepEqual(motion(idle[station.bot], station, 0, true, true), resting);
    const greeting = motion(idle[station.bot], station, 20, false, true);
    assert.equal(greeting.pose, 'greet');
    assert.equal(greeting.moving, true);
  }
});

test('Oficina · sin ticks en reposo ni oculta, un solo temporizador a 10 fps', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ticks: number[] = [];
  let animate = false;
  const idle: boolean[] = [];
  const loop = scheduler(tick => { ticks.push(tick); return animate && tick < 2; }, value => idle.push(value));
  loop.paint();
  t.mock.timers.tick(5000);
  assert.deepEqual(ticks,[0]);
  animate = true;
  loop.paint();
  t.mock.timers.tick(99);
  assert.deepEqual(ticks,[0,0]);
  t.mock.timers.tick(1);
  loop.stop();
  t.mock.timers.tick(5000);
  assert.deepEqual(ticks,[0,0,1]);
  loop.paint();
  t.mock.timers.tick(100);
  t.mock.timers.tick(5000);
  assert.deepEqual(ticks,[0,0,1,1,2]);
  assert.deepEqual(idle, [true, false, false, true, false, true]);
});
