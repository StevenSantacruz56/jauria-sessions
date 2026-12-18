import assert from 'node:assert/strict';
import test from 'node:test';
import { TerminalStreamCursor, purgedMarkerText, HistoryQuotaWarnings, historyUsage, deferTerminalGap, terminalFramesPayload, terminalGapNotice, validateFrames, historyLabel, historyReasonLabel, isLocalHistoryLimit, isRollingHistory, isRollingMarker, isQuietHistory, rollingMarkerText, rollingRetainedFrom, type TerminalFrame } from '../src/terminal-stream.ts';
const resize = (index = 1): TerminalFrame => ({index,kind:'resize',data:{rows:24,cols:80}});
const output = (index: number): TerminalFrame => ({index,kind:'output',data:btoa('\x1b[6n')});
test('history reasons use plain Spanish and never echo unknown backend codes',()=>{
  for (const [reason,label] of [
    ['quota','Límite de guardado local'],
    ['session_quota','Límite de guardado local'],
    ['io','Almacenamiento no disponible'],
    ['queue_overflow','El guardado no siguió el ritmo de la salida'],
    ['explicit_purge','Historial eliminado'],
    ['automatic_purge','Salida eliminada automáticamente para liberar espacio'],
    ['reader_error','Salida incompleta'],
  ]) assert.equal(historyReasonLabel(reason),label);
  for (const reason of [undefined,'','unknown_tail','unexpected_internal_code','<backend detail>']) {
    assert.equal(historyReasonLabel(reason),'No se pudo conservar toda la salida');
  }
});
test('a purged marker says whether the runner removed it on its own or someone did',()=>{
  const marker = (reason: string) => JSON.stringify({firstSeq:2,lastSeq:9,reason});
  assert.match(purgedMarkerText(marker('automatic_history_purge')),/eliminada automáticamente para liberar espacio/);
  assert.doesNotMatch(purgedMarkerText(marker('automatic_history_purge')),/explícitamente/);
  for (const data of [marker('explicit_history_purge'),marker('explicit_final_history_compaction'),'{}','not json','null']) {
    assert.equal(purgedMarkerText(data),'\r\n[Historial eliminado explícitamente; este tramo ya no está disponible.]\r\n',data);
  }
});
test('a rolling trim (1.4.1) prints its own line, is labelled plainly and is never a warning', () => {
  const rolling = JSON.stringify({firstSeq:2,lastSeq:9,reason:'session_rolling_history_trim'});
  assert.equal(purgedMarkerText(rolling), rollingMarkerText);
  assert.equal(rollingMarkerText, '\r\n[Se descartó la salida más antigua de esta sesión para seguir guardando la nueva.]\r\n');
  assert.equal(isRollingMarker(rolling), true);
  assert.equal(rollingRetainedFrom(rolling), undefined, 'older markers do not carry it');
  assert.equal(rollingRetainedFrom(JSON.stringify({firstSeq:2,lastSeq:9,reason:'session_rolling_history_trim',retainedFromFrame:150})), 150);
  assert.equal(rollingRetainedFrom('not json'), undefined);
  for (const data of [JSON.stringify({firstSeq:2,lastSeq:9,reason:'automatic_history_purge'}), '{}', 'not json']) assert.equal(isRollingMarker(data), false);
  assert.equal(historyReasonLabel('session_rolling'), 'Se descartó la salida más antigua para seguir guardando la nueva');
  for (const state of ['recording', 'incomplete'] as const) {
    const history = {state, reason: 'session_rolling', retainedFromFrame: 50, durableFrame: 80, lastFrame: 80};
    assert.equal(isRollingHistory(history), true);
    assert.equal(isQuietHistory(history), true, 'no header label, persistent notice or «historial limitado» count');
    assert.equal(isLocalHistoryLimit(history), false, 'not «Historial local parcial»');
  }
  // A later real loss reports its own reason and stays a warning.
  for (const history of [{state: 'limited' as const, reason: 'queue_overflow', retainedFromFrame: 50, durableFrame: 80, lastFrame: 90},
    {state: 'error' as const, reason: 'io', retainedFromFrame: 50, durableFrame: 80, lastFrame: 90}]) {
    assert.equal(isRollingHistory(history), false); assert.equal(isQuietHistory(history), false);
  }
});
test('after a rolling marker the jump to the first retained frame is not a hole; a later one still is', async () => {
  const cursor = new TerminalStreamCursor('g'), consumer = sink();
  cursor.expectTrim(50);
  await cursor.consume('g', [{index:50,kind:'output',data:btoa('kept')}, {index:51,kind:'output',data:btoa('more')}], consumer);
  assert.equal(cursor.lastFrame, 51); assert.equal(cursor.desynchronized, false); assert.deepEqual(consumer.resets, []);
  await cursor.consume('g', [{index:60,kind:'output',data:btoa('hole')}], consumer);
  assert.equal(cursor.desynchronized, true); assert.equal(consumer.resets.length, 1, 'the trim excuses one jump only');
  const plain = new TerminalStreamCursor('g'), other = sink();
  await plain.consume('g', [{index:50,kind:'output',data:btoa('kept')}], other);
  assert.equal(plain.desynchronized, true, 'without the marker the same jump is a hole');
  // Codex review: the jump is excused only to exactly retainedFromFrame.
  for (const declared of [50, undefined]) {
    const strict = new TerminalStreamCursor('g'), seen = sink();
    strict.expectTrim(declared);
    await strict.consume('g', [{index:60,kind:'output',data:btoa('later')}], seen);
    assert.equal(strict.desynchronized, true, `frames 50-59 are missing (declared ${declared})`); assert.equal(seen.resets.length, 1);
  }
});
function sink() {
  const applied: TerminalFrame[] = [], resets: string[] = [];
  return {applied,resets,frame:async (f: TerminalFrame)=>{applied.push(f);},gap:async (s: string)=>{resets.push(s);}};
}
test('tagged envelopes are opt-in; app-server provider methods remain untouched',()=>{
  assert.equal(terminalFramesPayload('{"method":"thread/started","params":{}}'),null);
  const params={generation:'old',frames:[resize(),output(2)]};
  assert.deepEqual(terminalFramesPayload(JSON.stringify({method:'jauria/terminalFrames',params})),params);
  assert.throws(()=>terminalFramesPayload('{"method":"jauria/terminalFrames"}'));
  assert.equal(terminalFramesPayload(JSON.stringify({method:'jauria/terminalFrames',params}), 'app-server'),null);
  assert.equal(terminalFramesPayload('{"method":"jauria/terminalFrames"}', 'app-server'),null,'do not even validate structured provider params');
  assert.deepEqual(terminalFramesPayload(JSON.stringify({method:'jauria/terminalFrames',params}), 'pty'),params);
});
test('monotonic indexes, frame 1 geometry and malformed payloads fail before side effects',async()=>{
  for(const frames of [[resize(),output(1)],[resize(2),output(1)],[output(1)],[resize(0)],
    [resize(Number.MAX_SAFE_INTEGER+1)], [{index:1,kind:'resize',data:{rows:0,cols:80}}],
    [resize(),{index:2,kind:'output',data:'%%%='}],[resize(),{index:2,kind:'state',data:{}}],
    [{index:1,kind:'unknown',data:{}}]]) {
    const cursor=new TerminalStreamCursor('g'), consumer=sink();
    await assert.rejects(cursor.consume('g',frames as TerminalFrame[],consumer));
    assert.equal(cursor.lastFrame,0);assert.equal(consumer.applied.length,0);
  }
  assert.throws(()=>validateFrames('',[]));
});
test('terminal resize frames accept 1..1000 rows and columns',async()=>{
  const frames:TerminalFrame[]=[{index:1,kind:'resize',data:{rows:1,cols:1}},{index:2,kind:'resize',data:{rows:1000,cols:1000}}];
  validateFrames('g',frames);
  const cursor=new TerminalStreamCursor('g'),consumer=sink();await cursor.consume('g',frames,consumer);
  assert.deepEqual(consumer.applied,frames);
  for(const data of [{rows:1001,cols:1},{rows:1,cols:1001},{rows:0,cols:1},{rows:1,cols:-1}]) {
    assert.throws(()=>validateFrames('g',[{index:1,kind:'resize',data}]));
  }
});
test('durable backfill and pending writer completion preserve every byte without resetting',async()=>{
  for(const state of ['recording','complete','limited'] as const){
    const cursor=new TerminalStreamCursor('g'),consumer=sink();await cursor.consume('g',[resize()],consumer);
    const gap={firstFrame:2,lastFrame:3};
    const history={state,durableFrame:state==='recording'?1:3,lastFrame:4};
    assert.equal(deferTerminalGap(cursor.lastFrame,gap,history.durableFrame,history,true),true);
    assert.equal(cursor.lastFrame,1,'defer cannot skip missing frames');
    const finished={...history,state:'complete' as const,durableFrame:3};
    assert.equal(deferTerminalGap(cursor.lastFrame,gap,3,finished,true),true,'writer finished but archive has not arrived yet');
    const frames:TerminalFrame[]=[{index:2,kind:'output',data:btoa('A')},{index:3,kind:'output',data:btoa('B')},{index:4,kind:'output',data:btoa('C')}];
    await cursor.consume('g',frames.slice(0,2),consumer);
    assert.equal(deferTerminalGap(cursor.lastFrame,gap,3,finished,true),false);
    await cursor.consume('g',frames.slice(2),consumer,gap);
    await cursor.consume('g',[resize(),...frames],consumer);
    assert.equal(consumer.applied.filter(f=>f.kind==='output').map(f=>atob(f.data as string)).join(''),'ABC');
    assert.equal(consumer.resets.length,0);assert.equal(cursor.desynchronized,false);
  }
});
test('unavailable archive or an undurable limited/error gap requires explicit desynchronization',async()=>{
  const gap={firstFrame:2,lastFrame:3};
  for(const state of ['limited','error','incomplete'] as const){
    const history={state,durableFrame:1,lastFrame:4};
    assert.equal(deferTerminalGap(1,gap,1,history,true),false);
    assert.equal(deferTerminalGap(1,gap,3,history,true),true,'durable prefix remains recoverable even if later recording failed');
    const cursor=new TerminalStreamCursor('g'),consumer=sink();await cursor.consume('g',[resize()],consumer);
    await cursor.consume('g',[output(4)],consumer,gap);
    assert.equal(consumer.resets.length,1);assert.equal(cursor.desynchronized,true);
  }
  assert.equal(deferTerminalGap(1,gap,3,{state:'recording',durableFrame:3,lastFrame:4},false),false);
  assert.equal(deferTerminalGap(3,null,3,{state:'recording',durableFrame:3,lastFrame:4},true),false);
});
test('archive/live duplicates and concurrent late archives never roll back or reapply resize',async()=>{
  const cursor=new TerminalStreamCursor('g'),consumer=sink();
  await cursor.consume('g',[resize(),output(2)],consumer);
  await cursor.consume('g',[output(2),resize(3),output(4)],consumer);
  await cursor.consume('g',[resize(),output(2),resize(3)],consumer);
  assert.deepEqual(consumer.applied.map(f=>f.index),[1,2,3,4]);
  assert.equal(cursor.lastFrame,4);assert.equal(cursor.desynchronized,false);
});
test('different generation cannot reuse a native cursor; older sessions have independent cursors',async()=>{
  const cursor=new TerminalStreamCursor('old'),consumer=sink();
  await cursor.consume('old',[resize()],consumer);
  await assert.rejects(cursor.consume('new',[resize()],consumer),/generation/);
  assert.equal(cursor.lastFrame,1);assert.equal(consumer.resets.length,0);
  const current=new TerminalStreamCursor('new');await current.consume('new',[resize()],sink());
  assert.equal(current.lastFrame,1);
});
test('explicit gap requests ANSI reset and persistent indication; late archive is deduplicated',async()=>{
  const cursor=new TerminalStreamCursor('g'),consumer=sink();
  await cursor.consume('g',[resize()],consumer);
  await cursor.consume('g',[output(5)],consumer,{firstFrame:2,lastFrame:4});
  assert.deepEqual(consumer.resets,[terminalGapNotice]);assert.equal(cursor.desynchronized,true);assert.equal(cursor.gaps,1,'each hole is counted so a closed notice can return for a later one');
  await cursor.consume('g',[output(2),resize(3),output(4),output(5)],consumer);
  assert.deepEqual(consumer.applied.map(f=>f.index),[1,5]);assert.equal(cursor.lastFrame,5);
});
test('implicit hole resets too; empty live ring acknowledges gap without rollback',async()=>{
  const cursor=new TerminalStreamCursor('g'),consumer=sink();
  await cursor.consume('g',[resize(4)],consumer);
  await cursor.consume('g',[],consumer,{firstFrame:5,lastFrame:9});
  await cursor.consume('g',[],consumer,{firstFrame:1,lastFrame:3});
  assert.equal(cursor.lastFrame,9);assert.equal(consumer.resets.length,2);assert.equal(cursor.gaps,2);
  await assert.rejects(cursor.consume('g',[],consumer,{firstFrame:11,lastFrame:10}));
});
test('cursor and resize/state barriers wait for parser callback; failed writes are not acknowledged',async()=>{
  const cursor=new TerminalStreamCursor('g');let acknowledge!:()=>void;const order:string[]=[];
  const pending=cursor.consume('g',[resize(),output(2),resize(3),{index:4,kind:'state',data:{status:'exited'}}],{
    gap:async()=>{throw new Error('unexpected gap');},frame:async f=>{
      order.push(`begin:${f.index}`);
      if(f.index===2)await new Promise<void>(resolve=>{acknowledge=resolve;});
      order.push(`ack:${f.index}`);
    },
  });
  await Promise.resolve();await Promise.resolve();
  assert.equal(cursor.lastFrame,1);assert.deepEqual(order,['begin:1','ack:1','begin:2']);
  acknowledge();await pending;
  assert.deepEqual(order,['begin:1','ack:1','begin:2','ack:2','begin:3','ack:3','begin:4','ack:4']);
  await assert.rejects(cursor.consume('g',[output(5)],{gap:async()=>{},frame:async()=>{throw new Error('parser failed');}}));
  assert.equal(cursor.lastFrame,4);
});
test('finish status and storage history remain independent',async()=>{
  const cursor=new TerminalStreamCursor('g'),consumer=sink();
  await cursor.consume('g',[resize(),{index:2,kind:'state',data:{status:'exited',detail:{exitCode:0}}}],consumer);
  for(const state of ['recording','limited','error','complete','incomplete'] as const){
    const history={state,durableFrame:1,lastFrame:2};
    assert.equal(cursor.lastFrame,2);if(state!=='recording')assert.ok(historyLabel(history));
  }
  assert.equal(historyLabel({state:'limited',durableFrame:1,lastFrame:2}),'Historial local parcial');
  assert.equal(historyLabel({state:'incomplete',durableFrame:1,lastFrame:2}),'Historial incompleto');
});

