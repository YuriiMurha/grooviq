import { test, expect } from "./fixture";
import { at, openRoll, settled, twoChannels } from "./rollHelpers";
const beat=twoChannels([60,64,67,71].map((key,i)=>({channel:1,id:i+1,key,tick:480+i*120,length:1800-120*i,velocity:1})));
beat.channels[0].color=0;
test.use({seed:{project:beat,audioLog:[]},reducedMotion:"reduce"});
test("the playhead crosses full-velocity first-ink notes",async({app,mock,browserName})=>{
 await openRoll(app);
 await app.getByRole("button",{name:"Play",exact:true}).click();
 await expect.poll(()=>mock.eval("m=>m.state.transport.playing")).toBe(true);
 await mock.eval("m=>{m.hold(1440);m.injectLive(true)}");
 for(const [width,height] of [[1280,800],[900,560]]){
  await app.setViewportSize({width,height});
  await settled(app);
  await app.mouse.move(1,1);
  const mid=await at(app,1440,60);
  const note=await at(app,1440,64);
  console.log(process.env.REVISION,browserName,width,mid,note);
  await app.screenshot({path:process.env.PICTURES+"/"+process.env.REVISION+"-"+browserName+"-"+width+".png",scale:"css"});
 }
});
