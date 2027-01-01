type RefineOptions = {
  pull: boolean;
  reveal: boolean;
  /** Zero-based cut points on the trial's 30 fps master. */
  pullFirst: number;
  revealFirst: number;
};

/** Picture-only comparison for the approved 640 × 360 F edit.
 * The caller verifies the source versions, geometry and cuts before rendering.
 * No audio filter, reference to a neighbour's handle, or new source pixels.
 */
export function refineFilter({ pull, reveal, pullFirst, revealFirst }: RefineOptions): string {
  if (typeof pull !== "boolean" || typeof reveal !== "boolean" ||
      !Number.isSafeInteger(pullFirst) || pullFirst < 0 ||
      !Number.isSafeInteger(revealFirst) || revealFirst - pullFirst !== 150 + 180 ||
      !Number.isSafeInteger((revealFirst + 150) * 8000)) {
    throw Error("需核实第 18、20 镜剪点及其间隔的 330 帧");
  }
  if (!pull && !reveal) return "[refine_in]null[refine_out]";

  const parts: string[] = [];
  let cursor = 0;
  function part(end?: number, effect = "", lookahead = 0) {
    const stop = end === undefined ? "" : `:end_frame=${end + lookahead}`;
    parts.push(`trim=start_frame=${cursor}${stop},setpts=PTS-STARTPTS${effect}`);
    if (end !== undefined) cursor = end;
  }

  if (pull) {
    // Keep contact (11), paper sound (96), pull (99) and hold (120) intact.
    // Delay the grip progressively by at most nine frames and catch up before
    // the sound. The same photograph supplies hand, shadow and paper together.
    // The non-zero clock slope prevents an artificial freeze. One extra real
    // sample bounds the last fps decision; it belongs to the untouched tail.
    part(pullFirst + 24);
    part(pullFirst + 96,
      ",settb=1/240000,setpts='8000*N+round(36000*(1-cos(2*PI*N/72)))'" +
      ",fps=30:round=near:start_time=0,trim=end_frame=72", 1);
  }
  if (reveal) {
    // Stay to the left of the counter while Lin looks down. Uncover Chen in
    // one uninterrupted move through the blink, back to 1:1 before take 3.
    // Oversample the short move only, to reduce chroma-grid crop judder.
    part(revealFirst);
    part(revealFirst + 55,
      ",scale=2560:1440:flags=bicubic," +
      "zoompan=z='1+0.25*(1+cos(PI*clip((in-21)/34,0,1)))':x=0:y='(ih-ih/zoom)*0.10'" +
      ":d=1:s=640x360:fps=30,setsar=1,format=yuv420p");
  }
  part();

  const inputs = parts.map((_, i) => `[refine_src${i}]`);
  const outputs = parts.map((_, i) => `[refine_part${i}]`);
  return [
    `[refine_in]split=${parts.length}${inputs.join("")}`,
    ...parts.map((filter, i) => inputs[i] + filter + outputs[i]),
    `${outputs.join("")}concat=n=${parts.length}:v=1:a=0,settb=1/240000,setpts=N*8000[refine_out]`,
  ].join(";");
}
