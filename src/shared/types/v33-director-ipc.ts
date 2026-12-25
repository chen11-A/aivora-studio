/**
 * v3.3 Director area IPC contract (owned exclusively by the director worktree).
 * Add channels to V33_DIRECTOR_IPC_CHANNELS, methods to V33DirectorDesktopApi, and the
 * method -> channel mapping to V33_DIRECTOR_INVOKE_SPEC. All three are spread into the
 * central contract automatically (ipc-contract.ts / ipc-bridge-spec.ts).
 */
export const V33_DIRECTOR_IPC_CHANNELS = {} as const;

// eslint-disable-next-line @typescript-eslint/no-empty-interface, @typescript-eslint/no-empty-object-type
export interface V33DirectorDesktopApi {}

export const V33_DIRECTOR_INVOKE_SPEC: {
  [K in keyof V33DirectorDesktopApi]: (typeof V33_DIRECTOR_IPC_CHANNELS)[keyof typeof V33_DIRECTOR_IPC_CHANNELS];
} = {};