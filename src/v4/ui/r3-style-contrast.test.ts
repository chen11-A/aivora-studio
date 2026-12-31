import {readFileSync} from "node:fs";
import {describe,it,expect} from "vitest";

// This is a palette calculation, not browser layout or native visual evidence.
const css=readFileSync(new URL("./styles.css",import.meta.url),"utf8");
const declarations=(block:string)=>Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[a-f0-9]{6});/gi)].map(m=>[m[1]!,m[2]!]));
const dark=declarations(/^:root\s*\{([^}]+)\}/.exec(css)![1]!);
const light={...dark,...declarations(/@media \(prefers-color-scheme: light\)\s*\{\s*:root\s*\{([^}]+)\}/.exec(css)![1]!)};
function luminance(color:string){
 const channels=[1,3,5].map(i=>Number.parseInt(color.slice(i,i+2),16)/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4);
 return .2126*channels[0]!+.7152*channels[1]!+.0722*channels[2]!;
}
function contrast(a:string,b:string){
 const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);
}
describe("R3 theme token contrast (static palette, not GUI)",()=>{
 for(const [name,palette] of Object.entries({dark,light})){
  it(name+" preserves readable text and track role labels",()=>{
   for(const bg of ["bg","surface","surface-subtle","surface-raised","surface-hover","clip-picture","clip-audio","clip-overlay","clip-selected"]){
    for(const fg of ["text","muted"])expect(contrast(palette[fg]!,palette[bg]!),fg+" on "+bg).toBeGreaterThanOrEqual(4.5);
   }
   for(const [fg,bg] of [["accent-ink","accent"],["accent-ink","accent-hover"],["accent","accent-soft"],["ok","ok-bg"],["warn","warn-bg"],["danger","danger-bg"],["monitor-ink","monitor-bg"],["monitor-muted","monitor-bg"]]){
    expect(contrast(palette[fg!]!,palette[bg!]!),fg+" on "+bg).toBeGreaterThanOrEqual(4.5);
   }
  });
 }
 it("system light uses a distinct palette while dark monitor ink remains independent",()=>{
  expect(light.bg).not.toBe(dark.bg);expect(light.text).not.toBe(dark.text);
  expect(light["monitor-bg"]).toBe(dark["monitor-bg"]);expect(light["monitor-muted"]).toBe(dark["monitor-muted"]);expect(light["monitor-ink"]).toBe(dark["monitor-ink"]);
 });
});
