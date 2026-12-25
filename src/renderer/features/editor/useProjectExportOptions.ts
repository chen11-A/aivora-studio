import { useEffect, useState } from "react";
import type { HardwareEncoderPreference } from "@shared/types/v24-cinematics";
import { getDesktopClient } from "../../lib/desktop-client";
import { useExportV3Store } from "../../store/useExportV3Store";

export function useProjectExportOptions(open: boolean, projectId: string | undefined, setEncoder: (value: HardwareEncoderPreference) => void) {
  const [optionsLoading, setLoading] = useState(false);
  const [optionsError, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open || !projectId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void getDesktopClient().readProjectExportOptions(projectId).then((record) => {
      if (!cancelled) {
        useExportV3Store.getState().setProjectRecord(projectId, record);
        setEncoder(record.options.encoderPreference);
      }
    }).catch((error: unknown) => {
      if (!cancelled) setError(error instanceof Error ? error.message : String(error));
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, projectId, setEncoder]);
  return { optionsLoading, optionsError };
}
