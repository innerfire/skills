#!/usr/bin/env node
/**
 * Student process-record CLI (`if-student-process-recorder`).
 * Zero external runtime dependencies (Node.js >= 20).
 */
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { chmod, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { isUtf8 } from 'node:buffer'
import { pathToFileURL } from 'node:url'
import {
  ROLE_PROFILE,
  clearSession,
  executeRequest,
  fail,
  getSession,
  isSessionExpired,
  loadRuntimeConfig,
  loginProject,
  redact,
  saveProjectConfig,
} from './auth-client.mjs'
import {
  deduplicateProcessRecordAttachments,
  extractProcessRecordFileName,
  hasNoControlChars,
  normalizeProcessRecordPath,
} from './path-normalizer.mjs'

export const MAX_TRANSCRIPT_BYTES = 10 * 1024 * 1024
export const MAX_SINGLE_ATTACHMENT_BYTES = 50 * 1024 * 1024
const TRANSCRIPT_EXTENSIONS = new Set(['.md', '.markdown'])
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._~-]{1,128}$/
const TARGET_TYPES_FOR_LIST = new Set(['all', 'schedule_milestone', 'practice_milestone'])
const TARGET_TYPES_FOR_UPLOAD = new Set(['schedule_milestone', 'practice_milestone'])
const FORBIDDEN_SUBMISSION_KEYS = new Set([
  'submissionid',
  'submissionversionid',
  'reportsubmissionid',
  'submission',
  'submissionversion',
  'reportsubmission',
  'submission_id',
  'submission_version_id',
  'report_submission_id',
])
const FORBIDDEN_SUBMISSION_CANONICAL_KEYS = new Set([
  'submissionid',
  'submissionversionid',
  'reportsubmissionid',
  'submission',
  'submissionversion',
  'reportsubmission',
])
const FORBIDDEN_STORAGE_KEYS = new Set(['prefix', '_objectkey', 'objectkey'])

const MIME_BY_EXT = Object.freeze({
  '.bmp': 'image/bmp',
  '.c': 'text/plain',
  '.conf': 'text/plain',
  '.cpp': 'text/plain',
  '.css': 'text/css',
  '.csv': 'text/csv',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.gif': 'image/gif',
  '.go': 'text/plain',
  '.h': 'text/plain',
  '.hpp': 'text/plain',
  '.htm': 'text/html',
  '.html': 'text/html',
  '.ini': 'text/plain',
  '.java': 'text/plain',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.jsx': 'text/plain',
  '.log': 'text/plain',
  '.markdown': 'text/markdown',
  '.md': 'text/markdown',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.py': 'text/x-python',
  '.rs': 'text/plain',
  '.scss': 'text/css',
  '.sql': 'application/sql',
  '.svg': 'image/svg+xml',
  '.toml': 'application/toml',
  '.ts': 'text/plain',
  '.tsv': 'text/tab-separated-values',
  '.tsx': 'text/plain',
  '.txt': 'text/plain',
  '.webp': 'image/webp',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.zip': 'application/zip',
})

const HELP = `学生过程记录（if-student-process-recorder）

node record.mjs config [--json]
node record.mjs config set [--url <cmsOrigin>] [--casdoor <casdoorOrigin>] [--client-id <id>] [--relay-start-url <url>] [--relay-callback-url <url>] [--clear-relay] [--json]
node record.mjs login [--url <cmsOrigin>] [--casdoor <casdoorOrigin>] [--client-id <id>] [--no-open] [--json]
node record.mjs whoami [--no-login] [--no-open] [--json]
node record.mjs logout [--json]
node record.mjs targets list [--only-open] [--target-type all|schedule_milestone|practice_milestone] [--no-login] [--no-open] [--json]
node record.mjs upload (--target <json> | [--target-type schedule_milestone|practice_milestone] --milestone-id <uuid> [--schedule-id <uuid>] [--snapshot-id <uuid>] [--practice-checklist-id <uuid>] [--practice-task-id <uuid>]) --session-id <id> --transcript <path.md> [--attachment <path> ...] [--resource '{"localPath":"...","sourcePath":"..."}' ...] [--idempotency-key <key>] [--timeout-ms <ms>] [--yes] [--json]
node record.mjs draft show (--target <json> | [--target-type schedule_milestone|practice_milestone] --milestone-id <uuid> [--schedule-id <uuid>] [--snapshot-id <uuid>] [--practice-checklist-id <uuid>] [--practice-task-id <uuid>]) --session-id <id> [--no-login] [--no-open] [--timeout-ms <ms>] [--json]
node record.mjs draft discard (--target <json> | [--target-type schedule_milestone|practice_milestone] --milestone-id <uuid> [--schedule-id <uuid>] [--snapshot-id <uuid>] [--practice-checklist-id <uuid>] [--practice-task-id <uuid>]) --session-id <id> [--no-login] [--no-open] [--timeout-ms <ms>] [--json]

说明：
- 凭据按角色独立存放于 ~/.config/innerfire-auth-cli/projects/xai-student-process/session.json (0600)
- 回环监听仅绑定 127.0.0.1:0/callback（正则 ^http://127\\.0\\.0\\.1:\\d+/callback$），绝不打印裸 Token
- 同 (userId, milestoneId, sessionId) 再次 upload 将直接覆盖未提交草稿（未提交前不影响已发布正式版）；同一本地 sessionId 切换不同里程碑按 (userId, milestoneId, sessionId) 独立留档互不干扰
- 双维度预检：.md 内容未变（precheck.transcriptMatched === true）时跳过 .md 字节重传（JSON reuseLatestTranscriptSha256 模式，遇 409 hash mismatch 自动回退 multipart 原样上传）；仅附件变化时不升 .md 版本号，均无变化时 --yes 提交短路返回 unchanged=true
- upload 默认仅做草稿上传与对比预览；仅当显式传入 --yes 时才执行 POST /v1/student/process-records/commits
- draft show / draft discard 用于中断恢复查看与主动放弃未提交草稿（放弃草稿绝不影响已发布正式 .md 与资源映射）
- 严禁绑定任何 submissionId / course_report / 父日程 / 整个实践清单，严禁提交局部文本 delta，绝不改写本地 .md 文件
`

function isForbiddenSubmissionFlagName(rawKey) {
  const lowered = String(rawKey ?? '').trim().toLowerCase()
  const canonical = lowered.replace(/[-_]/g, '')
  return FORBIDDEN_SUBMISSION_KEYS.has(lowered) || FORBIDDEN_SUBMISSION_CANONICAL_KEYS.has(canonical)
}

function assertNoForbiddenKeysInValue(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenKeysInValue(item, seen)
    return
  }
  for (const [key, nested] of Object.entries(value)) {
    const lowered = key.trim().toLowerCase()
    if (FORBIDDEN_SUBMISSION_KEYS.has(lowered)) {
      throw fail('过程记录仅支持绑定具体里程碑，禁止携带或绑定作业提交标识', 'PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN')
    }
    if (FORBIDDEN_STORAGE_KEYS.has(lowered)) {
      throw fail('存储路径字段由服务端控制，禁止客户端传入', 'invalid_input')
    }
    assertNoForbiddenKeysInValue(nested, seen)
  }
}

function parseFlags(argv) {
  const flags = {
    attachments: [],
    resources: [],
  }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      throw fail(`无法识别参数 ${token}`, 'invalid_input')
    }

    const eqIdx = token.indexOf('=')
    const key = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2)
    const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined

    if (isForbiddenSubmissionFlagName(key)) {
      throw fail('过程记录仅支持绑定具体里程碑，禁止携带或绑定作业提交标识', 'PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN')
    }

    if (key === 'no-open' && inlineValue === undefined) {
      flags.noOpen = true
      continue
    }
    if (key === 'no-login' && inlineValue === undefined) {
      flags.noLogin = true
      continue
    }
    if (key === 'clear-relay' && inlineValue === undefined) {
      flags.clearRelay = true
      continue
    }
    if (key === 'only-open' && inlineValue === undefined) {
      flags.onlyOpen = true
      continue
    }
    if (key === 'yes' && inlineValue === undefined) {
      flags.yes = true
      continue
    }
    if ((key === 'course-report' || key === 'report' || key === 'schedule-only' || key === 'checklist-only') && inlineValue === undefined) {
      throw fail('过程记录仅支持绑定课程日程或实践清单下的具体里程碑，禁止绑定实验报告或非里程碑目标', 'PROCESS_RECORD_TARGET_INVALID')
    }

    let value = inlineValue
    if (value === undefined) {
      const next = argv[i + 1]
      if (next == null || next.startsWith('--')) {
        throw fail(`缺少 --${key} 的值`, 'invalid_input')
      }
      i += 1
      value = next
    }

    if (key === 'url') flags.cmsUrl = value
    else if (key === 'casdoor') flags.casdoorOrigin = value
    else if (key === 'client-id') flags.clientId = value
    else if (key === 'relay-start-url') flags.relayStartUrl = value
    else if (key === 'relay-callback-url') flags.relayPublicCallbackUrl = value
    else if (key === 'project-key') flags.projectKey = value
    else if (key === 'only-open') {
      if (value === 'true') flags.onlyOpen = true
      else if (value === 'false') flags.onlyOpen = false
      else throw fail('--only-open 仅支持 true 或 false', 'invalid_input')
    }
    else if (key === 'target-type') flags.targetType = value
    else if (key === 'target') flags.targetJson = value
    else if (key === 'milestone-id') flags.milestoneId = value
    else if (key === 'schedule-id' || key === 'parent-schedule-id') flags.parentScheduleId = value
    else if (key === 'snapshot-id' || key === 'schedule-snapshot-id') flags.scheduleSnapshotId = value
    else if (key === 'practice-checklist-id' || key === 'parent-practice-checklist-id') flags.parentPracticeChecklistId = value
    else if (key === 'practice-task-id') flags.practiceTaskId = value
    else if (key === 'session-id') flags.sessionId = value
    else if (key === 'transcript' || key === 'md') flags.transcriptPath = value
    else if (key === 'attachment') flags.attachments.push(value)
    else if (key === 'resource') flags.resources.push(value)
    else if (key === 'idempotency-key') flags.idempotencyKey = value
    else if (key === 'timeout-ms') {
      if (!/^\d+$/.test(value)) {
        throw fail('--timeout-ms 必须为正整数毫秒', 'invalid_input')
      }
      const ms = Number.parseInt(value, 10)
      if (!Number.isSafeInteger(ms) || ms <= 0) {
        throw fail('--timeout-ms 必须为正整数毫秒', 'invalid_input')
      }
      flags.requestTimeoutMs = ms
    }
    else {
      throw fail(`无法识别参数 --${key}`, 'invalid_input')
    }
  }
  return flags
}

