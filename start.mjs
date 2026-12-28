import { chromium, webkit } from "./node_modules/playwright/index.mjs";
import { IPC_LIMITS } from "./src/api/generated/contract.ts";
import { installMockTauri } from "./e2e/mockTauri.ts";
import { readFileSync as read, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const evidence = process.argv[2];
const data = name => JSON.parse(read('../../tests/fixtures/'+name+'.json'));
const { sampler, synth }=data('device-params');
const seed={samplerParams:sampler,synthParams:synth,synthPresets:data('synth-presets'),ipcLimits:IPC_LIMITS,
project:{name:'Night Shift',bpm:120,timeSignature:{beats:4,unit:4},channels:['Kick','Snare','Hats','Clap'].map((name,i)=>({name,id:i+1,sample:'/qa/'+name+'.wav',embedded:true,color:i,volume:1,pan:0,mute:false,solo:false,sampler:{}})),pattern:{id:0,name:'Pattern 1',steps:16,swing:0,notes:[0,4,8,12].map(step=>({channel:1,tick:step*240,velocity:0.8}))},nextId:5}};
const builds={before:join(import.meta.dirname,'dist-baseline'),after:join(process.cwd(),'dist-prod')};
const policy=Object.entries(JSON.parse(read('../src-tauri/tauri.conf.json')).app.security.csp).map(([k,v])=>k+' '+v).join('; ');
const out={};
for(const [engine,b] of Object.entries({webkit,chromium})){
 const browser=await b.launch();
 try{
 const page=await browser.newPage({viewport:{width:1280,height:800}});
 page.on('pageerror',e=>console.log(e.message));
 await page.addInitScript(installMockTauri,seed);
 await page.addInitScript(()=>{
   const mo=new MutationObserver(()=>{
     if(document.querySelector('[aria-label="Channel rack"]')){
       mo.disconnect();
       window.mountedAt=performance.now();
     }
   });
   mo.observe(document,{subtree:true,childList:true});
 });
 const resources={};
 for(const [name,dir] of Object.entries(builds)){
   resources[name]={'/':read(join(dir,'index.html'))};
   for(const asset of readdirSync(join(dir,'assets'))){
    const src=read(join(dir,'assets',asset));
    resources[name]['/assets/'+asset]=asset.startsWith('index-')&&asset.endsWith('.js')?Buffer.concat([src,Buffer.from('\nwindow.scriptRanAt=performance.now();')]):src;
   }
 }
 let current;
 await page.route('http://local.test/**',route=>{
   const url=new URL(route.request().url());
   const body=resources[current][url.pathname];
   if(!body)return route.fulfill({status:404});
   const contentType=url.pathname.endsWith('.js')?'application/javascript':url.pathname.endsWith('.css')?'text/css':url.pathname.endsWith('.woff2')?'font/woff2':'text/html';
   return route.fulfill({body,contentType,headers:{'content-security-policy':policy}});
 });
 const runs=out[engine]={before:[],after:[]};
 for(let i=0;i<21;i++){
  for(const name of (['before','after'])){
   current=name; await page.goto('http://local.test/');
   await page.waitForFunction(()=>window.mountedAt>0,undefined,{timeout:6000});
   const sample=await page.evaluate(()=>{
     const entry=performance.getEntriesByType('resource').find(e=>e.name.endsWith('.js'));
     const start=entry.startTime;
     return {loadRun:window.scriptRanAt-start,mount:window.mountedAt-window.scriptRanAt,total:window.mountedAt-start,postTransfer:window.mountedAt-entry.responseEnd};
   });
   runs[name].push(sample);
   if(i===0 && engine==='chromium'){
    for(const [width,height] of [[1280,800],[900,560]]){
     await page.setViewportSize({width,height});
     await page.evaluate(()=>document.fonts.ready);
     await page.getByRole('button',{name:'Night Shift'}).press('Enter');
     await page.getByRole('menuitem').first().waitFor({timeout:4000});
     await page.waitForFunction(()=>document.activeElement?.getAttribute('role')==='menuitem',undefined,{timeout:4000}); await page.keyboard.press('ArrowDown'); await page.waitForFunction(()=>document.querySelectorAll('[role=menuitem]')[1]===document.activeElement,undefined,{timeout:4000});
     await page.screenshot({path:join(evidence,name+'-'+width+'.png')});
     await page.keyboard.press('Escape');
    }
    await page.setViewportSize({width:1280,height:800});
   }
  }
 }
 for(const [name,rows] of Object.entries(runs)){
  const q=Object.fromEntries(Object.keys(rows[0]).map(k=>{
    const a=rows.map(r=>r[k]).sort((a,b)=>a-b);
    return [k,[a[5],a[10],a[15]].map(n=>Number(n.toFixed(2)))];
  }));
  console.log(engine,browser.version(),name,q);
 }
 writeFileSync(join(evidence,'rounds.json'),JSON.stringify(out));
 }finally{await browser.close()}
}
