/**
 * v3.3 Safety area IPC contract (owned exclusively by the safety worktree).
 * Add channels to V33_SAFETY_IPC_CHANNELS, methods to V33SafetyDesktopApi, and the
 * method -> channel mapping to V33_SAFETY_INVOKE_SPEC. All three are spread into the
 * central contract automatically (ipc-contract.ts / ipc-bridge-spec.ts).
 */
export const V33_SAFETY_IPC_CHANNELS = {} as const;

// eslint-disable-next-line @typescript-eslint/no-empty-interface, @typescript-eslint/no-empty-object-type
export interface V33SafetyDesktopApi {}

export const V33_SAFETY_INVOKE_SPEC: {
  [K in keyof V33SafetyDesktopApi]: (typeof V33_SAFETY_IPC_CHANNELS)[keyof typeof V33_SAFETY_IPC_CHANNELS];
} = {};