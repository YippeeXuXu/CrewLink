export const DEFAULT_COMPACTION = Object.freeze({
  enabled: true, lightPercent: 80, aiPercent: 85, model: null, targetMinPercent: 30, targetMaxPercent: 40,
});

export function validCompactionRatios({ lightPercent, aiPercent, targetMinPercent, targetMaxPercent }) {
  return [lightPercent, aiPercent, targetMinPercent, targetMaxPercent].every(Number.isSafeInteger) &&
    0 < targetMinPercent && targetMinPercent <= targetMaxPercent && targetMaxPercent < lightPercent &&
    lightPercent < aiPercent && aiPercent < 100;
}
