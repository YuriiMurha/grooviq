test.describe("preset keyboard focus", () => {
  test.use({ seed: { project: withSynth(), files: soundsFor(KIT) } });
  test("both outside edges paint the keyboard focus ring", async ({app, browserName}) => {
    await opener(app).press("Enter");
    await expect(editor(app)).toBeVisible();
    await app.evaluate(()=>document.fonts.ready);
    const buttons = editor(app).getByRole("navigation", {name:"Presets"}).getByRole("button");
    for (const [width, height] of [[1280,800],[900,560]]) {
      await app.setViewportSize({width,height});
      await app.evaluate(()=>document.fonts.ready);
      for (const end of [false,true]) {
        await buttons.nth(end ? 6 : 1).focus();
        await app.keyboard.press(end ? "Tab" : "Shift+Tab");
        const button = end ? buttons.last() : buttons.first();
        await expect(button).toBeFocused();
        await expect.poll(()=>button.evaluate(el=>el.matches(":focus-visible"))).toBe(true);
        await app.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
        const box = (await button.boundingBox())!;
        const path = process.env.PICTURES+"/"+browserName+"-"+width+"-"+(end?"last":"first")+".png";
        const png = await app.screenshot({path, scale:"css",animations:"disabled"});
        const pixels = await app.evaluate(async ({data,x,y}) => {
          const img=new Image();
          img.src="data:image/png;base64,"+data;
          await img.decode();
          const canvas=document.createElement("canvas");
          canvas.width=img.width;canvas.height=img.height;
          const ctx=canvas.getContext("2d")!;
          ctx.drawImage(img,0,0);
          return [...ctx.getImageData(x,y,1,1).data];
        },{data:png.toString("base64"),x:Math.floor(end?box.x+box.width+3:box.x-3),y:Math.floor(box.y+box.height/2)});
        console.log(browserName,width,end?"last":"first",pixels);
        expect.soft(Math.min(...pixels.slice(0,3))).toBeGreaterThan(180);
      }
    }
  });
});
