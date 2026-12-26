export const SHOT_FEEDBACK_CHANNELS = {
  SAVE_SHOT_FEEDBACK: "aivora:shot-feedback:save",
  LIST_SHOT_FEEDBACK: "aivora:shot-feedback:list",
  LIST_EPISODE_SHOT_FEEDBACK: "aivora:shot-feedback:list-episode",
  UPDATE_SHOT_FEEDBACK_STATUS: "aivora:shot-feedback:update-status",
  LIST_SHOT_FEEDBACK_AI: "aivora:shot-feedback-ai:list",
  ACCEPT_SHOT_FEEDBACK_AI: "aivora:shot-feedback-ai:accept",
  LIST_SHOT_FEEDBACK_AI_ATTEMPTS: "aivora:shot-feedback-ai:attempts",
  ACK_SHOT_FEEDBACK_AI_NO_CHARGE: "aivora:shot-feedback-ai:ack-no-charge",
  RUN_ASTRA_LOCAL_TOOL: "aivora:astra:run-local-tool",
  APPLY_ASTRA_LOCAL_CUT: "aivora:astra:apply-local-cut",
  UNDO_ASTRA_LOCAL_CUT: "aivora:astra:undo-local-cut",
  LIST_ASTRA_LOCAL_CHANGES: "aivora:astra:list-local-changes",
} as const;
