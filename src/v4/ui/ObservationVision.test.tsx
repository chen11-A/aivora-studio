// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { DesktopRequest, DesktopResponse, VisionReview } from "../app/contracts";
import type { ObservationManifest } from "../observations/contracts";
import { ObservationVision } from "./ObservationVision";

it("Desktop vision approval shows the preview and needs a fresh amount and consent after any edit", async () => {
  const rootElement = document.createElement("div");
  document.body.append(rootElement);
  const root = createRoot(rootElement);
  const selected = ["frame-01", "frame-03"];
  const review: VisionReview = {
    projectId:"p", revision:2, observationId:"abc", layout:"frames", digest:"one-use",
    evidenceDigest:"manifest", requestId:"request", bodySha256:"body", expiresAt:Date.now()+100_000,
    account:"离线账户", accountId:"account-id", remoteProjectId:"project-fixture", billingScope:"billing",
    model:"gpt-fixture", modelVersion:"version", checkedAt:Date.now(), prompt:"核对全文", maxOutputTokens:1024,
    paid:true, ceilingMicrosUsd:31000, priceSource:"mock",
    frames:selected.map((id,i) => ({id,role:"alternate",takeId:"take-"+i,shotId:"shot",frameIndex:i*2,sourceTick:i*20000})),
    images:selected.map(id => ({id,sha256:"hash-"+id,byteLength:22,mimeType:"image/png"})),
  };
  const request = vi.fn(async (message:DesktopRequest):Promise<DesktopResponse> => {
    if (message.kind !== "cloudVision") throw Error("unexpected");
    return message.phase === "prepare" ? {kind:"visionReview",review} : {kind:"cancelled"};
  });
  window.aivoraV4 = {request};
  vi.stubGlobal("React",React);
  Object.assign(globalThis,{ IS_REACT_ACT_ENVIRONMENT:true });
  const result = {kind:"observation" as const,projectId:"p",revision:2,observationId:"abc",
    manifest:{frames:[{id:"frame-01"},{id:"frame-02"},{id:"frame-03"}]} as ObservationManifest,
    directory:"local",url:"local"};
  const button = (name:string) => rootElement.querySelector<HTMLButtonElement>('[data-testid="vision-'+name+'"]')!;
  const amount = async (text:string) => {
    await React.act(async () => {
      const field = rootElement.querySelector<HTMLInputElement>('[data-testid="vision-limit"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(field,text);
      field.dispatchEvent(new Event("input",{bubbles:true}));
    });
  };
  try {
    await React.act(async () => root.render(React.createElement(ObservationVision, {
      result, selected:selected.slice().reverse(), busy:false,lock:()=>undefined,
    })));
    await React.act(async () => button("prepare").click());
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![0]).toMatchObject({phase:"prepare",frameIds:selected});
    expect(rootElement.textContent).toContain("离线账户");
    expect(rootElement.textContent).toContain("hash-frame-03");
    expect(rootElement.querySelector<HTMLTextAreaElement>("textarea[readonly]")!.value).toBe(review.prompt);
    expect(button("confirm").disabled).toBe(true);
    await amount("0.030999");
    expect(button("consent").disabled).toBe(true);
    await amount("0.031");
    await React.act(async () => button("consent").click());
    expect(button("confirm").disabled).toBe(false);
    await amount("0.032");
    expect(button("confirm").disabled).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    await React.act(async () => button("consent").click());
    await React.act(async () => button("confirm").click());
    const submitted = request.mock.calls.map(([v])=>v).filter(v=>v.kind==="cloudVision" && v.phase==="confirm");
    expect(submitted).toEqual([{kind:"cloudVision",projectId:"p",revision:2,observationId:"abc",frameIds:selected,
      phase:"confirm",digest:"one-use",paidLimitMicrosUsd:32000,question:"",consent:true}]);

    const seam: VisionReview = {
      ...review, digest:"seam", requestId:"new-seam",
      heldReview:{requestId:"old-single",responseId:"req_tracking",boundMicrosUsd:23000,totalMicrosUsd:54000},
      frames:review.frames.map((f,i)=>({...f,shotId:"shot-"+i,role:i?"next":"previous"})),
    };
    request.mockResolvedValueOnce({kind:"visionReview",review:seam});
    await React.act(async () => button("prepare").click());
    for (const item of ["old-single","req_tracking","$0.023000","$0.031000","$0.054000"])
      expect(rootElement.textContent).toContain(item);
    const checked = (id:string) => (rootElement.querySelector<HTMLInputElement>('[data-testid="vision-'+id+'"]')!).checked;
    expect(checked("held-consent")).toBe(false);
    expect(checked("consent")).toBe(false);
    await amount("0.053999");
    expect(button("held-consent").disabled).toBe(true);
    await amount("0.054");
    expect(button("consent").disabled).toBe(true);
    await React.act(async () => button("held-consent").click());
    expect(button("confirm").disabled).toBe(true);
    await React.act(async () => button("consent").click());
    expect(button("confirm").disabled).toBe(false);
    await amount("0.055");
    expect(checked("held-consent")).toBe(false);
    expect(checked("consent")).toBe(false);
    await React.act(async () => button("held-consent").click());
    await React.act(async () => button("consent").click());
    await React.act(async () => button("confirm").click());
    const all = request.mock.calls.map(([v])=>v).filter(v=>v.kind==="cloudVision" && v.phase==="confirm");
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({phase:"confirm",digest:"seam",paidLimitMicrosUsd:55000,
      acknowledgeHeldRequestId:"old-single",consent:true,frameIds:selected});
  } finally {
    await React.act(async () => root.unmount());
    rootElement.remove();
    vi.unstubAllGlobals();
  }
});
