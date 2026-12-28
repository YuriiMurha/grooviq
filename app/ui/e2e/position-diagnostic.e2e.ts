import { test, expect, project, position } from "./fixture";
import { cpus } from "node:os";
test.use({seed:{project:project([])}});
test("position changes and layout", async ({app,mock,browserName})=>{
 test.setTimeout(150000);
 if(browserName!=="chromium"){
    await expect(position(app)).toHaveAccessibleName("Position 1.1.01");
    await expect.poll(()=>mock.eval("m => {m.pauseLive(true);m.state.transport.playing=true;m.hold(240);return m.injectLive(true)}")).toBe(1);
    await expect(position(app)).toHaveAccessibleName("Position 1.1.02");
    return;
 }
 const session=await app.context().newCDPSession(app);
 await session.send('Performance.enable');
 const metrics=async()=>Object.fromEntries((await session.send('Performance.getMetrics')).metrics.map(({name,value})=>[name,value]));
 const label=position(app);
 await expect(label).toHaveText("1.1.01");
 await mock.eval("m => {m.pauseLive(true);m.state.transport.playing=true;m.hold(0);m.injectLive(true)}");
 await expect(app.locator('.toasts .toast')).toHaveCount(0,{timeout:12000});
 const play=async(n:number,inc:number)=>app.evaluate(async([n,inc])=>{
  const mock=(window as any).__grooviqMock;
  for(let i=0;i<n;i++){
   mock.hold(i*inc); mock.injectLive(true);
   await new Promise(requestAnimationFrame);
  }
  await new Promise(requestAnimationFrame);
 },[n,inc]);
 console.log("HOST "+JSON.stringify({browserName,cpu:cpus()[0].model,cores:cpus().length}));
 for(const sample of ["base","digits","base","digits"]){
  await app.goto("/?"+sample);
  await expect(label).toHaveText("1.1.01");
  await mock.eval("m => {m.pauseLive(true);m.state.transport.playing=true;m.hold(0);m.injectLive(true)}");
  await expect(app.locator('.toasts .toast')).toHaveCount(0,{timeout:12000});
  if(sample==="digits")await expect(label).toHaveAccessibleName("Position 1.1.01");
  for(const inc of [240,32]){
   await play(10,inc);
   const before=await metrics();
   await play(121,inc);
   const after=await metrics();
   await expect(label).toHaveText(inc===240?"8.3.01":"2.1.01");
   if(sample==="digits")await expect(label).toHaveAccessibleName(inc===240?"Position 8.3.01":"Position 2.1.01");
   const time=(key:string)=>+(1000*(after[key]-before[key])).toFixed(3);
   console.log("POSITION1356 "+JSON.stringify({sample,inc,layouts:after.LayoutCount-before.LayoutCount,layoutMs:time("LayoutDuration"),styleMs:time("RecalcStyleDuration"),scriptMs:time("ScriptDuration"),text:await label.textContent()}));
  }
 }
});
