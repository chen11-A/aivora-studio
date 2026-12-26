import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dialog, nativeImage, type BrowserWindow, type MessageBoxOptions } from "electron";
import { detectRasterImageMime } from "../providers/model-registry";
import { quotePaidAction } from "../jobs/budget-pricing";
import { isOpenAiProject } from "../../shared/openai-catalog";
import { assertSpatialTakeSelectable } from "../storage/spatial-import-origin";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";

const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export function compositeMask(source: Buffer, mask: Buffer, result?: Buffer) {
  if (!source.length || mask.length !== source.length || (result && result.length !== source.length) || source.length % 4)
    throw new Error("蒙版、原图与回片像素数量不匹配。");
  const out = result ? Buffer.from(source) : undefined;
  let count = 0;
  for (let i = 0; i < source.length; i += 4) {
    if (mask[i + 3] === 255) continue;
    if (mask[i + 3] !== 0) throw new Error("蒙版需要清晰的涂抹边界。");
    if (out && result) out.writeUInt32LE(result.readUInt32LE(i), i);
    count++;
  }
  if (!count || count === source.length / 4) throw new Error("请只涂抹需要重绘的部分，并保留其余画面。");
  return { count, out };
}

export function prepareMaskedEdit(input: {
  sourceTakeId: string; sourceDigest: string | null; maskPngDataUrl: string; prompt: string;
}, file: string, take: Take) {
  if (!input.prompt?.trim() || input.prompt.length > 4000 || input.sourceTakeId !== take.id ||
      !take.mediaSha256 || input.sourceDigest !== take.mediaSha256 || statSync(file).size > 20 * 1024 * 1024)
    throw new Error("需选定有内容摘要的首帧（20 MB 以内）并填写重绘描述。旧图请重新导入。");
  if (!input.maskPngDataUrl || input.maskPngDataUrl.length > 5600000 ||
      !/^data:image\/png;base64,[a-zA-Z0-9+/]+=*$/.test(input.maskPngDataUrl))
    throw new Error("请重新绘制小于 4 MB 的 PNG 蒙版。");
  const maskBytes = Buffer.from(input.maskPngDataUrl.slice("data:image/png;base64,".length), "base64");
  const imageBytes = readFileSync(file);
  const sourceHash = digest(imageBytes);
  if (sourceHash !== take.mediaSha256.toLowerCase()) throw new Error("首帧内容已改变，请重新打开重绘。");
  if (!detectRasterImageMime(imageBytes) || detectRasterImageMime(maskBytes)?.ext !== ".png" ||
      maskBytes.length >= 4_000_000 || maskBytes.length < 33 || maskBytes[25] !== 6 ||
      maskBytes.readUInt32BE(16) * maskBytes.readUInt32BE(20) > 16_000_000)
    throw new Error("请核对原图格式和蒙版尺寸，蒙版需要透明通道。");
  const source = nativeImage.createFromBuffer(imageBytes);
  const mask = nativeImage.createFromBuffer(maskBytes);
  const { width, height } = source.getSize();
  if (!width || !height || width * height > 16_000_000 || mask.getSize().width !== width || mask.getSize().height !== height)
    throw new Error("蒙版须与首帧像素尺寸相同。");
  const original = source.toBitmap(), stencil = mask.toBitmap();
  const { count } = compositeMask(original, stencil);
  return {
    width, height, count, imageBytes, maskBytes, sourceHash,
    composite(bytes: Buffer) {
      if (bytes.length > 48 * 1024 * 1024 || !detectRasterImageMime(bytes)) throw new Error("回片格式无效。");
      const result = nativeImage.createFromBuffer(bytes);
      const size = result.getSize();
      if (!size.width || !size.height || size.width * size.height > 24_000_000 ||
          Math.abs(size.width * height - width * size.height) > Math.max(width, height))
        throw new Error("回片比例异常，未合成到原图。");
      const aligned = size.width === width && size.height === height ? result : result.resize({ width, height, quality: "best" });
      const composite = compositeMask(original, stencil, aligned.toBitmap()).out!;
      return nativeImage.createFromBitmap(composite, { width, height }).toPNG();
    },
  };
}

export function checkEditOrigin(ws: ProjectWorkspace, shot: Shot, take: Take) {
  const current = ws.takes.find(t => t.id === take.id && t.shotId === shot.id && t.kind === "image");
  if (!current || current.id !== shot.selectedImageTakeId || current.rejected ||
      current.mediaPath !== take.mediaPath || current.mediaSha256 !== take.mediaSha256)
    throw new Error("已选首帧已变更或被退回，请重新选定。");
  assertSpatialTakeSelectable(ws, shot.id, take.id);
}

// https://developers.openai.com/api/reference/resources/images/methods/edit/
export function maskedEditSize(width: number, height: number, custom: boolean) {
  if (!(width > 0 && height > 0) || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)) return null;
  if (!custom) {
    if (width === height) return "1024x1024";
    if (width * 2 === height * 3) return "1536x1024";
    if (width * 3 === height * 2) return "1024x1536";
    return null;
  }
  if (Math.max(width, height) > 3 * Math.min(width, height)) return null;
  // Smallest exact-aspect size on the provider grid. No cropping or stretching.
  let a = width, b = height;
  while (b) [a, b] = [b, a % b];
  const unitW = 16 * width / a, unitH = 16 * height / a;
  const scale = Math.ceil(Math.sqrt(655360 / (unitW * unitH)));
  const w = unitW * scale, h = unitH * scale;
  return Math.max(w, h) <= 3840 && w * h <= 1536 * 1024 ? w + "x" + h : null;
}

export async function confirmMaskedEdit(parent: BrowserWindow | null, shot: Shot,
  service: { name: string; baseUrl: string }, modelId: string, edit: { count: number; width: number; height: number }) {
  const quote = quotePaidAction({ kind: "image", modelId });
  const low = isOpenAiProject("openai-image", service.baseUrl) && /^gpt-image-2\.[56]-flare(?:-|$)/.test(modelId);
  const official = isOpenAiProject("openai-image", service.baseUrl);
  const size = official ? maskedEditSize(edit.width, edit.height, /^gpt-image-2(?:\.[56]-(?:flare|sunburst))?(?:-|$)/.test(modelId)) : undefined;
  if (size === null) throw new Error("原图比例无法在本次重绘档位等比输出，请先调整底图。未发出请求。");
  const options: MessageBoxOptions = {
    type: "question", buttons: ["取消", "确认发送一次"], defaultId: 0, cancelId: 0, noLink: true,
    message: "确认局部重绘「" + shot.title + "」？",
    detail: [
      service.name + " · " + new URL(service.baseUrl).origin + " · " + modelId,
      "原图 " + edit.width + " × " + edit.height + "、蒙版和描述将发给该服务。涂抹 " + edit.count + " 像素。",
      "生成 1 张" + (size ? " " + size + "，等比贴回原尺寸" : "") + (low ? "，低画质草稿" : "") + "。本地仅合成涂抹区，保留原版，仅加入候选。",
      ...(official ? ["局部编辑走 OpenAI API。会员读图不含此权限。限时资格与赠金有效期未核实，仅限赠金请取消。"] : []),
      "本地预估 $" + (quote.quotedCents / 100).toFixed(2) + "。实际费用由服务商按用量结算，可能超出预估或使用实付余额。",
    ].join("\n"),
  };
  const deadline = Date.now() + 15 * 60_000;
  const answer = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
  return answer.response === 1 && Date.now() < deadline ? { deadline, size } : null;
}
