// group_relay 的结算结果要变回群里的对话行：实时聊天（client/cells.js）与历史
// 分页（host/parts.js）共用这份读法，行序与界面上看到的一致。

// 结果 JSON 里，这一轮的发言数组挂在 "replies" 下。
const RELAY_LIST = /"replies"\s*:\s*\[/
// 压缩把长工具结果中间剪掉时会留下这个标记；标记里的 "]" 不能被当成数组结尾。
const PRUNE_MARKER = /\[\.\.\. tool result middle pruned \.\.\.\]/

// at 落在字符串的起始引号上，返回它收尾之后的第一个位置。
// 反斜杠转义的字符成对跳过，字符串里的括号与引号都不参与结构判断。
const stringEnd = (text, at) => {
  for (let i = at + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1
    else if (text[i] === '"') return i + 1
  }
  return text.length
}

// 从开括号处找配对的闭括号；找不到（内容被剪断）返回 -1。
const matchBracket = (text, start, opener, closer) => {
  let depth = 0
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '"') { i = stringEnd(text, i) - 1; continue }
    if (ch === opener) depth += 1
    else if (ch === closer) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

// 数组内容里，深度 0 的 "]" 就是数组收尾；片段被剪断时没有收尾。
const arrayClose = (text) => {
  let depth = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '"') { i = stringEnd(text, i) - 1; continue }
    if (ch === '[') depth += 1
    else if (ch === ']') {
      if (depth === 0) return i
      depth -= 1
    }
  }
  return -1
}

// 一段文本里能完整读出的对象；剪断处的半个对象读不出，跳过。
const readObjects = (text, from, to) => {
  const found = []
  let at = text.indexOf('{', from)
  while (at !== -1 && at < to) {
    const end = matchBracket(text, at, '{', '}')
    if (end === -1) break
    try { found.push(JSON.parse(text.slice(at, end + 1))) } catch { /* 半个对象 */ }
    at = text.indexOf('{', end + 1)
  }
  return found
}

// 完整 JSON 就整份读；被剪断过就尽量救回还完整的发言，并标记 broken。
export function parseReplies(text) {
  try {
    const parsed = JSON.parse(text)
    return { replies: parsed.replies ?? [], broken: false }
  } catch { /* 走抢救路径 */ }
  const list = RELAY_LIST.exec(text)
  if (list === null) return { replies: [], broken: true }
  const open = list.index + list[0].length - 1
  const replies = []
  const pieces = text.slice(open + 1).split(PRUNE_MARKER)
  pieces.forEach((piece, index) => {
    const first = piece.indexOf('{"')
    if (first === -1) return
    const close = index === pieces.length - 1 ? arrayClose(piece) : -1
    replies.push(...readObjects(piece, first, close === -1 ? piece.length : close))
  })
  return { replies, broken: true }
}

// 同一成员连着说的几条（都没带 kind）并成一块，挂在它的名字下；块的时间与耗时
// 跟着最后一条走。
export function stackReplies(replies) {
  const blocks = []
  for (let index = 0; index < replies.length; index += 1) {
    const reply = replies[index]
    const last = blocks[blocks.length - 1]
    const plain = reply.kind === undefined
    const sameSpeaker = plain && last !== undefined && last.reply.kind === undefined
      && last.reply.botId === reply.botId
    if (sameSpeaker) {
      last.texts.push(reply.text)
      last.time = reply.time
      last.duration = reply.duration
      continue
    }
    blocks.push({ reply, index, texts: plain ? [reply.text] : [], time: reply.time, duration: reply.duration })
  }
  return blocks
}