test('real browser: native replay is quiet, live survives archive errors, gaps reset, checkpoints cannot roll back', {timeout:30000,skip:process.env.TERMINAL_STREAM_BROWSER !== '1'}, async()=>{
  const {chromium,webkit}=await import('playwright');
  const {createServer}=await import('vite');
  const server=await createServer({configFile:false,server:{host:'127.0.0.1',port:0,hmr:false}});
  await server.listen();
  const browser=await (process.env.TERMINAL_STREAM_ENGINE==='webkit' ? webkit.launch({headless:true}) : chromium.launch({headless:true,channel:'chrome'})).catch(async error=>{await server.close();throw error;});
  try {
    const page=await browser.newPage({viewport:{width:1220,height:800}});
    await page.addInitScript(()=>{
      const w=window as any;
      const generation='native-browser';
      const history={state:'recording',durableFrame:2,lastFrame:3};
      const session:any={id:'native',title:'Native',kind:'fixture',transport:'pty',status:'running',cwd:'/synthetic',rows:17,cols:65,terminalStream:{generation,history}};
      const frames:any[]=[{index:1,kind:'resize',data:{rows:17,cols:65}},
        {index:2,kind:'output',data:btoa('archive\x07\x1b[6n')},
        {index:3,kind:'output',data:btoa('catchup\x1b[6n')}];
      const events:any[]=[{seq:1,sessionId:'native',kind:'provider',data:JSON.stringify({method:'jauria/terminalFrames',params:{generation,frames:frames.slice(0,2)}})}];
      const inputs:any[]=[],afters:number[]=[],geometries:string[]=[],resizes:any[]=[];let evidence:any;let fail=false;let first=1;let archivedOnly=false;let pendingArchive:any[]=[];
      const status=()=>structuredClone({pid:123,generation,terminalStreamVersion:1,normalTerminalVersion:1,sessions:[session],lastSeq:events.length});
      Object.defineProperty(document,'hasFocus',{value:()=>false});
      w.nativeFixture={inputs,afters,geometries,resizes,snapshot:()=>evidence,
        backfill(pending:boolean){
          const base=history.lastFrame;
          pendingArchive=[{index:base+1,kind:'output',data:btoa(`saved-${base}-A\x1b[6n`)},{index:base+2,kind:'output',data:btoa(`saved-${base}-B`)}];
          first=base+3;history.lastFrame=base+3;history.durableFrame=pending?base:base+2;
          history.state=pending?'recording':'complete';
          frames.splice(0,frames.length,{index:base+3,kind:'output',data:btoa(`live-${base}-C`)});
        },
        releaseBackfill(){history.durableFrame=history.lastFrame;history.state='complete';events.push({seq:events.length+1,sessionId:'native',kind:'provider',data:JSON.stringify({method:'jauria/terminalFrames',params:{generation,frames:pendingArchive}})});pendingArchive=[];},
        retire(){archivedOnly=true;session.detail={terminalStream:structuredClone(session.terminalStream)};},
        gap(){fail=true;first=history.lastFrame+4;frames.splice(0,frames.length,{index:first,kind:'resize',data:{rows:16,cols:62}},{index:first+1,kind:'output',data:btoa('after-gap')});history.state='limited';history.lastFrame=first+1;},
        finish(){fail=false;session.status='exited';history.state='incomplete';history.lastFrame+=1;frames.push({index:history.lastFrame,kind:'state',data:{status:'exited',detail:{exitCode:0}}});},
        checkpoint(){events.push({seq:events.length+1,sessionId:'native',kind:'state',data:JSON.stringify({status:'running',rows:3,cols:4,detail:{terminalStream:{generation,history}}})});},
        archiveDuplicate(){events.push({seq:events.length+1,sessionId:'native',kind:'provider',data:JSON.stringify({method:'jauria/terminalFrames',params:{generation,frames:frames.slice()}})});},
      };
      w.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'}},async invoke(cmd:string,args:any){
        if(cmd==='connect_runner')return{dataDir:'/synthetic',socket:'/synthetic',status:status(),smoke:true};
        if(cmd==='probe_tools')return[];
        if(cmd==='record_ui_evidence'){evidence=args.payload;const s=evidence.sessions?.[0];const g=s?`${s.cols}x${s.rows}`:'';if(g&&geometries.at(-1)!==g)geometries.push(g);return;}
        if(cmd==='plugin:window|set_badge_count')return;
        if(cmd==='runner_request'){
          const op=args.op;
          if(op==='status')return fail?{ok:false,error:'archive status unavailable'}:{ok:true,result:status()};
          if(op==='events')return fail?{ok:false,error:'archive unavailable'}:{ok:true,result:{events:events.filter(e=>e.seq>args.args.after),lastSeq:events.length,hasMore:false}};
          if(op==='terminal_live'){
            const after=args.args.after;afters.push(after);
            if(archivedOnly)return{ok:true,result:{archivedOnly:true,sessionId:'native',generation}};
            return{ok:true,result:structuredClone({generation,frames:frames.filter(f=>f.index>after),gap:after+1<first?{firstFrame:after+1,lastFrame:first-1}:null,firstFrame:first,lastFrame:history.lastFrame,durableFrame:history.durableFrame,hasMore:false,session,history})};
          }
          if(op==='input'){inputs.push(args.args);return{ok:true,result:{}};}
          if(op==='resize'){resizes.push({cols:args.args.cols,rows:args.args.rows,status:session.status});return{ok:true,result:{rows:args.args.rows,cols:args.args.cols}};}
          if(op==='telemetry')return{ok:true,result:{}};
          throw new Error(`Unexpected RPC ${op}`);
        }
        throw new Error(`Unexpected invoke ${cmd}`);
      }};
    });
    await page.goto(server.resolvedUrls!.local[0]);
    await page.waitForFunction(()=>(window as any).nativeFixture.afters.includes(3));
    assert.deepEqual(await page.evaluate(()=>(window as any).nativeFixture.inputs),[],'historical DSR must not become input');
    assert.equal(await page.locator('#attention-banner').isVisible(),false,'historical BEL stays quiet');
    // Enter the fast typing window, then require archive backfill below to
    // bypass its idle budget as soon as a recoverable live gap appears.
    await page.locator('.xterm-helper-textarea').press('q');
    await page.waitForFunction(() => (window as any).nativeFixture.inputs.length === 1);
    assert.equal(await page.evaluate(() => (window as any).nativeFixture.inputs[0].data), 'q');
    await page.evaluate(() => (window as any).nativeFixture.inputs.splice(0));
    for(const [pending,after] of [[false,6],[true,9]] as const){
      await page.evaluate(value=>(window as any).nativeFixture.backfill(value),pending);
      await page.waitForFunction(()=>document.querySelector('#notice-text')?.textContent?.includes('Recuperando salida guardada'));
      assert.equal(await page.locator('#connection-state').textContent(),'Conectado');
      await page.locator('.xterm-helper-textarea').press('x');
      assert.deepEqual(await page.evaluate(()=>(window as any).nativeFixture.inputs),[],'catchup disables input');
      assert.equal(await page.locator('[data-action=interrupt]').first().isDisabled(),false,'interrupt remains available');
      await page.evaluate(()=>(window as any).nativeFixture.releaseBackfill());
      await page.waitForFunction(value=>(window as any).nativeFixture.afters.includes(value),after);
      await page.waitForFunction(()=>!document.querySelector('.session-state')?.textContent?.includes('Recuperando salida guardada'));
      await page.waitForFunction(value=>String((window as any).nativeFixture.snapshot()?.sessions[0].lastLines).includes(`live-${value-3}-C`),after);
      const saved=await page.evaluate(()=>(window as any).nativeFixture.snapshot().sessions[0].lastLines.join('\n'));
      const base=after-3;
      assert.match(saved,new RegExp(`saved-${base}-Asaved-${base}-Blive-${base}-C`));
      assert.doesNotMatch(await page.locator('.session-state').first().textContent()??'',/desincronizada/);
      assert.deepEqual(await page.evaluate(()=>(window as any).nativeFixture.inputs),[],'saved DSR never becomes new input');
    }
    await page.evaluate(()=>(window as any).nativeFixture.gap());
    await page.waitForFunction(()=>(window as any).nativeFixture.afters.includes(14));
    await page.waitForFunction(()=>document.querySelector('.session-state')?.textContent?.includes('Historial incompleto'));
    // The runner's resize frame after the gap reaches xterm. While the session runs, the pane owns its size: any later
    // fit (a layout change, a pending resize timer) takes it back to the pane, so the end of the test cannot expect 62×16.
    await page.waitForFunction(()=>(window as any).nativeFixture.geometries.includes('62x16'));
    assert.equal(await page.locator('#connection-state').textContent(),'Conectado');
    assert.match(await page.locator('#notice-text').textContent()??'',/Vista desincronizada/);
    await page.locator('#dismiss-notice').click();
    // 1.4.1: closing the gap notice is final for this hole; the heading keeps the diagnosis.
    // The archive is unavailable in this fixture, so its own notice may follow; the gap notice must not.
    for(const until=Date.now()+1500;Date.now()<until;await page.waitForTimeout(100)) assert.doesNotMatch(await page.locator('#notice').isVisible() ? await page.locator('#notice-text').textContent()??'' : '',/desincronizada/,'a closed gap notice does not come back');
    assert.match(await page.locator('.session-state').first().textContent()??'',/Historial incompleto/);
    await page.evaluate(()=>(window as any).nativeFixture.finish());
    // 1.4.3: the page after 14 brings the final state frame with the session closed, hasMore
    // false and lastFrame 15 (durableFrame still behind): applied, the session leaves the poll.
    await page.waitForFunction(()=>(window as any).nativeFixture.snapshot()?.sessions[0]?.status==='exited');
    await page.waitForTimeout(1300);
    assert.equal(await page.evaluate(()=>(window as any).nativeFixture.afters.includes(15)),false,'a closed session drained through lastFrame is not read again');
    // Closed: its geometry is frozen. A layout change no longer fits it to the pane nor sends a resize to the runner.
    const closed=await page.evaluate(()=>{const s=(window as any).nativeFixture.snapshot().sessions[0];return `${s.cols}x${s.rows}`;});
    const resizesBefore=await page.evaluate(()=>(window as any).nativeFixture.resizes.length);
    for(const width of [1180,1220]){await page.setViewportSize({width,height:800});await page.waitForTimeout(400);}
    assert.equal(await page.evaluate(()=>{const s=(window as any).nativeFixture.snapshot().sessions[0];return `${s.cols}x${s.rows}`;}),closed,'a closed session is not refitted');
    assert.equal(await page.evaluate(()=>(window as any).nativeFixture.resizes.length),resizesBefore,'no resize reaches a closed session');
    const geometriesBefore=await page.evaluate(()=>(window as any).nativeFixture.geometries.length);
    await page.evaluate(()=>{(window as any).nativeFixture.checkpoint();(window as any).nativeFixture.archiveDuplicate();});
    await page.waitForFunction(()=>(window as any).nativeFixture.snapshot()?.renderedSeq===5);
    const result=await page.evaluate(()=>(window as any).nativeFixture.snapshot().sessions[0]);
    // Checkpoints cannot roll back: neither the status nor the geometry (the checkpoint says 4×3).
    assert.equal(result.status,'exited');assert.equal(`${result.cols}x${result.rows}`,closed,'a checkpoint does not resize a closed session');
    assert.deepEqual(await page.evaluate(n=>(window as any).nativeFixture.geometries.slice(n),geometriesBefore),[],'no geometry change after the session closed');
    assert.ok(!(await page.evaluate(()=>(window as any).nativeFixture.geometries)).includes('4x3'),'the checkpoint geometry is never applied');
    assert.match(result.lastLines.join('\n'),/after-gap/);assert.doesNotMatch(result.lastLines.join('\n'),/archive|catchup/);
    assert.deepEqual(await page.evaluate(()=>(window as any).nativeFixture.inputs),[],'gap never injects provider input');
    await page.evaluate(()=>(window as any).nativeFixture.retire());
    await page.waitForTimeout(1300);
    const polls=await page.evaluate(()=>(window as any).nativeFixture.afters.length);
    await page.waitForTimeout(1300);
    assert.equal(await page.evaluate(()=>(window as any).nativeFixture.afters.length),polls,'archivedOnly is not revived by stale status metadata');
    assert.equal(await page.locator('#connection-state').textContent(),'Conectado');
    assert.match(await page.locator('.session-state').first().textContent()??'',/Historial incompleto|desincronizada/);
  } finally {await browser.close();await server.close();}
});


