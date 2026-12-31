// Native Electron visual evidence through the existing guided-language fixture.
// No synthetic DOM, preview, frame or project-state substitutions.
import assert from "node:assert/strict";
import {writeFile} from "node:fs/promises";
import {join} from "node:path";

export async function visualChecks({page,resize,snapshot,evidence,mode,sameProject,frameTick,clip,pageErrors}){
 const initial=await snapshot(),report={mode,checks:[],viewports:[]};
 const stableContent=(a,b)=>{sameProject(a,b);for(const key of ["film","stage","scenes","shots","episodes"])assert.deepEqual(a[key],b[key]);};
 const record=async(name,fn)=>{try{const details=await fn();report.checks.push({name,ok:true,details});}catch(error){report.checks.push({name,ok:false,error:String(error.message??error)});console.error(name,error.message??error);}};
 const stageNav=()=>page.getByRole("navigation",{name:"制作阶段"});
 const editor=()=>stageNav().getByRole("button",{name:/剪辑/}).click();
 const button=name=>page.getByRole("button",{name,exact:true});
 const playhead=()=>page.getByRole("slider",{name:"主时间线播放头",exact:true});
 const frame=async()=>Number(await page.getByTestId("current-frame").getAttribute("data-frame"));
 const selected=()=>page.locator('[data-testid="timeline-clips"] .clip.selected').getAttribute("aria-label");
 const firstClip=()=>page.getByRole("button",{name:"时间线 对白镜头",exact:true});
 const status=text=>page.getByRole("status").filter({hasText:text}).waitFor({timeout:120000});
 const viewport=async(width,height,content=true)=>{
  await resize(width,height,content);
  let info,stable=0;
  // BrowserWindow geometry and renderer inner size can settle asynchronously.
  // Read both after the one resize; require two matching observations, not an approximation.
  for(let attempt=0;attempt<40;attempt++){
   await page.waitForTimeout(50);
   const native=await resize(width,height,content,false);
   const measured=await page.evaluate(()=>({width:innerWidth,height:innerHeight,dpr:devicePixelRatio,scrollWidth:document.documentElement.scrollWidth}));
   const actual=content?native.content:native.outer;
   const dimensionsMatch=native.min[0]===360&&native.min[1]===540&&actual[0]===width&&actual[1]===height&&Math.abs(measured.width-native.content[0])<=1&&Math.abs(measured.height-native.content[1])<=1;
   stable=dimensionsMatch?stable+1:0;
   info={requested:[width,height],content,native,measured,dimensionsMatch:stable>=2,attempts:attempt+1};
   if(stable>=2)break;
  }
  report.viewports.push(info);return info;
 };
 const hit=async locator=>{
  await locator.scrollIntoViewIfNeeded({timeout:5000});
  const geometry=await locator.evaluate(el=>{
   const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,other=document.elementFromPoint(x,y);
   return {left:r.left,right:r.right,width:r.width,height:r.height,viewport:innerWidth,centerVisible:x>=0&&x<innerWidth&&y>=0&&y<innerHeight,hit:other===el||el.contains(other)};
  });
  assert.ok(geometry.width>0&&geometry.height>0&&geometry.left>=-.5&&geometry.right<=geometry.viewport+.5&&geometry.centerVisible&&geometry.hit,JSON.stringify(geometry));return geometry;
 };
 const horizontal=()=>page.evaluate(()=>{
  const failures=[];
  for(const el of document.querySelectorAll("button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),summary")){
   const r=el.getBoundingClientRect();if(!r.width||!r.height||!el.getClientRects().length||getComputedStyle(el).visibility!=="visible")continue;
   let left=0,right=innerWidth;
   for(let p=el.parentElement;p;p=p.parentElement){
    const style=getComputedStyle(p);if(!/^(hidden|clip|auto|scroll)$/.test(style.overflowX))continue;
    const bounds=p.getBoundingClientRect();left=Math.max(left,bounds.left+p.clientLeft);right=Math.min(right,bounds.left+p.clientLeft+p.clientWidth);
   }
   if(r.left<left-1||r.right>right+1)failures.push({control:(el.getAttribute("aria-label")??el.textContent?.trim()??el.tagName).slice(0,90),left:Math.round(r.left),right:Math.round(r.right),bounds:[Math.round(left),Math.round(right)]});
  }
  return failures;
 });
 const seek=async n=>{const tc=page.getByRole("textbox",{name:"主时间码（非丢帧）"});await tc.fill("00:00:00:"+String(n).padStart(2,"0"));await tc.press("Enter");await actualFrame(n);};
 const actualFrame=n=>page.waitForFunction(({wanted,tick})=>{const el=document.querySelector('[data-testid="current-frame"]'),img=document.querySelector('img[alt="实际解码预览帧"]');return Number(el?.getAttribute("data-frame"))===wanted&&Number(el?.getAttribute("data-source-tick"))===wanted*tick&&img?.getAttribute("data-frame")===String(wanted)&&img.complete&&img.naturalWidth>0;},{wanted:n,tick:frameTick},{timeout:30000});
 const selectFirst=async()=>{await firstClip().click();await actualFrame(0);};
 const saveImage=path=>page.screenshot({path:join(evidence,path),timeout:15000});
 await viewport(1280,800);await editor();await selectFirst();
 await record("playback-resize-continuity",async()=>{
  await seek(12);await button("播放").click();
  const read=()=>page.evaluate(()=>{const v=document.querySelector('video[aria-label="整集真实视频预览"]'),current=document.querySelector('[data-testid="current-frame"]');return {frame:Number(current?.getAttribute("data-frame")),seconds:v?.currentTime,src:v?.getAttribute("src"),paused:v?.paused,ready:v?.readyState,selected:document.querySelector('[data-testid="timeline-clips"] .clip.selected')?.getAttribute("aria-label")};});
  await page.waitForFunction(()=>{const v=document.querySelector('video[aria-label="整集真实视频预览"]');return v&&!v.paused&&v.readyState>=2&&Number(document.querySelector('[data-testid="current-frame"]')?.getAttribute("data-frame"))>12;},undefined,{timeout:60000});
  const before=await read();assert.ok(before.frame<96,"playback passed first shot before resize");
  await viewport(390,844);const after=await read();
  assert.equal(after.src,before.src);assert.ok(after.frame>=before.frame&&after.seconds>=before.seconds,"playback reset on resize");
  assert.ok(!after.paused,"resize paused playback unexpectedly");
  assert.ok(after.frame-before.frame<=Math.ceil((after.seconds-before.seconds)*24)+3,"playhead advanced beyond actual media time");
  assert.equal(after.selected,after.frame<96?"时间线 对白镜头":"时间线 邻镜");
  await button("暂停").click();await page.waitForFunction(()=>document.querySelector('video[aria-label="整集真实视频预览"]')?.paused===true);
  await page.waitForTimeout(100);const paused=await frame();await page.waitForTimeout(200);assert.equal(await frame(),paused);
  assert.deepEqual(await snapshot(),initial);return {before,after,paused};
 });
 if(await button("暂停").count())await button("暂停").click().catch(()=>{});
 for(const [width,height,content] of [[1280,800,true],[390,844,true],[360,540,false]]){
  const info=await viewport(width,height,content);
  await record("stage-navigation-"+width,async()=>{
   const stages=stageNav().getByRole("button");assert.equal(await stages.count(),4);
   const labels=[],violations=[];
   try{
    for(const colorScheme of ["dark","light"]){
     await page.emulateMedia({colorScheme});
     for(let index=0;index<4;index++){
      const control=stages.nth(index);await hit(control);await control.click();assert.equal(await control.getAttribute("aria-current"),"step");
      labels.push({colorScheme,label:(await control.textContent())?.trim()});
      const found=await horizontal();if(found.length)violations.push({colorScheme,stage:index,controls:found});
      await saveImage(`stage-${width}-${colorScheme}-${index+1}.png`);
     }
    }
   }finally{await page.emulateMedia({colorScheme:"no-preference"});}
   report["layout"+width]=violations;
   assert.deepEqual(violations,[],"horizontal control clipping");assert.deepEqual(await snapshot(),initial);
   return {labels,measured:info.measured};
  });
  await record("timeline-inspector-"+width,async()=>{
   await editor();await selectFirst();
   assert.equal(await playhead().count(),1);assert.equal(await page.locator('input[type="range"][aria-label="主时间线播放头"]').count(),1);
   const measurements={play:await hit(button("播放")),slider:await hit(playhead()),next:await hit(button("后一帧"))};
   await seek(12);await playhead().focus();await playhead().press("ArrowRight");await actualFrame(13);
   await button("后一帧").click();await actualFrame(14);assert.equal(await selected(),"时间线 对白镜头");
   const disclosure=page.locator(".inspector details").filter({has:page.getByText("专业切点操作",{exact:true})}),summary=disclosure.locator("summary");
   if(await disclosure.getAttribute("open")!==null)await summary.click();
   await hit(summary);await summary.click();assert.notEqual(await disclosure.getAttribute("open"),null);
   const openViolations=await horizontal();report["inspector"+width]=openViolations;assert.deepEqual(openViolations,[]);
   await summary.click();assert.equal(await disclosure.getAttribute("open"),null);
   assert.deepEqual(await snapshot(),initial);return {measurements,frame:await frame()};
  });
 }
 await record("compact-undo",async()=>{
  await viewport(390,844);await editor();await selectFirst();
  const prior=await snapshot(),end=page.getByRole("spinbutton",{name:"源终点帧",exact:true}),previous=Number(await end.inputValue());
  assert.ok(previous>2);await end.fill(String(previous-1));await hit(button("应用裁切"));await button("应用裁切").click();await status("应用裁切完成");
  const changed=await snapshot();assert.equal(changed.revision,prior.revision+1);assert.equal(clip(changed)[0].sourceOutTick,clip(prior)[0].sourceOutTick-frameTick);
  await hit(button("撤销"));await button("撤销").click();await status("撤销完成");const restored=await snapshot();assert.equal(restored.revision,changed.revision+1);stableContent(restored,prior);
  return {before:previous,trimmed:previous-1,undoRestored:true};
 });
 await viewport(1280,800);await editor();
 await record("reduced-motion",async()=>{
  await page.emulateMedia({reducedMotion:"reduce"});
  const reduced=await button("播放").evaluate(el=>({matches:matchMedia("(prefers-reduced-motion: reduce)").matches,durations:getComputedStyle(el).transitionDuration}));
  await page.emulateMedia({reducedMotion:"no-preference"});
  const normal=await button("播放").evaluate(el=>getComputedStyle(el).transitionDuration);
  assert.equal(reduced.matches,true);assert.ok(reduced.durations.split(",").every(value=>!parseFloat(value)),"transition remains "+JSON.stringify(reduced));assert.ok(normal.split(",").some(value=>parseFloat(value)>0),"ordinary transition lost");return {reduced,normal};
 });
 await record("system-theme",async()=>{
  const themes=[];report.themes=themes;
  // Actual visible editor controls/text, not optional selectors in other or hidden stages.
  const targets=[
   ["project-title",page.locator(".projectbar .project-info strong")],
   ["project-control",page.locator(".projectbar").getByRole("button",{name:"打开工程",exact:true})],
   ["editor-title",page.locator(".editor .stage-head h1")],
   ["editor-muted",page.locator(".editor .stage-head p:not(.eyebrow)")],
   ["primary",page.locator(".editor .stage-head").getByRole("button",{name:"导出 MP4",exact:true})],
   ["clip-title",firstClip().locator("strong")],
   ["clip-meta",firstClip().locator("small")],
   // Trim + Undo deliberately invalidates the old decoded preview; this is its actual empty monitor.
   ["monitor-surround",page.locator(".viewer .monitor-empty small")],
  ];
  try{
   for(const colorScheme of ["light","dark"]){
    await page.emulateMedia({colorScheme});
    await page.waitForTimeout(180); // Measure the settled palette, not the 120 ms ordinary button transition.
    const theme=await page.evaluate(()=>{
     const root=getComputedStyle(document.documentElement),body=getComputedStyle(document.body);
     return {requested:matchMedia("(prefers-color-scheme: light)").matches?"light":"dark",computed:root.colorScheme,background:body.backgroundColor,color:body.color,pairs:[]};
    });
    themes.push(theme);
    for(const [name,locator] of targets){
     assert.equal(await locator.count(),1,`${colorScheme} required contrast target: ${name}`);
     assert.ok(await locator.isVisible(),`${colorScheme} invisible contrast target: ${name}`);
     const geometry=await hit(locator);
     const pair=await locator.evaluate(el=>{
      const rgb=s=>s.match(/\d+(?:\.\d+)?/g)?.map(Number);
      const light=c=>{const channels=c.slice(0,3).map(x=>{const n=x/255;return n<=.04045?n/12.92:((n+.055)/1.055)**2.4;});return .2126*channels[0]+.7152*channels[1]+.0722*channels[2];};
      let bg=el,backgroundColor=getComputedStyle(bg).backgroundColor;
      while((backgroundColor==="rgba(0, 0, 0, 0)"||backgroundColor==="transparent")&&bg.parentElement){bg=bg.parentElement;backgroundColor=getComputedStyle(bg).backgroundColor;}
      const color=getComputedStyle(el).color,a=rgb(color),b=rgb(backgroundColor);
      if(!a||!b||a.length<3||b.length<3||(a.length===4&&a[3]!==1)||(b.length===4&&b[3]!==1))throw Error(`Expected opaque computed colors: ${color} on ${backgroundColor}`);
      const x=light(a),y=light(b);return {color,backgroundColor,ratio:(Math.max(x,y)+.05)/(Math.min(x,y)+.05)};
     });
     theme.pairs.push({name,...pair,geometry});
     assert.ok(pair.ratio>=4.5,`${colorScheme} ${name} contrast ${pair.ratio}`);
    }
    assert.equal(theme.pairs.length,8,`${colorScheme} required contrast pairs`);
    await saveImage("system-"+colorScheme+".png");
   }
   assert.equal(themes[0].requested,"light");assert.equal(themes[1].requested,"dark");assert.equal(themes[0].computed,"light");assert.equal(themes[1].computed,"dark");assert.notEqual(themes[0].background,themes[1].background);
  }finally{await page.emulateMedia({colorScheme:"no-preference"});}
  return themes;
 });
 report.projectRestored=true;try{stableContent(await snapshot(),initial);}catch(error){report.projectRestored=false;report.projectRestoreError=String(error.message??error);}
 report.rendererErrors=pageErrors.slice();report.dimensionsVerified=report.viewports.every(v=>v.dimensionsMatch);
 report.ok=report.checks.every(c=>c.ok)&&report.dimensionsVerified&&report.projectRestored&&!report.rendererErrors.length;
 await writeFile(join(evidence,"visual-result.json"),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
 assert.ok(report.ok,"visual diagnostic failed; inspect visual-result.json");return report;
}
