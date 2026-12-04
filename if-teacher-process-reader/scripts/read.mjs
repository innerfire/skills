#!/usr/bin/env node
/**
 * Teacher process-record read-only CLI (`if-teacher-process-reader`).
 * Zero external runtime dependencies (Node.js >= 20).
 */
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ROLE_PROFILE,
  clearSession,
  executeRawRequest,
  executeRequest,
  fail,
  getSession,
  isSessionExpired,
  loadRuntimeConfig,
  loginProject,
  redact,
  saveProjectConfig,
} from './auth-client.mjs'

const TARGET_TYPES_FOR_LIST = new Set(['all', 'schedule_milestone', 'practice_milestone'])
const TARGET_TYPES_FOR_MILESTONE = new Set(['schedule_milestone', 'practice_milestone'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/

const FORBIDDEN_WRITE_COMMANDS = new Set([
  'upload',
  'commit',
  'commits',
  'draft',
  'drafts',
  'delete',
  'remove',
  'rm',
  'write',
  'put',
  'post',
  'patch',
  'submit',
  'discard',
  'update',
  'create',
  'edit',
])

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

const HELP = `教师过程记录读取（if-teacher-process-reader · 纯只读）

node read.mjs config [--json]
node read.mjs config set [--url <cmsOrigin>] [--casdoor <casdoorOrigin>] [--client-id <id>] [--relay-start-url <url>] [--relay-callback-url <url>] [--clear-relay] [--json]
node read.mjs login [--url <cmsOrigin>] [--casdoor <casdoorOrigin>] [--client-id <id>] [--no-open] [--json]
node read.mjs whoami [--no-login] [--no-open] [--json]
node read.mjs logout [--json]
node read.mjs targets list [--only-open] [--target-type all|schedule_milestone|practice_milestone] [--no-login] [--no-open] [--timeout-ms <ms>] [--json]
node read.mjs sessions list (--target <json> | --milestone-id <uuid> [--target-type schedule_milestone|practice_milestone] [--schedule-id <uuid>] [--snapshot-id <uuid>] [--practice-checklist-id <uuid>] [--practice-task-id <uuid>]) [--student <externalId>] [--source-type <type>] [--updated-after <iso>] [--cursor <c>] [--limit <n>] [--no-login] [--no-open] [--timeout-ms <ms>] [--json]
node read.mjs pull (--target <json> | --milestone-id <uuid> [--target-type schedule_milestone|practice_milestone] [--schedule-id <uuid>] [--snapshot-id <uuid>] [--practice-checklist-id <uuid>] [--practice-task-id <uuid>]) --student <externalId> --session-id <id> --out-dir <dir> [--transcript-version <n>] [--resource-version <n>] [--include-history] [--no-login] [--no-open] [--timeout-ms <ms>] [--json]
node read.mjs resolve-file (--target <json> | --milestone-id <uuid> [--target-type schedule_milestone|practice_milestone] [--schedule-id <uuid>] [--snapshot-id <uuid>] [--practice-checklist-id <uuid>] [--practice-task-id <uuid>]) --student <externalId> --session-id <id> --reference <rawPathOrName> [--no-login] [--no-open] [--timeout-ms <ms>] [--json]

说明：
- 纯只读工具，严禁提供任何写、修改或删除学生过程记录的能力
- 凭据按角色独立存放于 ~/.config/innerfire-auth-cli/projects/xai-teacher-process/session.json (0600)
- 回环监听仅绑定 127.0.0.1:0/callback（正则 ^http://127\\.0\\.0\\.1:\\d+/callback$），绝不打印裸 Token
- sessions list / pull / resolve-file 必须显式绑定单一具体里程碑目标，严禁聚合父日程或整个实践清单
- pull 默认拉取最新正式 .md 与最新活跃资源映射；可通过 --transcript-version / --resource-version / --include-history 审计历史版本
- pull 在鉴权、session-detail 与原文拉取验证通过前绝不创建 --out-dir；落盘前强制校验 SHA-256 与防路径穿越
`

function hasNoControlChars(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1F || code === 0x7F) return false
  }
  return true
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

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

function parsePositiveInt(rawValue, flagName) {
  const str = String(rawValue ?? '').trim()
  if (!/^[1-9]\d*$/.test(str)) {
    throw fail(`${flagName} 必须为正整数`, 'invalid_input')
  }
  const num = Number.parseInt(str, 10)
  if (!Number.isSafeInteger(num) || num < 1) {
    throw fail(`${flagName} 必须为正整数`, 'invalid_input')
  }
  return num
}

function parseFlags(argv) {
  const flags = {}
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

    if (key === 'json' && inlineValue === undefined) {
      flags.json = true
      continue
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
    if (key === 'include-history' && inlineValue === undefined) {
      flags.includeHistory = true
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
    else if (key === 'include-history') {
      if (value === 'true') flags.includeHistory = true
      else if (value === 'false') flags.includeHistory = false
      else throw fail('--include-history 仅支持 true 或 false', 'invalid_input')
    }
    else if (key === 'target-type') flags.targetType = value
    else if (key === 'target') flags.targetJson = value
    else if (key === 'milestone-id') flags.milestoneId = value
    else if (key === 'schedule-id' || key === 'parent-schedule-id') flags.parentScheduleId = value
    else if (key === 'snapshot-id' || key === 'schedule-snapshot-id') flags.scheduleSnapshotId = value
    else if (key === 'practice-checklist-id' || key === 'parent-practice-checklist-id') flags.parentPracticeChecklistId = value
    else if (key === 'practice-task-id') flags.practiceTaskId = value
    else if (key === 'student' || key === 'student-external-id') flags.studentExternalId = value
    else if (key === 'session-id') flags.sessionId = value
    else if (key === 'source-type') flags.sourceType = value
    else if (key === 'updated-after') flags.updatedAfter = value
    else if (key === 'cursor') flags.cursor = value
    else if (key === 'limit') flags.limit = parsePositiveInt(value, '--limit')
    else if (key === 'out-dir') flags.outDir = value
    else if (key === 'transcript-version') flags.transcriptVersion = parsePositiveInt(value, '--transcript-version')
    else if (key === 'resource-version') flags.resourceVersion = parsePositiveInt(value, '--resource-version')
    else if (key === 'reference') flags.reference = value
    else if (key === 'timeout-ms') flags.requestTimeoutMs = parsePositiveInt(value, '--timeout-ms')
    else throw fail(`无法识别参数 --${key}`, 'invalid_input')
  }
  return flags
}

export function parseArgs(argv = []) {
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    return { command: 'help' }
  }
  const [command, sub, ...rest] = argv
  if (command && FORBIDDEN_WRITE_COMMANDS.has(command.toLowerCase())) {
    throw fail(`纯只读工具禁止写/上传/删除过程记录命令 "${command}"`, 'invalid_input')
  }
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
  if (command === 'sessions') {
    if (sub === 'list') return { command: 'sessions-list', ...parseFlags(rest) }
    throw fail(`未知 sessions 子命令 ${sub || ''}`.trim(), 'invalid_input')
  }
  if (command === 'pull') return { command: 'pull', ...parseFlags(argv.slice(1)) }
  if (command === 'resolve-file') return { command: 'resolve-file', ...parseFlags(argv.slice(1)) }
  throw fail(`未知命令 ${command || ''}`.trim(), 'invalid_input')
}

function resolveRequestTimeoutMs(args) {
  const rawTimeout = args.requestTimeoutMs ?? process.env.XAI_TEACHER_PROCESS_TIMEOUT_MS
  if (rawTimeout === undefined || rawTimeout === '') return undefined
  const ms = Number(rawTimeout)
  if (Number.isSafeInteger(ms) && ms > 0) return ms
  return undefined
}

function assertSafeUuid(value, label) {
  if (typeof value !== 'string' || !UUID_RE.test(value.trim())) {
    throw fail(`${label} 必须为合法 UUID`, 'PROCESS_RECORD_TARGET_INVALID')
  }
  return value.trim()
}

function readOptionalUuid(value, label) {
  if (value === undefined) return undefined
  return assertSafeUuid(value, label)
}

function validateStudentExternalId(rawStudent) {
  if (typeof rawStudent !== 'string') {
    throw fail('缺少学生标识 --student <externalId>', 'invalid_input')
  }
  const normalized = rawStudent.trim().normalize('NFC')
  if (normalized.length < 1 || normalized.length > 512 || !hasNoControlChars(normalized)) {
    throw fail('studentExternalId 无效：不能为空、超过 512 字符或包含控制字符', 'invalid_input')
  }
  return normalized
}

function validateSessionId(rawSessionId) {
  if (typeof rawSessionId !== 'string') {
    throw fail('缺少会话标识 --session-id <id>', 'invalid_input')
  }
  const normalized = rawSessionId.trim().normalize('NFC')
  if (normalized.length < 1 || normalized.length > 512 || !hasNoControlChars(normalized)) {
    throw fail('sessionId 无效：不能为空、超过 512 字符或包含控制字符', 'invalid_input')
  }
  return normalized
}

function validateReference(rawReference) {
  if (typeof rawReference !== 'string') {
    throw fail('缺少待解析路径或文件名 --reference <rawPathOrName>', 'invalid_input')
  }
  if (rawReference.length < 1 || rawReference.length > 2048 || rawReference.trim().length === 0 || !hasNoControlChars(rawReference)) {
    throw fail('reference 无效：不能为空白、超过 2048 字符或包含控制字符', 'invalid_input')
  }
  return rawReference
}

function parseTeacherTargetSelector(args) {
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

    if (typeof parsedJsonTarget.targetType !== 'string' || !TARGET_TYPES_FOR_MILESTONE.has(parsedJsonTarget.targetType)) {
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
      milestoneId: readOptionalUuid(parsedJsonTarget.milestoneId, 'target.milestoneId'),
      parentScheduleId: readOptionalUuid(parsedJsonTarget.parentScheduleId, 'target.parentScheduleId'),
      scheduleSnapshotId: readOptionalUuid(parsedJsonTarget.scheduleSnapshotId, 'target.scheduleSnapshotId'),
      parentPracticeChecklistId: readOptionalUuid(
        parsedJsonTarget.parentPracticeChecklistId,
        'target.parentPracticeChecklistId',
      ),
      practiceTaskId: readOptionalUuid(parsedJsonTarget.practiceTaskId, 'target.practiceTaskId'),
    }

    if (selector.targetType === 'schedule_milestone') {
      if (!selector.parentScheduleId || !selector.scheduleSnapshotId || !selector.milestoneId) {
        throw fail('schedule_milestone --target 缺少必需字段 parentScheduleId / scheduleSnapshotId / milestoneId', 'PROCESS_RECORD_TARGET_INVALID')
      }
      return {
        complete: true,
        target: {
          targetType: 'schedule_milestone',
          parentScheduleId: selector.parentScheduleId,
          scheduleSnapshotId: selector.scheduleSnapshotId,
          milestoneId: selector.milestoneId,
        },
        selector,
      }
    }

    if (!selector.parentPracticeChecklistId || !selector.practiceTaskId || !selector.milestoneId) {
      throw fail('practice_milestone --target 缺少必需字段 parentPracticeChecklistId / practiceTaskId / milestoneId', 'PROCESS_RECORD_TARGET_INVALID')
    }
    return {
      complete: true,
      target: {
        targetType: 'practice_milestone',
        parentPracticeChecklistId: selector.parentPracticeChecklistId,
        practiceTaskId: selector.practiceTaskId,
        ...(selector.scheduleSnapshotId ? { scheduleSnapshotId: selector.scheduleSnapshotId } : {}),
        milestoneId: selector.milestoneId,
      },
      selector,
    }
  }

  if (args.targetType !== undefined) {
    if (typeof args.targetType !== 'string' || !TARGET_TYPES_FOR_MILESTONE.has(args.targetType)) {
      throw fail(
        `过程记录仅支持绑定 schedule_milestone 或 practice_milestone，禁止绑定 "${String(args.targetType)}"`,
        'PROCESS_RECORD_TARGET_INVALID',
      )
    }
  }

  const selector = {
    targetType: args.targetType || undefined,
    milestoneId: readOptionalUuid(args.milestoneId, '--milestone-id'),
    parentScheduleId: readOptionalUuid(args.parentScheduleId, '--schedule-id'),
    scheduleSnapshotId: readOptionalUuid(args.scheduleSnapshotId, '--snapshot-id'),
    parentPracticeChecklistId: readOptionalUuid(args.parentPracticeChecklistId, '--practice-checklist-id'),
    practiceTaskId: readOptionalUuid(args.practiceTaskId, '--practice-task-id'),
  }

  if (!selector.milestoneId) {
    if (selector.parentScheduleId || selector.parentPracticeChecklistId || selector.practiceTaskId || selector.scheduleSnapshotId) {
      throw fail(
        '禁止对父日程、实践任务或整个实践清单聚合读取，必须显式指定具体里程碑（--milestone-id 或完整 --target JSON）',
        'PROCESS_RECORD_TARGET_INVALID',
      )
    }
    throw fail(
      '必须显式指定唯一具体里程碑目标（--milestone-id 或 --target JSON），严禁聚合或静默选第一项',
      'PROCESS_RECORD_TARGET_INVALID',
    )
  }

  if (selector.targetType === 'schedule_milestone' && (selector.parentPracticeChecklistId || selector.practiceTaskId)) {
    throw fail('schedule_milestone 目标不能同时传入实践清单/任务参数', 'PROCESS_RECORD_TARGET_INVALID')
  }
  if (selector.targetType === 'practice_milestone' && selector.parentScheduleId) {
    throw fail('practice_milestone 目标不能传入课程父日程 --schedule-id', 'PROCESS_RECORD_TARGET_INVALID')
  }
  if (selector.parentScheduleId && (selector.parentPracticeChecklistId || selector.practiceTaskId)) {
    throw fail('不能混用课程日程与实践清单参数', 'PROCESS_RECORD_TARGET_INVALID')
  }

  const resolvedType = selector.targetType
    || (selector.parentScheduleId ? 'schedule_milestone' : undefined)
    || ((selector.parentPracticeChecklistId || selector.practiceTaskId) ? 'practice_milestone' : undefined)

  if (resolvedType === 'schedule_milestone' && selector.parentScheduleId && selector.scheduleSnapshotId) {
    return {
      complete: true,
      target: {
        targetType: 'schedule_milestone',
        parentScheduleId: selector.parentScheduleId,
        scheduleSnapshotId: selector.scheduleSnapshotId,
        milestoneId: selector.milestoneId,
      },
      selector,
    }
  }

  if (resolvedType === 'practice_milestone' && selector.parentPracticeChecklistId && selector.practiceTaskId) {
    return {
      complete: true,
      target: {
        targetType: 'practice_milestone',
        parentPracticeChecklistId: selector.parentPracticeChecklistId,
        practiceTaskId: selector.practiceTaskId,
        ...(selector.scheduleSnapshotId ? { scheduleSnapshotId: selector.scheduleSnapshotId } : {}),
        milestoneId: selector.milestoneId,
      },
      selector,
    }
  }

  return {
    complete: false,
    target: null,
    selector,
  }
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
        entries.push({
          targetType: 'practice_milestone',
          target,
          parentPracticeChecklistId: target.parentPracticeChecklistId ?? checklist.practiceChecklistId,
          practiceTaskId: target.practiceTaskId ?? task.practiceTaskId,
          scheduleSnapshotId: target.scheduleSnapshotId ?? task.snapshotId,
          milestoneId: milestone.milestoneId ?? target.milestoneId,
          milestoneName: milestone.milestoneName ?? '',
        })
      }
    }
  }
  return entries
}

