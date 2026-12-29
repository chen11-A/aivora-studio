import {expect,it} from "vitest";
import {formatTimecode,parseTimecode} from "./timecode";
it("round trips exact non-drop-frame indices and rejects invalid end",()=>{
 const rate={num:30000,den:1001};
 for(const n of [0,29,30,573,1799])expect(parseTimecode(formatTimecode(n,rate),rate,1800)).toBe(n);
 expect(parseTimecode("00:01:00:00",rate,1800)).toBeNull();
 expect(parseTimecode("00:00:00:30",rate,1800)).toBeNull();
 expect(parseTimecode("00:60:00:00",rate,1800)).toBeNull();
});
