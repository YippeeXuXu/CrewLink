import { createHash, randomUUID } from 'node:crypto';
import { MCP_CATALOG, parseMcpImport, validateMcpUrl } from '../packages/integrations/mcp-catalog-pure.js';
import { CrewLinkError } from '../packages/core/contracts/actor.mjs';

const keyFor = id => `mcp.${createHash('sha256').update(id).digest('hex').slice(0, 40)}`;
// The entire payload (including imported arguments and URL query credentials) is encrypted.
// Renderer-visible metadata contains only status and field presence, never saved field values.
export function createMcpSettings({ secretService, read, write }) {
  function commit(rows) {
    const previous = rows.map(({ metadata }) => [keyFor(metadata.id), secretService.get(keyFor(metadata.id))]);
    const next = [...read()];
    try {
      for (const { metadata, config } of rows) {
        metadata.revision = randomUUID();
        const serialized = JSON.stringify(config);
        if (serialized.length > 16384) throw new CrewLinkError('mcp/config-too-large');
        secretService.set(keyFor(metadata.id), serialized);
        const index = next.findIndex(item => item.id === metadata.id);
        if (index < 0) next.push(metadata); else next[index] = metadata;
      }
      write(next);
    } catch (error) {
      for (const [key, value] of previous) { if (value === null) secretService.delete(key); else secretService.set(key, value); }
      throw error;
    }
    return rows.map(row => row.metadata);
  }
  // Retired catalog rows stay in the original settings for migration. Never activate a pending package.
  return {
    revision: id => read().find(row=>row.id===id)?.revision,
    list: () => read().filter(row => row.id.startsWith('import-') || MCP_CATALOG.some(item => item.id === row.id))
      .map(({ id, title, transport, enabled, configuredFields }) => ({ id, title, transport, enabled, configuredFields })),
    save({ id, values, enabled }) {
      const entry = MCP_CATALOG.find(item => item.id === id), old = read().find(item => item.id === id);
      if (!entry && (!old || !id.startsWith('import-'))) throw new CrewLinkError('mcp/not-found');
      const stored = secretService.get(keyFor(id));
      const config = stored ? JSON.parse(stored) : { values: {} };
      if (!entry && !config.capability) throw new CrewLinkError('mcp/missing-field');
      const fields = entry?.fields ?? [];
      if (Object.keys(values).some(key => !fields.some(field => field.key === key)) || Object.values(values).some(value => typeof value !== 'string' || value.includes('\0'))) throw new CrewLinkError('mcp/invalid');
      config.values = { ...config.values, ...Object.fromEntries(Object.entries(values).filter(([, value]) => value.trim())) };
      if (fields.some(field => field.required && !config.values[field.key]?.trim())) throw new CrewLinkError('mcp/missing-field');
      if (config.values.URL) validateMcpUrl(config.values.URL);
      const metadata = { id, title: entry?.title ?? old.title, transport: entry?.transport ?? config.capability?.transport, enabled, configuredFields: Object.keys(config.values) };
      return commit([{ metadata, config }])[0];
    },
    importConfig({ raw }) {
      let source;
      try { source = /^https?:\/\//i.test(raw.trim()) ? { name: new URL(raw.trim()).hostname, url: raw.trim() } : JSON.parse(raw); }
      catch { throw new CrewLinkError('mcp/invalid'); }
      const installs = parseMcpImport(source);
      if (installs.length > 30) throw new CrewLinkError('mcp/config-too-large');
      // Imports never overwrite a catalog item or an existing connection silently.
      const used = new Set([...MCP_CATALOG, ...read()].map(item => item.id));
      return commit(installs.map(config => {
        const base = `import-${config.capability.name}`; let id = base, index = 2;
        while (used.has(id)) id = `${base}-${index++}`;
        used.add(id);
        return { config, metadata: { id, title: config.capability.name, transport: config.capability.transport, enabled: false, configuredFields: [] } };
      }));
    },
  };
}