async function resolveTeacherTarget(args, parsedTarget, requestTimeoutMs) {
  if (parsedTarget.complete) {
    return parsedTarget.target
  }
  const selector = parsedTarget.selector
  const query = new URLSearchParams({
    onlyOpen: 'false',
    targetType: selector.targetType || 'all',
  })
  const res = await executeRequest({
    ...args,
    method: 'GET',
    path: `/v1/teacher/process-records/targets?${query.toString()}`,
    autoLogin: !args.noLogin,
    requestTimeoutMs,
  })
  const allEntries = flattenTargetsCatalog(res.data)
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
      '未在教师目标目录中找到匹配的里程碑，请先运行 targets list 核对或传入完整 --target JSON',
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
  return matches[0].target
}

function buildMilestoneClosureSearchParams(target) {
  const params = new URLSearchParams()
  params.set('targetType', target.targetType)
  if (target.targetType === 'schedule_milestone') {
    params.set('parentScheduleId', target.parentScheduleId)
    params.set('scheduleSnapshotId', target.scheduleSnapshotId)
  }
  else {
    params.set('parentPracticeChecklistId', target.parentPracticeChecklistId)
    params.set('practiceTaskId', target.practiceTaskId)
    if (target.scheduleSnapshotId) {
      params.set('scheduleSnapshotId', target.scheduleSnapshotId)
    }
  }
  params.set('milestoneId', target.milestoneId)
  return params
}

