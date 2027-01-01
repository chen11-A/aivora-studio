/** Trial only. Estimate low-frequency positive luma excess over the moving
 * source. The delta itself gates the correction to protect ink, chroma and
 * unpainted pixels, even outside the lifetime of the static overlay. */
export function pageShadowGraph(filters:string[],label:string):string{
  filters.push(
    `[${label}]format=yuv420p,split=3[shade_plate][shade_keep][shade_to_dim]`,
    "[shade_plate][shade_reference]blend=c0_mode=subtract,split[shade_feat][shade_gate]",
    "[shade_feat]lut=y='min(val,42)',gblur=sigma=4:planes=1,lut=y='clip((val-3)*1.35,0,46)'[shade_soft]",
    "[shade_gate]lut=y='clip((val-1)*26,0,255)'[shade_mask]",
    "[shade_to_dim][shade_soft]blend=c0_mode=subtract[shade_try]",
    "[shade_keep][shade_try][shade_mask]maskedmerge=planes=1[shade_done]"
  );
  return "shade_done";
}
