import { cancelPending, childCauses, readDetail, reviewResult, type Request, type Tree } from './orchestration';
import { providerLabel, statusLabel } from './workspace';
import { queueLabel } from './sidebar-projects';
import { isClosed } from './session-lifecycle';

type Session = { title: string; status: string; kind: string };
type Actions = { request: Request; session(id: string): Session | undefined; open(id: string): void; revoke(id: string): void };

function button(label: string, run: () => void) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.addEventListener('click', event => { if (event.isTrusted) run(); });
  return b;
}

const states: Record<string, string> = {
  queued: 'En cola', delivered: 'Entregado', uncertain: 'Entrega incierta', suspended: 'Suspendido',
  cancelled: 'Cancelado', expired: 'Caducado', completed: 'Completado', success: 'Correcto',
  failed: 'Fallido', partial: 'Parcial', blocked: 'Bloqueado', withheld: 'Retenido por posible secreto',
};

function review(id: string, title: string, request: Request) {
  const dialog = document.createElement('dialog');
  dialog.className = 'session-dialog orchestration-detail';
  dialog.setAttribute('aria-labelledby', 'orchestration-heading');
  const heading = document.createElement('h2');
  heading.id = 'orchestration-heading';
  heading.textContent = 'Entregas y resultados · ' + title;
  const warning = document.createElement('p');
  warning.textContent = 'Contenido no confiable declarado por la hija. Verifica los resultados antes de usarlos.';
  const list = document.createElement('ol');
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const close = button('Cerrar', () => dialog.close());
  close.autofocus = true;
  let cursor = 0;
  const more = button('Ver más', () => void load());
  async function load() {
    if (more.getAttribute('aria-disabled') === 'true') return;
    more.setAttribute('aria-disabled', 'true');
    status.textContent = 'Consultando…';
    try {
      const page = await readDetail(request, id, cursor);
      if (!dialog.open) return;
      let shown = 0;
      for (const item of page.items) {
        const row = document.createElement('li');
        const result = item.kind === 'result';
        const state = states[item.reason ?? ''] ?? states[item.state] ?? 'Sin confirmar';
        row.textContent = result ? 'Resultado · ' + state : 'Mensaje ' + item.id + ' · ' + state;
        if (result && item.untrusted && item.reason !== 'withheld') {
          const body = document.createElement('pre');
          body.textContent = item.result ?? 'Contenido no disponible';
          row.append(body);
          if (typeof item.result === 'string' && item.resultCursor) shown = Math.max(shown, item.resultCursor);
        }
        if (!result && item.state === 'queued') {
          const cancel = button('Cancelar mensaje', async () => {
            if (cancel.getAttribute('aria-disabled') === 'true') return;
            cancel.setAttribute('aria-disabled', 'true');
            try {
              await cancelPending(request, id, page.generation, item);
              if (!dialog.open) return;
              if (document.activeElement === cancel) close.focus({ preventScroll: true });
              row.textContent = 'Mensaje cancelado';
              status.textContent = 'Cancelación confirmada.';
            } catch { status.textContent = 'Cancelación sin confirmar. Vuelve a abrir el detalle para comprobar la cola.'; }
          });
          cancel.setAttribute('aria-label', 'Cancelar mensaje ' + item.id);
          row.append(cancel);
        }
        list.append(row);
      }
      cursor = page.nextCursor;
      if (!page.hasMore && document.activeElement === more) close.focus({ preventScroll: true });
      more.hidden = !page.hasMore;
      status.textContent = list.childElementCount ? '' : 'Sin entregas ni resultados.';
      // Only acknowledge results rendered by this trusted open or pagination action.
      if (shown) await reviewResult(request, id, page.generation, shown).catch(() => {
        status.textContent = 'No se pudo registrar la revisión.';
      });
    } catch { status.textContent = 'No se pudo consultar el detalle.'; more.textContent = 'Reintentar'; }
    finally { more.removeAttribute('aria-disabled'); }
  }
  dialog.append(heading, warning, list, status, more, close);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  void load();
}

