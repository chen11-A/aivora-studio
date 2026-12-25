import type { HardwareEncoderPreference } from "../../shared/types/v24-cinematics";
import { getDesktopClient } from "../lib/desktop-client";
import { useExportV3Store } from "./useExportV3Store";

export async function saveCurrentExportOptions(projectId: string, encoderPreference?: HardwareEncoderPreference) {
  const client = getDesktopClient();
  const flags = useExportV3Store.getState();
  const matches = flags.projectId === projectId && flags.record;
  const stored = matches || await client.readProjectExportOptions(projectId);
  const options = matches ? { ...stored.options, aigcLabeling: flags.aigcLabeling, autoRoomTone: flags.autoRoomTone, encoderPreference: encoderPreference ?? stored.options.encoderPreference } : stored.options;
  const saved = await client.saveProjectExportOptions(projectId, options, stored.revision);
  useExportV3Store.getState().setProjectRecord(projectId, saved);
  return saved;
}
