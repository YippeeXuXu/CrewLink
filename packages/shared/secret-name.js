// 用户可能把变量写法、大小写、连字符一起贴进来：先抹平，再按名字规则校验。
export const normalizeName = (raw) => {
  let text = String(raw ?? '').trim()
  text = text.replace(/^\$env:/iu, '').replace(/^\$/u, '')
  text = text.replace(/^CREWLINK_SECRET_/iu, '')
  text = text.replace(/[^A-Za-z0-9]+/gu, '_')
  return text.replace(/^_+|_+$/gu, '').toUpperCase()
}