/**
 * 1.4.3: «Reconstruir vista» repaints under the opaque cover. Records, in the page, the cover coming and going
 * in the first pane, whether it covered the whole terminal, whether the visible rows had changed between the click
 * that started the rebuild and the cover (the repaint running past, visible; the cursor blink is not text) and how
 * many row changes happened under it, and whether the viewport was at its last line when it left.
 * The reference is taken at each click, in the capture phase (before the app's own handler): xterm paints in its own
 * animation frame, so rows still catching up with text written earlier, or refitted when the pane menu opens, may
 * change after this watch starts and before the rebuild; on a slow runner they did (CI run 49015015111). Those are
 * not the rebuild's repaint and are no longer counted.
 */
type CoverRecord={ev:'added';text:string;covers:boolean;opaque:boolean;unchanged:boolean}|{ev:'removed';atBottom:boolean;rowsWhileCovered:number};
const watchCover=(page:any)=>page.evaluate(()=>{
  const w=window as any;const log:any[]=[];w.__coverLog=log;w.__coverObserver?.disconnect();
  if(w.__coverClick)document.removeEventListener('click',w.__coverClick,true);
  const pane=document.querySelector('.pane:nth-child(1)')!;let covered=false,rows=0,rowsBeforeCover=0;
  if(!pane.querySelector('.xterm-rows'))throw new Error('watchCover needs the DOM renderer (aw-terminal-renderer=dom)');
  const rowsText=()=>pane.querySelector('.xterm-rows')?.textContent??'';let initial=rowsText();
  const inRows=(target:Node)=>!!pane.querySelector('.xterm-rows')?.contains(target);
  const handle=(list:MutationRecord[])=>{for(const m of list){
    for(const n of Array.from(m.addedNodes))if((n as HTMLElement).classList?.contains('history-cover')){const el=n as HTMLElement;covered=true;rows=0;const c=el.getBoundingClientRect(),t=el.parentElement!.getBoundingClientRect();log.push({ev:'added',text:el.querySelector('.history-cover-text')?.textContent??'',covers:c.width>=t.width-1&&c.height>=t.height-1,opaque:getComputedStyle(el).backgroundColor!=='rgba(0, 0, 0, 0)',unchanged:rowsBeforeCover===0&&rowsText()===initial});}
    for(const n of Array.from(m.removedNodes))if((n as HTMLElement).classList?.contains('history-cover')){covered=false;const v=pane.querySelector('.xterm-viewport') as HTMLElement;log.push({ev:'removed',atBottom:v.scrollTop+v.clientHeight>=v.scrollHeight-1,rowsWhileCovered:rows});}
    if(inRows(m.target as Node)){if(covered)rows++;else rowsBeforeCover++;}
  }};
  const observer=new MutationObserver(handle);
  // The reference is the screen as the click that starts the rebuild finds it: earlier row changes (already delivered or still queued) are xterm's own.
  w.__coverClick=()=>{handle(observer.takeRecords());if(covered)return;initial=rowsText();rowsBeforeCover=0;};
  document.addEventListener('click',w.__coverClick,true);
  observer.observe(pane,{childList:true,subtree:true,characterData:true});w.__coverObserver=observer;
});
const coverLog=(page:any):Promise<CoverRecord[]>=>page.evaluate(()=>(window as any).__coverLog);
/** The rebuild happened under the cover: it came over the whole terminal before any repaint after the click, the rows changed only under it, and it left at the last line. */
async function expectCoveredRebuild(page:any,what:string){
  await page.waitForFunction(()=>((window as any).__coverLog as any[]).some(r=>r.ev==='removed'),undefined,{timeout:10000});
  assert.equal(await page.locator('.pane:nth-child(1) .history-cover').count(),0,`${what}: no cover left`);
  const log=await coverLog(page);
  assert.deepEqual(log.map(r=>r.ev),['added','removed'],`${what}: one cover: ${JSON.stringify(log)}`);
  const added=log[0] as Extract<CoverRecord,{ev:'added'}>,removed=log[1] as Extract<CoverRecord,{ev:'removed'}>;
  assert.match(added.text,/^Reconstruyendo vista…$/,what);
  assert.equal(added.covers,true,`${what}: over the whole terminal`);
  assert.equal(added.opaque,true,`${what}: opaque`);
  assert.equal(added.unchanged,true,`${what}: nothing was repainted between the click and the cover`);
  assert.ok(removed.rowsWhileCovered>0,`${what}: the repaint happened under the cover`);
  assert.equal(removed.atBottom,true,`${what}: the viewport is at the last line when the cover leaves`);
}

