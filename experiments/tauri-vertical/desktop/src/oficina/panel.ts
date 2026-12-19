import './panel.css';
import { activity, availability, counts, Demo, health, motion, scenarios, scheduler, signal, sprite, stations, summary,
  type Provider, type Scenario, type Snapshot, type Station, type Status } from './model';
import { room } from './room';

const sheets = {
  '01-perro': new URL('../assets/oficina/64px/01-perro.png?no-inline', import.meta.url).href,
  '02-gato-gris-azul': new URL('../assets/oficina/64px/02-gato-gris-azul.png?no-inline', import.meta.url).href,
};

export function mountOffice(host: HTMLElement, provider: Provider = new Demo()) {
  host.innerHTML = `
    <div class="office-content">
      <header><h2>La Oficina</h2><label hidden>Modo demo <select aria-label="Escenario de demostración"></select></label></header>
      <div class="office-scene"><canvas width="480" height="270" aria-hidden="true"></canvas></div>
      <div class="office-state" aria-live="polite"></div>
      <section class="office-details" aria-live="polite" hidden></section>
    </div>`;
  const select = host.querySelector('select')!;
  if (provider instanceof Demo) {
    select.parentElement!.hidden = false;
    for (const [key, title] of Object.entries(scenarios)) select.add(new Option(title, key));
    select.onchange = () => provider.select(select.value as Scenario);
  }
  const content = host.querySelector<HTMLElement>('.office-content')!;
  const scene = host.querySelector<HTMLElement>('.office-scene')!;
  const canvas = host.querySelector('canvas')!;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  const details = host.querySelector<HTMLElement>('.office-details')!;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let snapshot: Snapshot | undefined;
  let selected: { station: Station; documents: boolean } | undefined;

  let currentTick = 0;
  let reducedMotion = reduced.matches;

  function describe() {
    if (!selected || !snapshot) return;
    const { station, documents } = selected;
    const s = snapshot.bots[station.bot];
    const title = document.createElement('h3');
    title.textContent = documents ? `Documentos de ${station.desk}` : `${station.name} · ${station.title}`;
    const list = document.createElement('ul');
    const rows = documents ? counts(s) : [
      s.health === 'stale' ? 'Actividad desconocida' : `${availability[s.availability]} · ${activity[s.activity]}`,
      `Salud · ${health[s.health]}`, `Última señal · ${signal(s)} (Bogotá)`,
    ];
    if (documents && s.health === 'stale') rows.unshift('Últimos datos conocidos');
    if (!rows.length) rows.push('Sin documentos');
    for (const row of rows) {
      const item = document.createElement('li');
      item.textContent = row;
      list.append(item);
    }
    if (details.firstElementChild?.textContent !== title.textContent || details.lastElementChild?.textContent !== list.textContent) {
      details.replaceChildren(title, list);
    }
    details.hidden = false;
  }

  function hit(name: string) {
    const button = document.createElement('button');
    button.className = 'office-hit';
    button.setAttribute('aria-label', name);
    button.title = name;
    scene.append(button);
    return button;
  }
  const pets = stations.map(station => {
    let greetUntil = 0;
    let started = 0;
    const image = new Image();
    image.src = sheets[station.file];
    const pet = hit(`Ficha de ${station.name}`);
    const docs = hit(`Documentos de ${station.desk}`);
    docs.style.left = (station.bed + station.direction*127 - 32)/480*100 + '%';
    docs.style.top = 86/270*100 + '%';
    const card = document.createElement('button');
    card.innerHTML = '<strong></strong><span></span>';
    card.firstElementChild!.textContent = `${station.name} · ${station.desk}`;
    host.querySelector('.office-state')!.append(card);
    function open(documents: boolean) {
      selected = { station, documents };
      describe();
      if (!documents) {
        greetUntil = currentTick + 8;
        animator.paint();
      }
      details.scrollIntoView({ block: 'nearest' });
    }
    docs.onclick = () => open(true);
    pet.onclick = card.onclick = () => open(false);
    function reset() {
      started = currentTick;
      greetUntil = 0;
    }
    function animate(s: Status, tick: number) {
      const waving = tick < greetUntil;
      const frame = motion(s, station, tick - started, reducedMotion);
      if (frame.pose !== 'sleep' && s.availability !== 'off') {
        ctx.fillStyle = '#924c46';
        ctx.fillRect(frame.x-21, 220, 42, 4);
        ctx.fillRect(frame.x-16, 224, 32, 2);
      }
      const source = sprite(waving ? 'greet' : frame.pose, tick - started, frame.x, waving ? 222 : frame.y);
      ctx.drawImage(image, ...source);
      pet.style.left = source[4]/480*100 + '%';
      pet.style.top = source[5]/270*100 + '%';
      return frame.moving || (waving && !reducedMotion);
    }
    return { station, image, pet, card, reset, animate };
  });

  let ready = false;
  const animator = scheduler(tick => {
    if (!snapshot || !ready || host.hidden || document.hidden) return false;
    currentTick = tick;
    // A scenario can repaint with the new preference before the media change event.
    if (reducedMotion !== reduced.matches) {
      reducedMotion = reduced.matches;
      for (const pet of pets) pet.reset();
    }
    room(ctx, snapshot);
    let moving = false;
    for (const { station, animate } of pets) {
      if (animate(snapshot.bots[station.bot], tick)) moving = true;
    }
    return moving;
  }, idle => { canvas.dataset.idle = String(idle); });
  Promise.all(pets.map(p => p.image.decode())).then(() => {
    ready = true;
    animator.paint();
  }, () => {
    const warning = document.createElement('p');
    warning.textContent = 'No se pudieron cargar las mascotas. Las fichas siguen disponibles.';
    scene.replaceChildren(warning);
  });

  const unsubscribe = provider.subscribe(next => {
    for (const { station, card, reset } of pets) {
      const old = snapshot?.bots[station.bot];
      const s = next.bots[station.bot];
      if (!old || old.activity !== s.activity || old.event !== s.event || old.availability !== s.availability || old.health !== s.health) reset();
      const label = summary(s);
      if (card.lastElementChild!.textContent !== label) card.lastElementChild!.textContent = label;
      card.dataset.health = s.health;
    }
    snapshot = next;
    describe();
    animator.paint();
  });

  function scale() {
    if (host.hidden) return;
    const factor = Math.max(1, Math.floor(Math.min((host.clientWidth-24)/480, (host.clientHeight-148)/270)));
    content.style.width = 480*factor+'px';
  }
  const resize = new ResizeObserver(scale);
  resize.observe(host);
  function visibility() {
    if (host.hidden || document.hidden) animator.stop();
    else animator.paint();
  }
  function changeMotion() {
    if (reducedMotion !== reduced.matches) visibility();
  }
  reduced.addEventListener('change', changeMotion);
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pagehide', animator.stop);
  window.addEventListener('pageshow', visibility);
  return {
    show(visible: boolean) {
      host.hidden = !visible;
      scale();
      visibility();
      if (visible) (select.parentElement!.hidden ? pets[0].pet : select).focus();
    },
    dispose() {
      host.hidden = true;
      animator.stop();
      resize.disconnect();
      unsubscribe();
      reduced.removeEventListener('change', changeMotion);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', animator.stop);
      window.removeEventListener('pageshow', visibility);
    },
  };
}
