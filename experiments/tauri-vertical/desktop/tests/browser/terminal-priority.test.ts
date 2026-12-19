import { installOrchestration } from './orchestration-fixture.ts';
/** Real main.ts and xterm with a synthetic native boundary. No user sessions. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, webkit, type Page } from 'playwright';
import { createServer } from 'vite';
import { useDomRenderer } from './workbench-fixture.ts';

const server = await createServer({ configFile:false, server:{ host:'127.0.0.1', port:0, hmr:false } });
await server.listen();
const url = server.resolvedUrls!.local[0];

async function install(page:Page) {
  await installOrchestration(page, { messagingVersion: 1, uiVersion: 1 });
  await page.addInitScript(() => {
    const w=window as any;
    const generation='priority-fixture';
    const sessions=[
      {id:'foreground',title:'Foreground',kind:'fixture',transport:'pty',status:'running',cwd:'/synthetic/foreground',rows:24,cols:80},
      {id:'background',title:'Background',kind:'fixture',transport:'pty',status:'running',cwd:'/synthetic/background',rows:24,cols:80},
    ];
    const frames=new Map(sessions.map(s=>[s.id,[{index:1,kind:'resize',data:{rows:24,cols:80}}] as any[]]));
    const inputs:any[]=[];
    let hold=false,waiting=false,release:(()=>void)|undefined,connectCount=0;
    const history=(id:string)=>({state:'recording',durableFrame:frames.get(id)!.length,lastFrame:frames.get(id)!.length});
    const row=(s:any)=>({...s,terminalStream:{generation,history:history(s.id)}});
    const status=()=>({...(window as any).orchestrationFixture.status(), pid:123,generation,terminalStreamVersion:1,normalTerminalVersion:1,sessions:sessions.map(row),lastSeq:0});
    w.priorityFixture={inputs,get waiting(){return waiting;},get connectCount(){return connectCount;},hold(){hold=true;},finishBackground(){sessions[1].status='exited';},release(){release?.();release=undefined;waiting=false;}};
    w.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'}},async invoke(command:string,request:any){
      if(command==='connect_runner'){connectCount++;return{dataDir:'/synthetic',socket:'/synthetic',status:status(),smoke:false};}
      if(command==='probe_tools')return[];
      if(command==='claude_folder_trust')return'trusted';
      if(command==='plugin:window|set_badge_count'||command==='plugin:event|listen'||command==='plugin:event|unlisten')return;
      if(command==='runner_request'){
        const orchestrationReply = (window as any).orchestrationFixture.rpc(request, status);
        if (orchestrationReply) return orchestrationReply;
        const {op,args}=request;
        if(op==='status')return{ok:true,result:status()};
        if(op==='events')return{ok:true,result:{events:[],lastSeq:0,hasMore:false}};
        if(op==='telemetry')return{ok:true,result:{}};
        if(op==='resize')return{ok:true,result:{rows:args.rows,cols:args.cols}};
        if(op==='input'){
          inputs.push(structuredClone(args));
          const stream=frames.get(args.id)!;
          stream.push({index:stream.length+1,kind:'output',data:btoa(args.data)});
          return{ok:true,result:{written:args.data.length}};
        }
        if(op==='terminal_live'){
          const stream=frames.get(args.id)!;
          const s=sessions.find(session=>session.id===args.id)!;
          const snapshotSession=row(s);
          if(args.id==='background'&&args.after>=1&&hold){
            hold=false;waiting=true;
            await new Promise<void>(resolve=>{release=resolve;});
          }
          const result={generation,frames:structuredClone(stream.filter(frame=>frame.index>args.after).slice(0,args.limit)),gap:null,
            firstFrame:1,lastFrame:stream.length,durableFrame:stream.length,hasMore:false,session:snapshotSession,history:history(args.id)};
          return{ok:true,result};
        }
      }
      throw Error(`Unexpected synthetic request ${command}:${request?.op??''}`);
    },transformCallback(){return 1;},unregisterCallback(){}};
  });
}

/**
 * Input to paint, timed inside the page: from the key event to the xterm row that shows it. Waiting
 * from Node adds the harness round trip and its polling, which a loaded CI runner stretches past any
 * budget; the product's own latency is what the limit is about.
 */
