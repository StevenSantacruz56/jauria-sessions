import assert from 'node:assert/strict';
import test from 'node:test';
import { Orchestration } from '../src/orchestration.ts';
import { defaultChildQuota } from '../src/new-session.ts';
import { orchestrationLabel } from '../src/sidebar-projects.ts';

const status = { generation: 'one', orchestrationVersion: 1, orchestrationRevision: 0 };
const session = { id: 's', cwd: '/a', kind: 'codex', status: 'running' };
const empty = { revision: 0, roots: [], children: [] };

test('runner antiguo o parcial no recibe RPC y descarta una lectura tardía', async () => {
  const model = new Orchestration();
  const pending = model.load(status, async <T>() => empty as T);
  for (const partial of [{ generation: 'old' }, { generation: 'old', orchestrationVersion: 1 },
    { ...status, orchestrationVersion: 2 }, { ...status, orchestrationRevision: -1 }]) {
    assert.equal(await model.load(partial, async () => assert.fail()), false);
    assert.equal(model.change(partial, session, 2), null);
  }
  assert.equal(await pending, false);
  assert.equal(model.tree, null);
});

test('una lectura por revisión, generación de proceso, cuota y ninguna entrada ni permiso', async () => {
  const calls: unknown[] = [];
  const request = async <T>(op: string, args: object) => {
    calls.push([op, args]);
    return (op === 'orchestration_tree' ? empty : { ...args, revision: 1 }) as T;
  };
  const model = new Orchestration();
  await Promise.all([model.load(status, request), model.load(status, request)]);
  await model.load(status, request);
  assert.deepEqual([1,2,3,8,9].map(defaultChildQuota), [0,1,2,2,0]);
  assert.equal(model.change(status, session, 0), null);
  assert.equal(model.change(status, { ...session, kind: 'terminal' }, 2), null);
  await model.set(request, model.change(status, { ...session, codex: { generation: 3 } }, 2)!);
  assert.deepEqual(calls, [['orchestration_tree', {}], ['orchestration_set', { id: 's', enabled: true, maxChildren: 2, generation: 'one:3' }]]);
});

test('parentesco recuperado bloquea nietas y permite revocar aun sin plazas', async () => {
  const model = new Orchestration();
  const tree = { revision: 2, roots: [{ id: 'p', enabled: true, rootCwd: '/a', maxChildren: 2 }],
    children: [{ id: 's', parentId: 'p', rootId: 'p', provider: 'codex', canonicalCwd: '/a/sub' }] };
  await model.load(status, async <T>() => tree as T);
  assert.equal(model.change(status, session, 2), null);
  assert.equal(orchestrationLabel(model.tree, 's'), 'Hija de p');
  assert.equal(model.change(status, { ...session, id: 'p', status: 'exited' }, 0)?.enabled, false);
});

test('el simulador separa el canal restringido, registra llamadas y exige confirmación', async () => {
  const { installOrchestration } = await import('./browser/orchestration-fixture.ts');
  const boundary: any = {};
  const page = { addInitScript(fn: Function, options: object) {
    Function('window', 'options', `(${fn.toString()})(options)`)(boundary, options);
  } };
  await installOrchestration(page as any, { version: 1 });
  const fixture = boundary.orchestrationFixture;
  const snapshot = () => ({ ...status, sessions: [session], ...fixture.status() });
  const request = async <T>(op: string, args: object) => {
    const reply = fixture.rpc({ op, args }, snapshot);
    if (!reply.ok) throw new Error(reply.error);
    return reply.result as T;
  };
  const model = new Orchestration();
  await model.load(snapshot(), request);
  const change = model.change(snapshot(), session, 2)!;
  await assert.rejects(model.set(request, change), /cancelada/);
  assert.equal(fixture.tree.roots.length, 0);
  fixture.confirm = true;
  await model.set(request, change);
  await model.load(snapshot(), request);
  assert.equal(model.change(snapshot(), session, 2)?.enabled, false);
  assert.deepEqual(fixture.calls, ['orchestration_tree','orchestration_set','orchestration_set','orchestration_tree']);
  assert.throws(() => fixture.rpc({ op: 'orchestration_launch' }), /Unknown/);
  assert.throws(() => boundary.orchestrationMcp.rpc('orchestration_set'), /Unknown/);
});

test('el historial exige reconfirmación y un nuevo proceso invalida el árbol en caché', async () => {
  const model = new Orchestration();
  const root = { id: 's', enabled: true, rootCwd: '/a', maxChildren: 2 };
  const snapshot = (generation: number) => ({ ...status, sessions: [{ ...session, codex: { generation } }] });
  await model.load(snapshot(1), async <T>() => ({ ...empty, roots: [root] }) as T);
  assert.equal(await model.load(snapshot(2), async () => assert.fail('misma revisión')), true);
  assert.match(orchestrationLabel(model.tree, 's'), /reconfirmación/);
  assert.deepEqual(model.change(snapshot(2), snapshot(2).sessions[0], 1),
    { id: 's', enabled: true, maxChildren: 1, generation: 'one:2' });
  assert.equal(model.change(snapshot(2), { ...session, status: 'exited' }, 1), null);
});

