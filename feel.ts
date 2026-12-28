test("the Feel panel keeps its plain controls",async({app,browserName})=>{
  await openRoll(app);
  await app.getByText("Feel",{exact:true}).click();
  const panel=app.getByRole("group",{name:"Transform amounts"});
  await expect(panel).toBeVisible();
  await panel.screenshot({path:process.env.PICTURES+"/"+browserName+"-feel.png",scale:"css",animations:"disabled"});
  const knob=panel.getByRole("slider",{name:"Humanize timing"});
  await expect(knob.locator(".dk-body")).toBeVisible();
  const pointer=knob.locator(".dk-ptr");
  await expect(pointer).not.toHaveCSS("display","none");
  await expect(pointer).not.toHaveCSS("stroke","none");
  expect(await pointer.evaluate((el:SVGLineElement)=>el.getTotalLength())).toBeGreaterThan(0);
});
