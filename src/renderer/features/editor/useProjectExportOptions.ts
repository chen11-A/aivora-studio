import { useCallback, useEffect, useState } from "react";
import type { ProjectExportOptionsRecord } from "@shared/types/project-export-options";
import { getDesktopClient } from "../../lib/desktop-client";
import { useExportV3Store } from "../../store/useExportV3Store";

export function useProjectExportOptions(projectId: string | null) {
  const storeRecord = useExportV3Store((s) => (s.projectId === projectId ? s.record : null));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<ProjectExportOptionsRecord | null> => {
    if (!projectId) return null;
    setLoading(true);
    setError(null);
    try {
      const record = await getDesktopClient().getProjectExportOptions({ projectId });
      useExportV3Store.getState().setProjectRecord(projectId, record);
      return record;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      return null;
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (!projectId) {
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void getDesktopClient()
      .getProjectExportOptions({ projectId })
      .then((record) => {
        if (!cancelled) {
          useExportV3Store.getState().setProjectRecord(projectId, record);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  return { record: storeRecord, loading, error, reload };
}