export function parseArgs(argv = []) {
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    return { command: 'help' }
  }
  const [command, sub, ...rest] = argv
  if (command === 'config') {
    if (sub === 'set') return { command: 'config-set', ...parseFlags(rest) }
    return { command: 'config', ...parseFlags(argv.slice(1)) }
  }
  if (command === 'login') return { command: 'login', ...parseFlags(argv.slice(1)) }
  if (command === 'whoami') return { command: 'whoami', ...parseFlags(argv.slice(1)) }
  if (command === 'logout') return { command: 'logout', ...parseFlags(argv.slice(1)) }
  if (command === 'targets') {
    if (sub === 'list') return { command: 'targets-list', ...parseFlags(rest) }
    throw fail(`未知 targets 子命令 ${sub || ''}`.trim(), 'invalid_input')
  }
  if (command === 'draft') {
    if (sub === 'show') return { command: 'draft-show', ...parseFlags(rest) }
    if (sub === 'discard') return { command: 'draft-discard', ...parseFlags(rest) }
    throw fail(`未知 draft 子命令 ${sub || ''}`.trim(), 'invalid_input')
  }
  if (command === 'upload') return { command: 'upload', ...parseFlags(argv.slice(1)) }
  throw fail(`未知命令 ${command || ''}`.trim(), 'invalid_input')
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item)).join(',')}]`
  }
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

function hasPrefix(bytes, prefix) {
  if (bytes.byteLength < prefix.length) return false
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix[i]) return false
  }
  return true
}

function isKnownBinaryContainer(bytes) {
  return (
    hasPrefix(bytes, [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    || hasPrefix(bytes, [0xFF, 0xD8, 0xFF])
    || hasPrefix(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61])
    || hasPrefix(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    || (bytes.byteLength >= 12 && hasPrefix(bytes, [0x52, 0x49, 0x46, 0x46]) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50)
    || hasPrefix(bytes, [0x25, 0x50, 0x44, 0x46, 0x2D])
    || hasPrefix(bytes, [0x50, 0x4B, 0x03, 0x04])
    || hasPrefix(bytes, [0x50, 0x4B, 0x05, 0x06])
    || hasPrefix(bytes, [0x50, 0x4B, 0x07, 0x08])
    || hasPrefix(bytes, [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1])
  )
}

function validateSessionId(rawSessionId) {
  if (typeof rawSessionId !== 'string') {
    throw fail('缺少本地会话标识 --session-id', 'invalid_input')
  }
  const normalized = rawSessionId.trim().normalize('NFC')
  if (normalized.length < 1 || normalized.length > 512 || !hasNoControlChars(normalized)) {
    throw fail('sessionId 无效：不能为空、超过 512 字符或包含控制字符', 'invalid_input')
  }
  return normalized
}

function validateIdempotencyKey(rawKey) {
  if (typeof rawKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(rawKey)) {
    throw fail('Idempotency-Key 格式无效，仅允许 1..128 位 [A-Za-z0-9._~-]', 'invalid_input')
  }
  return rawKey
}

async function readAndValidateTranscript(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw fail('缺少过程记录正文文件 --transcript <path.md>', 'invalid_input')
  }
  const trimmedPath = rawPath.trim()
  const resolvedPath = resolve(trimmedPath)
  let fileStat
  try {
    fileStat = await stat(resolvedPath)
  }
  catch (err) {
    throw fail(`无法读取过程记录文件 ${trimmedPath}: ${err?.code || 'ENOENT'}`, 'invalid_input')
  }
  if (!fileStat.isFile()) {
    throw fail(`过程记录路径不是普通文件: ${trimmedPath}`, 'invalid_input')
  }

  const fileName = basename(resolvedPath)
  const ext = extname(fileName).toLowerCase()
  if (!TRANSCRIPT_EXTENSIONS.has(ext)) {
    throw fail('过程记录正文仅支持 .md 或 .markdown 文件', 'PROCESS_RECORD_FILE_TYPE_FORBIDDEN')
  }
  if (fileStat.size <= 0) {
    throw fail('过程记录 .md 文件内容不能为空', 'invalid_input')
  }
  if (fileStat.size > MAX_TRANSCRIPT_BYTES) {
    throw fail(`过程记录 .md 大小超出上限（最大 ${MAX_TRANSCRIPT_BYTES} 字节）`, 'PROCESS_RECORD_FILE_TOO_LARGE')
  }

  const bytes = await readFile(resolvedPath)
  if (bytes.byteLength <= 0) {
    throw fail('过程记录 .md 文件内容不能为空', 'invalid_input')
  }
  if (bytes.byteLength > MAX_TRANSCRIPT_BYTES) {
    throw fail(`过程记录 .md 大小超出上限（最大 ${MAX_TRANSCRIPT_BYTES} 字节）`, 'PROCESS_RECORD_FILE_TOO_LARGE')
  }
  if (bytes.includes(0) || isKnownBinaryContainer(bytes) || !isUtf8(bytes)) {
    throw fail('过程记录 .md 必须是合法的非二进制 UTF-8 文本', 'PROCESS_RECORD_FILE_TYPE_FORBIDDEN')
  }

  return {
    sourcePath: trimmedPath,
    resolvedPath,
    fileName,
    bytes,
    byteLength: bytes.byteLength,
    sha256: sha256Hex(bytes),
  }
}

async function readAndDeduplicateAttachments(rawAttachments = [], rawResources = []) {
  const collected = []

  for (const item of rawAttachments) {
    if (typeof item !== 'string' || !item.trim()) {
      throw fail('附件路径不能为空', 'invalid_input')
    }
    const sourcePath = item.trim()
    const normalizedPath = normalizeProcessRecordPath(sourcePath)
    collected.push({
      localPath: resolve(sourcePath),
      sourcePath,
      normalizedFileName: extractProcessRecordFileName(normalizedPath),
    })
  }

  for (const rawSpec of rawResources) {
    let spec = rawSpec
    if (typeof rawSpec === 'string') {
      try {
        spec = JSON.parse(rawSpec)
      }
      catch {
        throw fail('--resource 参数必须为合法 JSON 对象', 'invalid_input')
      }
    }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw fail('--resource 参数必须为 JSON 对象 { localPath, sourcePath }', 'invalid_input')
    }
    assertNoForbiddenKeysInValue(spec)
    const localPathRaw = typeof spec.localPath === 'string' ? spec.localPath.trim() : ''
    const sourcePathRaw = typeof spec.sourcePath === 'string' ? spec.sourcePath.trim() : localPathRaw
    if (!localPathRaw || !sourcePathRaw) {
      throw fail('--resource 必须包含有效的 localPath 与真实 sourcePath', 'invalid_input')
    }
    const normalizedPath = normalizeProcessRecordPath(sourcePathRaw)
    collected.push({
      localPath: resolve(localPathRaw),
      sourcePath: sourcePathRaw,
      normalizedFileName: extractProcessRecordFileName(normalizedPath),
    })
  }

  const loadedItems = []
  for (const item of collected) {
    let fileStat
    try {
      fileStat = await stat(item.localPath)
    }
    catch (err) {
      throw fail(`无法读取附件文件 ${item.sourcePath}: ${err?.code || 'ENOENT'}`, 'invalid_input')
    }
    if (!fileStat.isFile()) {
      throw fail(`附件路径不是普通文件: ${item.sourcePath}`, 'invalid_input')
    }
    if (fileStat.size <= 0) {
      throw fail(`附件内容不能为空: ${item.sourcePath}`, 'invalid_input')
    }
    if (fileStat.size > MAX_SINGLE_ATTACHMENT_BYTES) {
      throw fail(
        `单个附件大小超出上限（最大 ${MAX_SINGLE_ATTACHMENT_BYTES} 字节）: ${item.sourcePath}`,
        'PROCESS_RECORD_FILE_TOO_LARGE',
      )
    }
    const bytes = await readFile(item.localPath)
    if (bytes.byteLength <= 0) {
      throw fail(`附件内容不能为空: ${item.sourcePath}`, 'invalid_input')
    }
    if (bytes.byteLength > MAX_SINGLE_ATTACHMENT_BYTES) {
      throw fail(
        `单个附件大小超出上限（最大 ${MAX_SINGLE_ATTACHMENT_BYTES} 字节）: ${item.sourcePath}`,
        'PROCESS_RECORD_FILE_TOO_LARGE',
      )
    }
    const ext = extname(item.normalizedFileName).toLowerCase()
    const mimeType = MIME_BY_EXT[ext] || 'application/octet-stream'
    loadedItems.push({
      localPath: item.localPath,
      sourcePath: item.sourcePath,
      bytes,
      byteLength: bytes.byteLength,
      mimeType,
      contentSha256: sha256Hex(bytes),
    })
  }

  return deduplicateProcessRecordAttachments(loadedItems)
}

function readOptionalNonEmptyId(value, label) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim()) {
    throw fail(`${label} 必须为非空字符串`, 'PROCESS_RECORD_TARGET_INVALID')
  }
  return value.trim()
}

function parseUploadTargetSelector(args) {
  assertNoForbiddenKeysInValue(args)

  let parsedJsonTarget = null
  if (args.targetJson !== undefined) {
    if (typeof args.targetJson === 'object' && args.targetJson !== null && !Array.isArray(args.targetJson)) {
      parsedJsonTarget = args.targetJson
    }
    else if (typeof args.targetJson === 'string') {
      try {
        parsedJsonTarget = JSON.parse(args.targetJson)
      }
      catch {
        throw fail('--target 必须为合法 JSON 对象', 'PROCESS_RECORD_TARGET_INVALID')
      }
    }
    if (!parsedJsonTarget || typeof parsedJsonTarget !== 'object' || Array.isArray(parsedJsonTarget)) {
      throw fail('--target 必须为 JSON 对象', 'PROCESS_RECORD_TARGET_INVALID')
    }
    assertNoForbiddenKeysInValue(parsedJsonTarget)

    const hasDecomposedFlags = [
      args.targetType,
      args.milestoneId,
      args.parentScheduleId,
      args.scheduleSnapshotId,
      args.parentPracticeChecklistId,
      args.practiceTaskId,
    ].some(v => v !== undefined)
    if (hasDecomposedFlags) {
      throw fail('不能同时传入 --target JSON 与分解目标参数，请二选一', 'PROCESS_RECORD_TARGET_INVALID')
    }

    if (typeof parsedJsonTarget.targetType !== 'string' || !TARGET_TYPES_FOR_UPLOAD.has(parsedJsonTarget.targetType)) {
      throw fail(
        `过程记录 --target.targetType 必须为 schedule_milestone 或 practice_milestone，禁止绑定 "${String(parsedJsonTarget.targetType)}"`,
        'PROCESS_RECORD_TARGET_INVALID',
      )
    }

    const allowedTargetKeys = parsedJsonTarget.targetType === 'schedule_milestone'
      ? new Set(['targetType', 'parentScheduleId', 'scheduleSnapshotId', 'milestoneId'])
      : new Set(['targetType', 'parentPracticeChecklistId', 'practiceTaskId', 'scheduleSnapshotId', 'milestoneId'])
    for (const key of Object.keys(parsedJsonTarget)) {
      if (!allowedTargetKeys.has(key)) {
        throw fail(`--target 包含非法的目标字段 "${key}"`, 'PROCESS_RECORD_TARGET_INVALID')
      }
    }

    const selector = {
      targetType: parsedJsonTarget.targetType,
      milestoneId: readOptionalNonEmptyId(parsedJsonTarget.milestoneId, 'target.milestoneId'),
      parentScheduleId: readOptionalNonEmptyId(parsedJsonTarget.parentScheduleId, 'target.parentScheduleId'),
      scheduleSnapshotId: readOptionalNonEmptyId(parsedJsonTarget.scheduleSnapshotId, 'target.scheduleSnapshotId'),
      parentPracticeChecklistId: readOptionalNonEmptyId(
        parsedJsonTarget.parentPracticeChecklistId,
        'target.parentPracticeChecklistId',
      ),
      practiceTaskId: readOptionalNonEmptyId(parsedJsonTarget.practiceTaskId, 'target.practiceTaskId'),
    }

    if (selector.targetType === 'schedule_milestone') {
      if (!selector.parentScheduleId || !selector.scheduleSnapshotId || !selector.milestoneId) {
        throw fail('schedule_milestone --target 缺少必需字段 parentScheduleId / scheduleSnapshotId / milestoneId', 'PROCESS_RECORD_TARGET_INVALID')
      }
    }
    else if (!selector.parentPracticeChecklistId || !selector.practiceTaskId || !selector.milestoneId) {
      throw fail('practice_milestone --target 缺少必需字段 parentPracticeChecklistId / practiceTaskId / milestoneId', 'PROCESS_RECORD_TARGET_INVALID')
    }
    return selector
  }

  if (args.targetType !== undefined) {
    if (typeof args.targetType !== 'string' || !TARGET_TYPES_FOR_UPLOAD.has(args.targetType)) {
      throw fail(
        `过程记录仅支持绑定 schedule_milestone 或 practice_milestone，禁止绑定 "${String(args.targetType)}"`,
        'PROCESS_RECORD_TARGET_INVALID',
      )
    }
  }

  const selector = {
    targetType: args.targetType || undefined,
    milestoneId: readOptionalNonEmptyId(args.milestoneId, '--milestone-id'),
    parentScheduleId: readOptionalNonEmptyId(args.parentScheduleId, '--schedule-id'),
    scheduleSnapshotId: readOptionalNonEmptyId(args.scheduleSnapshotId, '--snapshot-id'),
    parentPracticeChecklistId: readOptionalNonEmptyId(args.parentPracticeChecklistId, '--practice-checklist-id'),
    practiceTaskId: readOptionalNonEmptyId(args.practiceTaskId, '--practice-task-id'),
  }

  if (!selector.milestoneId) {
    if (selector.parentScheduleId || selector.parentPracticeChecklistId || selector.practiceTaskId || selector.scheduleSnapshotId) {
      throw fail(
        '禁止对父日程、实践任务或整个实践清单上传，必须显式指定具体里程碑（--milestone-id 或完整 --target JSON）',
        'PROCESS_RECORD_TARGET_INVALID',
      )
    }
    throw fail(
      '必须显式指定唯一具体里程碑目标（--milestone-id 或 --target JSON），存在多个里程碑时严禁静默选第一项',
      'PROCESS_RECORD_TARGET_INVALID',
    )
  }

  if (selector.targetType === 'schedule_milestone' && (selector.parentPracticeChecklistId || selector.practiceTaskId)) {
    throw fail('schedule_milestone 目标不能同时传入实践清单/任务参数', 'PROCESS_RECORD_TARGET_INVALID')
  }
  if (selector.targetType === 'practice_milestone' && selector.parentScheduleId) {
    throw fail('practice_milestone 目标不能传入课程父日程 --schedule-id', 'PROCESS_RECORD_TARGET_INVALID')
  }

  return selector
}

function flattenTargetsCatalog(data) {
  const entries = []
  const courseSchedules = Array.isArray(data?.courseSchedules) ? data.courseSchedules : []
  for (const schedule of courseSchedules) {
    const milestones = Array.isArray(schedule?.milestones) ? schedule.milestones : []
    for (const milestone of milestones) {
      const target = milestone?.target || {
        targetType: 'schedule_milestone',
        parentScheduleId: schedule.scheduleId,
        scheduleSnapshotId: schedule.snapshotId,
        milestoneId: milestone.milestoneId,
      }
      entries.push({
        targetType: 'schedule_milestone',
        target,
        parentScheduleId: target.parentScheduleId ?? schedule.scheduleId,
        scheduleSnapshotId: target.scheduleSnapshotId ?? schedule.snapshotId,
        milestoneId: milestone.milestoneId ?? target.milestoneId,
        milestoneName: milestone.milestoneName ?? '',
        scheduleName: schedule.scheduleName ?? '',
        derivedStatus: schedule.derivedStatus ?? '',
        chapterOpen: milestone.chapterOpen === true,
        milestoneOpen: milestone.milestoneOpen === true,
        taskOpen: true,
        isOpen: milestone.isOpen === true,
        allowedActions: Array.isArray(milestone.allowedActions) ? milestone.allowedActions : [],
      })
    }
  }

  const practiceChecklists = Array.isArray(data?.practiceChecklists) ? data.practiceChecklists : []
  for (const checklist of practiceChecklists) {
    const tasks = Array.isArray(checklist?.tasks) ? checklist.tasks : []
    for (const task of tasks) {
      const milestones = Array.isArray(task?.milestones) ? task.milestones : []
      for (const milestone of milestones) {
        const target = milestone?.target || {
          targetType: 'practice_milestone',
          parentPracticeChecklistId: checklist.practiceChecklistId,
          practiceTaskId: task.practiceTaskId,
          scheduleSnapshotId: task.snapshotId,
          milestoneId: milestone.milestoneId,
        }
        const checklistStatus = checklist.derivedStatus ?? ''
        const subStatus = task.subScheduleDerivedStatus ?? ''
        const derivedStatus = checklistStatus === 'learning' && subStatus === 'learning'
          ? 'learning'
          : (checklistStatus && checklistStatus !== 'learning' ? checklistStatus : subStatus)
        entries.push({
          targetType: 'practice_milestone',
          target,
          parentPracticeChecklistId: target.parentPracticeChecklistId ?? checklist.practiceChecklistId,
          practiceTaskId: target.practiceTaskId ?? task.practiceTaskId,
          scheduleSnapshotId: target.scheduleSnapshotId ?? task.snapshotId,
          milestoneId: milestone.milestoneId ?? target.milestoneId,
          milestoneName: milestone.milestoneName ?? '',
          checklistTitle: checklist.title ?? '',
          taskTitle: task.taskTitle ?? '',
          checklistDerivedStatus: checklistStatus,
          subScheduleDerivedStatus: subStatus,
          derivedStatus,
          chapterOpen: milestone.chapterOpen === true,
          milestoneOpen: milestone.milestoneOpen === true,
          taskOpen: task.taskOpen === true,
          isOpen: milestone.isOpen === true && task.taskOpen === true,
          allowedActions: Array.isArray(milestone.allowedActions) ? milestone.allowedActions : [],
        })
      }
    }
  }
  return entries
}

function resolveAuthoritativeTarget(catalogData, selector, options = {}) {
  const action = options.action === 'read' ? 'read' : 'write'
  const allEntries = flattenTargetsCatalog(catalogData)
  const matches = allEntries.filter((entry) => {
    if (selector.targetType && entry.targetType !== selector.targetType) return false
    if (selector.milestoneId && entry.milestoneId !== selector.milestoneId) return false
    if (selector.parentScheduleId && entry.parentScheduleId !== selector.parentScheduleId) return false
    if (selector.parentPracticeChecklistId && entry.parentPracticeChecklistId !== selector.parentPracticeChecklistId) return false
    if (selector.practiceTaskId && entry.practiceTaskId !== selector.practiceTaskId) return false
    if (selector.scheduleSnapshotId && entry.scheduleSnapshotId !== selector.scheduleSnapshotId) return false
    return true
  })

  if (matches.length === 0) {
    throw fail(
      '未在目标目录中找到匹配的里程碑，请先运行 targets list 核对具体目标与开放状态',
      'PROCESS_RECORD_TARGET_NOT_FOUND',
    )
  }
  if (matches.length > 1) {
    throw fail(
      `匹配到 ${matches.length} 个里程碑目标，严禁静默选择第一项；请补充 --target-type / 父级 ID 或使用完整 --target JSON 显式指定`,
      'PROCESS_RECORD_TARGET_AMBIGUOUS',
      { candidates: matches.map(m => m.target) },
    )
  }

  const matched = matches[0]
  if (action === 'read') {
    if (!matched.allowedActions.includes('read')) {
      throw fail(
        '当前目标里程碑缺少 read 权限，禁止查看草稿',
        'PROCESS_RECORD_TARGET_CLOSED',
      )
    }
    return matched
  }

  if (matched.derivedStatus !== 'learning') {
    throw fail(
      `目标里程碑所属日程/实践状态为 "${matched.derivedStatus}"（仅允许 learning 状态写入）`,
      'PROCESS_RECORD_TARGET_CLOSED',
    )
  }
  if (!matched.isOpen || !matched.chapterOpen || !matched.milestoneOpen || !matched.taskOpen) {
    throw fail(
      '目标里程碑当前未开放（isOpen !== true），禁止写入过程记录',
      'PROCESS_RECORD_TARGET_CLOSED',
    )
  }
  if (!matched.allowedActions.includes('write')) {
    throw fail(
      '当前目标里程碑缺少 write 权限，禁止写入过程记录',
      'PROCESS_RECORD_TARGET_CLOSED',
    )
  }

  return matched
}

function getPendingCommitPath(projectDir, idempotencyKey) {
  const keyHash = sha256Hex(Buffer.from(idempotencyKey, 'utf8'))
  return join(projectDir, 'pending-commits', `${keyHash}.json`)
}

async function readPendingCommit(projectDir, idempotencyKey) {
  const filePath = getPendingCommitPath(projectDir, idempotencyKey)
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw)
  }
  catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

async function writePendingCommit(projectDir, idempotencyKey, record) {
  const dir = join(projectDir, 'pending-commits')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  try {
    await chmod(dir, 0o700)
  }
  catch {
    // ignore on non-POSIX filesystems
  }
  const filePath = getPendingCommitPath(projectDir, idempotencyKey)
  await writeFile(filePath, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    await chmod(filePath, 0o600)
  }
  catch {
    // ignore on non-POSIX filesystems
  }
  return filePath
}

async function removePendingCommit(projectDir, idempotencyKey) {
  const filePath = getPendingCommitPath(projectDir, idempotencyKey)
  try {
    await unlink(filePath)
  }
  catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
}

function resolveRequestTimeoutMs(args) {
  const rawTimeout = args.requestTimeoutMs ?? process.env.XAI_STUDENT_PROCESS_TIMEOUT_MS
  if (rawTimeout === undefined || rawTimeout === '') return undefined
  const ms = Number(rawTimeout)
  if (Number.isSafeInteger(ms) && ms > 0) {
    return ms
  }
  return undefined
}

async function cmdConfig(args) {
  const cfg = await loadRuntimeConfig(args)
  const session = await getSession(cfg.projectKey, args.baseDir)
  return {
    role: cfg.role,
    projectKey: cfg.projectKey,
    configDir: cfg.configDir,
    sessionPath: cfg.sessionPath,
    cmsUrl: cfg.cmsUrl,
    casdoorOrigin: cfg.casdoorOrigin,
    clientId: cfg.clientId,
    scopes: cfg.scopes,
    authMode: cfg.authMode,
    relayStartUrl: cfg.relayStartUrl,
    relayPublicCallbackUrl: cfg.relayPublicCallbackUrl,
    redirectPattern: cfg.redirectPattern,
    hasSession: Boolean(session?.accessToken || session?.access_token),
    sessionExpired: isSessionExpired(session),
    configured: Boolean(cfg.cmsUrl && cfg.casdoorOrigin && cfg.clientId),
  }
}

async function cmdConfigSet(args) {
  const cfg = await loadRuntimeConfig(args)
  await saveProjectConfig(
    cfg.projectKey,
    {
      cmsUrl: cfg.cmsUrl,
      casdoorOrigin: cfg.casdoorOrigin,
      clientId: cfg.clientId,
      scopes: cfg.scopes,
      ...(args.clearRelay
        ? { clearRelay: true }
        : cfg.relayPublicCallbackUrl
          ? {
              relayStartUrl: cfg.relayStartUrl,
              relayPublicCallbackUrl: cfg.relayPublicCallbackUrl,
            }
          : {}),
    },
    args.baseDir,
  )
  return cmdConfig(args)
}

async function cmdLogin(args) {
  const result = await loginProject(args)
  return {
    loggedIn: true,
    role: result.config.role,
    projectKey: result.config.projectKey,
    authMode: result.config.authMode,
    casdoorOrigin: result.config.casdoorOrigin,
    cmsUrl: result.config.cmsUrl,
    redirectUri: result.redirectUri,
    sessionPath: result.config.sessionPath,
  }
}

async function cmdWhoami(args) {
  const res = await executeRequest({
    ...args,
    method: 'GET',
    path: ROLE_PROFILE.whoamiPath,
    autoLogin: !args.noLogin,
  })
  return {
    authenticated: true,
    role: ROLE_PROFILE.role,
    projectKey: res.config.projectKey,
    subjectId: res.data?.subjectId || '',
    avatar: res.data?.avatar || '',
  }
}

async function cmdLogout(args) {
  const cfg = await loadRuntimeConfig(args)
  const cleared = await clearSession(cfg.projectKey, args.baseDir)
  return {
    loggedOut: true,
    cleared,
    role: cfg.role,
    projectKey: cfg.projectKey,
  }
}

async function cmdTargetsList(args) {
  const targetType = args.targetType || 'all'
  if (!TARGET_TYPES_FOR_LIST.has(targetType)) {
    throw fail(`--target-type 仅支持 all、schedule_milestone 或 practice_milestone，收到 "${targetType}"`, 'invalid_input')
  }
  const onlyOpen = Boolean(args.onlyOpen)
  const query = new URLSearchParams({
    onlyOpen: onlyOpen ? 'true' : 'false',
    targetType,
  })

  const res = await executeRequest({
    ...args,
    method: 'GET',
    path: `/v1/student/process-records/targets?${query.toString()}`,
    autoLogin: !args.noLogin,
    requestTimeoutMs: resolveRequestTimeoutMs(args),
  })

  const data = res.data || {}
  const courseSchedules = Array.isArray(data.courseSchedules) ? data.courseSchedules : []
  const practiceChecklists = Array.isArray(data.practiceChecklists) ? data.practiceChecklists : []

  let practiceTaskCount = 0
  let totalMilestones = 0
  let openWritableMilestones = 0

  for (const schedule of courseSchedules) {
    const milestones = Array.isArray(schedule?.milestones) ? schedule.milestones : []
    totalMilestones += milestones.length
    for (const m of milestones) {
      if (schedule?.derivedStatus === 'learning' && m?.isOpen === true && m?.allowedActions?.includes('write')) {
        openWritableMilestones += 1
      }
    }
  }
  for (const checklist of practiceChecklists) {
    const tasks = Array.isArray(checklist?.tasks) ? checklist.tasks : []
    practiceTaskCount += tasks.length
    for (const task of tasks) {
      const milestones = Array.isArray(task?.milestones) ? task.milestones : []
      totalMilestones += milestones.length
      for (const m of milestones) {
        if (
          checklist?.derivedStatus === 'learning'
          && task?.subScheduleDerivedStatus === 'learning'
          && task?.taskOpen === true
          && m?.isOpen === true
          && m?.allowedActions?.includes('write')
        ) {
          openWritableMilestones += 1
        }
      }
    }
  }

  return {
    schemaVersion: data.schemaVersion ?? 1,
    role: data.role ?? ROLE_PROFILE.role,
    onlyOpen,
    targetType,
    courseSchedules,
    practiceChecklists,
    summary: {
      courseScheduleCount: courseSchedules.length,
      practiceChecklistCount: practiceChecklists.length,
      practiceTaskCount,
      totalMilestones,
      openWritableMilestones,
    },
  }
}

function selectorMatchesPendingTarget(selector, pendingTarget) {
  if (!pendingTarget || typeof pendingTarget !== 'object') return false
  if (selector.targetType && selector.targetType !== pendingTarget.targetType) return false
  if (selector.milestoneId && selector.milestoneId !== pendingTarget.milestoneId) return false
  if (selector.parentScheduleId && selector.parentScheduleId !== pendingTarget.parentScheduleId) return false
  if (selector.scheduleSnapshotId && selector.scheduleSnapshotId !== pendingTarget.scheduleSnapshotId) return false
  if (selector.parentPracticeChecklistId && selector.parentPracticeChecklistId !== pendingTarget.parentPracticeChecklistId) return false
  if (selector.practiceTaskId && selector.practiceTaskId !== pendingTarget.practiceTaskId) return false
  return true
}

function isRetryableCommitError(error) {
  const code = error?.code
  const serverCode = error?.details?.serverCode
  const status = error?.details?.status
  return (
    code === 'timeout'
    || code === 'unreachable'
    || code === 'internal'
    || code === 'idempotency_in_progress'
    || code === 'unauthenticated'
    || code === 'protocol'
    || serverCode === 'COMMON_IDEMPOTENCY_IN_PROGRESS'
    || (typeof status === 'number' && status >= 500)
  )
}

function buildSessionScopeInfo(target, sessionId) {
  return {
    milestoneId: target.milestoneId,
    sessionId,
    isolationKey: `(userId, ${target.milestoneId}, ${sessionId})`,
    note: `同里程碑下再次上传将直接覆盖续传；同一 sessionId 切换至其他里程碑时按 (userId, milestoneId, sessionId) 独立留档，互不干扰。`,
  }
}

function assertNoUploadOnlyFlags(args, subcommand) {
  if (
    args.transcriptPath !== undefined
    || args.attachments.length > 0
    || args.resources.length > 0
    || args.yes
    || args.idempotencyKey !== undefined
    || args.onlyOpen !== undefined
  ) {
    throw fail(
      `${subcommand} 仅接受目标里程碑参数、--session-id、--no-login、--no-open、--timeout-ms 与 --json`,
      'invalid_input',
    )
  }
}

function isDraftNotFoundError(error) {
  return error?.code === 'PROCESS_RECORD_DRAFT_NOT_FOUND'
    || (error?.details?.status === 404 && error?.details?.serverCode === 'PROCESS_RECORD_DRAFT_NOT_FOUND')
}

function isTranscriptHashMismatchError(error) {
  return error?.code === 'PROCESS_RECORD_TRANSCRIPT_HASH_MISMATCH'
    || error?.details?.serverCode === 'PROCESS_RECORD_TRANSCRIPT_HASH_MISMATCH'
}

function toMilestoneSummary(matched) {
  return {
    milestoneId: matched.milestoneId,
    milestoneName: matched.milestoneName,
    derivedStatus: matched.derivedStatus,
    isOpen: matched.isOpen,
    allowedActions: matched.allowedActions,
  }
}

async function fetchAuthoritativeTarget(args, selector, options = {}) {
  const targetListQuery = new URLSearchParams({
    onlyOpen: 'false',
    targetType: selector.targetType || 'all',
  })
  const targetsRes = await executeRequest({
    ...args,
    method: 'GET',
    path: `/v1/student/process-records/targets?${targetListQuery.toString()}`,
    autoLogin: !args.noLogin,
    requestTimeoutMs: options.requestTimeoutMs,
  })
  const matched = resolveAuthoritativeTarget(targetsRes.data, selector, { action: options.action })
  return {
    matched,
    target: matched.target,
    config: targetsRes.config,
  }
}

async function fetchDraftDetail(args, target, sessionId, requestTimeoutMs, options = {}) {
  const query = new URLSearchParams({
    target: JSON.stringify(target),
    sessionId,
  })
  try {
    const res = await executeRequest({
      ...args,
      method: 'GET',
      path: `/v1/student/process-records/drafts?${query.toString()}`,
      autoLogin: !args.noLogin,
      requestTimeoutMs,
    })
    const data = res.data || {}
    if (
      typeof data.draftId !== 'string'
      || !data.draftId
      || !Number.isSafeInteger(data.draftRevision)
      || data.draftRevision < 1
      || typeof data.draftTranscriptSha256 !== 'string'
      || !data.preview
      || !data.diffSummary
    ) {
      throw fail('服务端草稿详情响应格式无效', 'protocol')
    }
    return data
  }
  catch (error) {
    if (
      options.ignoreMissingEndpoint
      && error?.details?.status === 404
      && error?.details?.serverCode === 'NOT_FOUND'
    ) {
      return null
    }
    if (isDraftNotFoundError(error)) {
      throw fail(
        `当前目标里程碑与会话 "${sessionId}" 不存在活跃草稿（已发布的正式 .md 与资源映射不受影响）`,
        'PROCESS_RECORD_DRAFT_NOT_FOUND',
        error.details,
      )
    }
    throw error
  }
}

async function upsertDraftMultipart(args, target, sessionId, draftResources, transcript, requestTimeoutMs) {
  return executeRequest({
    ...args,
    method: 'PUT',
    path: '/v1/student/process-records/drafts',
    body: () => {
      const draftForm = new FormData()
      draftForm.append('metadata', JSON.stringify({
        target,
        sessionId,
        resources: draftResources,
      }))
      draftForm.append('file', new Blob([transcript.bytes], { type: 'text/markdown' }), transcript.fileName)
      return draftForm
    },
    autoLogin: !args.noLogin,
    requestTimeoutMs,
  })
}

async function upsertDraftReuseJson(args, target, sessionId, transcriptSha256, draftResources, requestTimeoutMs) {
  return executeRequest({
    ...args,
    method: 'PUT',
    path: '/v1/student/process-records/drafts',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      target,
      sessionId,
      reuseLatestTranscriptSha256: transcriptSha256,
      resources: draftResources,
    }),
    autoLogin: !args.noLogin,
    requestTimeoutMs,
  })
}

function buildExplicitTargetFromSelector(selector) {
  if (selector.targetType === 'schedule_milestone') {
    return {
      targetType: 'schedule_milestone',
      parentScheduleId: selector.parentScheduleId,
      scheduleSnapshotId: selector.scheduleSnapshotId,
      milestoneId: selector.milestoneId,
    }
  }
  return {
    targetType: 'practice_milestone',
    parentPracticeChecklistId: selector.parentPracticeChecklistId,
    practiceTaskId: selector.practiceTaskId,
    ...(selector.scheduleSnapshotId ? { scheduleSnapshotId: selector.scheduleSnapshotId } : {}),
    milestoneId: selector.milestoneId,
  }
}

async function cmdDraftShow(args) {
  assertNoUploadOnlyFlags(args, 'draft show')
  const selector = parseUploadTargetSelector(args)
  const sessionId = validateSessionId(args.sessionId)
  const requestTimeoutMs = resolveRequestTimeoutMs(args)

  let matched = null
  let target
  try {
    const resolved = await fetchAuthoritativeTarget(args, selector, {
      action: 'read',
      requestTimeoutMs,
    })
    matched = resolved.matched
    target = resolved.target
  }
  catch (error) {
    // /targets excludes completed schedules for students, while GET /drafts allows read access under completed targets.
    if (error?.code === 'PROCESS_RECORD_TARGET_NOT_FOUND' && args.targetJson !== undefined) {
      target = buildExplicitTargetFromSelector(selector)
    }
    else {
      throw error
    }
  }

  const data = await fetchDraftDetail(args, target, sessionId, requestTimeoutMs)

  return {
    mode: 'draft_show',
    found: true,
    target,
    milestone: matched
      ? toMilestoneSummary(matched)
      : {
          milestoneId: target.milestoneId,
          milestoneName: null,
          derivedStatus: 'completed_or_unlisted',
          isOpen: false,
          allowedActions: ['read'],
        },
    sessionId: data.sessionId || sessionId,
    sessionIdRef: data.sessionIdRef,
    lifecycleState: data.lifecycleState,
    draftId: data.draftId,
    draftRevision: data.draftRevision,
    draftTranscriptMode: data.draftTranscriptMode,
    draftTranscriptSha256: data.draftTranscriptSha256,
    draftTranscriptByteLength: data.draftTranscriptByteLength,
    expiresAt: data.expiresAt,
    preview: data.preview,
    diffSummary: data.diffSummary,
    sessionScope: buildSessionScopeInfo(target, sessionId),
  }
}

async function cmdDraftDiscard(args) {
  assertNoUploadOnlyFlags(args, 'draft discard')
  const selector = parseUploadTargetSelector(args)
  const sessionId = validateSessionId(args.sessionId)
  const requestTimeoutMs = resolveRequestTimeoutMs(args)

  const { matched, target } = await fetchAuthoritativeTarget(args, selector, {
    action: 'write',
    requestTimeoutMs,
  })

  let discardRes
  try {
    discardRes = await executeRequest({
      ...args,
      method: 'DELETE',
      path: '/v1/student/process-records/drafts',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ target, sessionId }),
      autoLogin: !args.noLogin,
      requestTimeoutMs,
    })
  }
  catch (error) {
    if (isDraftNotFoundError(error)) {
      throw fail(
        `当前目标里程碑与会话 "${sessionId}" 不存在可放弃的活跃草稿（已发布的正式 .md 与资源映射保持无损）`,
        'PROCESS_RECORD_DRAFT_NOT_FOUND',
        error.details,
      )
    }
    throw error
  }

  const data = discardRes.data || {}
  if (data.discarded !== true || typeof data.draftId !== 'string' || !data.draftId) {
    throw fail('服务端放弃草稿响应格式无效', 'protocol')
  }

  return {
    mode: 'draft_discard',
    discarded: true,
    target,
    milestone: toMilestoneSummary(matched),
    sessionId,
    sessionIdRef: data.sessionIdRef,
    draftId: data.draftId,
    draftRevision: data.draftRevision,
    lastDraftRevision: data.lastDraftRevision,
    formalPreserved: true,
    note: '草稿已放弃，已发布的正式 .md 与资源映射保持完整无损。',
    sessionScope: buildSessionScopeInfo(target, sessionId),
  }
}

async function cmdUpload(args) {
  const selector = parseUploadTargetSelector(args)
  const sessionId = validateSessionId(args.sessionId)
  const requestTimeoutMs = resolveRequestTimeoutMs(args)

  let explicitIdempotencyKey
  if (args.idempotencyKey !== undefined) {
    explicitIdempotencyKey = validateIdempotencyKey(args.idempotencyKey)
  }

  const transcript = await readAndValidateTranscript(args.transcriptPath)
  const deduped = await readAndDeduplicateAttachments(args.attachments, args.resources)
  const sortedResourcesForFingerprint = [...deduped.entries]
    .sort((a, b) => (a.normalizedPath < b.normalizedPath ? -1 : a.normalizedPath > b.normalizedPath ? 1 : 0))
    .map(entry => ({
      normalizedPath: entry.normalizedPath,
      contentSha256: entry.contentSha256,
    }))
  const resourcesFingerprint = sha256Hex(Buffer.from(canonicalJson(sortedResourcesForFingerprint), 'utf8'))

  if (args.yes && explicitIdempotencyKey) {
    const cfg = await loadRuntimeConfig(args)
    const pending = await readPendingCommit(cfg.projectDir, explicitIdempotencyKey)
    if (pending) {
      if (
        !selectorMatchesPendingTarget(selector, pending.commitBody?.target)
        || pending.sessionId !== sessionId
        || pending.transcriptSha256 !== transcript.sha256
        || pending.resourcesFingerprint !== resourcesFingerprint
      ) {
        throw fail(
          `Idempotency-Key "${explicitIdempotencyKey}" 已绑定其他提交参数，禁止复用以避免幂等冲突`,
          'COMMON_IDEMPOTENCY_CONFLICT',
        )
      }
      return await executeCommitRequest(
        args,
        cfg,
        explicitIdempotencyKey,
        pending.commitBody.target,
        pending.commitBody,
        requestTimeoutMs,
        {
          diffSummary: pending.diffSummary ?? null,
          transcriptUploadSkipped: Boolean(pending.transcriptUploadSkipped),
          fallbackToMultipart: Boolean(pending.fallbackToMultipart),
        },
      )
    }
  }

  const { matched, target, config: cfg } = await fetchAuthoritativeTarget(args, selector, {
    action: 'write',
    requestTimeoutMs,
  })
  const targetFingerprint = canonicalJson(target)

  const precheckRes = await executeRequest({
    ...args,
    method: 'POST',
    path: '/v1/student/process-records/precheck',
    body: JSON.stringify({
      target,
      sessionId,
      transcriptSha256: transcript.sha256,
      attachmentSha256s: deduped.uniqueSha256s,
    }),
    autoLogin: !args.noLogin,
    requestTimeoutMs,
  })

  const precheckData = precheckRes.data || {}
  const fileObjectBySha = new Map()
  const matchedFiles = Array.isArray(precheckData.matchedFiles) ? precheckData.matchedFiles : []
  for (const matchedFile of matchedFiles) {
    if (matchedFile?.contentSha256 && matchedFile?.fileObjectId) {
      fileObjectBySha.set(String(matchedFile.contentSha256).toLowerCase(), String(matchedFile.fileObjectId))
    }
  }

  const uniqueFileBySha = new Map(deduped.uniqueFiles.map(file => [file.contentSha256, file]))
  const missingShaSet = new Set(
    Array.isArray(precheckData.missingSha256s)
      ? precheckData.missingSha256s.map(s => String(s).toLowerCase())
      : deduped.uniqueSha256s,
  )
  for (const sha of deduped.uniqueSha256s) {
    if (!fileObjectBySha.has(sha)) missingShaSet.add(sha)
  }

  let uploadedFileCount = 0
  for (const sha of deduped.uniqueSha256s) {
    if (!missingShaSet.has(sha) || fileObjectBySha.has(sha)) continue
    const fileItem = uniqueFileBySha.get(sha)
    if (!fileItem) continue

    const uploadRes = await executeRequest({
      ...args,
      method: 'POST',
      path: '/v1/student/process-records/files',
      body: () => {
        const form = new FormData()
        form.append('target', JSON.stringify(target))
        form.append('sessionId', sessionId)
        form.append('file', new Blob([fileItem.bytes], { type: fileItem.mimeType }), fileItem.fileName)
        return form
      },
      autoLogin: !args.noLogin,
      requestTimeoutMs,
    })
    const uploadedData = uploadRes.data || {}
    if (typeof uploadedData.fileObjectId !== 'string' || !uploadedData.fileObjectId) {
      throw fail(`附件 "${fileItem.sourcePath}" 上传响应缺少 fileObjectId`, 'protocol')
    }
    if (
      typeof uploadedData.contentSha256 !== 'string'
      || uploadedData.contentSha256.trim().toLowerCase() !== sha
    ) {
      throw fail(`附件 "${fileItem.sourcePath}" 上传响应 SHA-256 与本地不一致`, 'protocol')
    }
    fileObjectBySha.set(sha, uploadedData.fileObjectId)
    uploadedFileCount += 1
  }

  const draftResources = deduped.entries.map((entry) => {
    const fileObjectId = fileObjectBySha.get(entry.contentSha256)
    if (!fileObjectId) {
      throw fail(`附件 "${entry.sourcePath}" 未解析到服务端 fileObjectId`, 'protocol')
    }
    return {
      sourcePath: entry.sourcePath,
      fileObjectId,
      contentSha256: entry.contentSha256,
    }
  })

  let draftRes
  let transcriptUploadSkipped = false
  let fallbackToMultipart = false

  if (precheckData.transcriptMatched === true) {
    try {
      draftRes = await upsertDraftReuseJson(
        args,
        target,
        sessionId,
        transcript.sha256,
        draftResources,
        requestTimeoutMs,
      )
      transcriptUploadSkipped = true
    }
    catch (error) {
      if (!isTranscriptHashMismatchError(error)) {
        throw error
      }
      // Latest formal .md changed concurrently on server; fall back once to full intact multipart upload.
      draftRes = await upsertDraftMultipart(
        args,
        target,
        sessionId,
        draftResources,
        transcript,
        requestTimeoutMs,
      )
      transcriptUploadSkipped = false
      fallbackToMultipart = true
    }
  }
  else {
    draftRes = await upsertDraftMultipart(
      args,
      target,
      sessionId,
      draftResources,
      transcript,
      requestTimeoutMs,
    )
  }

  const draftData = draftRes.data || {}
  if (
    typeof draftData.draftId !== 'string'
    || !draftData.draftId
    || !Number.isSafeInteger(draftData.draftRevision)
    || draftData.draftRevision < 1
    || typeof draftData.draftTranscriptSha256 !== 'string'
    || draftData.draftTranscriptSha256.trim().toLowerCase() !== transcript.sha256
  ) {
    throw fail('服务端草稿响应无效或正文 SHA-256 与本地 .md 不一致', 'protocol')
  }

  const draftDetail = await fetchDraftDetail(args, target, sessionId, requestTimeoutMs, {
    ignoreMissingEndpoint: true,
  })
  const draftDetailMatchesUpsert = Boolean(
    draftDetail
    && draftDetail.draftId === draftData.draftId
    && draftDetail.draftRevision === draftData.draftRevision,
  )
  const diffSummary = draftDetailMatchesUpsert ? draftDetail.diffSummary : null
  const matchedLatestFormal = (diffSummary
    ? !diffSummary.transcriptChanged
    : Boolean(precheckData.transcriptMatched)) && !fallbackToMultipart

  if (!args.yes) {
    const transcriptAction = diffSummary
      ? (diffSummary.transcriptChanged
          ? (diffSummary.hasPublishedBaseline ? 'new_version' : 'initial_version')
          : 'reuse_latest_formal')
      : (transcriptUploadSkipped ? 'reuse_latest_formal' : 'uploaded')
    const previousVersionNo = diffSummary ? diffSummary.latestPublishedTranscriptVersionNo : null
    const nextVersionNo = diffSummary
      ? (diffSummary.transcriptChanged
          ? diffSummary.latestPublishedTranscriptVersionNo + 1
          : diffSummary.latestPublishedTranscriptVersionNo)
      : null

    return {
      mode: 'preview',
      committed: false,
      target,
      milestone: toMilestoneSummary(matched),
      sessionId,
      ...(draftDetailMatchesUpsert && draftDetail?.lifecycleState ? { lifecycleState: draftDetail.lifecycleState } : {}),
      transcript: {
        sourcePath: transcript.sourcePath,
        fileName: transcript.fileName,
        byteLength: transcript.byteLength,
        sha256: transcript.sha256,
        matchedLatestFormal,
        uploadSkipped: transcriptUploadSkipped,
        fallbackToMultipart,
        action: transcriptAction,
        previousVersionNo,
        nextVersionNo,
      },
      deduplication: {
        inputResourceCount: args.attachments.length + args.resources.length,
        manifestResourceCount: deduped.entries.length,
        uniquePhysicalUploads: uploadedFileCount,
        precheckMatchedCount: matchedFiles.length,
      },
      draftId: draftData.draftId,
      sessionIdRef: draftData.sessionIdRef,
      draftRevision: draftData.draftRevision,
      draftTranscriptMode: draftData.draftTranscriptMode,
      draftTranscriptSha256: draftData.draftTranscriptSha256,
      draftTranscriptByteLength: draftData.draftTranscriptByteLength,
      expiresAt: draftData.expiresAt,
      preview: draftData.preview,
      ...(diffSummary ? { diffSummary } : {}),
      sessionScope: buildSessionScopeInfo(target, sessionId),
    }
  }

  const idempotencyKey = explicitIdempotencyKey || validateIdempotencyKey(`pr-v1-${randomUUID()}`)
  const commitBody = {
    target,
    sessionId,
    draftId: draftData.draftId,
    expectedDraftRevision: draftData.draftRevision,
    expectedTranscriptSha256: draftData.draftTranscriptSha256,
  }

  await writePendingCommit(cfg.projectDir, idempotencyKey, {
    idempotencyKey,
    targetFingerprint,
    sessionId,
    transcriptSha256: transcript.sha256,
    resourcesFingerprint,
    commitBody,
    diffSummary,
    transcriptUploadSkipped,
    fallbackToMultipart,
    createdAt: new Date().toISOString(),
  })

  return await executeCommitRequest(
    args,
    cfg,
    idempotencyKey,
    target,
    commitBody,
    requestTimeoutMs,
    { diffSummary, transcriptUploadSkipped, fallbackToMultipart },
  )
}

async function executeCommitRequest(args, cfg, idempotencyKey, target, commitBody, requestTimeoutMs, context = {}) {
  try {
    const commitRes = await executeRequest({
      ...args,
      method: 'POST',
      path: '/v1/student/process-records/commits',
      headers: {
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(commitBody),
      autoLogin: !args.noLogin,
      requestTimeoutMs,
    })
    await removePendingCommit(cfg.projectDir, idempotencyKey).catch(() => {})
    const commitData = commitRes.data || {}
    const diffSummary = context.diffSummary ?? null
    const unchanged = commitData.unchanged === true
    return {
      mode: 'commit',
      committed: true,
      idempotencyKey,
      target,
      transcriptUploadSkipped: Boolean(context.transcriptUploadSkipped),
      fallbackToMultipart: Boolean(context.fallbackToMultipart),
      ...commitData,
      ...(unchanged
        ? {
            unchangedNotice: '.md 与文件清单均无变化，未生成新版本',
          }
        : {}),
      ...(diffSummary
        ? {
            diffSummary,
            resourceChanges: unchanged
              ? {
                  added: [],
                  updated: [],
                  deactivated: [],
                  unchangedCount: commitData.activeResourceCount ?? 0,
                }
              : {
                  added: diffSummary.addedResources,
                  updated: diffSummary.updatedResources,
                  deactivated: diffSummary.removedResources,
                  unchangedCount: diffSummary.unchangedResourceCount,
                },
          }
        : {}),
      sessionScope: buildSessionScopeInfo(target, commitBody.sessionId),
    }
  }
  catch (error) {
    if (error && typeof error === 'object') {
      error.committed = false
      if (isRetryableCommitError(error)) {
        error.idempotencyKey = idempotencyKey
      }
      else {
        await removePendingCommit(cfg.projectDir, idempotencyKey).catch(() => {})
        if (error.code === 'PROCESS_RECORD_TARGET_CLOSED' && !String(error.message || '').includes('本地文件')) {
          error.message = `${error.message}（提交未成功，已发布正式版不受影响，全部本地 .md 与附件文件已完整保留）`
        }
      }
    }
    throw error
  }
}

function formatTargetsText(result) {
  const lines = []
  lines.push(`课程日程（${result.courseSchedules.length}）`)
  for (const schedule of result.courseSchedules) {
    lines.push(`- [${schedule.derivedStatus}] ${schedule.scheduleName} (scheduleId=${schedule.scheduleId})`)
    for (const m of schedule.milestones || []) {
      lines.push(
        `  * ${m.milestoneName} (milestoneId=${m.milestoneId}, isOpen=${m.isOpen}, allowedActions=${JSON.stringify(m.allowedActions)})`,
      )
      lines.push(`    target=${JSON.stringify(m.target)}`)
    }
  }

  lines.push('')
  lines.push(`V1.3 实践清单（${result.practiceChecklists.length}）`)
  for (const checklist of result.practiceChecklists) {
    lines.push(`- [${checklist.derivedStatus}] ${checklist.title} (practiceChecklistId=${checklist.practiceChecklistId})`)
    for (const task of checklist.tasks || []) {
      lines.push(
        `  * 任务: ${task.taskTitle} (practiceTaskId=${task.practiceTaskId}, taskOpen=${task.taskOpen}, subScheduleDerivedStatus=${task.subScheduleDerivedStatus})`,
      )
      for (const m of task.milestones || []) {
        lines.push(
          `    - ${m.milestoneName} (milestoneId=${m.milestoneId}, isOpen=${m.isOpen}, allowedActions=${JSON.stringify(m.allowedActions)})`,
        )
        lines.push(`      target=${JSON.stringify(m.target)}`)
      }
    }
  }
  return lines.join('\n')
}

function formatDiffSummaryLines(diffSummary, options = {}) {
  const lines = []
  if (!diffSummary) return lines

  if (!diffSummary.hasPublishedBaseline) {
    lines.push('.md 版本预测: 首次提交，将新建不可变版本 v1')
  }
  else if (diffSummary.transcriptChanged) {
    lines.push(
      `.md 版本预测: 内容已变化，将新建不可变版本 v${diffSummary.latestPublishedTranscriptVersionNo} -> v${diffSummary.latestPublishedTranscriptVersionNo + 1}`,
    )
  }
  else {
    lines.push(
      `.md 版本预测: 复用当前正式版本 v${diffSummary.latestPublishedTranscriptVersionNo}（不重传、不升 .md 版本号）`,
    )
  }

  if (!diffSummary.wouldCreateNewCommit) {
    lines.push('对比结论: .md 与文件清单相对最新正式版均无变化（提交将短路返回 unchanged=true）')
  }
  else if (diffSummary.hasPublishedBaseline) {
    lines.push(
      `资源映射变更 Diff (相对正式 commitRevision=${diffSummary.latestPublishedCommitRevision}): 新增=${diffSummary.addedResources.length}, 更新=${diffSummary.updatedResources.length}, 复用不变=${diffSummary.unchangedResourceCount}, 移出=${diffSummary.removedResources.length}`,
    )
  }

  for (const item of diffSummary.addedResources || []) {
    const reintro = item.previousVersionNo ? `（曾于 v${item.previousVersionNo} 移出后重引入 -> v${item.nextVersionNo}）` : `（v${item.nextVersionNo}）`
    lines.push(`  + 新增: ${item.normalizedPath} ${reintro} sha256=${item.contentSha256}, bytes=${item.fileSize}`)
  }
  for (const item of diffSummary.updatedResources || []) {
    lines.push(
      `  ~ 更新: ${item.normalizedPath} (v${item.previousVersionNo} -> v${item.nextVersionNo}) sha256=${item.contentSha256}, bytes=${item.fileSize}`,
    )
  }
  if (diffSummary.unchangedResourceCount > 0) {
    lines.push(`  = 复用不变: ${diffSummary.unchangedResourceCount} 项（不重传、保持原版本号）`)
  }
  for (const item of diffSummary.removedResources || []) {
    lines.push(
      `  - 移出: ${item.normalizedPath} (原 v${item.previousVersionNo} -> 标 isActive=false，历史行与文件保留)`,
    )
  }
  if (options.includePreviewResources && Array.isArray(options.previewResources)) {
    for (const r of options.previewResources) {
      lines.push(`  * 映射清单: ${r.normalizedPath} (fileObjectId=${r.fileObjectId}, sha256=${r.contentSha256}, bytes=${r.fileSize})`)
    }
  }
  return lines
}

function formatUploadText(result) {
  if (result.mode === 'preview') {
    const diffSummary = result.diffSummary
    const lines = [
      `[预览模式 · 尚未提交] 里程碑: ${result.milestone?.milestoneName || result.target?.milestoneId}`,
      `target: ${JSON.stringify(result.target)}`,
      `sessionId: ${result.sessionId}`,
      `作用域提示: ${result.sessionScope?.note || ''}`,
      `draftId: ${result.draftId} (draftRevision=${result.draftRevision}, draftTranscriptMode=${result.draftTranscriptMode})`,
      `.md: ${result.transcript?.byteLength} bytes, sha256=${result.transcript?.sha256}, 跳过重传=${Boolean(result.transcript?.uploadSkipped)}${result.transcript?.fallbackToMultipart ? ' (已回退 multipart)' : ''}`,
      `附件去重: 输入=${result.deduplication?.inputResourceCount}, 映射条目=${result.deduplication?.manifestResourceCount}, 本次物理上传=${result.deduplication?.uniquePhysicalUploads}`,
    ]
    if (diffSummary) {
      lines.push(...formatDiffSummaryLines(diffSummary))
    }
    for (const r of result.preview?.resources || []) {
      lines.push(`  - ${r.normalizedPath} (fileObjectId=${r.fileObjectId}, sha256=${r.contentSha256}, bytes=${r.fileSize})`)
    }
    if (diffSummary && !diffSummary.wouldCreateNewCommit) {
      lines.push('确认无误后可追加 --yes 提交（无变化将短路返回 unchanged=true，不生成新版本）。')
    }
    else if (diffSummary && diffSummary.hasPublishedBaseline) {
      lines.push('确认无误后请追加 --yes 执行正式提交（更新不可变版本/资源映射）。')
    }
    else {
      lines.push('确认无误后请追加 --yes 执行正式提交（生成 .md v1）。')
    }
    return lines.join('\n')
  }

  if (result.unchanged === true) {
    const lines = [
      `[正式提交结果 · 无变化短路] .md 与文件清单均无变化，未生成新版本 (unchanged=true)`,
      `commitRevision=${result.commitRevision}, latestTranscriptVersionNo=v${result.latestTranscriptVersionNo}`,
      `Idempotency-Key: ${result.idempotencyKey}`,
      `sessionId: ${result.sessionId} (sessionIdRef=${result.sessionIdRef})`,
      `作用域提示: ${result.sessionScope?.note || ''}`,
      `activeResourceCount: ${result.activeResourceCount}, activeResourceTotalBytes: ${result.activeResourceTotalBytes}`,
    ]
    for (const r of result.resources || []) {
      lines.push(`  - ${r.normalizedPath} (v${r.versionNo}, fileObjectId=${r.fileObjectId}, sha256=${r.contentSha256})`)
    }
    return lines.join('\n')
  }

  const lines = [
    `[正式提交成功] commitRevision=${result.commitRevision}, latestTranscriptVersionNo=${result.latestTranscriptVersionNo}`,
    `Idempotency-Key: ${result.idempotencyKey}`,
    `sessionId: ${result.sessionId} (sessionIdRef=${result.sessionIdRef})`,
    `作用域提示: ${result.sessionScope?.note || ''}`,
    `transcriptVersionId: ${result.transcriptVersionId}, transcriptFileObjectId: ${result.transcriptFileObjectId}`,
    `activeResourceCount: ${result.activeResourceCount}, activeResourceTotalBytes: ${result.activeResourceTotalBytes}`,
  ]
  if (result.diffSummary) {
    const mdStatus = !result.diffSummary.hasPublishedBaseline
      ? `新建不可变 .md v${result.latestTranscriptVersionNo}`
      : result.diffSummary.transcriptChanged
        ? `不可变 .md 升版 v${result.diffSummary.latestPublishedTranscriptVersionNo} -> v${result.latestTranscriptVersionNo}`
        : `复用 .md v${result.latestTranscriptVersionNo}（未重传、未升版）`
    lines.push(`.md 状态: ${mdStatus}`)
  }
  if (result.resourceChanges) {
    const rc = result.resourceChanges
    lines.push(
      `资源映射变更: 新增=${rc.added.length}, 更新=${rc.updated.length}, unchanged=${rc.unchangedCount}, deactivated=${rc.deactivated.length}`,
    )
    for (const item of rc.added) {
      lines.push(`  + 新增: ${item.normalizedPath} (v${item.nextVersionNo})`)
    }
    for (const item of rc.updated) {
      lines.push(`  ~ 更新: ${item.normalizedPath} (v${item.previousVersionNo} -> v${item.nextVersionNo})`)
    }
    for (const item of rc.deactivated) {
      lines.push(`  - deactivated: ${item.normalizedPath} (原 v${item.previousVersionNo} -> isActive=false)`)
    }
  }
  for (const r of result.resources || []) {
    lines.push(`  - ${r.normalizedPath} (v${r.versionNo}, fileObjectId=${r.fileObjectId}, sha256=${r.contentSha256})`)
  }
  return lines.join('\n')
}

function formatDraftShowText(result) {
  const lines = [
    `[草稿恢复摘要] 里程碑: ${result.milestone?.milestoneName || result.target?.milestoneId}`,
    `target: ${JSON.stringify(result.target)}`,
    `sessionId: ${result.sessionId} (sessionIdRef=${result.sessionIdRef}, lifecycleState=${result.lifecycleState})`,
    `作用域提示: ${result.sessionScope?.note || ''}`,
    `draftId: ${result.draftId} (draftRevision=${result.draftRevision}, draftTranscriptMode=${result.draftTranscriptMode}, expiresAt=${result.expiresAt})`,
    `.md: ${result.draftTranscriptByteLength} bytes, sha256=${result.draftTranscriptSha256}`,
    `草稿附件: count=${result.preview?.resourceCount ?? 0}, totalBytes=${result.preview?.totalResourceBytes ?? 0}`,
    ...formatDiffSummaryLines(result.diffSummary, {
      includePreviewResources: true,
      previewResources: result.preview?.resources,
    }),
  ]
  return lines.join('\n')
}

function formatDraftDiscardText(result) {
  return [
    `[草稿已放弃] 里程碑: ${result.milestone?.milestoneName || result.target?.milestoneId}`,
    `target: ${JSON.stringify(result.target)}`,
    `sessionId: ${result.sessionId} (sessionIdRef=${result.sessionIdRef})`,
    `draftId: ${result.draftId} (draftRevision=${result.draftRevision}, lastDraftRevision=${result.lastDraftRevision})`,
    result.note,
    `作用域提示: ${result.sessionScope?.note || ''}`,
  ].join('\n')
}

export async function dispatch(args) {
  if (!args || args.command === 'help') return { help: HELP }
  switch (args.command) {
    case 'config':
      return cmdConfig(args)
    case 'config-set':
      return cmdConfigSet(args)
    case 'login':
      return cmdLogin(args)
    case 'whoami':
      return cmdWhoami(args)
    case 'logout':
      return cmdLogout(args)
    case 'targets-list':
      return cmdTargetsList(args)
    case 'draft-show':
      return cmdDraftShow(args)
    case 'draft-discard':
      return cmdDraftDiscard(args)
    case 'upload':
      return cmdUpload(args)
    default:
      throw fail('未知命令', 'invalid_input')
  }
}

async function main() {
  const json = process.argv.includes('--json')
  try {
    const args = parseArgs(process.argv.slice(2).filter(arg => arg !== '--json'))
    const result = redact(await dispatch(args))
    if (json) {
      console.log(JSON.stringify({ ok: true, ...result }))
    }
    else if (args.command === 'targets-list') {
      console.log(formatTargetsText(result))
    }
    else if (args.command === 'upload') {
      console.log(formatUploadText(result))
    }
    else if (args.command === 'draft-show') {
      console.log(formatDraftShowText(result))
    }
    else if (args.command === 'draft-discard') {
      console.log(formatDraftDiscardText(result))
    }
    else {
      console.log(JSON.stringify(result, null, 2))
    }
  }
  catch (error) {
    const idempotencyKey = typeof error?.idempotencyKey === 'string' ? error.idempotencyKey : undefined
    const serverCode = typeof error?.details?.serverCode === 'string' && error.details.serverCode
      ? error.details.serverCode
      : undefined
    const committedFalse = error?.committed === false
    const payload = redact({
      ok: false,
      code: error?.code || 'internal',
      ...(serverCode ? { serverCode } : {}),
      ...(committedFalse ? { committed: false } : {}),
      error: error?.message || '未知错误',
      ...(idempotencyKey
        ? {
            idempotencyKey,
            committed: false,
            retryHint: `提交未确认完成，本地文件已完整保留；请携带 --yes --idempotency-key ${idempotencyKey} 安全幂等重试。`,
          }
        : {}),
    })
    if (json) {
      console.log(JSON.stringify(payload))
    }
    else {
      console.error(`${payload.code}: ${payload.error}`)
      if (idempotencyKey) {
        console.error(`Idempotency-Key: ${idempotencyKey}`)
        console.error(payload.retryHint)
      }
    }
    process.exitCode = 1
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false
  const resolved = resolve(process.argv[1])
  try {
    return pathToFileURL(realpathSync(resolved)).href === import.meta.url
  }
  catch {
    return pathToFileURL(resolved).href === import.meta.url
  }
}

if (isMainEntry()) await main()