const echoBudgetMs = 250;
async function armEcho(page:Page,key:string){
  await page.evaluate(k=>{
    const w=window as any; w.echoMs=undefined; let started=0;
    const rows=document.querySelector('.xterm-rows')!;
    const down=(e:KeyboardEvent)=>{ if(e.key===k){ started=performance.now(); document.removeEventListener('keydown',down,true); } };
    document.addEventListener('keydown',down,true);
    const seen=()=>{ if(started&&rows.textContent?.includes(k)){ w.echoMs=performance.now()-started; observer.disconnect(); } };
    const observer=new MutationObserver(seen); observer.observe(rows,{childList:true,subtree:true,characterData:true});
  },key);
}
async function echoMs(page:Page){
  await page.waitForFunction(()=>(window as any).echoMs!==undefined,undefined,{timeout:5000});
  return page.evaluate(()=>(window as any).echoMs as number);
}
// Session picker in the pane heading (replaces the native select since 1.4).
async function choose(page:Page,pane:number,id:string){
  await page.locator(`#session-${pane}`).click();
  await page.locator(`.pane:nth-child(${pane+1}) .session-picker [role="option"][data-session-id="${id}"]`).click();
}
try {
  for(const engine of [chromium,webkit])await test(`${engine.name()}: slow background terminal cannot hold focused echo`,async t=>{
    const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
    const page=await browser.newPage({viewport:{width:1220,height:800}});
    try {
      await useDomRenderer(page); // reads `.xterm-rows`
      await install(page);await page.goto(url);
      await page.waitForFunction(()=>document.querySelector('#connection-state')?.textContent==='Conectado');
      await page.waitForFunction(()=>!(document.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null)?.disabled);
      await page.evaluate(()=>(window as any).priorityFixture.hold());
      await page.waitForFunction(()=>(window as any).priorityFixture.waiting);
      const initialScreen=await page.locator('.xterm-rows').textContent();
      assert.equal(initialScreen?.includes('a'),false,`foreground begins without echoed input: ${JSON.stringify(initialScreen)}`);
      await page.locator('.xterm-helper-textarea').focus();
      await armEcho(page,'a');
      await page.keyboard.press('a');
      await page.waitForFunction(()=>(window as any).priorityFixture.inputs.some((input:any)=>input.id==='foreground'&&input.data==='a'));
      const focusedEcho=await echoMs(page); t.diagnostic(`${engine.name()} focused echo ${focusedEcho.toFixed(1)} ms`);
      assert.ok(focusedEcho<=echoBudgetMs,`focused echo painted in ${focusedEcho.toFixed(1)} ms (limit ${echoBudgetMs})`);
      assert.equal(await page.evaluate(()=>(window as any).priorityFixture.waiting),true,'background response remains held while foreground echo paints');
      // A previously background session must become responsive immediately on selection.
      await choose(page,0,'background');
      assert.equal(await page.locator('.xterm-rows').textContent()?.then(text=>text?.includes('b')),false);
      await page.locator('.xterm-helper-textarea').focus();
      await armEcho(page,'b');
      await page.keyboard.press('b');
      await page.waitForFunction(()=>(window as any).priorityFixture.inputs.some((input:any)=>input.id==='background'&&input.data==='b'));
      const selectedEcho=await echoMs(page); t.diagnostic(`${engine.name()} echo after selecting ${selectedEcho.toFixed(1)} ms`);
      assert.ok(selectedEcho<=echoBudgetMs,`echo after selecting painted in ${selectedEcho.toFixed(1)} ms (limit ${echoBudgetMs})`);
      assert.equal(await page.evaluate(()=>(window as any).priorityFixture.waiting),true,'old background request is still held');
      await page.evaluate(()=>(window as any).priorityFixture.finishBackground());
      await page.waitForFunction(()=>document.querySelector('.pane-heading .session-state')?.textContent==='Proceso cerrado');
      await page.evaluate(()=>(window as any).priorityFixture.release());
      await page.waitForTimeout(200);
      assert.equal((await page.locator('.xterm-rows').textContent())?.split('b').length,2,'stale response cannot duplicate output');
      assert.equal(await page.locator('.pane-heading .session-state').first().textContent(),'Proceso cerrado','late snapshot cannot reopen a closed session');
      await choose(page,0,'foreground');
      // 1.4.4: a closed session read through its final terminal_live page (closed in it,
      // hasMore false, cursor at lastFrame) leaves the poll; it is not read again.
      await page.evaluate(()=>(window as any).priorityFixture.hold());
      await page.waitForTimeout(2500);
      assert.equal(await page.evaluate(()=>(window as any).priorityFixture.waiting),false,'a drained closed session is not polled again');
      await page.locator('#connect').click();
      await page.waitForFunction(()=>(window as any).priorityFixture.connectCount===2 && document.querySelector('#connection-state')?.textContent==='Conectado');
      await page.evaluate(()=>(window as any).priorityFixture.release());
      await page.waitForFunction(()=>!(document.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null)?.disabled);
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.press('c');
      // As above: the 250 ms bound is input→paint. Reaching the input after a
      // reconnect (focus, enabled stdin) is not part of the priority guarantee.
      await page.waitForFunction(()=>(window as any).priorityFixture.inputs.some((input:any)=>input.id==='foreground'&&input.data==='c'));
      await page.waitForFunction(()=>document.querySelector('.xterm-rows')?.textContent?.includes('c'),undefined,{timeout:250});
    } finally {
      await page.evaluate(()=>(window as any).priorityFixture?.release()).catch(()=>{});
      await browser.close();
    }
  });
} finally {await server.close();}
