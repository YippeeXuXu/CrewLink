import { createHash } from 'node:crypto'

import { MCP_CATALOG } from './mcp-catalog-data.js'
export { MCP_CATALOG, MCP_CATEGORIES } from './mcp-catalog-data.js'
const ref = name => `$CREWLINK_SECRET_${name}`

const invalid = message => Object.assign(new Error(message), { code: 'mcp/invalid' })
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 10)
const refsIn = value => [...JSON.stringify(value).matchAll(/\$CREWLINK_SECRET_([A-Z][A-Z0-9_]*)/g)].map(match => match[1])
const secretRefs = entry => [...new Set(refsIn([entry.url, entry.headers, entry.env, entry.args]))]

function text(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw invalid(`${label} must be non-empty text without NUL bytes.`)
  return value.trim()
}

function secretValue(value) {
  const clean = text(value, 'Secret')
  if (clean.length < 4 || clean.length > 16384) throw invalid('A secret must contain 4–16384 characters.')
  return clean
}

export function validateMcpUrl(value) {
  const raw = text(value, 'URL')
  let url
  try { url = new URL(raw) } catch { throw invalid('Enter a valid MCP URL.') }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) {
    throw invalid('MCP URLs require HTTPS, or HTTP on localhost / 127.0.0.1.')
  }
  if (url.username || url.password) throw invalid('Use secret-backed headers instead of URL login credentials.')
  // Secrets may be interpolated only in the path or query, never in the authority.
  if (/\$CREWLINK_SECRET_/i.test(url.host)) throw invalid('The MCP hostname cannot contain a secret reference.')
  return raw
}

export function sanitizeMcpName(value) {
  const raw = text(value, 'MCP name')
  let name = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (!name) name = `mcp-${digest(raw)}`
  if (!/^[a-z]/.test(name)) name = `mcp-${name}`
  if (name === 'github') name = 'github-mcp'
  if (name.length > 32) name = `${name.slice(0, 21).replace(/-+$/g, '')}-${digest(raw)}`
  return name
}

export function importSecretName(name, key) {
  const raw = `MCP_${name.toUpperCase().replace(/-/g, '_')}_${key.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`
  return raw.length <= 64 ? raw : `${raw.slice(0, 53)}_${digest(`${name}:${key}`).toUpperCase()}`
}

function stringMap(value, label) {
  if (value === undefined) return {}
  if (!isObject(value) || Object.values(value).some(item => typeof item !== 'string' || item.includes('\0'))) {
    throw invalid(`${label} must be an object containing text values without NUL bytes.`)
  }
  return { ...value }
}

function capabilityFields(body, name) {
  const protocol = body.transport ?? body.type ?? (body.url !== undefined ? 'streamable-http' : 'stdio')
  const transport = ['http','streamableHttp'].includes(protocol) ? 'streamable-http' : protocol
  const base = { kind: 'mcp', name, transport, approved: false }
  if (['streamable-http','sse'].includes(transport)) return { ...base, url: validateMcpUrl(body.url), headers: stringMap(body.headers, 'Headers') }
  if (transport !== 'stdio') throw invalid('MCP transport must be stdio, sse or streamable-http.')
  const command = text(body.command, 'Command')
  const args = body.args ?? []
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw invalid('Arguments must be a list of text values without NUL bytes.')
  return { ...base, command, args: [...args], env: stringMap(body.env, 'Environment') }
}

// Pending versions are deliberate migration metadata, never floating installs.
export function buildCatalogInstall(entry, values = {}, availableSecrets = []) {
  if (entry.versionStatus === 'pending' || entry.args?.some(arg => arg.includes('VERSION_PENDING'))) {
    throw Object.assign(new Error('Lock this catalog package to a reviewed version before installation.'), { code: 'mcp/version-unpinned' })
  }
  if (!isObject(values) || Object.values(values).some(value => typeof value !== 'string')) throw invalid('Values must contain text fields.')
  const available = new Set(availableSecrets)
  const secrets = []
  for (const field of entry.fields) {
    const value = Object.hasOwn(values, field.key) ? values[field.key] : ''
    if (!value.trim()) {
      if (field.required && !(field.secret && available.has(field.secretName))) throw invalid(`${field.key} is required.`)
      continue
    }
    if (field.secret) {
      secrets.push({ name: field.secretName, value: secretValue(value) })
      available.add(field.secretName)
    } else text(value, field.key)
  }
  const fill = value => value.replace(/\$\{([A-Z_]+)\}/g, (_match, key) => values[key].trim())
  const body = { ...entry }
  if (entry.args) body.args = entry.args.map(fill)
  if (entry.url) body.url = fill(entry.url)
  if (entry.headers) body.headers = Object.fromEntries(Object.entries(entry.headers).filter(([, value]) => refsIn(value).every(name => available.has(name))))
  return { capability: { ...capabilityFields(body, entry.name), description: entry.summary }, secrets }
}

export function parseMcpImport(body) {
  if (!isObject(body)) throw invalid('Provide an MCP configuration object.')
  let source = body
  if (Object.hasOwn(body, 'raw')) {
    if (typeof body.raw !== 'string') throw invalid('MCP JSON must be text.')
    try { source = JSON.parse(body.raw) } catch { throw invalid('Invalid MCP JSON.') }
  }
  if (!isObject(source)) throw invalid('MCP JSON must contain an object.')
  let servers
  if (Object.hasOwn(source, 'mcpServers')) {
    if (!isObject(source.mcpServers) || !Object.keys(source.mcpServers).length) throw invalid('mcpServers must contain at least one server.')
    servers = Object.entries(source.mcpServers)
  } else servers = [[source.name, source]]
  const names = new Set()
  const secretsByName = new Map()
  return servers.map(([rawName, server]) => {
    if (!isObject(server)) throw invalid('Each MCP server must be an object.')
    const name = sanitizeMcpName(rawName)
    if (names.has(name)) throw invalid('MCP names collide after normalization.')
    names.add(name)
    const capability = capabilityFields(server, name)
    const secrets = []
    for (const map of [capability.env, capability.headers].filter(Boolean)) {
      for (const [key, value] of Object.entries(map)) {
        if (!/KEY|TOKEN|SECRET|PASSWORD|AUTH|COOKIE/i.test(key) || !value.trim()) continue
        const bearer = map === capability.headers && /^authorization$/i.test(key) ? /^(Bearer\s+)(.*)$/i.exec(value) : null
        const credential = bearer ? bearer[2] : value
        if (credential.startsWith('$CREWLINK_SECRET_')) continue
        const secret = { name: importSecretName(name, key), value: secretValue(credential) }
        if (secretsByName.has(secret.name) && secretsByName.get(secret.name) !== secret.value) throw invalid('Imported secret names collide.')
        secretsByName.set(secret.name, secret.value)
        secrets.push(secret)
        map[key] = `${bearer ? bearer[1] : ''}${ref(secret.name)}`
      }
    }
    return { capability, secrets }
  })
}

