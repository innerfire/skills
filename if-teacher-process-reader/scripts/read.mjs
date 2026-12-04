#!/usr/bin/env node
/**
 * Teacher process-record read-only CLI (`if-teacher-process-reader`).
 * Zero external runtime dependencies (Node.js >= 20).
 */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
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

const HELP = `教师过程记录读取（if-teacher-process-reader · 纯只读）

node read.mjs config [--json]
node read.mjs config set [--url <cmsOrigin>] [--casdoor <casdoorOrigin>] [--client-id <id>] [--relay-start-url <url>] [--relay-callback-url <url>] [--clear-relay] [--json]
node read.mjs login [--url <cmsOrigin>] [--casdoor <casdoorOrigin>] [--client-id <id>] [--no-open] [--json]
node read.mjs whoami [--no-login] [--no-open] [--json]
node read.mjs logout [--json]

说明：
- 凭据按角色独立存放于 ~/.config/innerfire-auth-cli/projects/xai-teacher-process/session.json (0600)
- 回环监听仅绑定 127.0.0.1:0/callback（正则 ^http://127\\.0\\.0\\.1:\\d+/callback$），绝不打印裸 Token
`

function parseFlags(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--no-open') {
      flags.noOpen = true
      continue
    }
    if (token === '--no-login') {
      flags.noLogin = true
      continue
    }
    if (token === '--clear-relay') {
      flags.clearRelay = true
      continue
    }
    if (!token.startsWith('--')) {
      throw fail(`无法识别参数 ${token}`, 'invalid_input')
    }
    const key = token.slice(2)
    const value = argv[i + 1]
    if (value == null || value.startsWith('--')) {
      throw fail(`缺少 --${key} 的值`, 'invalid_input')
    }
    i += 1
    if (key === 'url') flags.cmsUrl = value
    else if (key === 'casdoor') flags.casdoorOrigin = value
    else if (key === 'client-id') flags.clientId = value
    else if (key === 'relay-start-url') flags.relayStartUrl = value
    else if (key === 'relay-callback-url') flags.relayPublicCallbackUrl = value
    else if (key === 'project-key') flags.projectKey = value
    else throw fail(`无法识别参数 --${key}`, 'invalid_input')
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
  throw fail(`未知命令 ${command || ''}`.trim(), 'invalid_input')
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
    default:
      throw fail('未知命令', 'invalid_input')
  }
}

async function main() {
  const json = process.argv.includes('--json')
  try {
    const args = parseArgs(process.argv.slice(2).filter(arg => arg !== '--json'))
    const result = redact(await dispatch(args))
    console.log(JSON.stringify(json ? { ok: true, ...result } : result, null, json ? undefined : 2))
  }
  catch (error) {
    const payload = redact({
      ok: false,
      code: error?.code || 'internal',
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
