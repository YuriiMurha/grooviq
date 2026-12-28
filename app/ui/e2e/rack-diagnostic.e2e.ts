import { test, expect, type Browser, type Page } from "@playwright/test";
import { project, soundsFor, mockSeed, workspaceReady, grid, pixelsAt, colourDistance } from "./fixture";
import { installMockTauri } from "./mockTauri";
import { execFileSync } from "node:child_process";
import { cpus } from "node:os";

const frames = (page: Page, n: number) => page.evaluate(async n => {
  for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
}, n);
const read = (page: Page) => page.evaluate(() => (window as any).gridProbe);
const clear = (page: Page) => page.evaluate(() => Object.assign((window as any).gridProbe, { react:0, rack:0, layouts:0, ms:[], rebuilt:0 }));
async function launch(browser: Browser, baseURL:string, old:boolean, gl:boolean, dpr:number, mixed:boolean) {
  const count = mixed ? 4 : 64;
  const names = Array.from({length:count}, (_,i)=>'Track '+(i+1));
  const beat = project(names, Object.fromEntries(names.map((_,i)=>[i+1,Array.from({length:mixed?4:16},(_,n)=>n*4)])));
  beat.pattern.steps = mixed ? 16 : 64;
  if (mixed) {
    beat.pattern.notes=beat.pattern.notes.filter(n=>n.channel!==4);
    beat.pattern.notes.push({id:99,channel:4,tick:480,length:480,key:60,velocity:1});
  }
  const page = await browser.newPage({baseURL,viewport:{width:1280,height:800},deviceScaleFactor:dpr});
  await page.addInitScript(installMockTauri,mockSeed({project:beat,files:soundsFor(names)}));
  await page.addInitScript(({old,gl,mixed})=>{
    Object.assign(window,{oldGrid:old,gridProbe:{react:0,rack:0,layouts:0,ms:[],rebuilt:0},
      mixedRows:mixed?{openRow:1,openHeight:110,rowSize:"slim"}:undefined});
    const get=HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext=function(kind,opts) {
      if(this.classList.contains('step-grid-canvas') && kind==='webgl2'&&!gl)return null;
      return get.call(this,kind,opts);
    } as typeof get;
  },{old,gl,mixed});
  await page.goto("/");
  await workspaceReady(page);
  await page.evaluate(async()=>{await document.fonts.ready;(window as any).__grooviqMock.pauseLive(true);});
  await frames(page,7);
  const backend = await grid(page).evaluate((el:HTMLCanvasElement)=>Boolean(el.getContext('webgl2')));
  expect(backend).toBe(gl);
  return page;
}

