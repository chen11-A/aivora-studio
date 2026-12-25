/**
 * v3.3 Export area IPC contract (owned exclusively by the export worktree).
 * Add channels to V33_EXPORT_IPC_CHANNELS, methods to V33ExportDesktopApi, and the
 * method -> channel mapping to V33_EXPORT_INVOKE_SPEC. All three are spread into the
 * central contract automatically (ipc-contract.ts / ipc-bridge-spec.ts).
 */
export const V33_EXPORT_IPC_CHANNELS = {} as const;

// eslint-disable-next-line @typescript-eslint/no-empty-interface, @typescript-eslint/no-empty-object-type
export interface V33ExportDesktopApi {}

export const V33_EXPORT_INVOKE_SPEC: {
  [K in keyof V33ExportDesktopApi]: (typeof V33_EXPORT_IPC_CHANNELS)[keyof typeof V33_EXPORT_IPC_CHANNELS];
} = {};