test("forced-colour disabled Reset shows system grey",async({app,mock,browserName})=>{
 test.skip(browserName!=="chromium");
 await app.setViewportSize({width:1440,height:1800});
 await app.emulateMedia({forcedColors:"active"});
 await installInsert(app,(await mock.view()).generation,"bitcrusher");
 await app.getByRole("button",{name:"Mixer",exact:true}).click();
 await app.getByRole("button",{name:"Master",exact:true}).first().press("Enter");
 const inspector=app.getByRole("complementary",{name:"Selected mixer track"});
 await inspector.getByRole("button",{name:"Open Bitcrusher",exact:true}).press("Enter");
 const editor=inspector.getByRole("region",{name:"Bitcrusher",exact:true});
 await expect(editor.getByRole("slider").first()).toBeVisible();
 await app.addStyleTag({content:".mx-workspace-mixer {max-height: none}"});
 const reset=editor.getByRole("button",{name:"Reset",exact:true});
 await expect(reset).toBeDisabled();
 await editor.getByRole("button").first().press("Tab");
 await expect(reset).toBeFocused();
 for(const theme of ["slate-system","riso","taste","luminous"]){
   await app.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
   await app.evaluate(()=>document.fonts.ready);
   await editor.screenshot({path:process.env.PICTURES+"/"+theme+"-forced.png",scale:"css",animations:"disabled"});
   const colors=await reset.evaluate(el=>{
     const span=document.createElement("span");
     span.style.cssText="forced-color-adjust:none;color:GrayText";
     document.body.append(span);
     const expected=getComputedStyle(span).color;
     span.remove();
     return [getComputedStyle(el).color,expected];
   });
   console.log(theme,colors);
   expect.soft(colors[0]).toBe(colors[1]);
 }
});