test('reconstruir el historial con la misma revisión permite revocar tras confirmar', async () => {
  const model = new Orchestration();
  const snapshot = { ...status, orchestrationRevision: 1, sessions: [session] };
  const root = { id: 's', enabled: false, requiresConfirmation: true, rootCwd: '/a', maxChildren: 1 };
  const read = async <T>() => ({ ...empty, revision: 1, roots: [{ ...root }] }) as T;
  await model.load(snapshot, read);
  const change = model.change(snapshot, session, 1)!;
  assert.equal(change.enabled, true);
  await model.set(async <T>() => ({ ...change, revision: 1 }) as T, change);
  root.enabled = true;
  root.requiresConfirmation = false;
  assert.ok(await model.load(snapshot, read));
  assert.equal(model.change(snapshot, session, 1)?.enabled, false);
});

test('avisos de cola solo con las tres capacidades y sin RPC de agente', async () => {
  const model = new Orchestration();
  const child = { id:'c', parentId:'s', rootId:'s', canonicalCwd:'/a', provider:'codex', queue:'permission_pending' };
  const calls:string[] = [];
  for (const [launch, messaging] of [[1,0],[0,1],[1,1],[1,2]]) {
    await model.load({ ...status, orchestrationLaunchVersion:launch, orchestrationMessagingVersion:messaging },
      async <T>(op:string) => { calls.push(op); return { ...empty, children:[child] } as T; });
    assert.equal(orchestrationLabel(model.tree,'c').includes('permiso pendiente'),launch===1 && messaging===1);
  }
  assert.deepEqual(calls, ['orchestration_tree']);
});

test('lanzamiento restringido, respuesta perdida y revocación sin entrada ni aprobación', async () => {
  const { canLaunchChildren } = await import('../src/new-session.ts');
  const full = { ...status, codexVersion: 1, orchestrationLaunchVersion: 1 };
  assert.ok(canLaunchChildren(full));
  for (const partial of [status, { ...full, codexVersion: 0 }, { ...full, orchestrationRevision: undefined }, { ...full, orchestrationLaunchVersion: 2 }])
    assert.equal(canLaunchChildren(partial), false);
  const { installOrchestration } = await import('./browser/orchestration-fixture.ts');
  const w: any = {};
  await installOrchestration({ addInitScript(fn: Function, options: object) {
    Function('window','options', `(${fn.toString()})(options)`)(w, options);
  } } as any, { version: 1, launchVersion: 1, launchState: 'unknown', confirm: true });
  const bridge = w.orchestrationFixture;
  const mcp = w.orchestrationMcp;
  const parent = bridge.rpc({ op: 'start_codex', args: session }).result;
  const args = { provider: 'codex', cwd: '.', title: 'Tarea', prompt: 'Revisar', idempotencyKey: 'k' };
  const launch = () => mcp.rpc('orchestration_launch', args, 's');
  assert.throws(launch, /Unauthorized/);
  const set = (enabled: boolean) => bridge.rpc({ op: 'orchestration_set', args: { id:'s', generation:'one:1', maxChildren:1, enabled } }, () => ({ ...full, sessions: [parent] }));
  assert.ok(set(true).ok);
  launch();
  const receipt = mcp.rpc('orchestration_receipt', { idempotencyKey: 'k' }, 's');
  assert.equal(receipt.state, 'unknown');
  assert.deepEqual(launch(), receipt);
  assert.throws(() => mcp.rpc('orchestration_launch', { ...args, prompt:'Otro' }, 's'), /Conflict/);
  assert.throws(() => mcp.rpc('orchestration_launch', args, receipt.sessionId), /Unauthorized/);
  assert.equal(mcp.rpc('orchestration_children', {}, 's').children.length, 1);
  assert.ok(set(false).ok);
  assert.throws(launch, /Unauthorized/);
  assert.deepEqual(bridge.calls, ['start_codex','orchestration_set','orchestration_set']);
});

