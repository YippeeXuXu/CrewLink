import { queryTerms, termScore } from './memory-format.js'

function parseAnswer(value) {
  try {
    const text = String(value ?? '').trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, '$1')
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function parseAsk(value) {
  const answer = parseAnswer(value)
  return {
    reply: String(answer?.reply ?? value ?? ''),
    changes: Array.isArray(answer?.changes) ? answer.changes : [],
  }
}

function isChange(change) {
  if (!change || typeof change !== 'object' || Array.isArray(change)) return false
  const { op, entry, text, team, topic } = change
  if (team !== undefined && typeof team !== 'boolean') return false
  if (topic !== undefined && typeof topic !== 'string') return false
  if (op !== 'remove' && (typeof text !== 'string' || !text.trim())) return false
  return op === 'add' || (['edit', 'remove'].includes(op) && /^[1-9]\d*$/u.test(String(entry)))
}

export function parseReview(value) {
  const answer = parseAnswer(value)
  if (!Array.isArray(answer?.changes)) return undefined
  const result = { changes: [], leftOut: [] }
  for (const change of answer.changes) result[isChange(change) ? 'changes' : 'leftOut'].push(change)
  return result
}

export function writtenIn(lines, fallback) {
  const runs = lines.join(' ').match(/\p{Script=Han}+|[a-z]{2,}/giu) ?? []
  const han = runs.filter(run => /^\p{Script=Han}/u.test(run))
  const latin = runs.length - han.length
  const characters = han.join('').length
  if (characters >= Math.max(3, latin)) return 'Chinese (简体中文)'
  if (!characters && latin) return 'English'
  return fallback
}

export function reviewEntries(own, team, budget = 16000, about = '', primary = 'own') {
  const numbered = []
  const topics = []
  const terms = queryTerms(about)
  for (const [scope, files] of [[primary, own], ['team', team]]) {
    for (const file of files) {
      for (const entry of file.entries) {
        const item = { ...entry, scope, file }
        if (file.topic) topics.push(item)
        else {
          numbered.push(item)
          budget -= entry.text.length
        }
      }
    }
  }
  const rank = entry => terms.reduce((total, term) => total + termScore(entry.text, term), 0)
  const ranked = topics.map(entry => ({ entry, relevance: rank(entry) }))
  ranked.sort((a, b) => b.relevance - a.relevance || String(b.entry.meta.added ?? '').localeCompare(String(a.entry.meta.added ?? '')))
  let left = 0
  for (const { entry } of ranked) {
    if (entry.text.length > budget) left += 1
    else {
      numbered.push(entry)
      budget -= entry.text.length
    }
  }
  return { numbered, left }
}

export const numberedText = entries => entries.map((entry, i) => `[${i + 1}] (${entry.scope}${entry.file.topic ? ` · [[${entry.file.topic}]]` : ''}) ${entry.text}`).join('\n') || '(none yet)'