test('real browser: the gap notice closes for good, says the cause and «Reconstruir vista» repaints without sending input', {timeout:60000,skip:process.env.TERMINAL_STREAM_BROWSER !== '1'}, async()=>{
  const {chromium,webkit}=await import('playwright');
  const {createServer}=await import('vite');
  const server=await createServer({configFile:false,server:{host:'127.0.0.1',port:0,hmr:false}});
  await server.listen();
  const browser=await (process.env.TERMINAL_STREAM_ENGINE==='webkit' ? webkit.launch({headless:true}) : chromium.launch({headless:true,channel:'chrome'})).catch(async error=>{await server.close();throw error;});
  try {
    const page=await browser.newPage({viewport:{width:1220,height:800}});
    // watchCover reads `.xterm-rows` mutations: the DOM renderer, explicitly (1.4.3 draws with WebGL by default).
    await page.addInitScript(()=>{try{localStorage.setItem('aw-terminal-renderer','dom');}catch{}});
    const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
    await page.addInitScript(()=>{
      const w=window as any;
      const generation='rebuild-g';
      const history:any={state:'recording',durableFrame:3,lastFrame:3};
      const session:any={id:'native',title:'Nativa',kind:'fixture',transport:'pty',status:'running',cwd:'/synthetic',rows:20,cols:70,terminalStream:{generation,history}};
      const out=(index:number,text:string)=>({index,kind:'output',data:btoa(text)});
      const batch=(frames:any[])=>JSON.stringify({method:'jauria/terminalFrames',params:{generation,frames}});
      let frames:any[]=[{index:1,kind:'resize',data:{rows:20,cols:70}},out(2,'uno\r\n'),out(3,'dos\x1b[6n\r\n')];
      const events:any[]=[{seq:1,sessionId:'native',kind:'provider',data:batch(frames.slice())}];
      const inputs:any[]=[],live:number[]=[];let first=1;let evidence:any;
      const status=()=>structuredClone({pid:5,generation,terminalStreamVersion:1,normalTerminalVersion:1,sessions:[session],lastSeq:events.length});
      Object.defineProperty(document,'hasFocus',{value:()=>false});
      const lose=(from:number,text:string)=>{first=from;frames=[out(from,text)];history.lastFrame=from;history.state='limited';history.reason='quota';};
      w.rebuildFixture={inputs,live,snapshot:()=>evidence,
        lose(){lose(6,'seis\r\n');},
        archiveRest(){events.push({seq:events.length+1,sessionId:'native',kind:'provider',data:batch([out(4,'cuatro\r\n'),out(5,'cinco\r\n'),out(6,'seis\r\n')])});history.durableFrame=6;},
        loseAgain(){lose(9,'nueve\r\n');},
      };
      w.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'}},async invoke(cmd:string,args:any){
        if(cmd==='connect_runner')return{dataDir:'/synthetic-rebuild',socket:'/synthetic',status:status(),smoke:true};
        if(cmd==='probe_tools')return[];
        if(cmd==='record_ui_evidence'){evidence=args.payload;return;}
        if(cmd.startsWith('plugin:'))return cmd==='plugin:event|listen'?1:undefined;
        if(cmd==='runner_request'){
          const op=args.op;
          if(op==='status')return{ok:true,result:status()};
          if(op==='events')return{ok:true,result:{events:events.filter(e=>e.seq>args.args.after).slice(0,args.args.limit),lastSeq:events.length,hasMore:false}};
          if(op==='terminal_live'){
            const after=args.args.after;live.push(after);
            return{ok:true,result:structuredClone({generation,frames:frames.filter(f=>f.index>after),gap:after+1<first?{firstFrame:after+1,lastFrame:first-1}:null,firstFrame:first,lastFrame:history.lastFrame,durableFrame:history.durableFrame,hasMore:false,session,history})};
          }
          if(op==='input'){inputs.push(args.args);return{ok:true,result:{}};}
          if(op==='resize')return{ok:true,result:{rows:args.args.rows,cols:args.args.cols}};
          if(op==='telemetry')return{ok:true,result:{}};
          throw new Error(`Unexpected RPC ${op}`);
        }
        throw new Error(`Unexpected invoke ${cmd}`);
      }};
    });
    const lines=()=>page.evaluate(()=>String((window as any).rebuildFixture.snapshot()?.sessions[0].lastLines.join('|')));
    const rebuild=async()=>{await page.locator('.pane:nth-child(1) .pane-menu > summary').click();await page.locator('.pane:nth-child(1) [data-action="rebuild"]').click();};
    await page.goto(server.resolvedUrls!.local[0]);
    await page.waitForFunction(()=>(window as any).rebuildFixture.live.includes(3));
    await page.waitForFunction(()=>String((window as any).rebuildFixture.snapshot()?.sessions[0].lastLines).includes('dos'));
    await page.evaluate(()=>(window as any).rebuildFixture.lose());
    await page.waitForFunction(()=>document.querySelector('#notice-text')?.textContent?.includes('Vista desincronizada'));
    assert.equal(await page.locator('#notice-text').textContent(),'Nativa: Vista desincronizada; falta un tramo de salida porque el historial local está lleno. La sesión sigue funcionando; «Reconstruir vista» vuelve a pintar la salida que se conserva.');
    assert.deepEqual(await page.locator('#notice-actions button').allTextContents(),['Liberar espacio…','Reconstruir vista']);
    await page.waitForFunction(()=>document.querySelector('.session-state')?.textContent?.includes('Historial incompleto'));
    await page.locator('#dismiss-notice').click();
    for(const until=Date.now()+1500;Date.now()<until;await page.waitForTimeout(100)) assert.equal(await page.locator('#notice').isVisible(),false,'closed for this gap');
    assert.match(await page.locator('.session-state').first().textContent()??'',/Historial incompleto/);
    await page.waitForFunction(()=>String((window as any).rebuildFixture.snapshot()?.sessions[0].lastLines).includes('seis'));
    assert.doesNotMatch(await lines(),/uno|dos/,'the gap reset the parser');
    // Partial: the archive keeps 1–3, the ring 6; 4–5 are gone.
    await watchCover(page);
    await rebuild();
    await page.waitForFunction(()=>document.querySelector('#notice-text')?.textContent?.includes('vista reconstruida con la salida que se conserva'));
    await expectCoveredRebuild(page,'partial rebuild');
    await page.waitForFunction(()=>/uno.*dos.*seis/.test(String((window as any).rebuildFixture.snapshot()?.sessions[0].lastLines.join('|'))));
    assert.doesNotMatch(await lines(),/cuatro/);
    assert.match(await page.locator('.session-state').first().textContent()??'',/Historial incompleto/,'still partial');
    // Faithful: the archive now holds every frame.
    await page.evaluate(()=>(window as any).rebuildFixture.archiveRest());
    await page.waitForFunction(()=>(window as any).rebuildFixture.snapshot()?.renderedSeq===2);
    await watchCover(page);
    await rebuild();
    await page.waitForFunction(()=>document.querySelector('#notice-text')?.textContent==='Nativa: vista reconstruida con toda la salida guardada.');
    await expectCoveredRebuild(page,'faithful rebuild');
    assert.equal(await page.locator('#notice-text').textContent(),'Nativa: vista reconstruida con toda la salida guardada.','the rebuild notice stays once the cover leaves');
    await page.waitForFunction(()=>/uno.*dos.*cuatro.*cinco.*seis/.test(String((window as any).rebuildFixture.snapshot()?.sessions[0].lastLines.join('|'))));
    await page.waitForFunction(()=>!document.querySelector('.session-state')?.textContent?.includes('Historial incompleto'));
    // A new hole shows the notice again.
    await page.evaluate(()=>(window as any).rebuildFixture.loseAgain());
    await page.waitForFunction(()=>document.querySelector('#notice-text')?.textContent?.includes('Vista desincronizada'));
    await page.locator('.pane:nth-child(1) .xterm-helper-textarea').focus();
    await page.keyboard.type('k');
    await page.waitForFunction(()=>(window as any).rebuildFixture.inputs.length===1);
    assert.deepEqual(await page.evaluate(()=>(window as any).rebuildFixture.inputs.map((i:any)=>i.data)),['k'],'only what the person typed reaches the session; rebuilding sent nothing (no DSR reply)');
    assert.deepEqual(errors,[]);
  } finally {await browser.close();await server.close();}
});