function assertSafeFileName(rawName, label = 'fileName') {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw fail(`服务端返回了空的 ${label}`, 'protocol')
  }
  if (!hasNoControlChars(rawName)) {
    throw fail(`服务端返回的 ${label} 包含非法控制字符`, 'security')
  }
  const trimmed = rawName.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    throw fail(`服务端返回的 ${label} 非法（"${rawName}"）`, 'security')
  }
  if (
    trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes('..')
    || WINDOWS_DRIVE_RE.test(trimmed)
  ) {
    throw fail(`服务端返回的 ${label} 疑似路径穿越或绝对路径（"${rawName}"），已拒绝落盘`, 'security')
  }
  return trimmed
}

function extractDispositionFilename(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return null
  const extMatch = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\s]+)/i.exec(headerValue)
  if (extMatch) {
    let decoded
    try {
      decoded = decodeURIComponent(extMatch[1])
    }
    catch {
      throw fail('服务端 Content-Disposition filename* 编码无效', 'security')
    }
    return assertSafeFileName(decoded, 'Content-Disposition filename')
  }
  const quotedMatch = /filename\s*=\s*"([^"]*)"/i.exec(headerValue)
  if (quotedMatch) {
    return assertSafeFileName(quotedMatch[1], 'Content-Disposition filename')
  }
  const plainMatch = /filename\s*=\s*([^;\s]+)/i.exec(headerValue)
  if (plainMatch) {
    return assertSafeFileName(plainMatch[1], 'Content-Disposition filename')
  }
  return null
}

