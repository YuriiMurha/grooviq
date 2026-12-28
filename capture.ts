import { expect, presetValues, project, soundsFor, test } from "./fixture";
import { installMixerFixture } from "./characterDelayFixture";
const beat = project(["Percussion","Bass"]);
Object.assign(beat.channels[1], { kind:"synth", sample:null, synth:presetValues("808 Glide"), preset:"808 Glide" });
const shots=process.env.PICTURES;
test.use({seed:{project:beat,files:soundsFor(["Percussion"]),audioLog:[]},viewport:{width:1440,height:900},deviceScaleFactor:2,reducedMotion:"no-preference"});
for(const [kind,name] of [["synth","Bass synth"],["sampler","Percussion sampler"]]){
  test("silent "+kind,async({app,browserName})=>{
    await app.getByRole("button",{name:"Edit the "+name,exact:true}).click();
    const editor=app.getByRole("dialog",{name,exact:true});
    await expect(editor).toBeVisible();
    if(kind==="sampler") await expect(editor.getByRole("img",{name:"Percussion waveform"})).toBeVisible();
    else await expect(editor.getByLabel("Synth output waveform")).toBeVisible();
    await app.mouse.move(1,1);
    await app.evaluate(()=>document.fonts.ready);
    await editor.screenshot({path:shots+"/"+browserName+"-"+kind+".png",scale:"css",animations:"disabled"});
    await measure(app,editor,kind,browserName);
    await app.setViewportSize({width:900,height:560});
    await app.screenshot({path:shots+"/"+browserName+"-"+kind+"-compact.png",scale:"css",animations:"disabled"});
  });
}
test("silent mixer and delay",async({app,mock,browserName})=>{
  await app.setViewportSize({width:1440,height:2400});
  await installMixerFixture(app,(await mock.view()).generation);
  await app.evaluate(()=>{
    const shell=(window as any).__TAURI_INTERNALS__;
    const invoke=shell.invoke.bind(shell);
    shell.invoke=async (cmd:string,...args:any[])=>{
      const result=await invoke(cmd,...args);
      if(cmd!=="mixer_view")return result;
      const names=["Kick","Snare","Hi-hat","Bass","Chords","Lead","Pads","Room","Echo"];
      const extra=names.map((name,i)=>({name,id:i+1,output:0,level:{db:-2-(i*7%11)},pan:[0,.16,-.3,0,.4,-.23,-.5,.4,.12][i],mute:false,solo:false,inserts:[]}));
      result.mixer.tracks.push(...extra);
      result.mixer.nextTrackId=10;
      result.mixer.sends=extra.slice(0,7).map((t,i)=>({id:i+1,from:t.id,to:i%2===0?8:9,tap:"post",gain:0.1+(i*3%7)*0.1}));
      result.mixer.nextSendId=8;
      result.routeInputs=[{track:0,from:extra.map(t=>t.id)},...extra.map(t=>({track:t.id,from:result.mixer.sends.filter(s=>s.to===t.id).map(s=>s.from)}))];
      return result;
    };
  });
  await app.getByRole("button",{name:"Mixer",exact:true}).click();
  await app.getByRole("button",{name:"Master",exact:true}).first().press("Enter");
  const inspector=app.getByRole("complementary",{name:"Selected mixer track"});
  await inspector.getByRole("button",{name:"Open Character Delay",exact:true}).first().press("Enter");
  const editor=inspector.getByRole("region",{name:"Character Delay",exact:true});
  await expect(editor.getByRole("slider",{name:"Mix",exact:true})).toBeVisible();
  await app.setViewportSize({width:1440,height:900});
  const mix=editor.getByRole("slider",{name:"Mix",exact:true});
  await mix.evaluate(el=>el.scrollIntoView({block:"center"}));
  await expect(mix).toBeInViewport({ratio:1});
  await app.evaluate(()=>document.fonts.ready);
  if(browserName==="chromium")await costOfDrag(app,editor,"delay");
});
test("keyboard and pointer states", async ({app,browserName})=>{
  let groupForShot;
  await app.getByRole("button",{name:"Edit the Bass synth"}).press("Enter");
  const editor=app.getByRole("dialog",{name:"Bass synth"});
  await app.evaluate(()=>document.fonts.ready);
  await costOfDrag(app,editor,"synth");
});
async function costOfDrag(page:any,editor:any,name:string){
    const browser=page.context().browser()!;
    const knob=editor.getByRole("slider",{name:name==="delay"?"Mix":"Filter cutoff",exact:true});
    const k=(await knob.boundingBox())!;
    const x=k.x+k.width/2,y=k.y+14;
    const runs=[];
    const values=new Set();
    await page.waitForTimeout(500);
    for(let i=0;i<5;i++){
      await page.mouse.move(x,y);
      await page.mouse.down();
      values.add(await knob.getAttribute("aria-valuenow"));
      await browser.startTracing(page,{screenshots:false,categories:["devtools.timeline","disabled-by-default-devtools.timeline","cc"]});
      const times=page.evaluate(()=>new Promise<number[]>(resolve=>{
        const frames:number[]=[];
        const frame=(now:number)=>{frames.push(now);if(now-frames[0]>=420)resolve(frames);else requestAnimationFrame(frame)};
        requestAnimationFrame(frame);
      }));
      for(let j=0;j<22;j++){await page.mouse.move(x,y-60*Math.sin(j/5));await page.waitForTimeout(13)}
      values.add(await knob.getAttribute("aria-valuenow"));
      const t=await times;
      const trace=JSON.parse((await browser.stopTracing()).toString()).traceEvents;
      await page.mouse.up();
      const elapsed=(t.at(-1)!-t[0])/1000;
      const cost=(name:string)=>trace.filter(e=>e.ph==="X"&&e.name===name).reduce((sum,e)=>sum+(e.dur??0)/1000,0)/elapsed/60;
      runs.push({paint:cost("Paint"),raster:cost("RasterTask"),fps:(t.length-1)/elapsed});
    }
    console.log("Frame sample",name,JSON.stringify(runs),Array.from(values));
    expect(values.size).toBeGreaterThan(1);
}