// 1.4.1 rolling trim: the runner dropped this live session's oldest frames (1..49) to keep archiving.
// Catching up (global replay, or session_events with a runner that has it) and «Reconstruir vista»
// show ONE line at the top and then the retained output; nothing is treated as a hole or a warning.
test('real browser: a session trimmed by the runner shows one line, then its retained output, with no hole or warning', {timeout:60000,skip:process.env.TERMINAL_STREAM_BROWSER !== '1'}, async()=>{
  const {chromium,webkit}=await import('playwright');
  const {createServer}=await import('vite');
  const server=await createServer({configFile:false,server:{host:'127.0.0.1',port:0,hmr:false}});
  await server.listen();
  const browser=await (process.env.TERMINAL_STREAM_ENGINE==='webkit' ? webkit.launch({headless:true}) : chromium.launch({headless:true,channel:'chrome'})).catch(async error=>{await server.close();throw error;});
  try {
    for (const lazy of [false, true]) {
      const page=await browser.newPage({viewport:{width:1220,height:800}});
      // watchCover reads `.xterm-rows` mutations: the DOM renderer, explicitly (1.4.3 draws with WebGL by default).
      await page.addInitScript(()=>{try{localStorage.setItem('aw-terminal-renderer','dom');}catch{}});
      const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
      await page.addInitScript(lazy=>{
        const w=window as any;
        const generation='rolling-g';
        // A stale status (Codex review r2): the runner trimmed again after it; the markers carry the real start.
        const history:any={state:'recording',reason:'session_rolling',retainedFromFrame:40,durableFrame:52,lastFrame:54};
        const session:any={id:'native',title:'Rodante',kind:'fixture',transport:'pty',status:'running',cwd:'/synthetic',rows:20,cols:120,terminalStream:{generation,history}};
        const out=(index:number,text:string)=>({index,kind:'output',data:btoa(text)});
        const batch=(frames:any[])=>JSON.stringify({method:'jauria/terminalFrames',params:{generation,frames}});
        const marker=(first:number,last:number)=>JSON.stringify({firstSeq:first,lastSeq:last,reason:'session_rolling_history_trim',retainedFromFrame:50});
        // Interleaved with another session: one marker per run, all before the retained frames.
        const events:any[]=[
          {seq:2,sessionId:'native',kind:'purged',data:marker(1,2)},
          {seq:3,sessionId:'other',kind:'state',data:JSON.stringify({status:'running'})},
          {seq:5,sessionId:'native',kind:'purged',data:marker(4,5)},
          {seq:6,sessionId:'native',kind:'provider',data:batch([out(50,'cincuenta\r\n'),out(51,'cincuenta y uno\r\n'),out(52,'cincuenta y dos\r\n')])},
        ];
        const frames=[out(53,'cincuenta y tres\r\n'),out(54,'cincuenta y cuatro\r\n')];
        const inputs:any[]=[];let evidence:any,liveDelay=0,slowPending=0,slowAnswered=0,settled=false;
        const status=()=>structuredClone({pid:5,generation,terminalStreamVersion:1,normalTerminalVersion:1,...(lazy?{sessionEventsVersion:1}:{}),sessions:[session],lastSeq:6});
        Object.defineProperty(document,'hasFocus',{value:()=>false});
        const page=(list:any[],after:number,limit:number)=>{const rest=list.filter(e=>e.seq>after);const slice=rest.slice(0,limit);return{events:slice,lastSeq:slice.length?slice.at(-1).seq:after,hasMore:rest.length>slice.length};};
        w.rollingFixture={inputs,snapshot:()=>evidence,
          /** «Borrar salida…» after the trim: the retained row becomes an explicit marker. */
          purge(){const row=events.at(-1);row.kind='purged';row.data=JSON.stringify({firstSeq:6,lastSeq:6,reason:'explicit_history_purge'});history.reason='explicit_purge';delete history.retainedFromFrame;},
          /** A slow ring read from frame 0 (as on a busy CI runner): the view's poll asks from the rebuilt cursor while the rebuild reads. */
          slowLive(ms:number){liveDelay=ms;},
          /** A slow read was answered and a later poll asked again: the late page was handled. */
          slowSettled:()=>settled};
        w.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'}},async invoke(cmd:string,args:any){
          if(cmd==='connect_runner')return{dataDir:'/synthetic-rolling',socket:'/synthetic',status:status(),smoke:true};
          if(cmd==='probe_tools')return[];
          if(cmd==='record_ui_evidence'){evidence=args.payload;return;}
          if(cmd.startsWith('plugin:'))return cmd==='plugin:event|listen'?1:undefined;
          if(cmd==='runner_request'){
            const op=args.op,a=args.args;
            if(op==='status')return{ok:true,result:status()};
            if(op==='events')return{ok:true,result:page(events,a.after,a.limit)};
            if(op==='session_events')return{ok:true,result:page(events.filter(e=>e.sessionId===a.id),a.after,a.limit)};
            if(op==='terminal_live'){
              if(liveDelay&&a.after===0){slowPending++;await new Promise(resolve=>setTimeout(resolve,liveDelay));slowPending--;slowAnswered++;}
              else if(slowAnswered&&!slowPending)settled=true;
              return{ok:true,result:structuredClone({generation,frames:frames.filter(f=>f.index>a.after),gap:a.after+1<53?{firstFrame:a.after+1,lastFrame:52}:null,firstFrame:53,lastFrame:54,durableFrame:52,hasMore:false,session,history})};}
            if(op==='input'){inputs.push(a);return{ok:true,result:{}};}
            if(op==='resize')return{ok:true,result:{rows:a.rows,cols:a.cols}};
            if(op==='telemetry')return{ok:true,result:{}};
            throw new Error(`Unexpected RPC ${op}`);
          }
          throw new Error(`Unexpected invoke ${cmd}`);
        }};
      }, lazy);
      const lines=()=>page.evaluate(()=>String((window as any).rollingFixture.snapshot()?.sessions[0].lastLines.join('|')));
      const line='[Se descartó la salida más antigua de esta sesión para seguir guardando la nueva.]';
      const expectView=async(what:string)=>{
        await page.waitForFunction(()=>String((window as any).rollingFixture.snapshot()?.sessions[0].lastLines).includes('cincuenta y cuatro'));
        const text=await lines();
        assert.equal(text.split(line).length-1,1,`${what}: one line for every marker: ${text}`);
        assert.ok(text.indexOf(line)<text.indexOf('cincuenta|')&&text.indexOf('cincuenta y dos')<text.indexOf('cincuenta y tres'),`${what}: ${text}`);
        for(const word of ['cincuenta|','cincuenta y uno','cincuenta y dos','cincuenta y tres','cincuenta y cuatro']) assert.equal(text.split(word).length-1,1,`${what}: ${word} once: ${text}`);
        assert.doesNotMatch(text,/Falta aquí un tramo|Historial eliminado/,what);
        assert.doesNotMatch(await page.locator('.session-state').first().textContent()??'',/desincronizada|incompleto|parcial/,what);
        const notice=await page.locator('#notice').isVisible()?await page.locator('#notice-text').textContent():'';
        assert.doesNotMatch(notice??'',/desincronizada|Historial incompleto|parcial/,`${what}: ${notice}`);
      };
      await page.goto(server.resolvedUrls!.local[0]);
      await expectView(lazy?'catch-up through session_events':'global replay');
      await watchCover(page);
      await page.locator('.pane:nth-child(1) .pane-menu > summary').click();
      await page.locator('.pane:nth-child(1) [data-action="rebuild"]').click();
      await expectCoveredRebuild(page,'rolling rebuild');
      await page.waitForFunction(()=>document.querySelector('#notice-text')?.textContent==='Rodante: vista reconstruida con la salida guardada; la más antigua se descartó para seguir guardando la nueva.');
      await page.waitForFunction(line=>String((window as any).rollingFixture.snapshot()?.sessions[0].lastLines[0]).startsWith(line),line,{timeout:5000}).catch(async()=>assert.fail(`rebuild: the line is at the top: ${await lines()}`));
      await expectView('rebuild');
      // Codex review: after an explicit purge the rebuilt view opens with the purge line, not the rolling one.
      await page.evaluate(()=>{(window as any).rollingFixture.purge();(window as any).rollingFixture.slowLive(400);});
      await page.locator('#dismiss-notice').click().catch(()=>{});
      await watchCover(page);
      await page.locator('.pane:nth-child(1) .pane-menu > summary').click();
      await page.locator('.pane:nth-child(1) [data-action="rebuild"]').click();
      await page.waitForFunction(()=>document.querySelector('#notice-text')?.textContent?.includes('vista reconstruida con la salida que se conserva'));
      await expectCoveredRebuild(page,'rebuild with a late ring page (slowLive)');
      // The slow poll answers after the rebuild; the next poll proves it was handled. It must not start a
      // catch-up of a gap the rebuilt view already passed («Recuperando salida guardada…» over the notice).
      await page.waitForFunction(()=>(window as any).rollingFixture.slowSettled());
      assert.ok(await page.locator('#notice').isVisible(),'a late poll does not hide the rebuild notice');
      assert.match(await page.locator('#notice-text').textContent()??'',/vista reconstruida con la salida que se conserva/,'a late poll does not replace the rebuild notice');
      assert.doesNotMatch(await page.locator('.session-state').first().textContent()??'',/Recuperando/);
      await page.waitForFunction(()=>String((window as any).rollingFixture.snapshot()?.sessions[0].lastLines[0]).startsWith('[Historial eliminado explícitamente'),undefined,{timeout:5000}).catch(async()=>assert.fail(`purge line first: ${await lines()}`));
      assert.doesNotMatch(await lines(),/Se descartó la salida más antigua|cincuenta y dos/);
      assert.deepEqual(await page.evaluate(()=>(window as any).rollingFixture.inputs),[],'nothing reaches the session');
      assert.deepEqual(errors,[]);
      await page.close();
    }
  } finally {await browser.close();await server.close();}
});

