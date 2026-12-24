export function providerModels(config = {}, removed = []) {
  return [...new Set([...(config.discoveredModels ?? []), ...(config.manualModels ?? []), ...removed])];
}
export function filterProviderModels(models, query = '', selectedOnly = false, removed = []) {
  const excluded = new Set(removed), needle = query.trim().toLocaleLowerCase();
  return models.filter(model => (!selectedOnly || !excluded.has(model)) && model.toLocaleLowerCase().includes(needle));
}
