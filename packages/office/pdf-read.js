import { workerTextPage } from '../shared/text-page.js'
import { getDocumentProxy } from 'unpdf'

export const PDF_LIMITS = Object.freeze({
  maxInputBytes: 50 * 1024 * 1024,
  maxOutputChars: 500_000,
})
export const PDF_SCANNED_NOTICE = '该 PDF 为扫描件或无可选中文本层，暂不支持直接提取文字'
const normalizeCjkGlyphs = text => text.replace(/[\u2e80-\u2fff\uf900-\ufaff\u{2f800}-\u{2fa1f}]/gu, glyph => glyph.normalize('NFKC'))

/** Limit input bytes and retained text independently of the page count. */
export async function pdfExtractText(buffer, options = {}) {
  if (!(buffer instanceof Uint8Array)) throw new TypeError('PDF input must be a Buffer or Uint8Array')
  const limits = { ...PDF_LIMITS }
  for (const key of Object.keys(limits)) {
    if (options[key] === undefined) continue
    if (!Number.isSafeInteger(options[key]) || options[key] < 1) throw new TypeError(`Invalid ${key}`)
    limits[key] = Math.min(limits[key], options[key])
  }
  if (buffer.byteLength > limits.maxInputBytes) {
    throw Object.assign(new Error('PDF input budget exceeded'), { code: 'office/pdf-input-limit' })
  }
  // PDF.js can transfer/detach its input; never give it the caller's backing store.
  const pdf = await getDocumentProxy(new Uint8Array(buffer), {
    isEvalSupported: false, useWorkerFetch: false, disableFontFace: true, verbosity: 0,
  })
  let text = '', truncated = false, nonWhitespace = 0
  const pages = []
  const paged = !options.includePages && options.offset !== undefined
  const offset = options.offset ?? 0
  let totalChars = 0
  // Count the whole text layer while retaining only the requested window.
  const collect = piece => {
    const start = totalChars
    totalChars += piece.length
    if (totalChars > offset && start < offset + limits.maxOutputChars + 1)
      text += piece.slice(Math.max(0, offset - start), offset + limits.maxOutputChars + 1 - start)
  }
  try {
    const pageCount = pdf.numPages
    pages: for (let number = 1; number <= pageCount; number++) {
      const page = await pdf.getPage(number)
      const snapshot = options.includePages ? { number, text: '' } : null
      if (snapshot) pages.push(snapshot)
      const reader = page.streamTextContent().getReader()
      let finished = false
      try {
        if (number > 1 && paged) collect('\n')
        else if (number > 1 && text.length < limits.maxOutputChars) text += '\n'
        while (true) {
          const { value, done } = await reader.read()
          if (done) { finished = true; break }
          for (const item of value.items) {
            if (typeof item.str !== 'string') continue
            nonWhitespace += item.str.replace(/\s/g, '').length
            const piece = normalizeCjkGlyphs(item.str) + (item.hasEOL ? '\n' : '')
            if (paged) { collect(piece); continue }
            const remaining = limits.maxOutputChars - text.length
            const included = piece.slice(0, remaining)
            text += included
            if (snapshot) snapshot.text += included
            if (piece.length > remaining) { truncated = true; break pages }
          }
        }
        if (!paged && text.length === limits.maxOutputChars && number < pageCount) { truncated = true; break }
      } finally {
        if (!finished) await reader.cancel(new Error('PDF output budget reached'))
        reader.releaseLock()
        page.cleanup()
      }
    }
    // A deliberately tiny caller limit must not misclassify a text PDF as a scan.
    const isScannedLikely = pageCount > 0 && nonWhitespace === 0 && !truncated
    if (paged) {
      const page = workerTextPage(text, { limit: Math.min(options.limit ?? limits.maxOutputChars, limits.maxOutputChars) })
      const end = offset + page.text.length
      return { text: page.text, totalChars, offset, truncated: end < totalChars, nextOffset: end < totalChars ? end : null }
    }
    return { text, pageCount, truncated, isScannedLikely, ...(options.includePages ? { pages } : {}), ...(isScannedLikely ? { notice: PDF_SCANNED_NOTICE } : {}) }
  } finally {
    await pdf.destroy()
  }
}