// 1.4.1 fix: a background view (another tab, the other half of a split) is polled from its ring
// while the global event cursor brings the same frames from the archive. Both share one cursor;
// without serialization each paints a frame the other has not acknowledged yet (duplicated text).
test('real browser: a background view never paints a frame twice when its ring and the archive overlap', {timeout:60000,skip:process.env.TERMINAL_STREAM_BROWSER !== '1'}, async()=>{
  const {chromium,webkit}=await import('playwright');
  const {createServer}=await import('vite');
  const server=await createServer({configFile:false,server:{host:'127.0.0.1',port:0,hmr:false}});
  await server.listen();
  const browser=await (process.env.TERMINAL_STREAM_ENGINE==='webkit' ? webkit.launch({headless:true}) : chromium.launch({headless:true,channel:'chrome'})).catch(async error=>{await server.close();throw error;});
  try {
    const page=await browser.newPage({viewport:{width:1220,height:800}});
    const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
    await page.addInitScript(()=>{
      const w=window as any;
      const generation='overlap-g';
      const ring=(id:string)=>({frames:[{index:1,kind:'resize',data:{rows:20,cols:200}}] as any[],history:{state:'recording',durableFrame:1,lastFrame:1} as any});
      const rings:Record<string,any>={front:ring('front'),back:ring('back')};
      const sessionOf=(id:string)=>({id,title:id,kind:'fixture',transport:'pty',status:'running',cwd:'/synthetic',rows:20,cols:200,terminalStream:{generation,history:rings[id].history}});
      const sessions:any[]=[sessionOf('front')];
      const events:any[]=[];let evidence:any;
      const status=()=>structuredClone({pid:9,generation,terminalStreamVersion:1,normalTerminalVersion:1,sessionEventsVersion:1,sessions,lastSeq:events.length});
      Object.defineProperty(document,'hasFocus',{value:()=>false});
      w.overlapFixture={snapshot:()=>evidence,
        // A session opened after connect: no per-session archive entry, so the global cursor applies its rows.
        open(){sessions.push(sessionOf('back'));},
        // Output reaches the ring and, already durable, the archive at once.
        emit(id:string,count:number){
          const r=rings[id];const added:any[]=[];
          for(let i=0;i<count;i++){const index=r.history.lastFrame+1;added.push({index,kind:'output',data:btoa(`<${index}>`)});r.history.lastFrame=index;}
          r.frames.push(...added);r.history.durableFrame=r.history.lastFrame;
          events.push({seq:events.length+1,sessionId:id,kind:'provider',data:JSON.stringify({method:'jauria/terminalFrames',params:{generation,frames:added}})});
        },
      };
      w.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'}},async invoke(cmd:string,args:any){
        if(cmd==='connect_runner')return{dataDir:'/synthetic-overlap',socket:'/synthetic',status:status(),smoke:true};
        if(cmd==='probe_tools')return[];
        if(cmd==='record_ui_evidence'){evidence=args.payload;return;}
        if(cmd.startsWith('plugin:'))return cmd==='plugin:event|listen'?1:undefined;
        if(cmd==='runner_request'){
          const op=args.op;
          if(op==='status')return{ok:true,result:status()};
          if(op==='events')return{ok:true,result:{events:events.filter(e=>e.seq>args.args.after).slice(0,args.args.limit),lastSeq:events.length,hasMore:false}};
          if(op==='session_events')return{ok:true,result:{events:events.filter(e=>e.sessionId===args.args.id&&e.seq>args.args.after),lastSeq:events.length,hasMore:false}};
          if(op==='terminal_live'){
            const r=rings[args.args.id];const after=args.args.after;
            return{ok:true,result:structuredClone({generation,frames:r.frames.filter((f:any)=>f.index>after).slice(0,args.args.limit),gap:null,firstFrame:1,lastFrame:r.history.lastFrame,durableFrame:r.history.durableFrame,hasMore:false,session:sessions.find(s=>s.id===args.args.id),history:r.history})};
          }
          if(op==='input')return{ok:true,result:{}};
          if(op==='resize')return{ok:true,result:{rows:args.args.rows,cols:args.args.cols}};
          if(op==='telemetry')return{ok:true,result:{}};
          throw new Error(`Unexpected RPC ${op}`);
        }
        throw new Error(`Unexpected invoke ${cmd}`);
      }};
    });
    await page.goto(server.resolvedUrls!.local[0]);
    const back=()=>page.evaluate(()=>(window as any).overlapFixture.snapshot()?.sessions.find((s:any)=>s.id==='back'));
    await page.waitForFunction(()=>(window as any).overlapFixture.snapshot()?.sessions?.length===1);
    await page.evaluate(()=>(window as any).overlapFixture.open());
    await page.waitForFunction(()=>(window as any).overlapFixture.snapshot()?.sessions?.length===2);
    for(let round=0;round<12;round++){
      await page.evaluate(()=>(window as any).overlapFixture.emit('back',3));
      await page.waitForTimeout(60);
    }
    const last=37;
    await page.waitForFunction(value=>String((window as any).overlapFixture.snapshot()?.sessions.find((s:any)=>s.id==='back')?.lastLines).includes(`<${value}>`),last,{timeout:20000});
    await page.waitForTimeout(500);
    const expected=Array.from({length:last-1},(_,i)=>`<${i+2}>`).join('');
    const text=(await back()).lastLines.filter((line:string)=>line.trim()).join('|');
    assert.equal(text.trim(),expected,'each frame is painted exactly once, in order');
    assert.deepEqual(errors,[]);
  } finally {await browser.close();await server.close();}
});

