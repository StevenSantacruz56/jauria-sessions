import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { createServer } from 'vite';
import { installWorkbench, workbenchReady } from './workbench-fixture.ts';

for (const engine of [chromium, webkit]) {
  test(`${engine.name()} · autorización humana, revocación y compatibilidad`, async t => {
    const server = await createServer({ configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
    await server.listen();
    t.after(() => server.close());
    const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {});
    t.after(() => browser.close());
    for (const orchestration of [{}, { version: 1, omitRevision: true }, { version: 1 }]) {
      const page = await browser.newPage();
      await installWorkbench(page, { open: 1, closed: 0, orchestration });
      await workbenchReady(page, server.resolvedUrls!.local[0]);
      const menu = page.locator('.pane:visible .pane-menu summary').first();
      const toggle = page.locator('.pane:visible [data-action="orchestration"]').first();
      await menu.click();
      const calls = () => page.evaluate(() => (window as any).orchestrationFixture.calls as string[]);
      if (!orchestration.version || orchestration.omitRevision) {
        assert.equal(await toggle.isHidden(), true);
        assert.deepEqual((await calls()).filter(op => op.startsWith('orchestration_')), []);
      } else {
        await toggle.waitFor({ state: 'visible' });
        await toggle.evaluate(el => (el as HTMLButtonElement).click());
        assert.ok(!(await calls()).includes('orchestration_set'));
        await toggle.click();
        await page.waitForFunction(() => document.querySelector('#notice')?.textContent?.includes('cancelada'));
        await page.evaluate(() => { (window as any).orchestrationFixture.confirm = true; });
        await menu.click(); await toggle.click();
        await page.locator('.session-item[data-orchestration="root"]').waitFor();
        await menu.click();
        assert.match(await toggle.innerText(), /Revocar/);
        await toggle.click();
        await page.locator('.session-item[data-orchestration="root"]').waitFor({ state: 'detached' });
        const log = await calls();
        assert.equal(log.filter(op => op === 'orchestration_set').length, 3);
        assert.deepEqual(log.filter(op => ['input','codex_turn','codex_permission','confirm_codex_permission','interrupt','codex_interrupt'].includes(op)), []);
      }
      await page.close();
    }
  });
}

for (const engine of [chromium, webkit]) {
  test(`${engine.name()} · Codex estructurado y canal separado de lanzamiento`, async t => {
    const server = await createServer({ configFile: false, logLevel: 'error', server: { host:'127.0.0.1', port:0, hmr:false } });
    await server.listen();
    t.after(() => server.close());
    const browser = await engine.launch(engine === chromium ? { channel:'chrome' } : {});
    t.after(() => browser.close());
    for (const capabilities of [{ version:1 }, { launchVersion:1 }, { version:1, launchVersion:1 }, { version:1, launchVersion:1, messagingVersion:1 }]) {
      const page = await browser.newPage();
      await installWorkbench(page, { open:0, closed:0, orchestration:{ ...capabilities, confirm:true, launchState:'unknown' } });
      await workbenchReady(page, server.resolvedUrls!.local[0]);
      await page.evaluate(() => (window as any).workbench.setTools([{ tool:'codex', available:true, version:'0.167.1', path:'/synthetic/codex' }]));
      await page.locator('#new-session').click();
      await page.locator('#recheck-tools').click();
      await page.locator('input[name=provider][value=codex]').check();
      const option = page.locator('#structured-codex');
      if (!capabilities.version || !capabilities.launchVersion) {
        assert.equal(await option.isVisible(), false);
      } else {
        await option.check();
        await page.locator('#start-session').click();
        await page.locator('.pane:visible .pane-menu summary').first().click();
        await page.locator('.pane:visible [data-action="orchestration"]').first().click();
        await page.locator('.session-item[data-orchestration="root"]').waitFor();
        const result = await page.evaluate(() => {
          const w = window as any;
          const parent = w.workbench.sessions[0].id;
          const mcp = w.orchestrationMcp;
          const args = { provider:'codex', cwd:'.', title:'Prueba', prompt:'Revisa', idempotencyKey:'one' };
          mcp.rpc('orchestration_launch',args,parent);
          return [mcp.rpc('orchestration_launch',args,parent),mcp.rpc('orchestration_receipt',{ idempotencyKey:'one' },parent),
            mcp.rpc('orchestration_children',{},parent).children.length];
        });
        assert.deepEqual(result[0],result[1]);
        assert.equal(result[0].state,'unknown');
        assert.equal(result[2],1);
        const outcome = await page.evaluate(({sessionId,turnId}) => {
          const w = window as any;
          const parent = w.workbench.sessions[0].id;
          const mcp = w.orchestrationMcp;
          if (!w.orchestrationFixture.status().orchestrationMessagingVersion) {
            try { mcp.rpc('orchestration_wait',{sessionId,afterEvent:0,timeoutMs:0},parent); }
            catch { return 'unsupported'; }
            return 'unexpected';
          }
          const send = (key:string) => mcp.rpc('orchestration_send',{sessionId,text:'Revisar '+key,idempotencyKey:key},parent);
          const ids = ['a','b','c','a'].map(k => send(k).messageId);
          const wait = (afterEvent:number) => mcp.rpc('orchestration_wait',{sessionId,afterEvent,timeoutMs:0},parent);
          const read = () => mcp.rpc('orchestration_results',{sessionId,after:0,maxBytes:8192},parent);
          const empty = read().items.length;
          mcp.rpc('orchestration_report',{turnId,status:'partial',result:'Avance',idempotencyKey:'r'},sessionId);
          const keys = ['a','b','c'];
          const states = () => keys.map(k => send(k).state);
          const sequence = [states()];
          const turns = new Set([turnId]);
          let current = turnId;
          for (const key of keys) {
            mcp.complete(sessionId,current);
            mcp.complete(sessionId,current);
            sequence.push(states());
            const next = send(key).turnId;
            if (!next || turns.has(next)) throw new Error('Falta un turno nuevo');
            turns.add(next);
            current = next;
          }
          mcp.complete(sessionId,current);
          const completed = [...turns].every((turn,i) => wait(i).turnId === turn);
          return [new Set(ids).size,empty,wait(0).outcome,wait(4).state,read().items[0].untrusted,completed,sequence];
        }, result[0]);
        assert.deepEqual(outcome, capabilities.messagingVersion ? [3,0,'completed','timed_out',true,true,[
          ['queued','queued','queued'],
          ['delivered','queued','queued'],
          ['delivered','delivered','queued'],
          ['delivered','delivered','delivered'],
        ]] : 'unsupported');
      }
      const calls: string[] = await page.evaluate(() => (window as any).orchestrationFixture.calls);
      assert.equal(calls.includes('start_codex'),!!(capabilities.version && capabilities.launchVersion));
      assert.deepEqual(calls.filter(op => ['start','input','codex_turn','codex_permission','confirm_codex_permission','interrupt','codex_interrupt','orchestration_launch','orchestration_send','orchestration_wait','orchestration_report','orchestration_results'].includes(op)),[]);
      await page.close();
    }
  });
}

test('árbol, bandeja, revisión de texto y cancelación exclusivamente humana', async t => {
  const server = await createServer({ configFile:false, logLevel:'error', server:{ host:'127.0.0.1', port:0, hmr:false } });
  await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch({ channel:'chrome' });
  t.after(() => browser.close());
  const result = '<a href="https://example.invalid">texto</a><button>Enviar</button>';
  for (const uiVersion of [undefined, 2, 1]) {
    const page = await browser.newPage({viewport:{width:1220,height:800}});
    await installWorkbench(page,{open:1,closed:0,kinds:['codex'],persistentAttention:'open-1',pendingApproval:true,
      sessions:[{id:'open-1',title:'Hija',kind:'codex',cwd:'/synthetic/open-1',status:'running',transport:'app-server',
        codex:{generation:1,nativeThreadId:'thread',status:'running'}}],orchestration:{
      version:1,launchVersion:1,messagingVersion:1,uiVersion,
      roots:[{id:'open-0',rootCwd:'/synthetic',enabled:true,maxChildren:2}],
      children:[{id:'open-1',rootId:'open-0',parentId:'open-0',provider:'codex',canonicalCwd:'/synthetic/open-1',queue:'permission_pending',withheld:1,latestResult:2}],
      details:{'open-1':[{kind:'message',id:'m',state:'queued'},{kind:'message',id:'old',state:'uncertain'},
        {kind:'result',id:'r',state:'partial',untrusted:true,resultCursor:2,result}]}
    }});
    await workbenchReady(page,server.resolvedUrls!.local[0]);
    const tree = page.locator('#orchestration-tree');
    const calls = () => page.evaluate(() => (window as any).orchestrationFixture.calls as string[]);
    if (uiVersion !== 1) {
      assert.ok(await tree.isHidden());
      assert.ok(!(await calls()).includes('orchestration_detail'));
      await page.close();
      continue;
    }
    await tree.locator('summary').press('Enter');
    const pending = tree.getByText(/Resultado pendiente de revisión/);
    await pending.waitFor();
    const parent = page.locator('#session-tabs .session-tab[data-session-id="open-0"]');
    const child = page.locator('#session-tabs .session-tab[data-session-id="open-1"][data-current="true"]');
    const permission = page.locator('#attention-list .alerts-row[data-unseen="true"]').filter({hasText:/solicitud estructurada de Codex/});
    const checkVisit = async () => {
      await child.waitFor();
      await page.locator('.codex-conversation-permission:visible').getByRole('button',{name:/Aceptar comando/}).waitFor();
      assert.ok((await calls()).includes('codex_state'));
      assert.deepEqual((await calls()).filter(op => ['mark_seen','codex_permission','confirm_codex_permission','orchestration_review_result'].includes(op)),[]);
      await parent.locator('.session-tab-select').click();
      await page.locator('#session-tabs .session-tab[data-session-id="open-0"][data-current="true"]').waitFor();
    };
    await page.locator('#session-alerts').click();
    await page.locator('#attention-list .alerts-row').filter({hasText:/Resultado pendiente de revisión/}).waitFor();
    await permission.locator('.alerts-row-open').click();
    await checkVisit();
    await tree.getByRole('button',{name:'Abrir Hija',exact:true}).click();
    await checkVisit();
    await page.keyboard.press('Meta+Shift+j');
    await checkVisit();
    const review = tree.getByRole('button',{name:/Revisar resultados/});
    await review.press('Enter');
    const dialog = page.locator('.orchestration-detail');
    assert.equal(await dialog.locator('pre').innerText(),result);
    assert.equal(await dialog.locator('a,pre button').count(),0);
    assert.match(await dialog.innerText(),/Contenido no confiable/);
    const cancel = dialog.getByRole('button',{name:/Cancelar mensaje/});
    assert.equal(await cancel.count(),1);
    await cancel.evaluate(node => (node as HTMLButtonElement).click());
    assert.ok(!(await calls()).includes('orchestration_cancel_pending'));
    await cancel.press('Enter');
    await dialog.getByText('Cancelación confirmada.').waitFor();
    await page.keyboard.press('Escape');
    assert.ok(await review.evaluate(node => document.activeElement === node));
    await page.locator('#session-alerts').click();
    await page.locator('#attention-list .alerts-row').filter({hasText:/posible secreto/}).waitFor();
    await permission.waitFor();
    await pending.waitFor({state:'hidden'});
    await page.keyboard.press('Escape');
    await tree.getByRole('button',{name:'Revocar autorización'}).click();
    await tree.getByText(/Cola suspendida/).first().waitFor();
    const log = await calls();
    assert.equal(log.filter(op => op === 'orchestration_review_result').length,1);
    assert.equal(log.filter(op => op === 'orchestration_cancel_pending').length,1);
    assert.deepEqual(log.filter(op => ['input','codex_turn','codex_command','codex_permission','confirm_codex_permission','mark_seen','orchestration_send'].includes(op)),[]);
    await page.close();
  }
});
