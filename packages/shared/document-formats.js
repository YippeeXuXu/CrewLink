// Read support is independent of the smaller set of Office authoring formats.
export const documentTypes = Object.freeze({
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.pdf': 'application/pdf',
  '.xls': 'application/vnd.ms-excel',
  '.doc': 'application/msword',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.rtf': 'application/rtf',
  '.wps': 'application/vnd.ms-works',
  '.et': 'application/vnd.ms-excel',
  '.zip': 'application/zip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.eml': 'message/rfc822',
  '.ofd': 'application/ofd',
})

export const parseKind = extension => Object.hasOwn(documentTypes,extension) ? 'parse-' + extension.slice(1) : undefined

export function displayCell(entry) {
  const value = entry?.percent && Number.isFinite(entry.v)
    ? Number((entry.v * 100).toPrecision(15)) + '%' : String(entry?.v ?? '')
  const formula = entry?.f === undefined ? '' : '=' + entry.f + (entry.v === undefined ? '' : ' → ')
  return formula + value + (entry?.mark ?? '')
}

export const textExtension = /^\.(?:txt|md|markdown|mdx|csv|tsv|json[l5]?|jsonc|[cm]?[jt]s|[jt]sx|py|pyi|xml|html?|css|s[ac]ss|less|ya?ml|sql|sh|bash|zsh|ps1|ini|toml|conf|cfg|log|rst|tex|r|java|c|cpp|h|hpp|go|rs|swift|vue|svelte|rb|php|svg|ipynb|kt|kts|cs|dart|scala|lua|pl|m|mm|gradle|properties|bat|cmd|diff|patch|ndjson|graphql|proto|org|adoc|srt|vtt)$/i;

export const archiveExtension = /^\.(?:zip|rar|7z)$/i
export function archiveError(code) {
  if (code === 'doc/archive-encrypted' || code === 'doc/encrypted-document') return '文件已加密，请提供未加密的副本。'
  if (code === 'doc/archive-unsafe') return '压缩包内有不安全的路径、链接或重名文件，已停止读取。'
  if (code === 'doc/archive-limit' || code?.startsWith('doc/zip-') || code === 'doc/memory-limit')
    return '压缩包展开大小、压缩比或文件数量超过安全限制，请分包后重试。'
  if (code === 'doc/timeout') return '读取压缩包超时，请分包后重试。'
  if (code === 'doc/archive-missing') return '包内未找到该文件，请按目录中的完整文件名读取。'
  if (code === 'doc/archive-binary') return '包内该文件没有可直接读取的文档正文。'
  if (code?.startsWith('doc/worker-') || code === 'doc/queue-full') return '压缩包读取服务暂不可用，请稍后重试。'
  return '压缩包或包内文档已损坏、分卷不全或格式不受支持，请检查原件。'
}