// 1.4.1 incident: a long Claude Code session (tens of thousands of frames) stayed on «Recuperando salida
// guardada…». Its view starts behind a 4096-frame ring, so it catches up from the archive while the session
// keeps printing. Each frame used to wait for its own xterm callback (one timer turn, ~2.5–4 ms): 8192 frames
// took 20–34 s and, at 1000 frames/s, catch-up never ended.
test('real browser: a live session with a large saved history leaves catch-up while it keeps printing', {timeout:60000,skip:process.env.TERMINAL_STREAM_BROWSER !== '1'}, async()=>{
  const {chromium,webkit}=await import('playwright');
  const {createServer}=await import('vite');
  const server=await createServer({configFile:false,logLevel:'error',server:{host:'127.0.0.1',port:0,hmr:false}});
  await server.listen();
  const browser=await (process.env.TERMINAL_STREAM_ENGINE==='webkit' ? webkit.launch({headless:true}) : chromium.launch({headless:true,channel:'chrome'})).catch(async error=>{await server.close();throw error;});
  try {
    const page=await browser.newPage({viewport:{width:1220,height:800}});
    const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
    await page.addInitScript(()=>{
      const w=window as any;const generation='large-g';const saved=8192,ring:any[]=[],events:any[]=[];let row:any[]=[];let evidence:any;
      const history:any={state:'recording',durableFrame:saved,lastFrame:saved};
      const session:any={id:'large',title:'Larga',kind:'fixture',transport:'pty',status:'running',cwd:'/synthetic',rows:24,cols:80,terminalStream:{generation,history}};
      const flush=()=>{if(row.length)events.push({seq:events.length+1,sessionId:'large',kind:'provider',data:JSON.stringify({method:'jauria/terminalFrames',params:{generation,frames:row}})});row=[];};
      // The runner archives at most 64 frames per row and keeps the last 4096 frames in the ring.
      const add=(index:number)=>{const f=index===1?{index,kind:'resize',data:{rows:24,cols:80}}:{index,kind:'output',data:btoa(`<${index}>\r\n`)};ring.push(f);if(ring.length>4096)ring.shift();row.push(f);if(row.length===64)flush();};
      for(let i=1;i<=saved;i++)add(i);flush();
      const status=()=>structuredClone({pid:7,generation,terminalStreamVersion:1,normalTerminalVersion:1,sessionEventsVersion:1,sessions:[session],lastSeq:events.length});
      Object.defineProperty(document,'hasFocus',{value:()=>false});
      w.largeFixture={snapshot:()=>evidence,history,
        // 1000 frames per second, archived at once (durable), as a busy TUI would print them.
        start(){setInterval(()=>{for(let k=0;k<100;k++){history.lastFrame++;add(history.lastFrame);}flush();history.durableFrame=history.lastFrame;},100);}};
      w.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'}},async invoke(cmd:string,a:any){
        if(cmd==='connect_runner'){w.largeFixture.start();return{dataDir:'/synthetic-large',socket:'/synthetic',status:status(),smoke:true};}
        if(cmd==='probe_tools')return[];
        if(cmd==='record_ui_evidence'){evidence=a.payload;return;}
        if(cmd.startsWith('plugin:'))return cmd==='plugin:event|listen'?1:undefined;
        if(cmd!=='runner_request')throw new Error(`Unexpected invoke ${cmd}`);
        const args=a.args;
        if(a.op==='status')return{ok:true,result:status()};
        if(a.op==='telemetry')return{ok:true,result:{}};
        if(a.op==='resize')return{ok:true,result:{rows:args.rows,cols:args.cols}};
        if(a.op==='input')return{ok:true,result:{}};
        if(a.op==='events'||a.op==='session_events'){
          const rest=events.filter(e=>e.seq>args.after),slice=rest.slice(0,a.op==='events'?args.limit:16);
          return{ok:true,result:{events:slice,lastSeq:slice.length?slice.at(-1).seq:args.after,hasMore:rest.length>slice.length}};
        }
        if(a.op==='terminal_live'){
          const first=ring[0].index,after=args.after,list=ring.filter(f=>f.index>after).slice(0,64);
          return{ok:true,result:structuredClone({generation,frames:list,gap:after+1<first?{firstFrame:after+1,lastFrame:first-1}:null,firstFrame:first,lastFrame:history.lastFrame,durableFrame:history.durableFrame,hasMore:list.length>0&&list.at(-1).index<history.lastFrame,session,history})};
        }
        throw new Error(`Unexpected RPC ${a.op}`);
      }};
    });
    await page.goto(server.resolvedUrls!.local[0]);
    await page.waitForFunction(()=>document.querySelector('.session-state')?.textContent?.includes('Recuperando salida guardada'),undefined,{timeout:20000});
    await page.waitForFunction(()=>!document.querySelector('.session-state')?.textContent?.includes('Recuperando salida guardada'),undefined,{timeout:15000});
    // Past the saved history, painted in order and once each.
    await page.waitForFunction(()=>{const lines=(window as any).largeFixture.snapshot()?.sessions[0]?.lastLines??[];return lines.some((l:string)=>Number(/<(\d+)>/.exec(l)?.[1])>8192);},undefined,{timeout:15000});
    const lines:string[]=(await page.evaluate(()=>(window as any).largeFixture.snapshot().sessions[0].lastLines)).filter((l:string)=>l.trim());
    const indexes=lines.map(l=>Number(/^<(\d+)>$/.exec(l.trim())?.[1]));
    assert.ok(indexes.every((n,i)=>Number.isInteger(n)&&(i===0||n===indexes[i-1]+1)),lines.join('|'));
    assert.doesNotMatch(await page.locator('.session-state').first().textContent()??'',/desincronizada|incompleto/);
    assert.deepEqual(errors,[]);
  } finally {await browser.close();await server.close();}
});