function validateSafeRelativePath(relPath) {
  if (typeof relPath !== 'string' || !relPath || !hasNoControlChars(relPath)) {
    throw fail('写入路径非法或包含控制字符', 'security')
  }
  if (relPath.startsWith('/') || relPath.startsWith('\\') || relPath.includes('\\') || WINDOWS_DRIVE_RE.test(relPath)) {
    throw fail(`禁止写入绝对路径或非 POSIX 相对路径: ${relPath}`, 'security')
  }
  const segments = relPath.split('/')
  if (segments.length === 0 || segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw fail(`写入路径包含非法段: ${relPath}`, 'security')
  }
  return segments
}

async function ensureSafeSubdir(outDirReal, dirSegments, createdPaths) {
  let current = outDirReal
  for (const segment of dirSegments) {
    current = join(current, segment)
    const resolved = resolve(current)
    if (!resolved.startsWith(`${outDirReal}${sep}`)) {
      throw fail(`目标目录越出输出根目录: ${resolved}`, 'security')
    }
    let st = null
    try {
      st = await lstat(resolved)
    }
    catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw fail(`输出子路径存在符号链接或非目录对象，拒绝写入: ${resolved}`, 'security')
      }
      const realCurrent = await realpath(resolved)
      if (!realCurrent.startsWith(`${outDirReal}${sep}`)) {
        throw fail(`检测到输出目录符号链接逃逸: ${resolved}`, 'security')
      }
    }
    else {
      await mkdir(resolved)
      createdPaths.push(resolved)
    }
  }
  return current
}

async function writeSafeOutputFile(outDirReal, relPath, content, createdPaths) {
  const segments = validateSafeRelativePath(relPath)
  const dirSegments = segments.slice(0, -1)
  const fileName = assertSafeFileName(segments[segments.length - 1], 'output fileName')
  const parentDir = await ensureSafeSubdir(outDirReal, dirSegments, createdPaths)
  const targetPath = resolve(parentDir, fileName)
  if (!targetPath.startsWith(`${outDirReal}${sep}`)) {
    throw fail(`目标文件路径越出输出根目录: ${relPath}`, 'security')
  }
  let existingStat = null
  try {
    existingStat = await lstat(targetPath)
  }
  catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  if (existingStat?.isSymbolicLink()) {
    throw fail(`目标文件位置存在符号链接，拒绝写入: ${relPath}`, 'security')
  }
  await writeFile(targetPath, content)
  createdPaths.push(targetPath)
  return targetPath
}

function validateSha256Hex(rawHash, label) {
  if (typeof rawHash !== 'string' || !SHA256_HEX_RE.test(rawHash.trim())) {
    throw fail(`${label} 缺少有效的 SHA-256 摘要`, 'protocol')
  }
  return rawHash.trim().toLowerCase()
}

