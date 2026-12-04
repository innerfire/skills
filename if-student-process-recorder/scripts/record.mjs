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

说明：
- 凭据按角色独立存放于 ~/.config/innerfire-auth-cli/projects/xai-student-process/session.json (0600)
- 回环监听仅绑定 127.0.0.1:0/callback（正则 ^http://127\\.0\\.0\\.1:\\d+/callback$），绝不打印裸 Token
- upload 默认仅做草稿上传与预览；仅当显式传入 --yes 时才执行 POST /v1/student/process-records/commits（生成 .md v1）
- 严禁绑定任何 submissionId / course_report / 父日程 / 整个实践清单，绝不改写本地 .md 文件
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

function resolveAuthoritativeTarget(catalogData, selector) {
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
      '未在开放学习目标中找到匹配的里程碑，请先运行 targets list 核对具体目标与开放状态',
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
  if (matched.derivedStatus !== 'learning') {
    throw fail(
      `目标里程碑所属日程/实践状态为 "${matched.derivedStatus}"（仅允许 learning 状态上传）`,
      'PROCESS_RECORD_TARGET_CLOSED',
    )
  }
  if (!matched.isOpen || !matched.chapterOpen || !matched.milestoneOpen || !matched.taskOpen) {
    throw fail(
      '目标里程碑当前未开放（isOpen !== true），禁止上传过程记录',
      'PROCESS_RECORD_TARGET_CLOSED',
    )
  }
  if (!matched.allowedActions.includes('write')) {
    throw fail(
      '当前目标里程碑缺少 write 权限，禁止上传过程记录',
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
      )
    }
  }

  const targetListQuery = new URLSearchParams({
    onlyOpen: 'false',
    targetType: selector.targetType || 'all',
  })
  const targetsRes = await executeRequest({
    ...args,
    method: 'GET',
    path: `/v1/student/process-records/targets?${targetListQuery.toString()}`,
    autoLogin: !args.noLogin,
    requestTimeoutMs,
  })

  const matched = resolveAuthoritativeTarget(targetsRes.data, selector)
  const target = matched.target
  const cfg = targetsRes.config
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

  const draftRes = await executeRequest({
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

  if (!args.yes) {
    return {
      mode: 'preview',
      committed: false,
      target,
      milestone: {
        milestoneId: matched.milestoneId,
        milestoneName: matched.milestoneName,
        derivedStatus: matched.derivedStatus,
        isOpen: matched.isOpen,
        allowedActions: matched.allowedActions,
      },
      sessionId,
      transcript: {
        sourcePath: transcript.sourcePath,
        fileName: transcript.fileName,
        byteLength: transcript.byteLength,
        sha256: transcript.sha256,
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
    createdAt: new Date().toISOString(),
  })

  return await executeCommitRequest(args, cfg, idempotencyKey, target, commitBody, requestTimeoutMs)
}

async function executeCommitRequest(args, cfg, idempotencyKey, target, commitBody, requestTimeoutMs) {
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
    return {
      mode: 'commit',
      committed: true,
      idempotencyKey,
      target,
      ...commitData,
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

function formatUploadText(result) {
  if (result.mode === 'preview') {
    const lines = [
      `[预览模式 · 尚未提交] 里程碑: ${result.milestone?.milestoneName || result.target?.milestoneId}`,
      `target: ${JSON.stringify(result.target)}`,
      `sessionId: ${result.sessionId}`,
      `draftId: ${result.draftId} (draftRevision=${result.draftRevision})`,
      `.md: ${result.transcript?.byteLength} bytes, sha256=${result.transcript?.sha256}`,
      `附件去重: 输入=${result.deduplication?.inputResourceCount}, 映射条目=${result.deduplication?.manifestResourceCount}, 本次物理上传=${result.deduplication?.uniquePhysicalUploads}`,
    ]
    for (const r of result.preview?.resources || []) {
      lines.push(`  - ${r.normalizedPath} (fileObjectId=${r.fileObjectId}, sha256=${r.contentSha256}, bytes=${r.fileSize})`)
    }
    lines.push('确认无误后请追加 --yes 执行正式提交（生成 .md v1）。')
    return lines.join('\n')
  }
  const lines = [
    `[正式提交成功] commitRevision=${result.commitRevision}, latestTranscriptVersionNo=${result.latestTranscriptVersionNo}`,
    `Idempotency-Key: ${result.idempotencyKey}`,
    `sessionId: ${result.sessionId} (sessionIdRef=${result.sessionIdRef})`,
    `transcriptVersionId: ${result.transcriptVersionId}, transcriptFileObjectId: ${result.transcriptFileObjectId}`,
    `activeResourceCount: ${result.activeResourceCount}, activeResourceTotalBytes: ${result.activeResourceTotalBytes}`,
  ]
  for (const r of result.resources || []) {
    lines.push(`  - ${r.normalizedPath} (v${r.versionNo}, fileObjectId=${r.fileObjectId}, sha256=${r.contentSha256})`)
  }
  return lines.join('\n')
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
    else {
      console.log(JSON.stringify(result, null, 2))
    }
  }
  catch (error) {
    const idempotencyKey = typeof error?.idempotencyKey === 'string' ? error.idempotencyKey : undefined
    const serverCode = typeof error?.details?.serverCode === 'string' && error.details.serverCode
      ? error.details.serverCode
      : undefined
    const payload = redact({
      ok: false,
      code: error?.code || 'internal',
      ...(serverCode ? { serverCode } : {}),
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