test('quota warnings consider row saturation independently of bytes and rearm with hysteresis',()=>{
  const quota=new HistoryQuotaWarnings();
  const retention={outputEncodedBytes:17,maxOutputEncodedBytes:100,eventRows:100,outputRowLimit:100};
  assert.equal(historyUsage(retention),1);assert.equal(quota.sample(historyUsage(retention)),95);
  assert.equal(quota.sample(1),null);assert.equal(quota.sample(.94),null);
  assert.equal(quota.sample(.9),null);assert.equal(quota.sample(.95),null);
  assert.equal(quota.sample(.89),null);assert.equal(quota.sample(.95),95);
  assert.equal(quota.sample(.76),null);assert.equal(quota.sample(.8),null);
  assert.equal(quota.sample(.74),null);assert.equal(quota.sample(.8),80);
  assert.equal(quota.sample(.81),null);assert.equal(quota.sample(.95),95);
  assert.equal(historyUsage({...retention,outputEncodedBytes:99,eventRows:2}),.99);
  assert.equal(historyUsage({outputEncodedBytes:81,maxOutputEncodedBytes:100,eventRows:100}),.81,'legacy retention has no row limit');
  assert.equal(historyLabel({state:'unknown_tail',durableFrame:1,lastFrame:2}),'Historial sin confirmar');
});

test('local retention limits stay distinct from actual storage and transport failures', () => {
  for (const state of ['limited', 'incomplete'] as const) {
    for (const reason of ['quota', 'session_quota']) assert.equal(isLocalHistoryLimit({state, reason, durableFrame: 1, lastFrame: 2}), true);
    for (const reason of ['io', 'queue_overflow', 'reader_error', undefined]) assert.equal(isLocalHistoryLimit({state, reason, durableFrame: 1, lastFrame: 2}), false);
  }
  assert.equal(isLocalHistoryLimit(undefined), false);
  assert.equal(isLocalHistoryLimit({state: 'error', reason: 'quota', durableFrame: 1, lastFrame: 2}), false);
});
