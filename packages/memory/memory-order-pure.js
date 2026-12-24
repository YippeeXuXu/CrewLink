export const ORDER_LIMIT = 50
export const ORDER_VERSION = 1

const cleanIds = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string' && id !== '') : [])

export const blank = () => ({ version: ORDER_VERSION, bots: {} })

// Parses JSON text (or a decoded object); the caller owns file access.
export function readOrder(raw, warn) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return blank()
    const bots = parsed.bots !== null && typeof parsed.bots === 'object' && Array.isArray(parsed.bots) === false ? parsed.bots : {}
    const kept = Object.create(null)
    for (const [botId, entry] of Object.entries(bots)) {
      if (typeof botId !== 'string' || botId === '') continue
      if (entry === null || typeof entry !== 'object') continue
      const mode = entry.mode === 'manual' ? 'manual' : 'auto'
      const ids = cleanIds(entry.ids).slice(0, ORDER_LIMIT)
      kept[botId] = {
        mode,
        ids: mode === 'manual' ? ids : [],
        saved_at: typeof entry.saved_at === 'string' ? entry.saved_at : null,
      }
    }
    return { version: ORDER_VERSION, bots: kept }
  } catch (error) {
    // 坏文件按空处理：排序坏了不能连带整页打不开。
    warn?.('CrewLink memory order', error?.message ?? String(error))
    return blank()
  }
}

