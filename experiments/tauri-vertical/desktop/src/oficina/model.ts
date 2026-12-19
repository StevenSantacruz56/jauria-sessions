export const stations = [
  { bot: 'aduana', title: 'Billie Aduanero', desk: 'Aduana', name: 'Billie', file: '02-gato-gris-azul', bed: 50, direction: 1 },
  { bot: 'soporte', title: 'Bot de soporte', desk: 'Soporte', name: 'Magnus', file: '01-perro', bed: 430, direction: -1 },
] as const;
export type Station = typeof stations[number];

export const availability = { scheduled: 'En horario', paused: 'En pausa', off: 'Fuera de horario' };
export const activity = {
  idle: 'Libre', checking: 'Consultando', analyzing: 'Analizando un caso',
  reviewing: 'Revisando un PR', implementing: 'Implementando', publishing: 'Publicando',
};
export const health = { ok: 'Correcto', degraded: 'Servicio degradado', error: 'Error técnico', stale: 'Sin señal' };
export const groups = { ci: 'Esperando checks', human: 'Esperando persona', execution: 'Por ejecutar', done: 'Terminado' };
type EventKind = 'approved' | 'published' | 'finding' | 'unknown';
export type Status = {
  availability: keyof typeof availability;
  activity: keyof typeof activity;
  health: keyof typeof health;
  work: Record<keyof typeof groups, number>;
  lastSignal: number; // Unix ms
  event: EventKind | null;
};
export type Snapshot = { version: 1; bots: Record<Station['bot'], Status> };
export interface Provider {
  subscribe(receive: (snapshot: Snapshot) => void): () => void;
}

export function verdict(value: unknown): EventKind {
  if (value === 'aprobado') return 'approved';
  if (value === 'cambios') return 'finding';
  return 'unknown';
}

export const scenarios = {
  mixed: 'Turno de tarde', work: 'Trabajo', ci: 'Espera de CI', human: 'Espera de persona',
  error: 'Error técnico', paused: 'Pausa', off: 'Fuera de horario', stale: 'Sin señal',
  checking: 'Consulta rutinaria', finding: 'Hallazgo', success: 'Resultado confirmado',
};
export type Scenario = keyof typeof scenarios;
function sample(key: Scenario, bot: Station['bot']): Status {
  const billie = bot === 'aduana';
  const state: Status = {
    availability: 'scheduled', activity: 'idle', health: 'ok', event: null,
    lastSignal: Date.UTC(2026, 11, 18, 20, 20),
    work: { ci: 0, human: 0, execution: 0, done: 0 },
  };
  switch (key) {
    case 'mixed':
      if (billie) { state.work.ci = 3; state.work.execution = 1; }
      else state.work.human = 2;
      break;
    case 'work':
      state.activity = billie ? 'reviewing' : 'analyzing';
      state.work.execution = 1;
      break;
    case 'checking': state.activity = 'checking'; break;
    case 'ci': state.work.ci = 2; break;
    case 'human': state.work.human = 1; break;
    case 'error': state.health = 'error'; break;
    case 'paused': state.availability = 'paused'; break;
    case 'off':
      state.availability = 'off';
      state.lastSignal = Date.UTC(2026, 11, 19, 2, 59);
      if (billie) state.work.ci = 2;
      break;
    case 'stale':
      state.health = 'stale';
      state.lastSignal -= 600_000;
      break;
    case 'finding':
      state.event = 'finding';
      state.work.human = 1;
      break;
    case 'success':
      state.event = billie ? verdict('aprobado') : 'published';
      state.work.done = 1;
      break;
  }
  return state;
}

export class Demo implements Provider {
  private listeners = new Set<(snapshot: Snapshot) => void>();
  private current: Scenario = 'mixed';
  private read(): Snapshot {
    return { version: 1, bots: { aduana: sample(this.current, 'aduana'), soporte: sample(this.current, 'soporte') } };
  }
  subscribe(receive: (snapshot: Snapshot) => void) {
    this.listeners.add(receive);
    receive(this.read());
    return () => this.listeners.delete(receive);
  }
  select(key: Scenario) {
    this.current = key;
    const snapshot = this.read();
    this.listeners.forEach(receive => receive(snapshot));
  }
}

const clock = new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
export const signal = (s: Status) => clock.format(s.lastSignal);
export const counts = (s: Status) => (Object.keys(groups) as (keyof typeof groups)[])
  .filter(k => s.work[k] > 0).map(k => `${groups[k]} · ${s.work[k]}`);

export function summary(s: Status) {
  if (s.health === 'stale') return `Sin señal · Última señal ${signal(s)}`;
  const result = s.event === 'finding' ? 'Hallazgo' : s.event === 'approved' ? 'PR aprobado' : s.event === 'published' ? 'Publicado' : null;
  const label = s.availability === 'scheduled' ? activity[s.activity] : availability[s.availability];
  return [s.health !== 'ok' && health[s.health], s.health === 'ok' && result || label, ...counts(s)].filter(Boolean).join(' · ');
}

export type Pose = 'sit' | 'sleep' | 'greet' | 'jump' | 'walk_left' | 'walk_right';
export const frameMs = 100;
export function sprite(pose: Pose, tick: number, x: number, y: number) {
  const [column, row] = pose === 'walk_right' || pose === 'walk_left'
    ? [tick % 8, pose === 'walk_right' ? 0 : 1]
    : [({ sit: 0, greet: 1, jump: 2, sleep: 3 })[pose], 2];
  return [column * 64, row * 64, 64, 64, x - 32, y - 62, 64, 64] as const;
}

// One trip to the desk and back per activity change. A heartbeat cannot start a walk.
export function motion(s: Status, station: Station, tick: number, reduced: boolean, petted = false) {
  const frame = activityFrame(s, station, tick, reduced);
  return petted && !reduced ? { ...frame, pose: 'greet' as const, y: 222, moving: true } : frame;
}

function activityFrame(s: Status, station: Station, tick: number, reduced: boolean) {
  const { bed, direction } = station;
  const home = bed + direction * 72;
  const still = (pose: Pose, x = home, y = 222, moving = false) => ({ pose, x, y, moving });
  const asleep = s.availability === 'off' && s.health !== 'stale';
  if (s.health === 'stale') return still('sit');
  if (asleep) return still('sleep', bed);
  if (reduced || s.availability === 'paused' || s.health === 'error') return still('sit');
  if (s.event === 'finding' && tick < 7) return still('jump', home, 222 - 2 * tick * (7 - tick), true);
  if ((s.event === 'approved' || s.event === 'published') && tick < 8) return still('greet', home, 222, true);
  if (s.activity === 'idle' || s.activity === 'checking' || tick >= 32) return still('sit');
  const right = (tick < 16) === (direction === 1);
  return still(right ? 'walk_right' : 'walk_left', home + direction * 4 * Math.min(tick, 32 - tick), 222, true);
}

export function scheduler(draw: (tick: number) => boolean, onIdle: (idle: boolean) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tick = 0;
  function stop() {
    clearTimeout(timer);
    timer = undefined;
    onIdle(true);
  }
  function paint() {
    clearTimeout(timer);
    timer = draw(tick) ? setTimeout(() => { tick++; paint(); }, frameMs) : undefined;
    onIdle(timer === undefined);
  }
  return { stop, paint };
}
