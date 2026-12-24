export const MAX_ZIP_ENTRIES = 2000;
// A 500-slide deck can contain four parts per slide (slide, notes, two
// relationship files) plus presentation, layout, master and theme parts.
export const MAX_PPTX_ENTRIES = 4 * 500 + 64;
export const MAX_ZIP_ENTRY_BYTES = 20 * 1024 * 1024;
export const MAX_ZIP_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_PNG_DIMENSION = 4096;
export const MAX_PNG_PIXELS = 16_777_216;
export const WORKER_MAX_RSS_BYTES = 384 * 1024 * 1024;
export const WORKER_TIMEOUT_MS = 15_000;
export const MAX_CONCURRENT_PARSES = 2;
export const DOC_PROTOCOL_VERSION = 1;
// Request: {version, id, kind, data:Uint8Array, extension?, filename?, options?}
// Response: {version, id, ok:true, result} | {version, id, ok:false, error:{code}}
// zip-inventory returns only metadata. parse-zip includes bounded previews. The extension
// map in shared/document-formats.js drives parse-office-auto and compact parse-office-text.
