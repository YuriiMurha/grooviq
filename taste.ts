import { expect, project, soundsFor, test } from "./fixture";
test.use({seed:{project:project(["Percussion"]),files:soundsFor(["Percussion"]),audioLog:[]},viewport:{width:1440,height:900},reducedMotion:"reduce"});
test("sampler layout on Taste", async ({app,browserName})=>{
  await app.evaluate(()=>{document.documentElement.dataset.theme="taste"});
  await app.getByRole("button",{name:"Edit the Percussion sampler"}).click();
  const editor=app.getByRole("dialog",{name:"Percussion sampler"});
  await expect(editor.getByRole("img",{name:"Percussion waveform"})).toBeVisible();
  await app.mouse.move(1,1);
  await app.evaluate(()=>document.fonts.ready);
  await editor.screenshot({path:process.env.PICTURES+"/"+browserName+"-taste.png",scale:"css",animations:"disabled"});
});
