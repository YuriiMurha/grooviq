import { expect, presetValues, project, soundsFor, test } from "./fixture";

const beat = project(["Percussion","Bass"]);
Object.assign(beat.channels[1], { kind:"synth", sample:null, synth:presetValues("808 Glide"), preset:"808 Glide" });
const shots=process.env.PICTURES;
test.use({seed:{project:beat,files:soundsFor(["Percussion"]),audioLog:[]},viewport:{width:1440,height:900},reducedMotion:"reduce"});
for(const theme of ["console","industrial","riso","slate-system","taste","luminous"]) for(const [kind,name] of [["synth","Bass synth"],["sampler","Percussion sampler"]]){
  test("silent "+theme+" "+kind,async({app,browserName})=>{
    await app.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
    await app.getByRole("button",{name:"Edit the "+name,exact:true}).click();
    const editor=app.getByRole("dialog",{name,exact:true});
    await expect(editor).toBeVisible();
    if(kind==="sampler") await expect(editor.getByRole("img",{name:"Percussion waveform"})).toBeVisible();
    else await expect(editor.getByLabel("Synth output waveform")).toBeVisible();
    await app.mouse.move(1,1);

    const base=shots+"/"+browserName+"-"+theme+"-"+kind;
    const before=process.env.BEFORE==="1";
    const info=await editor.evaluate(async panel=>{
        const style=getComputedStyle(panel.querySelector(".device-title")!);
        await document.fonts.load(style.fontWeight+" "+style.fontSize+" "+style.fontFamily,"Bass");
        await new Promise(requestAnimationFrame);
        await document.fonts.ready;
        await new Promise(requestAnimationFrame);
        const overflow=[...panel.querySelectorAll(".dfield,.dk-label,.dk-value,.dcard-head,.dcard-title,.dtoggle,.dseg button,.preset,.dknob")].filter(n=>n.scrollWidth>n.clientWidth&&n.clientWidth).map(n=>[n.textContent,n.scrollWidth-n.clientWidth]);
        return {font:style.fontFamily,overflow};
    });
      console.log(browserName,theme,kind,before,JSON.stringify(info));
      await editor.screenshot({path:base+(before?"-before":"")+".png",scale:"css",animations:"disabled"});
    if(before)return;
    await app.setViewportSize({width:900,height:560});
    await expect(editor).toBeInViewport({ratio:1});
    await app.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    await app.screenshot({path:base+"-compact.png",scale:"css",animations:"disabled"});
    if (["console","industrial"].includes(theme)) expect(info.overflow).toEqual([]);
  });
}
