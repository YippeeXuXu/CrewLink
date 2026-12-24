// 记忆写入前的文本体检。
//
// looksLikeKey：一段文字里有没有密钥或令牌的形状。
// looksSecret：一段文字里有没有具体的口令、PIN、证件号、卡号——只是“提到密码”不算。
//
// 两个函数都只看入参这一段文字：不抛错、不做 IO、不留状态。

const LINKS = /\bhttps?:\/\/\S+/gi

// 常见密钥的固定开头；前缀之后还要求足够长的字符体，避免把普通单词当密钥。
const KEY_SHAPES = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bASIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bnpm_[A-Za-z0-9]{30,}/,
  /\bhf_[A-Za-z0-9]{30,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
]

// 切片写入落盘时的正则脱敏规则（覆盖 sk/pk/rk/gh*/xox*/AKIA/AIza/glpat/npm/hf）。
export const SECRET_SHAPE = /(?<![A-Za-z0-9_-])(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abpr]|glpat|npm|hf|AKIA|AIza)[-_][A-Za-z0-9_-]{12,}/g

export const scrubKeys = (text) => String(text ?? '').replace(SECRET_SHAPE, '[secret]')

// 诊断日志/报告脱敏规则。
export const MASK_RULES = [
  { find: /\bsk-[A-Za-z0-9_*.-]{6,}/g, mask: 'sk-[hidden]' },
  { find: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, mask: '[hidden]' },
  { find: /\bgithub_pat_[A-Za-z0-9_]{16,}/g, mask: '[hidden]' },
  { find: /\bAKIA[0-9A-Z]{16}\b/g, mask: '[hidden]' },
  { find: /\bxox[baprs]-[A-Za-z0-9-]{8,}/g, mask: '[hidden]' },
  { find: /\bAIza[A-Za-z0-9_-]{20,}/g, mask: '[hidden]' },
  { find: /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, mask: '[hidden]' },
  { find: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=*-]{8,}/gi, mask: '$1 [hidden]' },
  { find: /([?&#](?:token|access_token|api_key|apikey|key|secret|password)=)[^&\s"']+/gi, mask: '$1[hidden]' },
  { find: /(["']?(?:api[_-]?key|authorization|x-api-key|password|secret)["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi, mask: '$1[hidden]' },
]

// 另一种形状：先写“token / api key / bearer / credential”，后面紧跟一段长字符体。
const KEY_LABEL = /\b(?:api[ _-]?key|access[ _-]?key|secret[ _-]?key|auth[ _-]?token|token|bearer|credentials?)\b/i
const KEY_BODY = /^[\s:=]{0,8}[A-Za-z0-9._~+/-]{20,}/

export function looksLikeKey(text) {
  if (typeof text !== 'string' || !text) return false
  const plain = text.replace(LINKS, ' ')
  if (KEY_SHAPES.some(shape => shape.test(plain))) return true
  const label = KEY_LABEL.exec(plain)
  return Boolean(label && KEY_BODY.test(plain.slice(label.index + label[0].length)))
}

// 口令管理器的产品名不算“具体口令”。
const MANAGER = /^(?:1password|bitwarden|lastpass|keepass(?:xc)?|dashlane|nordpass|proton\s*pass|passbolt|vaultwarden|keepers?|password\s+manager)$/i
// 中文里紧跟在“密码”后面的虚词，说明这里不是具体值。
const GRAMMAR_START = /^(?:于|来|去|的|在|会|不|没|想|存|告|保|管|通|把|被|给|让|使|从|向|对|能|可|应|需|要)/
// 英文里跟在连接词后面的非值词。
const NON_VALUE = /^(?:required|needed|optional|unknown|manager|field|pad|policy|reset|changed|updated|set|wrong|forgotten)$/i

function isValue(candidate) {
  const value = String(candidate).replace(/^[「『"'`]+/, '').replace(/[」』"'`]+$/, '')
  if (!value) return false
  if (MANAGER.test(value)) return false
  if (GRAMMAR_START.test(value)) return false
  if (NON_VALUE.test(value)) return false
  return true
}

// 关键词 → 连接词 → 值：“password is hunter2”“pwd: x”“密码是 hunter2”。
const EN_GIVEN = /\b(?:password|passwd|passphrase|pwd|passcode)\b(?:[ \t]+(?:for|to|of)[ \t]+[A-Za-z0-9_.-]+(?:[ \t]+[A-Za-z0-9_.-]+){0,2})?[ \t]*(?:[:=]|[ \t]+(?:(?:was|were|is|are)[ \t]+)?(?:changed|set|updated|reset)[ \t]+to\b|[ \t]+(?:is|are|was|were|remains|remained)\b)[ \t]*[`'"]?([^\s`'",;，。；]{1,80})/i

// 值 → as → 关键词：“I use hunter2 as my password”。
const EN_AS = /\b(?:use|uses|using|used)[ \t]+([^\n]{1,80}?)[ \t]+as[ \t]+(?:my|your|our|the|a|an)[ \t]+(?:[A-Za-z][A-Za-z0-9_-]*[ \t]+){0,3}(?:password|passphrase|passcode|pin)\b(?!\s+(?:manager|field|pad|list|vault|policy|reset))/i

// 值 → for → 关键词：“Use 654321 for the PIN”。
const EN_FOR = /\b(?:use|uses|using|used)[ \t]+([^\n]{1,80}?)[ \t]+for[ \t]+(?:the|my|a|an)[ \t]*(?:password|passphrase|passcode|pin)\b(?!\s+(?:manager|field|pad|list))/i

const PIN_DIGITS = /\bPIN\b[^\n]{0,16}?\d{3,6}\b/
const CVV_DIGITS = /\b(?:CVV|CVC)\b[^\n]{0,16}?\d{3,4}\b/

// 中文：关键词 → 连接词 → 值。
const CN_GIVEN = /(?:密码|口令|验证码|身份证号?|护照号?|驾照号?|卡号|信用卡|银行卡)[^\n]{0,10}?(?:是|：|[:＝=]|还是|仍是)[ \t]*[「『"'`]?([^\s，。；、,;]{1,80})/
// 中文：“密码用 hunter2”。
const CN_USE_AFTER = /(?:密码|口令)\s*用\s*([^\s，。；、,;]{1,80})/
// 中文：“用 hunter2 当密码”“用 abc123 作为服务器密码”。
const CN_USE_BEFORE = /(?:用|使用)\s*([^\n，。；]{1,80}?)\s*(?:当|作为|作)\s*(?:我的|服务器|登录|root|管理员|这个)?\s*(?:密码|口令|验证码)/

// 具体号码：身份证、SSN、卡号、护照/驾照号。
const ID_18 = /(?:\b\d{6}[ -]?\d{8}[ -]?\d{3}[\dXx]\b|身份证(?:号(?:码)?)?\s*[:：是]?\s*(?:\d[ -]?){17}[\dX])/iu
const SSN = /\b\d{3}-\d{2}-\d{4}\b/
const CARD = /\b(?:\d{15,16}|\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{4}|\d{4}-\d{6}-\d{5}|(?:card|amex)\s*[:=]?\s*(?:\d[ -]?){14,18}\d)\b/iu
const DOC_ID = /\b[A-Z]{1,2}\d{7,8}\b/
const DL_ID = /\bdriver[’']s license\s*[:=]?\s*[a-z]\d{5,}\b/iu

export function looksSecret(text) {
  if (typeof text !== 'string' || !text) return false
  if (looksLikeKey(text)) return true
  const plain = text.replace(LINKS, ' ')
  if (ID_18.test(plain) || SSN.test(plain) || CARD.test(plain) || DOC_ID.test(plain) || DL_ID.test(plain)) return true
  if (PIN_DIGITS.test(plain) || CVV_DIGITS.test(plain)) return true
  for (const pattern of [EN_GIVEN, EN_AS, EN_FOR, CN_GIVEN, CN_USE_AFTER, CN_USE_BEFORE]) {
    const scan = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
    for (const hit of plain.matchAll(scan)) {
      if (isValue(hit[1])) return true
    }
  }
  return false
}
