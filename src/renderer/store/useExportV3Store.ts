import { create } from "zustand";
import type { ProjectExportOptionsRecord } from "../../shared/types/project-export-options";

export const useExportV3Store = create<{
  aigcLabeling: boolean;
  autoRoomTone: boolean;
  projectId: string | null;
  record: ProjectExportOptionsRecord | null;
  setProjectRecord: (projectId: string, record: ProjectExportOptionsRecord) => void;
  setAigcLabeling: (v: boolean) => void;
  setAutoRoomTone: (v: boolean) => void;
}>((set) => ({
  aigcLabeling: false,
  autoRoomTone: false,
  projectId: null,
  record: null,
  setProjectRecord: (projectId, record) => set({ projectId, record, aigcLabeling: record.options.aigcLabeling, autoRoomTone: record.options.autoRoomTone }),
  setAigcLabeling: (aigcLabeling) => set({ aigcLabeling }),
  setAutoRoomTone: (autoRoomTone) => set({ autoRoomTone }),
}));