for(const gl of [false,true]) test('ABAB 64 channels 64 steps '+(gl?'webgl2':'canvas2d'),async({browser,baseURL,browserName})=>{
  test.setTimeout(280000);
  for(const sample of ['A1','B1','A2','B2']) {
    const old = sample.startsWith('A');
    const page = await launch(browser,baseURL!,old,gl,1,false);
    try {
      await expect(page.locator(".toasts .toast")).toHaveCount(0,{timeout:12000});
      await frames(page,4);
      await clear(page);
      await page.setViewportSize({width:1210,height:800});
      await frames(page,7);
      const resize=await read(page);
      const cdp=browserName==='chromium'?await page.context().newCDPSession(page):null;
      await cdp?.send('Performance.enable');
      const count=async()=> (await cdp?.send('Performance.getMetrics'))?.metrics.find(m=>m.name==='LayoutCount')?.value??0;
      const play=async(n:number)=>page.evaluate(async n=>{
        const m=(window as any).__grooviqMock;
        m.state.transport.playing=true;
        for(let i=0;i<n;i++){
          m.hold((i%64)*240+100);
          m.injectLive(true);
          await new Promise(requestAnimationFrame);
        }
      },n);
      await play(10);
      await clear(page);
      const start=await count();
      await play(129);
      const layouts=(await count())-start;
      const stats=await read(page);
      const {ms,...rest}=stats;
      console.log("GRID1303 "+JSON.stringify({sample,gl,browserName,cpu:cpus()[0].model,cores:cpus().length,resize:[resize.layouts,resize.ms.length],...rest,layoutsCDP:layouts,ms}));
      expect(ms.length).toBeGreaterThan(115);
      expect(rest.rebuilt).toBe(0);
      // Measure again with only the constantly changing transport label removed from layout.
      await page.addStyleTag({content:".position-value {display:none!important}"});
      await frames(page,4);
      await play(10);
      await clear(page);
      const isolatedStart=await count();
      await play(33);
      const isolated=(await count())-isolatedStart;
      const control=await read(page);
      console.log("CONTROL1303 "+JSON.stringify({sample,gl,isolated,react:control.react,rack:control.rack,draws:control.ms.length}));
      if(!old) {
        expect.soft([resize.layouts,resize.ms.length]).toEqual([1,1]);
        expect.soft([rest.layouts,rest.rack,rest.react]).toEqual([0,0,0]);
        expect.soft([control.layouts,control.rack,control.react,isolated]).toEqual([0,0,0,0]);
      }
    } finally {await page.close();}
  }
});
for(const gl of [false,true]) for(const dpr of [1,1.5,2]) test('mixed rows '+dpr+'x '+(gl?'webgl2':'canvas2d'),async({browser,baseURL})=>{
  const page=await launch(browser,baseURL!,false,gl,dpr,true);
  try {
    const canvas=grid(page);
    const box=(await canvas.boundingBox())!;
    expect(box.height).toBe(31*3+40+110+8);
    const edge=(step:number)=>4+Math.round(step*(box.width-8+5)/16);
    const position=(row:number,step:number)=>({x:Math.floor((edge(step)+edge(step+1)-5)/2),y:[19,55,200,231][row]});
    for(const row of [0,1,2,3]){
      const group = await page.getByRole('group',{name:'Track '+(row+1),exact:true}).boundingBox();
      expect(Math.abs(group!.y+group!.height/2-box.y-position(row,2).y)).toBeLessThan(1);
    }
    for(const row of [0,1,2]){
      const step=2+row*4;
      await canvas.click({position:position(row,step)});
      await expect(page.getByTestId("step-grid-status")).toContainText('Track '+(row+1)+', step '+(step+1)+', on');
      expect(await page.evaluate(({row,step})=>(window as any).__grooviqMock.view().pattern.cells[row+1][step],{row,step})).toBe(0.8);
    }
    const before=await page.evaluate(()=>(window as any).__grooviqMock.calls.length);
    await canvas.click({position:{x:120,y:121}});
    expect(await page.evaluate(()=> (window as any).__grooviqMock.calls.slice().length)).toBe(before);
    const pos=position(2,10);
    await page.mouse.move(box.x+pos.x,box.y+pos.y);await page.mouse.down();await page.mouse.move(box.x+pos.x,box.y+pos.y+20);await page.mouse.up();
    await expect.poll(()=>page.evaluate(()=>(window as any).__grooviqMock.view().pattern.cells[3][10])).toBe(0.6);
    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId("step-grid-status")).toContainText("Track 3, step 12");
    const points=[position(0,4),position(1,4),position(2,4),position(3,2),position(3,6),{x:position(2,4).x,y:121}];
    const off=await pixelsAt(page,canvas,points);
    expect(colourDistance(off[3],off[4])).toBeGreaterThan(60);
    await page.evaluate(()=>{const m=(window as any).__grooviqMock;m.state.transport.playing=true;m.hold(960);m.injectLive(true);});
    await frames(page,3);
    const on=await pixelsAt(page,canvas,points);
    for(const row of [0,1,2]) expect(colourDistance(off[row],on[row])).toBeGreaterThan(50);
    expect(colourDistance(off[5],on[5])).toBeLessThan(3);
  } finally {await page.close();}
});

test("grid budget fixture using direct Node imports",()=>{
  console.log(execFileSync(process.execPath, ["app/ui/e2e/rack-diagnostic-budget.mjs"],{cwd:"../..",encoding:"utf8"}));
});
