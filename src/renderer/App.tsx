import { useProductionLog } from "./store/production-log";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { evaluateEpisodeExportReadiness } from "@shared/media-selection";
import { StudioShell } from "./components/StudioShell";
import { StageContainer } from "./components/ui/StageContainer";
import { StudioErrorBoundary } from "./components/ui/StudioErrorBoundary";
import { ProjectHome } from "./features/home/ProjectHome";
import { getDesktopClient } from "./lib/desktop-client";
import { useAiGenerationStore } from "./store/useAiGenerationStore";
import { flushPendingSaves, useStudioStore } from "./store/useStudioStore";
import { studioSessionToken } from "./store/studio-session";

const ScriptStage = lazy(() =>
  import("./features/script/ScriptStage").then((m) => ({ default: m.ScriptStage })),
);
const CastStage = lazy(() =>
  import("./features/cast/CastStage").then((m) => ({ default: m.CastStage })),
);
const StoryboardStage = lazy(() =>
  import("./features/storyboard/StoryboardStage").then((m) => ({ default: m.StoryboardStage })),
);
const EditorStage = lazy(() =>
  import("./features/editor/EditorStage").then((m) => ({ default: m.EditorStage })),
);
const DeliveryStage = lazy(() =>
  import("./features/delivery/DeliveryStage").then((m) => ({ default: m.DeliveryStage })),
);
const ExportModal = lazy(() =>
  import("./features/editor/ExportModal").then((m) => ({ default: m.ExportModal })),
);
const ModelCenterModal = lazy(() =>
  import("./features/models/ModelCenterModal").then((m) => ({ default: m.ModelCenterModal })),
);
const ConfirmJobModal = lazy(() =>
  import("./components/ConfirmJobModal").then((m) => ({ default: m.ConfirmJobModal })),
);
const BatchJobModal = lazy(() =>
  import("./components/BatchJobModal").then((m) => ({ default: m.BatchJobModal })),
);
const JobDrawer = lazy(() =>
  import("./components/JobDrawer").then((m) => ({ default: m.JobDrawer })),
);

/** Keeps a lazy modal mounted after first open so its close transition animates smoothly. */
function useHasOpened(open: boolean): boolean {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return opened;
}

export function App({ demo = false }: { demo?: boolean }) {
  useProductionLog();
  const workspace = useStudioStore((s) => s.workspace);
  const activeStage = useStudioStore((s) => s.activeStage);
  const activeEpisodeId = useStudioStore((s) => s.activeEpisodeId);
  const exportModalOpen = useStudioStore((s) => s.exportModalOpen);
  const modelCenterOpen = useStudioStore((s) => s.modelCenterOpen);
  const bootstrap = useStudioStore((s) => s.bootstrap);

  const hasPendingPlan = useAiGenerationStore((s) => Boolean(s.pendingPlan));
  const batchModalOpen = useAiGenerationStore((s) => s.batchModalOpen);
  const jobDrawerOpen = useAiGenerationStore((s) => s.jobDrawerOpen);

  const mountExportModal = useHasOpened(exportModalOpen);
  const mountModelCenter = useHasOpened(modelCenterOpen);
  const mountConfirmJob = useHasOpened(hasPendingPlan);
  const mountBatchJob = useHasOpened(batchModalOpen);
  const mountJobDrawer = useHasOpened(jobDrawerOpen);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    const client = getDesktopClient();
    return client.onFlushBeforeClose(() => {
      void flushPendingSaves()
        .then((ok) => client.notifyFlushComplete(ok))
        .catch(() => client.notifyFlushComplete(false));
    });
  }, []);

  useEffect(() => {
    if (!workspace) return;
    void import("./features/cast/CastStage");
    void import("./features/storyboard/StoryboardStage");
    void import("./features/editor/EditorStage");
  }, [workspace?.project.id]);

  // Only compute export readiness while ExportModal is open (retain last snapshot during exit animation)
  const lastReadinessRef = useRef<ReturnType<typeof evaluateEpisodeExportReadiness> | null>(null);
  const readiness = useMemo(() => {
    if (!workspace) {
      lastReadinessRef.current = null;
      return null;
    }
    if (!exportModalOpen) return lastReadinessRef.current;
    const next = evaluateEpisodeExportReadiness(workspace, activeEpisodeId);
    lastReadinessRef.current = next;
    return next;
  }, [workspace, activeEpisodeId, exportModalOpen]);

  const viewKey = workspace ? activeStage : "home";

  return (
    <StudioErrorBoundary>
      <StudioShell key={"studio-" + studioSessionToken()} demo={demo}>
        <StageContainer viewKey={viewKey}>
          <Suspense fallback={null}>
            {!workspace ? (
              <ProjectHome />
            ) : activeStage === "script" ? (
              <ScriptStage />
            ) : activeStage === "cast" ? (
              <CastStage />
            ) : activeStage === "storyboard" ? (
              <StoryboardStage />
            ) : activeStage === "delivery" && workspace.episodes.length >= 2 ? (
              <DeliveryStage />
            ) : (
              <EditorStage key={activeEpisodeId} />
            )}
          </Suspense>
        </StageContainer>
      </StudioShell>
      <Suspense key={"overlay-" + studioSessionToken()} fallback={null}>
        {mountExportModal && readiness && <ExportModal readiness={readiness} />}
        {mountModelCenter && <ModelCenterModal />}
        {mountConfirmJob && <ConfirmJobModal />}
        {mountBatchJob && <BatchJobModal />}
        {mountJobDrawer && <JobDrawer />}
      </Suspense>
    </StudioErrorBoundary>
  );
}
