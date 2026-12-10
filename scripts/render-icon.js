'use strict';
// Preserve SVG transparency: render into an alpha canvas, not an opaque window screenshot.
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {app,BrowserWindow}=require('electron');
app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
  const svg=await fs.readFile(path.join(__dirname,'../assets/quickcue-graphite.svg'),'utf8');
  const source='data:image/svg+xml;base64,'+Buffer.from(svg).toString('base64');
  const window=new BrowserWindow({
    width:1024,height:1024,show:false,
    webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}
  });
  try {
    await window.loadURL('about:blank');
    const rendered=await window.webContents.executeJavaScript(`(async()=>{
      const image=new Image();
      image.src=${JSON.stringify(source)};
      await image.decode();
      const canvas=document.createElement('canvas');
      canvas.width=canvas.height=1024;
      const ctx=canvas.getContext('2d',{alpha:true});
      ctx.drawImage(image,0,0,1024,1024);
      const rgba=(x,y)=>Array.from(ctx.getImageData(x,y,1,1).data);
      return {url:canvas.toDataURL('image/png'),corners:[
        rgba(0,0),rgba(1023,0),rgba(0,1023),rgba(1023,1023)
      ],center:rgba(512,512)};
    })()`);
    assert.ok(rendered.corners.every(pixel=>pixel[3]===0),'Icon corners must be transparent');
    assert.ok(rendered.center[3]===255&&rendered.center.slice(0,3).every(v=>v<100),'Graphite mark must be visible');
    const png=Buffer.from(rendered.url.split(',')[1],'base64');
    assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16),1024);
    assert.equal(png.readUInt32BE(20),1024);
    assert.equal(png[25],6,'PNG must contain RGBA data');
    if(png.length<10000)throw new Error('QuickCue icon is unexpectedly small.');
    const output=path.join(__dirname,'../assets/quickcue-graphite.png');
    await fs.writeFile(output,png);
    console.log('QuickCue transparent graphite icon: '+png.length+' bytes');
  } finally {
    if(!window.isDestroyed())window.destroy();
  }
  app.quit();
}).catch(error=>{console.error(error);app.exit(1);});