function assertNormalizedPathSafeForMetadata(rawPath, label, { allowDotDot = false } = {}) {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || !hasNoControlChars(rawPath)) {
    throw fail(`服务端返回的 ${label} 无效或包含控制字符`, 'security')
  }
  if (!allowDotDot) {
    const slashNormalized = rawPath.replaceAll('\\', '/')
    const segments = slashNormalized.split('/')
    if (segments.includes('..')) {
      throw fail(`服务端返回的 ${label} 包含禁止的 ".." 段（"${rawPath}"）`, 'security')
    }
  }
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
    requestTimeoutMs: resolveRequestTimeoutMs(args),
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
    path: `/v1/teacher/process-records/targets?${query.toString()}`,
    autoLogin: !args.noLogin,
    requestTimeoutMs: resolveRequestTimeoutMs(args),
  })

  const data = res.data || {}
  const courseSchedules = Array.isArray(data.courseSchedules) ? data.courseSchedules : []
  const practiceChecklists = Array.isArray(data.practiceChecklists) ? data.practiceChecklists : []

  let practiceTaskCount = 0
  let totalMilestones = 0
  let readableMilestones = 0

  for (const schedule of courseSchedules) {
    const milestones = Array.isArray(schedule?.milestones) ? schedule.milestones : []
    totalMilestones += milestones.length
    for (const m of milestones) {
      if (Array.isArray(m?.allowedActions) && m.allowedActions.includes('read')) {
        readableMilestones += 1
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
        if (Array.isArray(m?.allowedActions) && m.allowedActions.includes('read')) {
          readableMilestones += 1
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
      readableMilestones,
    },
  }
}

async function cmdSessionsList(args) {
  const parsedTarget = parseTeacherTargetSelector(args)
  const requestTimeoutMs = resolveRequestTimeoutMs(args)

  let studentExternalId
  if (args.studentExternalId !== undefined) {
    studentExternalId = validateStudentExternalId(args.studentExternalId)
  }

  let sourceType
  if (args.sourceType !== undefined) {
    const trimmed = String(args.sourceType).trim()
    if (!trimmed || !hasNoControlChars(trimmed)) {
      throw fail('--source-type 参数无效', 'invalid_input')
    }
    sourceType = trimmed
  }

  let updatedAfter
  if (args.updatedAfter !== undefined) {
    const trimmed = String(args.updatedAfter).trim()
    if (!trimmed || !hasNoControlChars(trimmed) || Number.isNaN(Date.parse(trimmed))) {
      throw fail('--updated-after 必须为合法 ISO 8601 时间字符串', 'invalid_input')
    }
    updatedAfter = trimmed
  }

  let cursor
  if (args.cursor !== undefined) {
    const trimmed = String(args.cursor).trim()
    if (!trimmed || trimmed.length > 1024 || !hasNoControlChars(trimmed)) {
      throw fail('--cursor 参数无效', 'invalid_input')
    }
    cursor = trimmed
  }

  let limit
  if (args.limit !== undefined) {
    if (args.limit < 1 || args.limit > 100) {
      throw fail('--limit 必须在 1..100 之间', 'invalid_input')
    }
    limit = args.limit
  }

  const target = await resolveTeacherTarget(args, parsedTarget, requestTimeoutMs)
  const milestoneId = assertSafeUuid(target.milestoneId, 'milestoneId')
  const query = buildMilestoneClosureSearchParams(target)
  if (studentExternalId !== undefined) query.set('studentExternalId', studentExternalId)
  if (sourceType !== undefined) query.set('sourceType', sourceType)
  if (updatedAfter !== undefined) query.set('updatedAfter', updatedAfter)
  if (cursor !== undefined) query.set('cursor', cursor)
  if (limit !== undefined) query.set('limit', String(limit))

  const res = await executeRequest({
    ...args,
    method: 'GET',
    path: `/v1/teacher/process-records/milestones/${milestoneId}/sessions?${query.toString()}`,
    autoLogin: !args.noLogin,
    requestTimeoutMs,
  })

  const data = res.data || {}
  const items = Array.isArray(data.items) ? data.items : []
  for (const item of items) {
    if (item?.lifecycleState && item.lifecycleState !== 'published') {
      throw fail('会话列表响应包含非 published 状态的草稿记录，已拒绝展示', 'protocol')
    }
  }

  return {
    schemaVersion: data.schemaVersion ?? 1,
    target: data.target || target,
    items,
    nextCursor: data.nextCursor ?? null,
    summary: {
      itemCount: items.length,
      hasNextPage: Boolean(data.nextCursor),
    },
  }
}

async function cmdPull(args) {
  const parsedTarget = parseTeacherTargetSelector(args)
  const studentExternalId = validateStudentExternalId(args.studentExternalId)
  const sessionId = validateSessionId(args.sessionId)
  const requestTimeoutMs = resolveRequestTimeoutMs(args)

  if (typeof args.outDir !== 'string' || !args.outDir.trim() || !hasNoControlChars(args.outDir)) {
    throw fail('缺少有效的输出目录 --out-dir <dir>', 'invalid_input')
  }
  const outDirResolved = resolve(args.outDir.trim())

  let outDirExistedBefore = false
  try {
    const existing = await lstat(outDirResolved)
    if (existing.isSymbolicLink()) {
      throw fail('输出目录不允许为符号链接', 'security')
    }
    if (!existing.isDirectory()) {
      throw fail(`输出路径已存在且不是目录: ${args.outDir}`, 'invalid_input')
    }
    outDirExistedBefore = true
  }
  catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }

  const target = await resolveTeacherTarget(args, parsedTarget, requestTimeoutMs)
  const milestoneId = assertSafeUuid(target.milestoneId, 'milestoneId')

  const detailQuery = buildMilestoneClosureSearchParams(target)
  detailQuery.set('studentExternalId', studentExternalId)
  detailQuery.set('sessionId', sessionId)
  if (args.transcriptVersion !== undefined) {
    detailQuery.set('transcriptVersion', String(args.transcriptVersion))
  }
  if (args.resourceVersion !== undefined) {
    detailQuery.set('resourceVersion', String(args.resourceVersion))
  }
  if (args.includeHistory !== undefined) {
    detailQuery.set('includeHistory', args.includeHistory ? 'true' : 'false')
  }

  const detailRes = await executeRequest({
    ...args,
    method: 'GET',
    path: `/v1/teacher/process-records/milestones/${milestoneId}/session-detail?${detailQuery.toString()}`,
    autoLogin: !args.noLogin,
    requestTimeoutMs,
  })

  const detail = detailRes.data || {}
  if (!detail.session || detail.session.lifecycleState !== 'published') {
    throw fail('服务端返回的过程记录会话未处于 published 状态', 'protocol')
  }
  if (!detail.transcript || !Number.isSafeInteger(detail.transcript.versionNo) || detail.transcript.versionNo < 1) {
    throw fail('服务端返回的 session-detail 缺少有效 transcript 元数据', 'protocol')
  }
  const expectedTranscriptSha256 = validateSha256Hex(detail.transcript.contentSha256, 'transcript.contentSha256')
  const resources = Array.isArray(detail.resources) ? detail.resources : []

  // Pre-validate all resource metadata before touching local filesystem.
  const nameCountsByVersion = new Map()
  const validatedResources = resources.map((item) => {
    const fileObjectId = assertSafeUuid(item?.fileObjectId, 'resource.fileObjectId')
    const contentSha256 = validateSha256Hex(item?.contentSha256, `resource(${fileObjectId}).contentSha256`)
    const safeFileName = assertSafeFileName(item?.fileName, 'resource.fileName')
    assertNormalizedPathSafeForMetadata(item?.sourcePath ?? '', 'resource.sourcePath', { allowDotDot: true })
    assertNormalizedPathSafeForMetadata(item?.normalizedPath ?? '', 'resource.normalizedPath')
    const versionNo = Number(item?.versionNo)
    if (!Number.isSafeInteger(versionNo) || versionNo < 1) {
      throw fail(`资源 "${safeFileName}" 缺少有效的 versionNo`, 'protocol')
    }
    const countKey = `${versionNo}:${safeFileName}`
    nameCountsByVersion.set(countKey, (nameCountsByVersion.get(countKey) || 0) + 1)
    return {
      ...item,
      fileObjectId,
      contentSha256,
      safeFileName,
      versionNo,
    }
  })

  const transcriptQuery = buildMilestoneClosureSearchParams(target)
  transcriptQuery.set('studentExternalId', studentExternalId)
  transcriptQuery.set('sessionId', sessionId)
  if (args.transcriptVersion !== undefined) {
    transcriptQuery.set('transcriptVersion', String(args.transcriptVersion))
  }

  const transcriptRes = await executeRawRequest({
    ...args,
    method: 'GET',
    path: `/v1/teacher/process-records/milestones/${milestoneId}/transcript?${transcriptQuery.toString()}`,
    autoLogin: !args.noLogin,
    requestTimeoutMs,
  })

  const transcriptHeaderDisposition = transcriptRes.headers.get('content-disposition')
  if (transcriptHeaderDisposition) {
    extractDispositionFilename(transcriptHeaderDisposition)
  }
  const transcriptHeaderSha256 = validateSha256Hex(
    transcriptRes.headers.get('x-content-sha256'),
    'transcript response X-Content-SHA256',
  )
  if (transcriptHeaderSha256 !== expectedTranscriptSha256) {
    throw fail(
      `正式 .md 响应头 X-Content-SHA256 (${transcriptHeaderSha256}) 与详情元数据 (${expectedTranscriptSha256}) 不一致`,
      'sha256_mismatch',
    )
  }
  const actualTranscriptSha256 = sha256Hex(transcriptRes.bytes)
  if (actualTranscriptSha256 !== expectedTranscriptSha256) {
    throw fail(
      `正式 .md 实际内容 SHA-256 (${actualTranscriptSha256}) 与预期 (${expectedTranscriptSha256}) 不一致`,
      'sha256_mismatch',
    )
  }
  if (
    Number.isSafeInteger(detail.transcript.byteLength)
    && detail.transcript.byteLength > 0
    && transcriptRes.bytes.byteLength !== detail.transcript.byteLength
  ) {
    throw fail(
      `正式 .md 字节长度 (${transcriptRes.bytes.byteLength}) 与详情元数据 (${detail.transcript.byteLength}) 不一致`,
      'protocol',
    )
  }

  // Only create --out-dir after auth, session-detail, and transcript integrity checks all succeeded.
  const createdPaths = []
  try {
    if (!outDirExistedBefore) {
      await mkdir(outDirResolved, { recursive: true })
    }
    const outDirStat = await lstat(outDirResolved)
    if (outDirStat.isSymbolicLink() || !outDirStat.isDirectory()) {
      throw fail('输出目录不允许为符号链接或非目录', 'security')
    }
    const outDirReal = await realpath(outDirResolved)

    const transcriptRelPath = `transcript-v${detail.transcript.versionNo}.md`
    const transcriptLocalPath = await writeSafeOutputFile(outDirReal, transcriptRelPath, transcriptRes.bytes, createdPaths)

    const usedRelPaths = new Set([transcriptRelPath])
    const downloadCache = new Map()
    const downloadedResources = []

    for (let idx = 0; idx < validatedResources.length; idx++) {
      const resource = validatedResources[idx]
      const countKey = `${resource.versionNo}:${resource.safeFileName}`
      const hasDuplicateName = (nameCountsByVersion.get(countKey) || 0) > 1
      let relPath = hasDuplicateName
        ? `files/v${resource.versionNo}/${resource.fileObjectId.slice(0, 8)}-${resource.safeFileName}`
        : `files/v${resource.versionNo}/${resource.safeFileName}`
      if (usedRelPaths.has(relPath)) {
        relPath = `files/v${resource.versionNo}/${resource.fileObjectId.slice(0, 8)}-${idx + 1}-${resource.safeFileName}`
      }
      usedRelPaths.add(relPath)

      const fileQuery = buildMilestoneClosureSearchParams(target)
      fileQuery.set('studentExternalId', studentExternalId)
      fileQuery.set('sessionId', sessionId)
      if (args.resourceVersion !== undefined) {
        fileQuery.set('resourceVersion', String(args.resourceVersion))
      }
      if (args.includeHistory !== undefined) {
        fileQuery.set('includeHistory', args.includeHistory ? 'true' : 'false')
      }
      else if (args.resourceVersion === undefined) {
        fileQuery.set('includeHistory', 'false')
      }

      const cacheKey = `${resource.fileObjectId}?${fileQuery.toString()}`
      let fileBytes = downloadCache.get(cacheKey)
      if (!fileBytes) {
        const fileRes = await executeRawRequest({
          ...args,
          method: 'GET',
          path: `/v1/teacher/process-records/milestones/${milestoneId}/files/${resource.fileObjectId}/content?${fileQuery.toString()}`,
          autoLogin: !args.noLogin,
          requestTimeoutMs,
        })

        const fileDisposition = fileRes.headers.get('content-disposition')
        if (fileDisposition) {
          extractDispositionFilename(fileDisposition)
        }
        const headerSha256 = validateSha256Hex(
          fileRes.headers.get('x-content-sha256'),
          `附件 ${resource.safeFileName} X-Content-SHA256`,
        )
        if (headerSha256 !== resource.contentSha256) {
          throw fail(
            `附件 "${resource.safeFileName}" 响应头 X-Content-SHA256 (${headerSha256}) 与 manifest (${resource.contentSha256}) 不一致`,
            'sha256_mismatch',
          )
        }
        const actualFileSha256 = sha256Hex(fileRes.bytes)
        if (actualFileSha256 !== resource.contentSha256) {
          throw fail(
            `附件 "${resource.safeFileName}" 实际字节 SHA-256 (${actualFileSha256}) 与预期 (${resource.contentSha256}) 不一致`,
            'sha256_mismatch',
          )
        }
        if (
          Number.isSafeInteger(resource.fileSize)
          && resource.fileSize > 0
          && fileRes.bytes.byteLength !== resource.fileSize
        ) {
          throw fail(
            `附件 "${resource.safeFileName}" 字节长度 (${fileRes.bytes.byteLength}) 与 manifest (${resource.fileSize}) 不一致`,
            'protocol',
          )
        }
        fileBytes = fileRes.bytes
        downloadCache.set(cacheKey, fileBytes)
      }

      const absLocalPath = await writeSafeOutputFile(outDirReal, relPath, fileBytes, createdPaths)
      downloadedResources.push({
        id: resource.id,
        sourcePath: resource.sourcePath,
        normalizedPath: resource.normalizedPath,
        fileName: resource.safeFileName,
        versionNo: resource.versionNo,
        isLatest: Boolean(resource.isLatest),
        isActive: Boolean(resource.isActive),
        fileObjectId: resource.fileObjectId,
        contentSha256: resource.contentSha256,
        mimeType: resource.mimeType,
        fileSize: resource.fileSize,
        localPath: relPath,
        absoluteLocalPath: absLocalPath,
        verifiedSha256: true,
      })
    }

    const resolvedTarget = detail.target || target
    const manifestPayload = {
      schemaVersion: 1,
      pulledAt: new Date().toISOString(),
      target: resolvedTarget,
      session: detail.session,
      query: {
        transcriptVersion: args.transcriptVersion ?? null,
        resourceVersion: args.resourceVersion ?? null,
        includeHistory: Boolean(args.includeHistory),
      },
      transcript: {
        ...detail.transcript,
        localPath: transcriptRelPath,
        verifiedSha256: true,
      },
      transcriptVersions: Array.isArray(detail.transcriptVersions) ? detail.transcriptVersions : [detail.transcript],
      resources: downloadedResources.map(({ absoluteLocalPath: _abs, ...rest }) => rest),
    }

    const manifestAbsPath = await writeSafeOutputFile(
      outDirReal,
      'manifest.json',
      `${JSON.stringify(manifestPayload, null, 2)}\n`,
      createdPaths,
    )

    return {
      schemaVersion: 1,
      outDir: outDirReal,
      manifestPath: manifestAbsPath,
      transcriptPath: transcriptLocalPath,
      target: resolvedTarget,
      session: detail.session,
      transcript: {
        ...detail.transcript,
        localPath: transcriptRelPath,
        verifiedSha256: true,
      },
      transcriptVersions: manifestPayload.transcriptVersions,
      resources: downloadedResources,
      summary: {
        transcriptVersionNo: detail.transcript.versionNo,
        resourceCount: downloadedResources.length,
        downloadedFileCount: downloadCache.size,
        includeHistory: Boolean(args.includeHistory),
      },
    }
  }
  catch (err) {
    if (!outDirExistedBefore) {
      await rm(outDirResolved, { recursive: true, force: true }).catch(() => {})
    }
    else {
      for (let i = createdPaths.length - 1; i >= 0; i--) {
        await rm(createdPaths[i], { recursive: true, force: true }).catch(() => {})
      }
    }
    throw err
  }
}

