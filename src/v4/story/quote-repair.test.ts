import {it,expect} from "vitest";
import {locateCitation} from "./quote-repair";
it("restores only original typographic variants at unique offsets",()=>{
  expect(locateCitation("On went her old hat.","on went her old hat")).toEqual({offset:0,exact:"On went her old hat"});
  expect(locateCitation("X said:\r\n“Thank you!”","said: 'Thank you!'")).toEqual({offset:2,exact:"said:\r\n“Thank you!”"});
  for(const [src,cite] of [["On then On","on"],["First she sold it","First she bought it"],["Well.","well!"],["Robert","rob"]] as const)
    expect(()=>locateCitation(src,cite)).toThrow();
});