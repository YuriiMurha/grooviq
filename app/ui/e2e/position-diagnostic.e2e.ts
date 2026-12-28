import { test, expect, project, position } from "./fixture";
import { cpus } from "node:os";
test.use({seed:{project:project([])}});
test("position changes and layout", async ({app,mock,browserName})=>{
 test.setTimeout(150000);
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
 for(const sample of ["base","fixed","contained","base","fixed","contained","hidden"]){
  const style=await app.addStyleTag({content:sample==="base"?".position-value{}":sample==="hidden"?".position-value{display:none!important}":".position-value{width:9ch;height:1.1em;"+(sample==="contained"?"contain:layout paint size;":"")+"}"});
  for(const inc of [240,32]){
   await play(10,inc);
   const before=await metrics();
   await play(121,inc);
   const after=await metrics();
   const time=(key:string)=>+(1000*(after[key]-before[key])).toFixed(3);
   console.log("POSITION1356 "+JSON.stringify({sample,inc,layouts:after.LayoutCount-before.LayoutCount,layoutMs:time("LayoutDuration"),styleMs:time("RecalcStyleDuration"),scriptMs:time("ScriptDuration"),text:await label.textContent()}));
  }
  await style.evaluate(el=>el.remove());
 }
});
