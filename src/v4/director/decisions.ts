import { canonicalJson, detached } from "../core/json";
import type { ProjectContent } from "../core/types";
import type { DirectorDecision, DirectorRevisionCard, FindingLink } from "../film/types";
import { bindCard, localOnlyScope, reviewContext, techniqueUsable } from "../film/feedback";
import { currentDirectorProposal, currentOutline } from "../film/validation";
import { compactDialogue } from "./compact";

function requireText(...items: string[]) {
  if (items.some(s => typeof s !== "string" || !s.trim() || s.length > 2000 || s.includes("\0")))
    throw Error("请填写完整的本剧依据，每项最多 2000 字。");
}
function append<T extends { id: string }>(items: T[], entry: T) {
  requireText(entry.id);
  if (items.some(x => x.id === entry.id)) throw Error("记录 ID 已存在。");
  items.push(detached(entry));
  return true;
}

export function decide(content: ProjectContent<unknown>, decision: DirectorDecision, hash: (input: string) => string) {
  const { film, project } = content;
  const context = (link: FindingLink) => {
    const shotId = link.basis.targets[link.targetIndex]?.shotId;
    const value = shotId && reviewContext(content, shotId, link);
    if (!value) throw Error("观察引用的版本、放置或修订已变化。");
    return value;
  };
  switch (decision.kind) {
    case "withdraw": {
      const stores = { revision: film.revisionCards, technique: film.techniques, study: film.studies, preference: film.preferences };
      const old = stores[decision.target]?.find(row => row.id === decision.id);
      if (!old || old.revoked) throw Error("记录不存在或已撤回。");
      old.revoked = true;
      return true;
    }
    case "study": {
      const s = decision.segment;
      const asset = content.assets.find(a => a.id === s.assetId && a.kind === "video");
      requireText(s.rightsNote);
      if (!asset || asset.sha256 !== s.sha256 || !s.localOnly || !asset.durationTick || s.revoked ||
          !Number.isSafeInteger(s.startTick) || !Number.isSafeInteger(s.endTick) ||
          s.startTick < 0 || s.endTick <= s.startTick || s.endTick > asset.durationTick ||
          !Array.isArray(s.marks) || !s.marks.length || s.marks.length > 256) throw Error("需明确授权本机拉片及有效原片范围。");
      for (const m of s.marks) {
        requireText(m.text);
        if (!Number.isSafeInteger(m.tick) || m.tick < s.startTick || m.tick >= s.endTick ||
            !["action","camera","dialogue","sound","inference","manual-cut"].includes(m.track)) throw Error("标记超出选段或类型无效。");
      }
      if (film.studies?.some(old => !old.revoked && old.sha256 === s.sha256 &&
          old.marks.some(a => s.marks.some(b => a.track === b.track && a.tick === b.tick && b.text === a.text))))
        throw Error("同一原片的相同标记已保存，无需重复登记。");
      return append(film.studies ??= [], s);
    }
    case "technique": {
      const entry = decision.technique;
      requireText(entry.title, entry.applies, entry.exclude, entry.example, entry.counterexample);
      if (!!entry.evidence === !!entry.studyId || entry.stage !== "video" || entry.revoked ||
          entry.example.trim() === entry.counterexample.trim() || entry.applies.trim() === entry.exclude.trim())
        throw Error("需选择一个可用出处并分别写明适用条件、禁用条件和正反例。");
      const version = 1 + Math.max(0, ...(film.techniques ?? []).filter(t => t.title.trim() === entry.title.trim()).map(t => t.version));
      if (entry.version !== version) throw Error("技法版本已变化，请重新审查。");
      const method = { ...entry, projectId: project.id, context: entry.evidence ? context(entry.evidence) : undefined, digest: undefined };
      if (!techniqueUsable(content, method)) throw Error("技法依据已失效或授权已撤回。");
      if (entry.studyId && !film.studies?.find(s => s.id === entry.studyId)?.marks.some(m => m.track !== "inference"))
        throw Error("只有推论，须先记录本机实际观察。");
      for (const old of film.techniques ?? []) if (old.title.trim() === entry.title.trim()) old.revoked = true;
      return append(film.techniques ??= [], { ...method, digest: hash(canonicalJson(method)) });
    }
    case "applyTechnique": {
      const entry = film.techniques?.find(t => t.id === decision.techniqueId);
      const shot = currentDirectorProposal(film)?.shots.find(s => s.id === decision.shotId);
      if (!shot || !entry || !entry.digest || !techniqueUsable(content, entry)) throw Error("本镜、技法或其适用依据已失效。");
      requireText(decision.instruction, decision.reviewedAgainst, decision.createdAt);
      if (content.production.takeSelections.some(x => x.shotId === shot.id && x.locked)) throw Error("本镜已锁定。");
      const fragments = [entry.applies, entry.exclude, entry.example, entry.counterexample];
      if (localOnlyScope(decision.instruction) || fragments.some(f => decision.instruction.trim() === f.trim()))
        throw Error("请单独写本镜的原创表演指令，局部字音修改留在本机。");
      const beats = currentOutline(film).beats.filter(b => shot.beatIds.includes(b.id));
      const words = beats.map(b => b.text + " " + (b.mustShowAction ?? "")).join(" ");
      if (entry.exclude.split(/[、，,；;\n]/u).map(s => s.trim()).some(s => s && words.includes(s)))
        throw Error("本镜命中技法禁用情形，请保留原案。");
      if (film.revisionCards?.some(c => !c.revoked && c.shotId === shot.id && c.techniqueId === entry.id))
        throw Error("本镜已使用此技法，请先撤回原指令。");
      const card: DirectorRevisionCard = {
        id: decision.cardId, templateVersion: "v1", shotId: shot.id, techniqueId: entry.id, category: "semantic",
        issueSummary: decision.reviewedAgainst, actionInstruction: decision.instruction, scope: "performance",
        createdAt: decision.createdAt,
      };
      return append(film.revisionCards ??= [], bindCard(content, card));
    }
    case "preference": {
      const p = decision.preference, basis = p.evidence.basis;
      requireText(p.note);
      if (basis.purpose !== "comparison" || !["compared","only","budget","unseen"].includes(p.reason) ||
          !["action","pause","camera","lettering"].includes(p.attribute) ||
          !Array.isArray(p.watchedOrder) || new Set(p.watchedOrder).size !== p.watchedOrder.length ||
          p.watchedOrder.some(id => !basis.targets.some(t => t.takeId === id)) || p.revoked ||
          (p.reason === "compared" && p.watchedOrder.length !== 2))
        throw Error("请区分实际观看顺序、主动比选与预算妥协。");
      return append(film.preferences ??= [], { ...p, context: context(p.evidence) });
    }
    case "compact": {
      const source = film.proposals.find(p => p.id === decision.proposalId);
      if (!source) throw Error("导演计划已失效。");
      return append(film.proposals, compactDialogue(currentOutline(film), source, decision.id));
    }
    default: throw Error("未知的导演决定。");
  }
}