/** Keep native disclosures and focused controls mounted across status updates. */
export function orchestrationPanel(host: HTMLElement, actions: Actions) {
  const families = new Map<string, HTMLDetailsElement>();
  const children = new Map<string, HTMLElement>();
  function update(el: Element, value: string) { if (el.textContent !== value) el.textContent = value; }
  let previous: Tree | null | undefined;
  let signature = '';
  return (tree: Tree | null) => {
    if (!tree && previous === null) return;
    const next = tree ? JSON.stringify([...tree.roots, ...tree.children].map(({ id }) => {
      const s = actions.session(id);
      return [s?.title, s?.status, s?.kind];
    })) : '';
    if (tree === previous && next === signature) return;
    previous = tree;
    signature = next;
    if (!tree) document.querySelector<HTMLDialogElement>('.orchestration-detail[open]')?.close();
    const roots = new Set(tree?.roots.map(r => r.id));
    const ids = new Set(tree?.children.map(c => c.id));
    for (const [id, node] of families) if (!roots.has(id)) { node.remove(); families.delete(id); }
    for (const [id, node] of children) if (!ids.has(id)) { node.remove(); children.delete(id); }
    host.hidden = !tree?.roots.length;
    if (!tree) return;
    for (const root of tree.roots) {
      const parent = actions.session(root.id);
      const family = tree.children.filter(c => c.parentId === root.id);
      const occupied = family.filter(c => !isClosed(actions.session(c.id)?.status ?? '')).length;
      let group = families.get(root.id);
      if (!group) {
        group = document.createElement('details');
        group.append(document.createElement('summary'), document.createElement('p'),
          button('Revocar autorización', () => actions.revoke(root.id)));
        families.set(root.id, group);
        host.append(group);
      }
      update(group.children[0], (parent?.title ?? root.id) + ' · Hijas ' + occupied + '/' + root.maxChildren);
      const active = root.enabled && parent?.status === 'running';
      update(group.children[1], [providerLabel(parent?.kind ?? ''), root.rootCwd, statusLabel(parent?.status ?? ''),
        active ? 'Autorizada' : 'Cola suspendida'].join(' · '));
      const revoke = group.querySelector('button')!;
      if (!root.enabled && document.activeElement === revoke) group.querySelector('summary')!.focus();
      revoke.hidden = !root.enabled;
      for (const child of family) {
        const s = actions.session(child.id);
        let row = children.get(child.id);
        if (!row) {
          row = document.createElement('div');
          const results = button('Revisar resultados', () => review(child.id, actions.session(child.id)?.title ?? child.id, actions.request));
          results.setAttribute('aria-haspopup', 'dialog');
          row.append(button('', () => actions.open(child.id)), document.createElement('p'), results);
          children.set(child.id, row);
          group.append(row);
        }
        update(row.children[0], 'Abrir ' + (s?.title ?? child.id));
        (row.children[0] as HTMLButtonElement).disabled = !s;
        row.children[2].setAttribute('aria-label', 'Revisar resultados de ' + (s?.title ?? child.id));
        const suspended = !active || !s || isClosed(s.status);
        const showReason = !suspended || ['uncertain', 'revoked', 'closed', 'restart', 'purged'].includes(child.queue ?? '');
        const queue = showReason ? queueLabel(child.queue) : 'Cola suspendida';
        const causes = childCauses(child).filter(c => c.key !== 'delivery' &&
          !(c.key === 'permission' && child.queue === 'permission_pending' && showReason));
        update(row.children[1], [providerLabel(child.provider), child.canonicalCwd, statusLabel(s?.status ?? ''),
          queue || 'Cola vacía', !suspended && child.pending ? child.pending + ' pendientes' : '',
          ...causes.map(c => c.reason)
        ].filter(Boolean).join(' · '));
      }
    }
  };
}
