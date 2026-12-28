test("keyboard focus survives disabled Reset and forced colours", async ({app,mock,browserName})=>{
  await app.setViewportSize({width:1440,height:1800});
  await installInsert(app,(await mock.view()).generation,"bitcrusher");
  await app.getByRole("button",{name:"Mixer",exact:true}).click();
  await app.getByRole("button",{name:"Master",exact:true}).first().press("Enter");
  const inspector=app.getByRole("complementary",{name:"Selected mixer track"});
  await inspector.getByRole("button",{name:"Open Bitcrusher",exact:true}).press("Enter");
  const editor=inspector.getByRole("region",{name:"Bitcrusher",exact:true});
  await expect(editor.getByRole("slider").first()).toBeVisible();
  await app.addStyleTag({content:".mx-workspace-mixer {max-height: none}"});
  await app.mouse.move(1,1);
  const reset=editor.getByRole("button",{name:"Reset",exact:true});
  await expect(reset).toBeDisabled();
  await editor.getByRole("button").first().press("Tab");
  await expect(reset).toBeFocused();
  await app.evaluate(()=>document.fonts.ready);
  for(const forced of browserName==="chromium"?[false,true]:[false]){
    if(forced) await app.emulateMedia({forcedColors:"active"});
    await editor.screenshot({path:process.env.PICTURES+"/"+browserName+(forced?"-forced":"-focus-reset")+".png",scale:"css",animations:"disabled"});
    expect(await reset.evaluate(el=>el.matches(":focus-visible"))).toBe(true);
    await expect(reset).toHaveCSS("outline-width","2px");
    if(forced){
      expect(await app.evaluate(()=>matchMedia("(forced-colors: active)").matches)).toBe(true);
      await expect(editor.locator(".dk-ptr").first()).toBeVisible();
    }
  }
});
test("marker focus stays within the sample",async({app,browserName})=>{
  await app.getByRole("button",{name:"Edit the Percussion sampler"}).press("Enter");
  const editor=app.getByRole("dialog",{name:"Percussion sampler"});
  await expect(editor.getByRole("img",{name:"Percussion waveform"})).toBeVisible();
  const marker=editor.locator(".wmark").first();
  await marker.focus();
  await expect(marker).toHaveCSS("outline-offset","-2px");
  await app.evaluate(()=>document.fonts.ready);
  await editor.screenshot({path:process.env.PICTURES+"/"+browserName+"-marker.png",scale:"css",animations:"disabled"});
});
for(const [kind,name] of [["synth","Bass synth"],["sampler","Percussion sampler"]]){
  test("shared geometry on Taste "+kind,async({app,browserName})=>{
    await app.evaluate(()=>document.documentElement.dataset.theme="taste");
    await app.getByRole("button",{name:"Edit the "+name,exact:true}).click();
    const editor=app.getByRole("dialog",{name,exact:true});
    await expect(editor.getByRole("img").first()).toBeVisible();
    await app.mouse.move(1,1);
    await app.evaluate(()=>document.fonts.ready);
    await editor.screenshot({path:process.env.PICTURES+"/"+browserName+"-taste-"+kind+".png",scale:"css",animations:"disabled"});
  });
}
for(const device of Object.keys(editors) as (keyof typeof editors)[]){
  test("inspect "+device,async({app,mock,browserName})=>{
    await app.setViewportSize({width:1440,height:2400});
    await installInsert(app,(await mock.view()).generation,device);
    await app.getByRole("button",{name:"Mixer",exact:true}).click();
    await app.getByRole("button",{name:"Master",exact:true}).first().press("Enter");
    const inspector=app.getByRole("complementary",{name:"Selected mixer track"});
    await inspector.getByRole("button",{name:"Open "+editors[device],exact:true}).press("Enter");
    const editor=inspector.getByRole("region",{name:device==="drum_shaper"?"Drum Shaper controls":editors[device],exact:true});
    await expect(editor.getByRole("slider").first()).toBeVisible();
    await app.addStyleTag({content:".mx-workspace-mixer {max-height: none}"});
    await app.mouse.move(1,1);
    await app.evaluate(()=>document.fonts.ready);
    await editor.screenshot({path:process.env.PICTURES+"/"+browserName+"-"+device+".png",scale:"css",animations:"disabled"});
  });
}
