const FUTURE_SHOT_CLAUSE_RE =
  /(?:下一镜|下个镜头|下一场|下镜|下个画面|之后那镜)/;

const NEGATED_FOCUS_FRAGMENT_RE =
  /(?:不|勿|别|不要|禁止|严禁|不能|不可|无需|不必)(?:要|再)?(?:对焦|聚焦|锁定|停在|落在)(?:于|在|锁定)?[^，。；;,.!?！？]*/g;

const POSITIVE_EYE_FACE_FOCUS_RE =
  /(?:面部特写|脸部特写|人脸特写|(?:对焦|聚焦|焦点|镜头)(?:停在|落在|锁定|对准|紧跟|在)?(?:[^，。；;]{0,12})(?:眼睛|双眼|眼眸|面部|人脸|脸部|脸|眼神|视线))/;

const NO_FACE_RE =
  /(?:不出现|不显示|不露出|不露|没有|无|勿出现|禁止出现|别露|不要露)(?:人物)?(?:的)?(?:脸|面部|人脸|五官)|(?:只拍|仅拍|全程只拍)(?:手|手部)|手部特写/;

export function splitCurrentShotClauses(text: string): string[] {
  return text
    .split(/[。！？；;\n.!?;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !FUTURE_SHOT_CLAUSE_RE.test(s));
}

export function stripNegatedFocusDirectives(text: string): string {
  return splitCurrentShotClauses(text)
    .join("。")
    .replace(NEGATED_FOCUS_FRAGMENT_RE, "");
}

/** Only explicit visual focus is evidence; scene cast or shot scale does not establish visibility. */
export function hasNoVisiblePeople(text: string): boolean {
  const current = splitCurrentShotClauses(text).join("。");
  const objectsOnly = /(?:只拍|仅拍|只展示|只显示|画面只有|画面仅有)(?:[^，。；]{0,12})(?:书页|纸页|信纸|信笺|信封|纸张|书本|书脊|茶杯|杯沿|道具|物件)(?:[，。；]|$)/;
  if (objectsOnly.test(current) &&
      !/(?:手|人物|人脸|面部|指尖|指头|随后转向|再转向|切到|移向)/.test(current)) return true;
  return /(?:没有|不出现|不显示|不见|无)(?:任何|其他|在场)?(?:人物|人脸|角色|人(?:物)?入画)|无人入画|画面无人/.test(
    text,
  );
}

export function visualFocusConflict(text: string): string | null {
  const currentText = splitCurrentShotClauses(text).join("。");
  const positive = stripNegatedFocusDirectives(currentText);
  if (hasNoVisiblePeople(currentText) && POSITIVE_EYE_FACE_FOCUS_RE.test(positive)) {
    return "画面同时要求无人入画和人物面部对焦，请先明确镜头主体。";
  }
  if (
    NO_FACE_RE.test(currentText) &&
    /(?:面部特写|脸部特写|人脸特写|(?:对焦|聚焦|焦点|镜头)(?:停在|落在|锁定|对准|紧跟|在)?(?:[^，。；;]{0,12})(?:眼睛|双眼|眼眸|面部|人脸|脸部|脸))/.test(
      positive,
    )
  ) {
    return "画面限制不露脸，却要求对焦眼睛；请明确画面主体。";
  }
  return null;
}

export function resolveVisualFocus(text: string): "face" | "hand" | "object" | "unknown" {
  const currentText = splitCurrentShotClauses(text).join("。");
  const noFace =
    /(?:不出现|不显示|不露出|不露|没有|无|勿出现|禁止出现)(?:人物)?(?:的)?(?:脸|面部|人脸|五官)/.test(
      currentText,
    );
  const positive = stripNegatedFocusDirectives(currentText);
  if (
    !noFace &&
    !hasNoVisiblePeople(currentText) &&
    (/(?:面部特写|脸部特写|人脸特写|特写(?:人物)?(?:的)?(?:脸|面部)|(?:对焦|聚焦|焦点|镜头)(?:停在|落在|锁定|对准|紧跟|于|在)?(?:[^，。；;]{0,12})(?:眼睛|双眼|眼眸|面部|人脸|脸部|脸))/.test(
      positive,
    ) ||
      (/(?:年轻女性|女性|男性|人物|姑娘|少年|老人|她|他)/.test(positive) &&
        /(?:看向|望向|移目|抬眼|凝视|眼神|微笑|眉眼|极近特写)/.test(positive) &&
        !/(?:只拍|只看|仅拍)(?:手|手部)|手部特写/.test(currentText)))
  ) {
    return "face";
  }
  if (
    /(?:只拍|只看|仅拍)(?:手|手部)|手部特写|(?:指尖|手指).{0,50}(?:信角|书页|纸)|(?:信角|书页|纸).{0,50}(?:指尖|手指)|对焦(?:于|在|锁定)?(?:指尖|手指)/.test(
      positive,
    )
  ) {
    return "hand";
  }
  if (/(?:焦点|对焦)(?:停在|落在|锁定于?|于|在)[^，。；;,.!?！？\s]{1,20}/.test(positive)) {
    return "object";
  }
  if (hasNoVisiblePeople(currentText)) return "object";
  return "unknown";
}

/** A character in the cast is not evidence that the camera sees a face. */
export function suppressFaceDirection(text: string): boolean {
  const focus = resolveVisualFocus(text);
  return focus === "hand" || focus === "object" || hasNoVisiblePeople(text) ||
    NO_FACE_RE.test(splitCurrentShotClauses(text).join("。"));
}
