import { STORY_FACT_CHANNELS } from "./story-fact-channels";
import { DIRECTOR_RECOVERY_CHANNELS } from "./director-recovery-channels";
import { SHOT_FEEDBACK_CHANNELS } from "./shot-feedback-channels";
import { BUDGET_REVIEW_CHANNELS } from "./budget-review-channels";

export const WORKFLOW_CHANNELS = { ...STORY_FACT_CHANNELS, ...DIRECTOR_RECOVERY_CHANNELS, ...SHOT_FEEDBACK_CHANNELS, ...BUDGET_REVIEW_CHANNELS } as const;
