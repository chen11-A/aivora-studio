import type {
  ProjectExportOptions,
  ProjectExportOptionsRecord,
} from "../../shared/types/project-export-options";
import type { HardwareEncoderPreference } from "../../shared/types/v24-cinematics";
import { getDesktopClient } from "../lib/desktop-client";
import { useExportV3Store } from "./useExportV3Store";

function optionsEqual(a: ProjectExportOptions, b: ProjectExportOptions): boolean {
  return (
    a.aigcLabeling === b.aigcLabeling &&
    a.aigcLabelText === b.aigcLabelText &&
    a.autoRoomTone === b.autoRoomTone &&
    a.encoderPreference === b.encoderPreference
  );
}

export async function saveCurrentExportOptions(
  projectId: string,
  encoderPreference?: HardwareEncoderPreference,
): Promise<ProjectExportOptionsRecord> {
  const client = getDesktopClient();
  const flags = useExportV3Store.getState();
  const matchedRecord = flags.projectId === projectId && flags.record ? flags.record : null;
  const stored = matchedRecord ?? (await client.getProjectExportOptions({ projectId }));
  const nextOptions: ProjectExportOptions = matchedRecord
    ? {
        aigcLabeling: flags.aigcLabeling,
        aigcLabelText: flags.aigcLabelText,
        autoRoomTone: flags.autoRoomTone,
        encoderPreference: encoderPreference ?? flags.encoderPreference,
      }
    : {
        ...stored.options,
        ...(encoderPreference ? { encoderPreference } : {}),
      };

  if (optionsEqual(stored.options, nextOptions)) {
    useExportV3Store.getState().setProjectRecord(projectId, stored);
    return stored;
  }

  const saved = await client.saveProjectExportOptions({
    projectId,
    options: nextOptions,
    expectedRevision: stored.revision,
  });
  useExportV3Store.getState().setProjectRecord(projectId, saved);
  return saved;
}
