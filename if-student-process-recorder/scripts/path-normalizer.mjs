/**
 * Deterministic cross-platform path normalization and pre-upload deduplication
 * for student process-record resources (100% aligned with `@xai/api-contract`).
 *
 * Zero external dependencies (Node.js >= 20).
 */
import { fail } from './auth-client.mjs'

export const PROCESS_RECORD_PATH_MAX_LENGTH = 2048
const PROCESS_RECORD_FILENAME_MAX_LENGTH = 512
const WINDOWS_DRIVE_PREFIX_RE = /^([A-Z]):\/(.*)$/i
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

export function hasNoControlChars(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1F || code === 0x7F) {
      return false
    }
  }
  return true
}

/**
 * Deterministic cross-platform path normalization (V5 §2.6).
 * Preserves case on non-drive path segments so POSIX filenames like README.md vs readme.md never collide.
 */
export function normalizeProcessRecordPath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw fail('Process record path must be a string', 'invalid_input')
  }

  const trimmed = rawPath.trim().normalize('NFC')
  if (trimmed.length === 0 || trimmed.length > PROCESS_RECORD_PATH_MAX_LENGTH || !hasNoControlChars(trimmed)) {
    throw fail('Process record path is empty, too long, or contains control characters', 'invalid_input')
  }

  let slashNormalized = trimmed.replaceAll('\\', '/')
  const isUnc = /^\/\/[^/]/.test(slashNormalized)
  if (isUnc) {
    slashNormalized = `//${slashNormalized.slice(2).replace(/\/{2,}/g, '/')}`
  }
  else {
    slashNormalized = slashNormalized.replace(/\/{2,}/g, '/')
  }

  if (slashNormalized.endsWith('/')) {
    throw fail('Process record path cannot be a pure directory path', 'invalid_input')
  }

  let rootPrefix = ''
  let remainder = slashNormalized

  if (isUnc) {
    const uncParts = slashNormalized.slice(2).split('/')
    const server = uncParts[0]
    const share = uncParts[1]
    if (!server || !share || server === '.' || server === '..' || share === '.' || share === '..' || uncParts.length < 3) {
      throw fail('UNC process record path must include server, share, and file segments', 'invalid_input')
    }
    rootPrefix = `//${server}/${share}/`
    remainder = uncParts.slice(2).join('/')
  }
  else {
    const driveMatch = WINDOWS_DRIVE_PREFIX_RE.exec(slashNormalized)
    if (driveMatch) {
      rootPrefix = `${driveMatch[1].toLowerCase()}:/`
      remainder = driveMatch[2]
    }
    else if (/^[A-Z]:$/i.test(slashNormalized)) {
      throw fail('Process record path cannot be a bare drive path', 'invalid_input')
    }
    else if (slashNormalized.startsWith('/')) {
      rootPrefix = '/'
      remainder = slashNormalized.slice(1)
    }
  }

  const rawSegments = remainder.split('/')
  const lastRawSegment = rawSegments[rawSegments.length - 1]
  if (lastRawSegment === '.' || lastRawSegment === '..') {
    throw fail('Process record path cannot be a pure directory path', 'invalid_input')
  }

  const resolvedSegments = []
  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') {
      continue
    }
    if (segment === '..') {
      if (resolvedSegments.length > 0 && resolvedSegments[resolvedSegments.length - 1] !== '..') {
        resolvedSegments.pop()
      }
      else if (rootPrefix === '') {
        resolvedSegments.push('..')
      }
      else if (isUnc) {
        throw fail('UNC process record path cannot traverse above share root', 'invalid_input')
      }
      continue
    }
    resolvedSegments.push(segment)
  }

  if (resolvedSegments.length === 0) {
    throw fail('Process record path cannot resolve to a pure directory path', 'invalid_input')
  }

  const lastSegment = resolvedSegments[resolvedSegments.length - 1]
  if (lastSegment === '.' || lastSegment === '..' || lastSegment.length > PROCESS_RECORD_FILENAME_MAX_LENGTH) {
    throw fail('Process record path must end with a valid file name', 'invalid_input')
  }

  const normalized = `${rootPrefix}${resolvedSegments.join('/')}`
  if (normalized.length > PROCESS_RECORD_PATH_MAX_LENGTH) {
    throw fail('Normalized process record path exceeds maximum length', 'invalid_input')
  }

  return normalized
}

export function extractProcessRecordFileName(normalizedPath) {
  const index = normalizedPath.lastIndexOf('/')
  const fileName = index >= 0 ? normalizedPath.slice(index + 1) : normalizedPath
  if (!fileName || fileName === '.' || fileName === '..') {
    throw fail('Process record path does not contain a valid file name', 'invalid_input')
  }
  return fileName
}

/**
 * Local pre-upload deduplication for a single draft/commit request:
 * - Same `normalizedPath` + same SHA-256: keep 1 entry.
 * - Same `normalizedPath` + different SHA-256: throw `PROCESS_RECORD_CONFLICTING_PATH_IN_REQUEST`.
 * - Different `normalizedPath` + same SHA-256: keep all path entries in `entries` so each
 *   generates its own mapping row reusing the same `fileObjectId`, while `uniqueFiles`
 *   lists each unique SHA-256 only once so physical bytes are uploaded at most once.
 */
export function deduplicateProcessRecordAttachments(items = []) {
  if (!Array.isArray(items)) {
    throw fail('附件列表必须为数组', 'invalid_input')
  }

  const byNormalizedPath = new Map()
  const uniqueBySha256 = new Map()

  for (const item of items) {
    if (!item || typeof item !== 'object') {
      throw fail('附件条目必须为对象', 'invalid_input')
    }
    const rawSourcePath = item.sourcePath
    const normalizedPath = normalizeProcessRecordPath(rawSourcePath)
    const fileName = extractProcessRecordFileName(normalizedPath)
    const sourcePath = rawSourcePath.trim().normalize('NFC')
    const rawSha = typeof item.contentSha256 === 'string' ? item.contentSha256.trim().toLowerCase() : ''
    if (!SHA256_HEX_RE.test(rawSha)) {
      throw fail(`附件 "${sourcePath}" 的 SHA-256 摘要格式无效`, 'invalid_input')
    }

    const existingPathEntry = byNormalizedPath.get(normalizedPath)
    if (existingPathEntry) {
      if (existingPathEntry.contentSha256 !== rawSha) {
        throw fail(
          `同一次上传请求内存在规范化路径冲突但内容不同的资源: ${normalizedPath}`,
          'PROCESS_RECORD_CONFLICTING_PATH_IN_REQUEST',
          { normalizedPath },
        )
      }
      continue
    }

    const entry = {
      ...item,
      sourcePath,
      normalizedPath,
      fileName,
      contentSha256: rawSha,
    }
    byNormalizedPath.set(normalizedPath, entry)

    if (!uniqueBySha256.has(rawSha)) {
      uniqueBySha256.set(rawSha, entry)
    }
  }

  const entries = [...byNormalizedPath.values()]
  const uniqueFiles = [...uniqueBySha256.values()]
  return {
    entries,
    uniqueFiles,
    uniqueSha256s: uniqueFiles.map(file => file.contentSha256),
  }
}
