import { create } from "zustand";
import type { ProjectExportOptionsRecord } from "../../shared/types/project-export-options";
import type { HardwareEncoderPreference } from "../../shared/types/v24-cinematics";

export const useExportV3Store = create<{
  aigcLabeling: boolean;
  aigcLabelText: string;
  autoRoomTone: boolean;
  encoderPreference: HardwareEncoderPreference;
  projectId: string | null;
  record: ProjectExportOptionsRecord | null;
  setProjectRecord: (projectId: string, record: ProjectExportOptionsRecord) => void;
  setAigcLabeling: (v: boolean) => void;
  setAigcLabelText: (v: string) => void;
  setAutoRoomTone: (v: boolean) => void;
  setEncoderPreference: (v: HardwareEncoderPreference) => void;
}>((set) => ({
  aigcLabeling: false,
  aigcLabelText: "AI生成",
  autoRoomTone: false,
  encoderPreference: "auto",
  projectId: null,
  record: null,
  setProjectRecord: (projectId, record) =>
    set({
      projectId,
      record,
      aigcLabeling: record.options.aigcLabeling,
      aigcLabelText: record.options.aigcLabelText,
      autoRoomTone: record.options.autoRoomTone,
      encoderPreference: record.options.encoderPreference,
    }),
  setAigcLabeling: (aigcLabeling) => set({ aigcLabeling }),
  setAigcLabelText: (aigcLabelText) => set({ aigcLabelText }),
  setAutoRoomTone: (autoRoomTone) => set({ autoRoomTone }),
  setEncoderPreference: (encoderPreference) => set({ encoderPreference }),
}));