async function cmdResolveFile(args) {
  const parsedTarget = parseTeacherTargetSelector(args)
  const studentExternalId = validateStudentExternalId(args.studentExternalId)
  const sessionId = validateSessionId(args.sessionId)
  const reference = validateReference(args.reference)
  const requestTimeoutMs = resolveRequestTimeoutMs(args)

  const target = await resolveTeacherTarget(args, parsedTarget, requestTimeoutMs)
  const milestoneId = assertSafeUuid(target.milestoneId, 'milestoneId')

  const res = await executeRequest({
    ...args,
    method: 'POST',
    path: `/v1/teacher/process-records/milestones/${milestoneId}/resolve-path`,
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      target,
      studentExternalId,
      sessionId,
      reference,
    }),
    autoLogin: !args.noLogin,
    requestTimeoutMs,
  })

  const data = res.data || {}
  if (
    data.matchStatus !== 'resolved'
    && data.matchStatus !== 'ambiguous'
    && data.matchStatus !== 'unresolved'
  ) {
    throw fail(`服务端返回未知的路径定位状态: ${String(data.matchStatus)}`, 'protocol')
  }
  return data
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

function formatSessionsText(result) {
  const lines = [
    `已发布过程会话列表（${result.items.length} 条 · target=${JSON.stringify(result.target)}）`,
  ]
  for (const item of result.items) {
    lines.push(
      `- student=${item.studentExternalId} (${item.studentDisplayNameSnapshot}) | sessionId=${item.sessionId} | source=${item.sourceType} | md=v${item.latestTranscriptVersionNo} (${item.latestTranscriptSha256}) | activeFiles=${item.activeResourceCount} (${item.activeResourceTotalBytes} B) | commitRev=${item.commitRevision} | lastCommittedAt=${item.lastCommittedAt}`,
    )
  }
  if (result.nextCursor) {
    lines.push(`nextCursor=${result.nextCursor}`)
  }
  return lines.join('\n')
}

