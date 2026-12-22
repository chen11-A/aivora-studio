import { create } from "zustand";

export const useExportV3Store = create<{
  aigcLabeling: boolean;
  autoRoomTone: boolean;
  setAigcLabeling: (v: boolean) => void;
  setAutoRoomTone: (v: boolean) => void;
}>((set) => ({
  aigcLabeling: false,
  autoRoomTone: false,
  setAigcLabeling: (aigcLabeling) => set({ aigcLabeling }),
  setAutoRoomTone: (autoRoomTone) => set({ autoRoomTone }),
}));
