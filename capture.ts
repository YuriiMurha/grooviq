import { expect, presetValues, project, soundsFor, test } from "./fixture";
import { installMixerFixture } from "./characterDelayFixture";
const beat = project(["Percussion","Bass"]);
Object.assign(beat.channels[1], { kind:"synth", sample:null, synth:presetValues("808 Glide"), preset:"808 Glide" });
const shots=process.env.PICTURES;
test.use({seed:{project:beat,files:soundsFor(["Percussion"]),audioLog:[]},viewport:{width:1440,height:900},deviceScaleFactor:2,reducedMotion:"no-preference"});
test.beforeEach(async({app})=>{
  await app.evaluate(()=>{localStorage.setItem("grooviq.theme","THEME");document.documentElement.dataset.theme="THEME"});
});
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
    if(kind==="sampler"){
      const graph=editor.getByRole("img",{name:"Filter response"});
      const handle=graph.locator(".dw-node");
      const cutoff=editor.locator('[data-param="cutoff"]');
      for(const key of ["Home","End"]){
        await cutoff.press(key);
        const box=await graph.boundingBox();
        const point=await handle.boundingBox();
        expect(point!.x-box!.x).toBeGreaterThan(1);
        expect(box!.x+box!.width-point!.x-point!.width).toBeGreaterThan(1);
        await app.mouse.move(point!.x+5,point!.y+5);
        await app.mouse.down();
        await app.mouse.move(point!.x+(key==="Home"?30:-30),point!.y+5,{steps:4});
        await app.mouse.up();
        const v=Number(await cutoff.getAttribute("aria-valuenow"));
        expect(v).toBeGreaterThan(20);
        expect(v).toBeLessThan(20000);
      }
      await cutoff.press("End");
      await app.mouse.move(1,1);
    }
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
  await app.addStyleTag({content:".mx-workspace-mixer {max-height: none}"});
  await app.mouse.move(1,1);
  await app.evaluate(()=>document.fonts.ready);
  await editor.screenshot({path:shots+"/"+browserName+"-delay.png",scale:"css",animations:"disabled"});
  await measure(app,editor,"delay",browserName);
  const box=await app.locator(".mx").boundingBox();
  await app.screenshot({path:shots+"/"+browserName+"-mixer.png",scale:"css",clip:{...box!,height:540}});
  if(browserName==="chromium"){
    await app.setViewportSize({width:1440,height:900});
    await app.evaluate(()=>{document.querySelector<HTMLElement>(".mx-workspace-mixer")!.style.maxHeight="324px"});
    const mix=editor.getByRole("slider",{name:"Mix",exact:true});
    await mix.evaluate(el=>el.scrollIntoView({block:"center"}));
    await expect(mix).toBeInViewport({ratio:1});
    await costOfDrag(app,editor,"delay");
  }
});
test("keyboard and pointer states", async ({app,browserName})=>{
  let groupForShot;
  const root=shots+"/"+browserName+"-";
  const shot=async(name:string,locator:any)=>{
    await app.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    await app.waitForTimeout(100);
    const box=await locator.boundingBox();
    await app.screenshot({path:root+name+".png",scale:"css",clip:{x:box.x-7,y:box.y-7,width:Math.min(box.width+14,locator===groupForShot?292:1100),height:box.height+14}});
  };
  await app.getByRole("button",{name:"Edit the Bass synth"}).press("Enter");
  const editor=app.getByRole("dialog",{name:"Bass synth"});
  const presets=editor.getByRole("navigation",{name:"Presets"});
  const buttons=presets.getByRole("button");
  await app.evaluate(()=>document.fonts.ready);
  await app.mouse.move(1,1);
  await app.keyboard.press("Shift+Tab");
  await expect(buttons.first()).toBeFocused();
  await shot("focus-other",presets);
  await app.keyboard.press("Tab");
  await expect(buttons.nth(1)).toBeFocused();
  await expect.poll(()=>buttons.nth(1).evaluate(b=>b.matches(":focus-visible"))).toBe(true);
  await shot("focus-selected",presets);
  await buttons.nth(2).hover();
  await shot("hover",presets);
  await app.mouse.down();
  await shot("press",presets);
  await app.mouse.move(5,5);
  await app.mouse.up();
  const cutoff=editor.getByRole("slider",{name:"Filter cutoff",exact:true});
  const filter=editor.getByRole("region",{name:"Filter",exact:true});
  await shot("rest",filter);
  await cutoff.hover();
  await shot("knob-hover",filter);
  await app.mouse.down();
  const center=await cutoff.boundingBox();
  await app.mouse.move(center!.x+15,center!.y-28,{steps:4});
  const motion=await cutoff.evaluate(k=>[getComputedStyle(k).transitionDuration,getComputedStyle(k.querySelector(".dk-cap")!).transitionDuration]);
  console.log("During drag",browserName,motion);
  await shot("drag",filter);
  await app.mouse.up();
  await cutoff.press("ArrowUp");
  await shot("knob-focus",filter);
  if(browserName==="chromium") await costOfDrag(app,editor,"synth");
  await app.goto("/gallery/index.html");
  await app.getByRole("combobox",{name:"Theme",exact:true}).selectOption("THEME");
  await app.evaluate(()=>document.fonts.ready);
  const level=app.getByRole("slider",{name:"Gallery level",exact:true});
  const group=app.getByRole("radiogroup",{name:"Gallery waveform"});
  await level.press("Home");
  await app.mouse.move(1,1);
  await level.evaluate(el=>(el as HTMLElement).blur());
  groupForShot=app.locator('[data-case="device-numeric"] .gallery-strip');
  await shot("quiet",groupForShot);
  await shot("enabled",group);
  await app.getByRole("checkbox").check();
  await shot("disabled",groupForShot);
  await shot("disabled-group",group);
});
async function measure(page:any, editor:any,name:string,engine:string) {
  const key=shots+"/"+engine+"-"+name;
  await page.evaluate(()=>document.fonts.ready);
  const elements=await editor.evaluate((root:HTMLElement)=>{
    const origin=root.getBoundingClientRect();
    const results=[];
    for(const el of root.querySelectorAll("*")){
      const style=getComputedStyle(el);
      if(!el.getClientRects().length || style.visibility!=="visible" || el.closest("details:not([open])")&&!el.closest("summary"))continue;
      for(const node of el.childNodes){
        if(node.nodeType!==3||!node.textContent?.trim())continue;
        const range=document.createRange();range.selectNode(node);
        const box=range.getBoundingClientRect();
        const color=el instanceof SVGElement ? style.fill : style.color;
        if(!color.startsWith("rgb"))continue;
        results.push([box.x-origin.x,box.y-origin.y,box.width,box.height,color,node.textContent.trim(),el.getAttribute("class")]);
      }
    }
    return results;
  });
  const fs=await import("node:fs");
  fs.writeFileSync(key+".json",JSON.stringify(elements));
  const style=await page.addStyleTag({content:".device-frame *, .insert-editor * { -webkit-text-fill-color:transparent!important; } .device-frame svg text { fill:transparent!important; }"});
  await editor.screenshot({path:key+"-bare.png",scale:"css",animations:"disabled"});
  await style.evaluate((el:HTMLElement)=>el.remove());
}
async function costOfDrag(page:any,editor:any,name:string){
    const browser=page.context().browser()!;
    const knob=editor.getByRole("slider",{name:name==="delay"?"Mix":"Filter cutoff",exact:true});
    const k=(await knob.boundingBox())!;
    const x=k.x+k.width/2,y=k.y+14;
    const runs=[];
    for(let i=0;i<3;i++){
      await page.mouse.move(x,y);
      await page.mouse.down();
      await browser.startTracing(page,{screenshots:false,categories:["devtools.timeline","disabled-by-default-devtools.timeline","cc"]});
      const times=page.evaluate(()=>new Promise<number[]>(resolve=>{
        const frames:number[]=[];
        const frame=(now:number)=>{frames.push(now);if(now-frames[0]>=420)resolve(frames);else requestAnimationFrame(frame)};
        requestAnimationFrame(frame);
      }));
      for(let j=0;j<22;j++){await page.mouse.move(x,y-60*Math.sin(j/5));await page.waitForTimeout(13)}
      const t=await times;
      const trace=JSON.parse((await browser.stopTracing()).toString()).traceEvents;
      await page.mouse.up();
      const elapsed=(t.at(-1)!-t[0])/1000;
      const cost=(name:string)=>trace.filter(e=>e.ph==="X"&&e.name===name).reduce((sum,e)=>sum+(e.dur??0)/1000,0)/elapsed/60;
      runs.push({paint:cost("Paint"),raster:cost("RasterTask"),fps:(t.length-1)/elapsed});
    }
    console.log("Frame sample",name,JSON.stringify(runs));
}
