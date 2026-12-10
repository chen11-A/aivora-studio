export function isCreativeBriefOnly(text: string): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.length <= 3 &&
    /^(?:(?:请你?|帮我|麻烦)(?:为我)?\s*)?(?:写(?:出|成|一|个|部|段|份)?|编写|创作|生成|改编|制作)(?:.{0,36})(?:剧本|短剧|漫剧|国漫|开场|脚本|分镜|剧情)/.test(lines[0]!) &&
    !lines.some((line) => /^第[零一二三四五六七八九十\d]+\s*[场幕]/.test(line));
}

/** Only actual speech verbs count; an action that explicitly did not happen is not dialogue. */
export function parseUnquotedSpeech(line: string): { cue: string; speech: string } | null {
  const match = /^([\u4e00-\u9fa5]{2,8}(?:低声|轻声|沉声|冷声|淡声|急声)?(?:问道|说道|喊道|吼道|追问|反问|问|道|说|喊|吼|答|回|叹|笑))[，,]\s*([^。！？!?]+[。！？!?]?)/.exec(line);
  if (!match || /(?:没有|未曾|并未|不再|没|未|不)(?:继续|再|出声|低声|轻声)?(?:追问|反问|问道|说道|喊道|吼道|问|道|说|喊|吼|答|回|叹|笑)$/.test(match[1]!)) return null;
  const speech = match[2]!.trim();
  return speech.length >= 2 ? { cue: match[1]!, speech } : null;
}