function formatPullText(result) {
  const lines = [
    `[过程记录只读拉取完成] outDir=${result.outDir}`,
    `sessionId=${result.session?.sessionId}, student=${result.session?.studentExternalId}, commitRevision=${result.session?.commitRevision}`,
    `正式 .md: ${result.transcriptPath} (v${result.transcript?.versionNo}, sha256=${result.transcript?.contentSha256}, verified=true)`,
    `资源映射清单: ${result.manifestPath} (resources=${result.resources.length}, downloaded=${result.summary?.downloadedFileCount})`,
  ]
  for (const r of result.resources) {
    lines.push(
      `  - [v${r.versionNo} latest=${r.isLatest} active=${r.isActive}] ${r.normalizedPath} -> ${r.localPath} (sha256=${r.contentSha256}, verified=${r.verifiedSha256})`,
    )
  }
  return lines.join('\n')
}

function formatResolveFileText(result) {
  if (result.matchStatus === 'resolved') {
    return [
      `[resolved · matchType=${result.matchType}]`,
      `fileObjectId=${result.fileObjectId}, resourceVersionNo=v${result.resourceVersionNo}`,
      `sourcePath=${result.sourcePath}`,
      `normalizedPath=${result.normalizedPath}`,
      `fileName=${result.fileName}, sha256=${result.contentSha256}, bytes=${result.fileSize}`,
      `downloadPath=${result.downloadPath}`,
    ].join('\n')
  }
  if (result.matchStatus === 'ambiguous') {
    const lines = [
      `[ambiguous · 命中 ${result.candidates.length} 个候选，未自动选择默认项 · matchType=${result.matchType}]`,
    ]
    for (const c of result.candidates) {
      lines.push(
        `  - fileObjectId=${c.fileObjectId}, v${c.resourceVersionNo}, normalizedPath=${c.normalizedPath}, fileName=${c.fileName}, sha256=${c.contentSha256}`,
      )
    }
    return lines.join('\n')
  }
  return `[unresolved · 明确未命中（当前会话活跃资源映射中无匹配项，绝不跨会话/跨里程碑或回退非活跃文件兜底）]`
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
    case 'sessions-list':
      return cmdSessionsList(args)
    case 'pull':
      return cmdPull(args)
    case 'resolve-file':
      return cmdResolveFile(args)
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
    else if (args.command === 'sessions-list') {
      console.log(formatSessionsText(result))
    }
    else if (args.command === 'pull') {
      console.log(formatPullText(result))
    }
    else if (args.command === 'resolve-file') {
      console.log(formatResolveFileText(result))
    }
    else {
      console.log(JSON.stringify(result, null, 2))
    }
  }
  catch (error) {
    const serverCode = typeof error?.details?.serverCode === 'string' && error.details.serverCode
      ? error.details.serverCode
      : undefined
    const payload = redact({
      ok: false,
      code: error?.code || 'internal',
      ...(serverCode ? { serverCode } : {}),
      error: error?.message || '未知错误',
    })
    if (json) console.log(JSON.stringify(payload))
    else console.error(`${payload.code}: ${payload.error}`)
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
