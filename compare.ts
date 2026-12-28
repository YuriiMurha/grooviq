import { presetValues } from "./fixture";
import { writeFileSync } from "node:fs";
const beat = project(["Percussion","Bass"]);
Object.assign(beat.channels[1], { kind:"synth", sample:null, synth:presetValues("808 Glide"), preset:"808 Glide" });
const revision=process.env.REVISION;
const shots=process.env.PICTURES;
const looks=["riso","taste","luminous","industrial","slate-system","console"];
test.use({seed:{project:beat,files:soundsFor(["Percussion"]),audioLog:[]},viewport:{width:1440,height:900},reducedMotion:"reduce"});

async function capture(page:Page, editor:Locator, name:string, engine:string) {
  const boxes:Record<string,number[][]>={};
  await page.mouse.move(1,1);
  await page.evaluate(()=>document.fonts.ready);
  for(const look of looks) {
    await page.evaluate(theme=>{document.documentElement.dataset.theme=theme},look);
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    await editor.screenshot({path:shots+"/"+revision+"-"+engine+"-"+name+"-"+look+".png",scale:"css",animations:"disabled",timeout:6000});
    if (name==="delay") {
      const measurement=await editor.getByRole("heading",{name:/feedback filters/i}).evaluate(el=>{
        const text=document.createRange();
        text.selectNodeContents(el);
        const box=el.getBoundingClientRect(), ink=text.getBoundingClientRect();
        return {width:box.width,ink:ink.width,room:box.right-ink.right,spacing:getComputedStyle(el).wordSpacing,lines:text.getClientRects().length};
      });
      console.log(engine,look,JSON.stringify(measurement));
      expect.soft(measurement.lines).toBe(1);
      expect.soft(measurement.room).toBeGreaterThanOrEqual(-0.5);
    }
    boxes[look]=await editor.evaluate(el=>{
      const root=el.getBoundingClientRect();
      return [...el.querySelectorAll('button,[role=slider],[role=switch],[role=radio],canvas')].map(e=>{
        const b=e.getBoundingClientRect();return [b.x-root.x,b.y-root.y,b.width,b.height];
      });
    });
  }
  writeFileSync(shots+"/"+revision+"-"+engine+"-"+name+".json",JSON.stringify(boxes));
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
