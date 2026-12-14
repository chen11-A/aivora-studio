export const CHARACTER_ROSTER_HEADER_RE = /^(?:人物|角色|主要人物|出场人物|角色表|人物设定|角色设定)$/;
export const NON_CHARACTER_META_HEADER_RE =
  /^(?:时间|地点|人物|角色|主要人物|出场人物|角色表|人物设定|角色设定|场景|画风|时代|时长|旁白说明|备注|画面|景别|石碑铭文|铭文|碑文|传闻|传说|古语|注|提示|说明)$/;

export function isScriptMetadataLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^[-•*·]\s*[\u4e00-\u9fa5]{2,4}(?:[（(][^）)]{0,40}[）)])?[：:]/.test(trimmed)) return true;
  const head = /^([^：:（(\s]{2,10})[：:]\s*\S/.exec(trimmed);
  return Boolean(head && NON_CHARACTER_META_HEADER_RE.test(head[1]!.trim()));
}

export function isCreativeBriefOnly(text: string): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length > 3) return false;
  if (lines.some((line) => /^第\s*[零一二三四五六七八九十百\d]+\s*[场幕章回卷节篇集]/.test(line))) return false;
  const first = lines[0]!;
  if (/^(?:(?:请你?|帮我|麻烦)(?:为我)?\s*)?(?:写(?:出|成|一|个|部|段|份)?|编写|创作|生成|改编|制作)(?:.{0,36})(?:剧本|短剧|漫剧|国漫|开场|脚本|分镜|剧情)/.test(first)) {
    return true;
  }
  if (/^(?:创意|创作要求|故事创意|一句话创意|题材|主题|梗概|设定要求)[：:\s]/.test(first)) {
    return true;
  }
  const compactLen = first.replace(/\s+/g, "").length;
  return lines.length === 1 && compactLen >= 4 && compactLen <= 22 && !/[，,。！？!?；;：:“”"'「」『』]/.test(first);
}

/** Only actual speech verbs count; an action that explicitly did not happen is not dialogue. */
export function parseUnquotedSpeech(line: string): { cue: string; speech: string } | null {
  const match = /^([\u4e00-\u9fa5]{2,8}(?:低声|轻声|沉声|冷声|淡声|急声)?(?:问道|说道|喊道|吼道|追问|反问|问|道|说|喊|吼|答|回|叹|笑))[，,]\s*([^。！？!?]+[。！？!?]?)/.exec(line);
  if (!match || /(?:没有|未曾|并未|不再|没|未|不)(?:继续|再|出声|低声|轻声)?(?:追问|反问|问道|说道|喊道|吼道|问|道|说|喊|吼|答|回|叹|笑)$/.test(match[1]!)) return null;
  const speech = match[2]!.trim();
  return speech.length >= 2 ? { cue: match[1]!, speech } : null;
}