test('mensajería separa el resultado declarado del fin nativo y del bridge', async () => {
  const { installOrchestration } = await import('./browser/orchestration-fixture.ts');
  const w: any = {};
  await installOrchestration({ addInitScript(fn: Function, options: object) {
    Function('window','options', `(${fn.toString()})(options)`)(w, options);
  } } as any, { version:1, launchVersion:1, messagingVersion:1, queueState:'permission_pending', confirm:true });
  const bridge = w.orchestrationFixture;
  const mcp = w.orchestrationMcp;
  const parent = bridge.rpc({ op:'start_codex', args:session }).result;
  const change = (enabled:boolean) => bridge.rpc({ op:'orchestration_set', args:{ id:'s', generation:'one:1', maxChildren:1, enabled } },
    () => ({ ...status, sessions:[parent] }));
  assert.ok(change(true).ok);
  const { sessionId, turnId } = mcp.rpc('orchestration_launch',
    { provider:'codex',cwd:'.',title:'Prueba',prompt:'Analiza',idempotencyKey:'launch' }, 's');
  const send = (key:string) => mcp.rpc('orchestration_send',{sessionId,text:'Continuar',idempotencyKey:key},'s');
  const read = () => mcp.rpc('orchestration_results',{sessionId,after:0,maxBytes:8192},'s');
  const wait = (afterEvent:number) => mcp.rpc('orchestration_wait',{sessionId,afterEvent,timeoutMs:0},'s');
  assert.equal(send('one').state,'permission_pending');
  assert.deepEqual(send('one'),send('one'));
  assert.deepEqual(read().items,[]);
  const args = {turnId,status:'partial',result:'Avance',idempotencyKey:'reply'};
  assert.throws(() => mcp.rpc('orchestration_report',args,'s'));
  const report = () => mcp.rpc('orchestration_report',args,sessionId);
  assert.deepEqual(report(),report());
  assert.equal(wait(0).state,'permission_pending');
  mcp.complete(sessionId,turnId);
  mcp.complete(sessionId,turnId);
  assert.equal(wait(0).outcome,'completed');
  assert.equal(wait(1).state,'permission_pending');
  assert.deepEqual(read().items,[{turnId,status:'partial',result:'Avance',untrusted:true}]);
  assert.ok(change(false).ok);
  assert.throws(read);
  assert.throws(() => mcp.rpc('session_events',{},'s'));
  assert.deepEqual(bridge.calls,['start_codex','orchestration_set','orchestration_set']);
});

test('interfaz completa, detalle bajo demanda y cancelación exclusiva de la cola humana', async () => {
  const { installOrchestration } = await import('./browser/orchestration-fixture.ts');
  const { uiSupported, readDetail, cancelPending, reviewResult, childCauses } = await import('../src/orchestration.ts');
  const w: any = {};
  const child = { id:'c', parentId:'s', rootId:'s', canonicalCwd:'/a', provider:'codex', queue:'uncertain', withheld:7, latestResult:8 };
  await installOrchestration({ addInitScript(fn: Function, options: object) {
    Function('window','options', `(${fn.toString()})(options)`)(w, options);
  } } as any, { version:1, launchVersion:1, messagingVersion:1, uiVersion:1, children:[child],
    details: { c: [{id:'one',kind:'message',state:'uncertain'}, {id:'two',kind:'message',state:'queued'},
      {id:'three',kind:'result',state:'partial',untrusted:true,resultCursor:8,result:'<a href="/">texto</a>'}] } });
  const bridge = w.orchestrationFixture;
  const snapshot = () => ({ ...status, ...bridge.status(), sessions: [{...session,id:'c',codex:{generation:1}}] });
  const request = async <T>(op: string, args: object) => {
    const reply = bridge.rpc({ op, args }, snapshot);
    if (!reply.ok) throw new Error(reply.error);
    return reply.result as T;
  };
  assert.ok(uiSupported(snapshot()));
  for (const key of ['orchestrationUiVersion','orchestrationMessagingVersion','orchestrationLaunchVersion','orchestrationVersion','orchestrationRevision'])
    assert.equal(uiSupported({...snapshot(),[key]:undefined}), false);
  const model = new Orchestration();
  await model.load(snapshot(),request);
  for (let n=0;n<12;n++) await model.load({...snapshot(), sessions:[{...session,id:'live-'+n}]},request);
  assert.deepEqual(bridge.calls,['orchestration_tree']);
  assert.deepEqual(childCauses(child).map(c => c.reason), ['Entrega incierta','Resultado retenido por posible secreto','Resultado pendiente de revisión']);
  const page = await readDetail(request,'c',0);
  assert.equal(page.items[2].untrusted,true);
  for (const item of [page.items[0],page.items[2]]) await assert.rejects(cancelPending(request,'c',page.generation,item));
  assert.deepEqual(bridge.calls,['orchestration_tree','orchestration_detail']);
  await assert.rejects(reviewResult(request,'c',page.generation,7));
  await reviewResult(request,'c',page.generation,page.items[2].resultCursor!);
  await model.load(snapshot(),request);
  assert.deepEqual(childCauses(model.tree!.children[0]).map(c => c.key), ['delivery','withheld:7']);
  await assert.rejects(cancelPending(request,'c','old',page.items[1]));
  await cancelPending(request,'c',page.generation,page.items[1]);
  await assert.rejects(cancelPending(request,'c',page.generation,page.items[1]));
  assert.equal((await readDetail(request,'c',0)).items[1].reason,'cancelled');
  assert.throws(() => w.orchestrationMcp.rpc('orchestration_cancel_pending',{},'s'),/Unknown/);
  assert.ok(bridge.calls.every((op:string) => ['orchestration_tree','orchestration_detail','orchestration_review_result','orchestration_cancel_pending'].includes(op)));
});
