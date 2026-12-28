test("Drum Shaper identity stays readable on the silent demo",async({app,mock,browserName})=>{
  await app.setViewportSize({width:1440,height:1800});
  await app.emulateMedia({reducedMotion:"reduce"});
  await installMixerFixture(app,(await mock.view()).generation);
  await app.getByRole("button",{name:"Mixer",exact:true}).click();
  const inspector=app.getByRole("complementary",{name:"Selected mixer track"});
  await inspector.getByRole("button",{name:"Open Drum Shaper",exact:true}).first().press("Enter");
  const editor=inspector.getByRole("region",{name:"Drum Shaper controls"});
  await editor.getByRole("button",{name:"Run silent demo"}).press("Enter");
  await app.addStyleTag({content:".mx-workspace-mixer {max-height: none}"});
  await app.mouse.move(1,1);
  await app.evaluate(()=>document.fonts.ready);
  await expect(editor.getByRole("slider",{name:"Attack"})).toBeVisible();
  await editor.screenshot({path:process.env.PICTURES+"/"+browserName+"-drum.png",scale:"css",animations:"disabled"});
  await editor.getByRole("button",{name:/^Preset:/}).press("Enter");
  await expect(app.getByRole("listbox")).toBeVisible();
  await editor.screenshot({path:process.env.PICTURES+"/"+browserName+"-menu.png",scale:"css",animations:"disabled"});
});
