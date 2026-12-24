// The renderer, IPC schemas, runtime and profile import must accept the same records.
export const CHAT_LIMITS = Object.freeze({
  text: Number.MAX_SAFE_INTEGER, targets: Number.MAX_SAFE_INTEGER, attachments: 30, originalImageBytes: 50 * 1024 * 1024,
});
export const RELAY_LIMITS = Object.freeze({
  lightRuns: 12, reads: 10, lightReads: 4,
});
export const COORDINATION_MODES = Object.freeze(['direct', 'coordinator_summary', 'off']);
export const DEFAULT_COORDINATION_MODE = 'direct';
