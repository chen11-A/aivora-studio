/** Only explicit visual focus is evidence; scene cast or shot scale does not establish visibility. */
export function hasNoVisiblePeople(text: string): boolean {
  return /(?:没有|不出现|不显示|不见|无)(?:任何|其他|在场)?(?:人物|人脸|角色|人(?:物)?入画)|无人入画/.test(text);
}

export function visualFocusConflict(text: string): string | null {
  const positive = text.replace(/(?:不|勿|禁止)(?:要)?对焦(?:于|在|锁定)?(?:人物)?(?:的)?(?:眼睛|双眼|面部|脸)/g, "");
  if (hasNoVisiblePeople(text) && /(?:面部特写|脸部特写|人脸特写|对焦(?:于|在|锁定)?(?:人物)?(?:的)?(?:眼睛|双眼|面部|脸)|焦点(?:停在|落在|锁定于?|于|在)(?:人物)?(?:的)?(?:眼睛|双眼|面部|脸))/.test(positive)) {
    return "画面同时要求无人入画和人物面部对焦，请先明确镜头主体。";
  }
  return null;
}

export function resolveVisualFocus(text: string): "face" | "hand" | "object" | "unknown" {
  const noFace = /(?:不出现|不显示|不露出|不露|没有|无|勿出现|禁止出现)(?:人物)?(?:的)?(?:脸|面部|人脸|五官)/.test(text);
  if (!noFace && !hasNoVisiblePeople(text) && /(?:面部特写|脸部特写|人脸特写|特写(?:人物)?(?:的)?(?:脸|面部)|对焦(?:于|在|锁定)?(?:人物)?(?:的)?(?:眼睛|双眼|面部|脸))/.test(text)) return "face";
  if (/(?:只拍|只看|仅拍)(?:手|手部)|手部特写|(?:指尖|手指).{0,50}(?:信角|书页|纸)|(?:信角|书页|纸).{0,50}(?:指尖|手指)|对焦(?:于|在|锁定)?(?:指尖|手指)/.test(text)) return "hand";
  if (/(?:焦点|对焦)(?:停在|落在|锁定于?|于|在)[^，。；;,.!?！？\s]{1,20}/.test(text)) return "object";
  return "unknown";
}
