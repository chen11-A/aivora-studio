/** A conservative check for literal bans and opposing movement, scoped to one technique.
 * Do not infer an actor's anatomical side from the direction of travel. */
const ban = /严禁|禁止|不允许|不准|不得|不能|不可|不要|切勿|避免|绝不|不再|勿|别|不/u;
const opposite: Record<string, string> = { 左: "右", 右: "左", 上: "下", 下: "上", 前: "后", 后: "前" };
const motion = /(?:向|往|朝)(?:画面|屏幕|画|镜头)?([左右上下前后])(?:侧|方|边)?(?:缓慢|慢慢|轻轻|快速|逐渐)?(移动镜头|移动|平移|横移|滑动|滑出|抽取|抽出|拉出|转头|转身|转动|看|望)/u;
const sequential = /随后|然后|接着|先后|起初|一开始|先别|先不|再向|再往|再朝|之后/u;

function clauses(value: string, forceBan = false) {
  return value.split(/[，,。！？；;、\r\n]/u).map(part => {
    const text = part.replace(/\s+/gu, "").replace(/^(?:本镜技法|守恒约束|必须保持|动作节拍|表演意图|开场起势|收镜落点)：/u, "")
      .replace(/^(?:\d+(?:\.\d+)?(?:s|秒)?[-–—~～至到]\d+(?:\.\d+)?(?:s|秒)?｜|\d+\.)/u, "");
    const action = text.replace(/^(?:全程|整镜|始终|全片)/u, "").replace(ban, "");
    const match = motion.exec(action);
    const subject = match ? action.slice(0, match.index).replace(/(?:缓慢|慢慢|轻轻|快速|逐渐|必须|需要|保持|只|先|再)$/u, "") : "";
    return { action, forbidden: forceBan || ban.test(text), direction: match?.[1], verb: match?.[2], subject,
      ordered: sequential.test(text) };
  }).filter(c => c.action.length > 0);
}

export function techniqueConflict(instruction: string, authored: string[], negative: string) {
  const requests = clauses(instruction);
  const statements = [...authored.flatMap(value => clauses(value)), ...clauses(negative, true)];
  for (const req of requests) {
    for (const rule of statements) {
      if (req.action === rule.action && req.forbidden !== rule.forbidden)
        return "技法和表演要求同时肯定与禁止「" + req.action + "」，请核对。";
      if (!req.direction || !rule.direction ||
          (req.subject && rule.subject && req.subject !== rule.subject)) continue;
      const translate = (verb?: string) => /^(移动|平移|横移|滑动|滑出)$/u.test(verb ?? "");
      if (req.verb !== rule.verb && !(translate(req.verb) && translate(rule.verb))) continue;
      if (req.direction === rule.direction && req.forbidden !== rule.forbidden)
        return "技法与动作约束对同一方向的要求相反，请核对。";
      if (!req.forbidden && !rule.forbidden && opposite[req.direction] === rule.direction &&
          !req.ordered && !rule.ordered && !sequential.test(instruction))
        return "技法与动作指令方向相反，请核对主体、目标方向及先后次序。";
    }
  }
  return null;
}
