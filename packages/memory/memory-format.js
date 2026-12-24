export const MEMORY_LIMITS = Object.freeze({ entry: 300, main: 4000, topic: 16000, topics: 40 })

const metadata = /\s*\[((?:source|by|added):[^\[\]]*)\]\s*$/u
const indexHeading = /^##\s+Index\s*$/iu
const topicLink = /^\s*-\s+\[\[([^\]]+)\]\]\s*$/u

export function splitMeta(line) {
  const suffix = metadata.exec(line)
  const meta = {}
  if (suffix) {
    for (const field of suffix[1].split(';')) {
      const parsed = /^\s*(source|by|added):\s*(.*?)\s*$/u.exec(field)
      if (parsed) meta[parsed[1]] = parsed[2]
    }
  }
  return { text: (suffix ? line.slice(0, suffix.index) : line).trim(), meta }
}

export function formatEntry(text, meta = {}) {
  const fields = ['source', 'by', 'added'].flatMap(key => {
    const value = String(meta[key] ?? '').replace(/[;\[\]\s]+/gu, ' ').trim()
    return value ? [`${key}: ${value}`] : []
  })
  return fields.length ? `- ${text} [${fields.join('; ')}]` : `- ${text}`
}

export function cleanEntry(value) {
  const line = String(value ?? '').replace(/^\s*(?:[-*+]\s+)+/u, '').replace(/\s+/gu, ' ')
  return splitMeta(line).text
}

export function cleanTopic(value) {
  const topic = String(value ?? '').trim().replace(/^\[\[(.*)\]\]$/u, '$1')
    .replace(/\.md$/iu, '').trim().toLowerCase().replace(/\s+/gu, '-')
  if (topic === 'memory' || topic.length > 48 || !/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(topic)) return undefined
  return topic
}

export function parseMemory(text) {
  const lines = String(text ?? '').split(/\r?\n/u)
  while (lines.at(-1) === '') lines.pop()
  const index = lines.findIndex(line => indexHeading.test(line))
  const entries = []
  for (const [line, content] of lines.slice(0, index < 0 ? undefined : index).entries()) {
    const bullet = /^\s*[-*+]\s+(.+)$/u.exec(content)
    if (bullet && !topicLink.test(content)) entries.push({ line, ...splitMeta(bullet[1]) })
  }
  const links = index < 0 ? [] : lines.slice(index + 1).flatMap(line => {
    const name = cleanTopic(topicLink.exec(line)?.[1])
    return name ? [name] : []
  })
  return { lines, entries, links }
}

export function insertEntry(lines, entry) {
  const index = lines.findIndex(line => indexHeading.test(line))
  const body = lines.slice(0, index < 0 ? undefined : index)
  while (body.at(-1) === '') body.pop()
  if (body.length && !/^\s*[-*+]\s/u.test(body.at(-1))) body.push('')
  body.push(entry)
  return index < 0 ? body : [...body, '', ...lines.slice(index)]
}

export function addLink(lines, topic) {
  if (lines.some(line => topicLink.exec(line)?.[1] === topic)) return [...lines]
  const heading = lines.some(line => indexHeading.test(line)) ? [] : ['', '## Index']
  return [...lines, ...heading, `- [[${topic}]]`]
}

export function removeLink(lines, topic) {
  const index = lines.findIndex(line => indexHeading.test(line))
  return lines.filter((line, at) => index < 0 || at <= index || topicLink.exec(line)?.[1] !== topic)
}

export function normalized(text) {
  return String(text ?? '').trim().toLowerCase().replace(/\s+/gu, ' ')
}

export function matchEntries(entries, query) {
  const text = normalized(query)
  if (!text) return []
  const exact = entries.filter(entry => normalized(entry.text) === text)
  return exact.length ? exact : entries.filter(entry => normalized(entry.text).includes(text))
}

const pairs = word => [...word].slice(1).map((letter, i) => [...word][i] + letter)

export function queryTerms(query) {
  return [...new Set(normalized(query).match(/[\p{L}\p{N}]+/gu) ?? [])]
}

export function termScore(text, term) {
  const value = normalized(text)
  if (value.includes(term)) return 1
  const fragments = term.match(/\p{Script=Han}+|[^\p{Script=Han}]+/gu) ?? []
  const pieces = fragments.flatMap(word => /^\p{Script=Han}{2,}$/u.test(word) ? pairs(word) : [word])
  if (pieces.length < 2) return 0
  return 0.8 * pieces.filter(piece => value.includes(piece)).length / pieces.length
}

export { looksLikeKey, looksSecret } from './memory-keys.js'
