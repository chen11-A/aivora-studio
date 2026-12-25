/**
 * v3.3 Spatial area IPC contract (owned exclusively by the spatial worktree).
 * Add channels to V33_SPATIAL_IPC_CHANNELS, methods to V33SpatialDesktopApi, and the
 * method -> channel mapping to V33_SPATIAL_INVOKE_SPEC. All three are spread into the
 * central contract automatically (ipc-contract.ts / ipc-bridge-spec.ts).
 */
export const V33_SPATIAL_IPC_CHANNELS = {} as const;

// eslint-disable-next-line @typescript-eslint/no-empty-interface, @typescript-eslint/no-empty-object-type
export interface V33SpatialDesktopApi {}

export const V33_SPATIAL_INVOKE_SPEC: {
  [K in keyof V33SpatialDesktopApi]: (typeof V33_SPATIAL_IPC_CHANNELS)[keyof typeof V33_SPATIAL_IPC_CHANNELS];
} = {};