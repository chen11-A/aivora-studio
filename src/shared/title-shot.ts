import type { ProjectWorkspace } from "./types/domain";

export type TitleShotPlan = {
  preset: "chapter_title" | "cliffhanger_outro";
  title: string;
  subtitle: string;
  tone: "ink" | "ember";
};

export type TitleShotInput = {
  projectId: string;
  episodeId: string;
  shotId: string;
  requestId: string;
} & (
  | { action: "preview"; updatedAt: string; plan: TitleShotPlan }
  | { action: "cancel" }
  | { action: "save"; token: string; sha256: string; rightsConfirmed: true }
);

export type TitleShotReply =
  | { action: "preview"; token: string; sha256: string; frames: number; videoUrl: string; summary: string }
  | { action: "cancel" }
  | { action: "save"; workspace: ProjectWorkspace; takeId: string };
