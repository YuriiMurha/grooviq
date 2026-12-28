import { presetValues } from "./fixture";
import { writeFileSync } from "node:fs";
const beat = project(["Percussion","Bass"]);
Object.assign(beat.channels[1], { kind:"synth", sample:null, synth:presetValues("808 Glide"), preset:"808 Glide" });
const revision=process.env.REVISION;
const shots=process.env.PICTURES;
const looks=["riso","taste","luminous","industrial","slate-system","console"];
test.use({seed:{project:beat,files:soundsFor(["Percussion"]),audioLog:[]},viewport:{width:1440,height:900},deviceScaleFactor:2,reducedMotion:"reduce"});

async function capture(page:Page, editor:Locator, name:string, engine:string) {
  const boxes:Record<string,number[][]>={};
  await page.mouse.move(1,1);
  await page.evaluate(()=>document.fonts.ready);
  for(const look of looks) {
    await page.evaluate(theme=>{document.documentElement.dataset.theme=theme},look);
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    await editor.screenshot({path:shots+"/"+revision+"-"+engine+"-"+name+"-"+look+".png",scale:"css",animations:"disabled",timeout:6000});
    if (name==="synth" && revision==="after") {
      const header=await editor.evaluate(el=>{
        const title=el.querySelector(".device-title") as HTMLElement;
        const kind=el.querySelector(".device-kind") as HTMLElement;
        const presets=el.querySelector(".synth-presets") as HTMLElement;
        const original=title.textContent;
        const measure=()=>({title:title.getBoundingClientRect().width,gap:kind.getBoundingClientRect().left-title.getBoundingClientRect().right,start:presets.getBoundingClientRect().left-el.getBoundingClientRect().left,overflow:presets.scrollWidth-presets.clientWidth});
        const small=measure();
        title.textContent="A very long synth channel title with ȘșȚț";
        const long=measure();
        title.textContent=original;
        return {small,long};
      });
      console.log("Header",engine,look,JSON.stringify(header));
      expect.soft(header.small.start).toBeCloseTo(header.long.start);
      expect.soft(header.long.title).toBe(120);
      expect.soft(header.long.overflow).toBe(0);
      expect.soft(header.small.gap).toBeCloseTo(header.long.gap);
    }
    if (name==="delay") {
      const measurement=await editor.getByRole("heading",{name:/feedback filters/i}).evaluate(el=>{
        const text=document.createRange();
        text.selectNodeContents(el);
        const box=el.getBoundingClientRect(), ink=text.getBoundingClientRect();
        return {width:box.width,ink:ink.width,room:box.right-ink.right,spacing:getComputedStyle(el).wordSpacing,lines:new Set([...text.getClientRects()].map(rect=>Math.round(rect.top))).size};
      });
      console.log(engine,look,JSON.stringify(measurement));
      if(revision==="after")expect.soft(measurement.lines).toBe(1);
      if(revision==="after")expect.soft(measurement.room).toBeGreaterThanOrEqual(-0.5);
    }
    boxes[look]=await editor.evaluate(el=>{
      const root=el.getBoundingClientRect();
      return [...el.querySelectorAll('button,[role=slider],[role=switch],[role=radio],canvas')].map(e=>{
        const b=e.getBoundingClientRect();return [b.x-root.x,b.y-root.y,b.width,b.height];
      });
    });
  }
  writeFileSync(shots+"/"+revision+"-"+engine+"-"+name+".json",JSON.stringify(boxes));
  if(engine==="chromium" && name!=="sampler"){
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
    console.log("Frame sample",revision,name,JSON.stringify(runs));
  }
}
for(const [kind,name] of [["synth","Bass synth"],["sampler","Percussion sampler"]]){
  test("silent "+kind+" comparison",async({app,browserName})=>{
    await app.getByRole("button",{name:"Edit the "+name,exact:true}).click();
    const editor=app.getByRole("dialog",{name,exact:true});
    await expect(editor).toBeVisible();
    if(kind==="sampler") await expect(editor.getByRole("img",{name:"Percussion waveform"})).toBeVisible();
    else await expect(editor.getByLabel("Synth output waveform")).toBeVisible();
    await capture(app,editor,kind,browserName);
    await app.setViewportSize({width:900,height:560});
    await app.evaluate(()=>{document.documentElement.dataset.theme="riso"});
    await app.screenshot({path:shots+"/"+revision+"-"+browserName+"-"+kind+"-compact.png",scale:"css",animations:"disabled"});
  });
}
test("silent delay comparison",async({app,mock,browserName})=>{
  await app.setViewportSize({width:1440,height:2400});
  await installMixerFixture(app,(await mock.view()).generation);
  await app.getByRole("button",{name:"Mixer",exact:true}).click();
  const inspector=app.getByRole("complementary",{name:"Selected mixer track"});
  await inspector.getByRole("button",{name:"Open Character Delay",exact:true}).first().press("Enter");
  const editor=inspector.getByRole("region",{name:"Character Delay",exact:true});
  await expect(editor.getByRole("slider",{name:"Mix",exact:true})).toBeVisible();
  await app.addStyleTag({content:".mx-workspace-mixer {max-height: none}"});
  await capture(app,editor,"delay",browserName);
});
