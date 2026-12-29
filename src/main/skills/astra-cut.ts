import { resolveShotTrimWindow } from "../../shared/media-selection";
import type { Shot } from "../../shared/types/domain";

const timeline = /成片|时间线|时间轴/;
const action = /去头|去尾|裁掉|裁去|剪掉|剪去|剪短|缩减|[剪裁](?:开头|结尾|头部|尾部|片头|片尾|头|尾|前|后)|裁切.{0,8}(头|尾|帧)/;
const keepRange = /(?:裁切|保留|截取)\s*([0-9]+(?:\.[0-9]+)?)\s*(?:[-~–到至])\s*(\d+(?:\.\d+)?)\s*秒/;
const clarify = "请说明只去头还是只去尾以及时长，例如「原片 25fps 仅去尾 15 帧」或「成片仅去尾 15 帧」。";

export function assertCutGrid(start: number, end: number) {
  if ([start, end].some(n => !Number.isFinite(n) || Math.abs(n - Number(n.toFixed(2))) > 1e-8))
    throw Error("剪点无法按当前百分之一秒精度保存，请改用对齐的原片秒数。未取整或扩大范围。");
}

export function planAstraCut(instruction: string, shot: Shot) {
  const text = instruction.replace(/[“「"][^”」"]*[”」"]/g, "").replace(/^Astra本地工具[：:]/, "").trim();
  const win = resolveShotTrimWindow(shot);
  const range = text.match(keepRange);
  if (!range && !action.test(text)) return null;
  if (/别剪|不要|不许|禁止|不可|不去|不剪|不裁/.test(text)) throw Error("裁切限制有歧义，请单独说明可修改的一端与时长。");
  if (range && !action.test(text)) {
    const trimInSec = Number(range[1]), trimOutSec = Number(range[2]);
    assertCutGrid(trimInSec, trimOutSec);
    if (trimInSec < win.trimInSec || trimOutSec > win.trimOutSec || trimOutSec - trimInSec < 0.5 ||
        trimOutSec > 60 || timeline.test(text)) throw Error("请指定原片当前范围内至少半秒的保留区间。");
    return { tool: { kind: "preview_cut" as const, trimInSec, trimOutSec }, note: "按原片秒数保留指定区间。", sourceFps: undefined };
  }
  const intent = text.replace(/(?:头部|尾部|开头|结尾)不动/g, "");
  if (/(?:头部|开头)不动/.test(text) && /去头|剪头|裁头/.test(intent)) throw Error(clarify);
  if (/(?:尾部|结尾)不动/.test(text) && /去尾|剪尾|裁尾/.test(intent)) throw Error(clarify);
  const head = /[去裁剪]头|开头|片头|头部|前段|前\s*\d/.test(intent);
  const tail = /[去裁剪]尾|末尾|结尾|片尾|尾部|后段|最后|后\s*\d/.test(intent);
  const clock = /(\d+(?:\.\d+)?)\s*(?:fps|帧\s*(?:\/|每)\s*秒)/gi;
  const clocks = [...text.matchAll(clock)];
  const rest = intent.replace(clock, "");
  const amounts = [...rest.matchAll(/(\d+(?:\.\d+)?)\s*(帧|秒)/g)];
  if (head === tail || /不动/.test(intent.replace(/(?:声音|音轨|原声|锁音)不动/g, "")) || range || clocks.length > 1 || amounts.length !== 1 ||
      /[-−负]\s*\d|到\s*\d|至\s*\d|第\s*\d|剪短为/.test(rest) ||
      (/原片|源片|素材/.test(text) && timeline.test(text))) throw Error(clarify);
  const amount = Number(amounts[0]![1]);
  if (!(amount > 0)) throw Error(clarify);
  const onTimeline = timeline.test(text);
  const byFrame = amounts[0]![2] === "帧";
  const fps = Number(clocks[0]?.[1] ?? (onTimeline ? 30 : 0));
  if (byFrame && (!Number.isSafeInteger(amount) || ![24,25,30].includes(fps) || (onTimeline && fps !== 30)))
    throw Error(clarify + " 成片固定 30 帧/秒，审看步长不参与换算。");
  if (onTimeline && (win.freezeTailSec || shot.selectedSpeechTakeId))
    throw Error("定格或配音可能延长成片，请按原片时基指定裁切。");
  const seconds = byFrame ? amount / fps : amount;
  const delta = seconds * (onTimeline ? win.playbackRate : 1);
  const trimInSec = win.trimInSec + (head ? delta : 0);
  const trimOutSec = win.trimOutSec - (tail ? delta : 0);
  if (trimOutSec > 60 || trimOutSec - trimInSec < 0.5 - 1e-8)
    throw Error("裁切越界或剩余片段不足半秒。");
  assertCutGrid(trimInSec, trimOutSec);
  const note = (onTimeline ? "成片" : "原片") + (byFrame ? " " + fps + " 帧/秒，" + amount + " 帧换算为 " : " ") +
    seconds + " 秒，仅去" + (head ? "头，保留出点。" : "尾，保留入点。") + "锁定音源保持，试听请核对新剪点。";
  return { tool: { kind: "preview_cut" as const, trimInSec: Number(trimInSec.toFixed(2)),
    trimOutSec: Number(trimOutSec.toFixed(2)) }, note, sourceFps: byFrame && !onTimeline ? fps : undefined };
}
