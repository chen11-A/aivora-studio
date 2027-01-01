// Only the keys are persisted. Never derive a code from a provider or exception string.
export const openAiFailureMessages = Object.freeze({
  transport: "未取得可用的 OpenAI HTTP 响应，请核对原请求是否已被受理。",
  interrupted: "本机请求已取消或超时，请核对原请求是否已被受理。",
  organization_mismatch: "OpenAI 响应组织不符，未采用结果。",
  service_tier_mismatch: "OpenAI 响应未证明标准服务档位，未采用结果并保留待核账本。",
  invalid_response_json: "无法读取 OpenAI 响应，请核对返回的 JSON 格式。",
  invalid_envelope: "OpenAI 响应格式异常，请核对回执、模型和状态字段。",
  max_output_tokens: "OpenAI 已达到输出上限（max_output_tokens），回复不完整。请缩小任务范围或重新评估输出上限和预算。",
  content_filter: "OpenAI 安全过滤中止了输出，请核对所选内容。",
  incomplete: "OpenAI 回复不完整，未提供可识别的中止原因。",
  pending: "OpenAI 任务仍在排队或处理中，请先核对原请求。",
  failed: "OpenAI 报告任务失败，请核对原请求。",
  cancelled: "OpenAI 报告任务已取消。",
  invalid_status: "OpenAI 响应状态异常，无法确认任务已完成。",
  model_mismatch: "OpenAI 返回的模型版本与批准版本不一致，请核对模型设置。",
  invalid_output: "OpenAI 输出列表格式异常。",
  refusal: "OpenAI 模型拒绝回答，请核对任务内容。",
  invalid_assistant: "OpenAI 未返回唯一的助手消息。",
  incomplete_message: "OpenAI 助手消息未完整结束。",
  invalid_content: "OpenAI 助手消息缺少正文或含无法识别的内容。",
  empty_text: "OpenAI 助手消息正文为空。",
  invalid_payload_json: "OpenAI 回复正文不是有效的结构化 JSON。",
  invalid_payload_type: "OpenAI 回复的结构不符合要求，须为 JSON 对象。",
  schema_mismatch: "返回未通过本地业务校验，OpenAI 回复字段不符合所要求的结构。",
  vision_validation: "返回未通过本地业务校验，请核对观察范围和引用的帧。",
  director_validation: "返回未通过本地业务校验。",
});

export type OpenAiFailureCode = keyof typeof openAiFailureMessages;

export function isOpenAiFailureCode(value: unknown): value is OpenAiFailureCode {
  return typeof value === "string" && Object.hasOwn(openAiFailureMessages, value);
}
