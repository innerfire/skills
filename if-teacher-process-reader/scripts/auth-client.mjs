/**
 * Self-contained teacher process-record auth client (Node.js >= 20, zero external dependencies).
 *
 * Aligns with `@innerfire/auth-cli` storage & loopback security standards:
 * - Isolated per-role storage under `$INNERFIRE_AUTH_CONFIG_DIR` or `~/.config/innerfire-auth-cli/projects/<projectKey>/`
 * - `session.json` enforced with POSIX mode `0600`
 * - Dynamic loopback `127.0.0.1:0/callback` (port 1024..65535), 32-byte high-entropy `state`, PKCE `S256`
 * - Bearer-only `/v1/*` requests (never sends `Cookie`), automatic `401` clear + re-login + single retry
 * - Zero-Relay primary path + conditional RFC 6749 §4.1.3 Relay mode
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const ROLE_PROFILE = Object.freeze({
  role: 'teacher',
  defaultProjectKey: 'xai-teacher-process',
  whoamiPath: '/v1/teacher/auth/context',
  forbiddenProjectKeys: new Set([
    'ifas-cms',
    'ifas-cms-local',
    'xai',
    'casdoor-account-admin',
    'xai-student-submit',
    'xai-teacher-download',
    'xai-student-process',
  ]),
  forbiddenForeignClients: new Set([
    'f9000a01deab6f84d57c', // admin
    '415e7652f294f1923793', // student outcome client
  ]),
})

export const DEFAULTS = Object.freeze({
  listenHost: '127.0.0.1',
  callbackPath: '/callback',
  redirectPattern: '^http://127\\.0\\.0\\.1:\\d+/callback$',
  scopes: ['openid', 'profile', 'email'],
  timeoutMs: 120_000,
  minPort: 1024,
  maxPort: 65535,
  expirySkewSeconds: 60,
})

const VALID_PROJECT_KEY = /^[a-zA-Z0-9_-]+$/
const LOOPBACK_CALLBACK_RE = /^http:\/\/127\.0\.0\.1:(\d+)\/callback$/
const SECRET_KEYS = new Set([
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'idtoken',
  'id_token',
  'codeverifier',
  'code_verifier',
  'token',
  'cookie',
  'set-cookie',
  'secret',
  'clientsecret',
  'client_secret',
  'authorization',
])
const FORBIDDEN_DOWNSTREAM_HEADERS = new Set([
  'cookie',
  'authorization',
  'x-client-principal',
  'x-user-id',
  'x-user-role',
])

export class CliError extends Error {
  constructor(message, code = 'internal', details = undefined) {
    super(message)
    this.name = 'CliError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

export function fail(message, code = 'internal', details = undefined) {
  return new CliError(message, code, details)
}

export function stripSlash(value) {
  return String(value ?? '').trim().replace(/\/+$/, '')
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function safeStateEqual(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !actual || !expected) {
    return false
  }
  const actualBuf = Buffer.from(actual, 'utf8')
  const expectedBuf = Buffer.from(expected, 'utf8')
  if (actualBuf.length !== expectedBuf.length) return false
  return timingSafeEqual(actualBuf, expectedBuf)
}

export function redact(value) {
  if (Array.isArray(value)) return value.map(item => redact(item))
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEYS.has(key.toLowerCase())) continue
    out[key] = redact(item)
  }
  return out
}

export function resolveConfigDir(customDir) {
  if (customDir && String(customDir).trim().length > 0) {
    return resolve(String(customDir).trim())
  }
  const envDir = process.env.INNERFIRE_AUTH_CONFIG_DIR
  if (envDir && envDir.trim().length > 0) {
    return resolve(envDir.trim())
  }
  return join(homedir(), '.config', 'innerfire-auth-cli')
}

export function sanitizeProjectKey(key) {
  const trimmed = String(key ?? '').trim()
  if (!trimmed || !VALID_PROJECT_KEY.test(trimmed)) {
    throw fail(
      `Invalid projectKey "${key}": must contain only alphanumeric characters, underscores, and hyphens.`,
      'config',
    )
  }
  return trimmed
}

export function assertRoleProjectKey(projectKey) {
  const safeKey = sanitizeProjectKey(projectKey)
  if (ROLE_PROFILE.forbiddenProjectKeys.has(safeKey) || safeKey !== ROLE_PROFILE.defaultProjectKey) {
    throw fail(
      `projectKey "${safeKey}" 不可用于教师过程记录读取，必须使用隔离键 "${ROLE_PROFILE.defaultProjectKey}"。`,
      'config',
    )
  }
  return safeKey
}

export function assertRoleClientId(clientId) {
  const trimmed = String(clientId ?? '').trim()
  if (!trimmed) {
    throw fail('缺少教师 clientId，请通过 --client-id 或环境变量 XAI_TEACHER_PROCESS_CLIENT_ID 配置。', 'config')
  }
  if (ROLE_PROFILE.forbiddenForeignClients.has(trimmed)) {
    throw fail('禁止使用管理员或学生 clientId 登录教师过程记录读取。', 'config')
  }
  return trimmed
}

export function getProjectDir(projectKey = ROLE_PROFILE.defaultProjectKey, customDir) {
  const safeKey = assertRoleProjectKey(projectKey)
  return join(resolveConfigDir(customDir), 'projects', safeKey)
}

export function getSessionFilePath(projectKey = ROLE_PROFILE.defaultProjectKey, customDir) {
  return join(getProjectDir(projectKey, customDir), 'session.json')
}

export function getProjectConfigFilePath(projectKey = ROLE_PROFILE.defaultProjectKey, customDir) {
  return join(getProjectDir(projectKey, customDir), 'project.json')
}

export function validateHttpUrl(rawUrl, label = 'URL') {
  const cleaned = stripSlash(rawUrl)
  if (!cleaned) return ''
  let parsed
  try {
    parsed = new URL(cleaned)
  }
  catch {
    throw fail(`${label} 格式无效`, 'config')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw fail(`${label} 必须使用 http 或 https 协议`, 'config')
  }
  if (parsed.search || parsed.hash) {
    throw fail(`${label} 不应包含查询参数或哈希片段`, 'config')
  }
  return stripSlash(parsed.toString())
}

export function validateLoopbackCallbackUrl(rawUrl) {
  const raw = String(rawUrl ?? '').trim()
  const match = LOOPBACK_CALLBACK_RE.exec(raw)
  if (!match) {
    throw fail('回调地址仅允许 http://127.0.0.1:<port>/callback 形式，禁止 0.0.0.0、localhost 或外部域名。', 'config')
  }
  const port = Number.parseInt(match[1], 10)
  if (!Number.isInteger(port) || port < DEFAULTS.minPort || port > DEFAULTS.maxPort) {
    throw fail(`回调端口必须在 ${DEFAULTS.minPort}..${DEFAULTS.maxPort} 之间`, 'config')
  }
  return raw
}

export async function getProjectConfig(projectKey = ROLE_PROFILE.defaultProjectKey, customDir) {
  const configFile = getProjectConfigFilePath(projectKey, customDir)
  try {
    const raw = await readFile(configFile, 'utf8')
    return JSON.parse(raw)
  }
  catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

export async function saveProjectConfig(
  projectKey = ROLE_PROFILE.defaultProjectKey,
  updates = {},
  customDir,
) {
  const safeKey = assertRoleProjectKey(projectKey)
  const pDir = getProjectDir(safeKey, customDir)
  await mkdir(pDir, { recursive: true, mode: 0o700 })
  try {
    await chmod(pDir, 0o700)
  }
  catch {
    // ignore on non-POSIX filesystems
  }

  const nowIso = new Date().toISOString()
  const existing = (await getProjectConfig(safeKey, customDir)) ?? {
    projectKey: safeKey,
    role: ROLE_PROFILE.role,
    cmsUrl: '',
    casdoorOrigin: '',
    clientId: '',
    scopes: [...DEFAULTS.scopes],
    createdAt: nowIso,
    updatedAt: nowIso,
  }

  const merged = {
    ...existing,
    ...updates,
    projectKey: safeKey,
    role: ROLE_PROFILE.role,
    updatedAt: nowIso,
  }

  if (updates.clearRelay) {
    delete merged.relayStartUrl
    delete merged.relayPublicCallbackUrl
    delete merged.clearRelay
  }

  const configFile = join(pDir, 'project.json')
  await writeFile(configFile, `${JSON.stringify(merged, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    await chmod(configFile, 0o600)
  }
  catch {
    // ignore on non-POSIX filesystems
  }
  return merged
}

export async function getSession(projectKey = ROLE_PROFILE.defaultProjectKey, customDir) {
  const sessionFile = getSessionFilePath(projectKey, customDir)
  try {
    const raw = await readFile(sessionFile, 'utf8')
    return JSON.parse(raw)
  }
  catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

export async function saveSession(
  projectKey = ROLE_PROFILE.defaultProjectKey,
  session,
  customDir,
) {
  const safeKey = assertRoleProjectKey(projectKey)
  const pDir = getProjectDir(safeKey, customDir)
  await mkdir(pDir, { recursive: true, mode: 0o700 })
  try {
    await chmod(pDir, 0o700)
  }
  catch {
    // ignore on non-POSIX filesystems
  }

  const accessToken = session?.accessToken || session?.access_token || session?.token || ''
  if (!accessToken) {
    throw fail('会话缺少有效 accessToken，拒绝落盘。', 'unauthenticated')
  }

  const payload = {
    projectKey: safeKey,
    role: ROLE_PROFILE.role,
    tokenType: 'Bearer',
    accessToken,
    ...(session?.refreshToken || session?.refresh_token
      ? { refreshToken: session.refreshToken || session.refresh_token }
      : {}),
    expiresAt: typeof session?.expiresAt === 'number' ? session.expiresAt : 0,
    ...(session?.userEmail ? { userEmail: session.userEmail } : {}),
    ...(session?.subjectId ? { subjectId: session.subjectId } : {}),
    obtainedAt: session?.obtainedAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }

  const sessionFile = join(pDir, 'session.json')
  await writeFile(sessionFile, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  try {
    await chmod(sessionFile, 0o600)
  }
  catch {
    // ignore on non-POSIX filesystems
  }
  return payload
}

export async function clearSession(projectKey = ROLE_PROFILE.defaultProjectKey, customDir) {
  const sessionFile = getSessionFilePath(projectKey, customDir)
  try {
    await unlink(sessionFile)
    return true
  }
  catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

export function isSessionExpired(session, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!session || typeof session !== 'object') return true
  const token = session.accessToken || session.access_token || session.token
  if (!token || typeof token !== 'string') return true
  if (typeof session.expiresAt === 'number' && session.expiresAt > 0) {
    return session.expiresAt <= nowSeconds + DEFAULTS.expirySkewSeconds
  }
  return false
}

export async function loadRuntimeConfig(options = {}) {
  const projectKey = assertRoleProjectKey(options.projectKey ?? ROLE_PROFILE.defaultProjectKey)
  const baseDir = options.baseDir
  const stored = await getProjectConfig(projectKey, baseDir)

  const cmsUrl = validateHttpUrl(
    options.cmsUrl
      ?? process.env.XAI_TEACHER_PROCESS_CMS_URL
      ?? process.env.XAI_TEACHER_PAYLOAD_ORIGIN
      ?? process.env.XAI_PAYLOAD_ORIGIN
      ?? stored?.cmsUrl
      ?? '',
    'CMS Origin',
  )

  const casdoorOrigin = validateHttpUrl(
    options.casdoorOrigin
      ?? process.env.XAI_TEACHER_PROCESS_CASDOOR_ORIGIN
      ?? process.env.XAI_CASDOOR_ENDPOINT
      ?? stored?.casdoorOrigin
      ?? '',
    'Casdoor Origin',
  )

  const rawClientId = String(
    options.clientId
      ?? process.env.XAI_TEACHER_PROCESS_CLIENT_ID
      ?? process.env.XAI_TEACHER_CLIENT_ID
      ?? stored?.clientId
      ?? '',
  ).trim()

  if (rawClientId && ROLE_PROFILE.forbiddenForeignClients.has(rawClientId)) {
    throw fail('禁止使用管理员或学生 clientId 登录教师过程记录读取。', 'config')
  }

  const relayPublicCallbackUrl = validateHttpUrl(
    options.clearRelay
      ? ''
      : (options.relayPublicCallbackUrl
        ?? process.env.XAI_TEACHER_PROCESS_RELAY_CALLBACK_URL
        ?? process.env.XAI_PROCESS_RELAY_CALLBACK_URL
        ?? stored?.relayPublicCallbackUrl
        ?? ''),
    'Relay Public Callback URL',
  )

  const explicitRelayStart = validateHttpUrl(
    options.clearRelay
      ? ''
      : (options.relayStartUrl
        ?? process.env.XAI_TEACHER_PROCESS_RELAY_START_URL
        ?? process.env.XAI_PROCESS_RELAY_START_URL
        ?? stored?.relayStartUrl
        ?? ''),
    'Relay Start URL',
  )

  const relayStartUrl = explicitRelayStart
    || (relayPublicCallbackUrl && cmsUrl ? `${cmsUrl}/cli-auth/process-records/start` : '')

  const authMode = relayPublicCallbackUrl ? 'relay' : 'direct'
  if (explicitRelayStart && !relayPublicCallbackUrl) {
    throw fail('启用 Relay 模式时必须同时配置 relayPublicCallbackUrl。', 'config')
  }

  return {
    role: ROLE_PROFILE.role,
    projectKey,
    configDir: resolveConfigDir(baseDir),
    projectDir: getProjectDir(projectKey, baseDir),
    sessionPath: getSessionFilePath(projectKey, baseDir),
    cmsUrl,
    casdoorOrigin,
    clientId: rawClientId,
    scopes: Array.isArray(stored?.scopes) && stored.scopes.length > 0
      ? [...stored.scopes]
      : [...DEFAULTS.scopes],
    authMode,
    relayStartUrl,
    relayPublicCallbackUrl,
    redirectPattern: DEFAULTS.redirectPattern,
  }
}

export function createPkce() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const state = randomBytes(32).toString('hex')
  return { verifier, challenge, state }
}

export function buildAuthorizeUrl(cfg, pkce, localCallbackUrl) {
  if (!cfg?.casdoorOrigin) {
    throw fail('缺少 Casdoor Origin，请通过 --casdoor 或环境变量 XAI_CASDOOR_ENDPOINT 配置。', 'config')
  }
  const clientId = assertRoleClientId(cfg.clientId)
  const validCallback = validateLoopbackCallbackUrl(localCallbackUrl)
  const scopes = (cfg.scopes && cfg.scopes.length > 0 ? cfg.scopes : DEFAULTS.scopes).join(' ')

  if (cfg.relayPublicCallbackUrl) {
    if (!cfg.relayStartUrl) {
      throw fail('启用 Relay 模式时缺少 relayStartUrl（或未配置 CMS Origin）。', 'config')
    }
    const url = new URL(cfg.relayStartUrl)
    url.searchParams.set('callback', validCallback)
    url.searchParams.set('state', pkce.state)
    url.searchParams.set('role', ROLE_PROFILE.role)
    url.searchParams.set('client_id', clientId)
    url.searchParams.set('scope', scopes)
    url.searchParams.set('code_challenge', pkce.challenge)
    url.searchParams.set('code_challenge_method', 'S256')
    return url.toString()
  }

  const url = new URL('/login/oauth/authorize', `${stripSlash(cfg.casdoorOrigin)}/`)
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', validCallback)
  url.searchParams.set('scope', scopes)
  url.searchParams.set('state', pkce.state)
  url.searchParams.set('code_challenge', pkce.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

export function listenForCallback(options = {}) {
  const { expectedState, timeoutMs = DEFAULTS.timeoutMs } = options
  if (!expectedState || typeof expectedState !== 'string') {
    throw fail('expectedState 不能为空', 'config')
  }

  let resolvePort
  let rejectPort
  const portPromise = new Promise((resolvePromise, rejectPromise) => {
    resolvePort = resolvePromise
    rejectPort = rejectPromise
  })

  let resolveResult
  let rejectResult
  const resultPromise = new Promise((resolvePromise, rejectPromise) => {
    resolveResult = resolvePromise
    rejectResult = rejectPromise
  })

  let timer = null
  let serverClosed = false
  let settled = false

  function closeServer() {
    if (serverClosed) return
    serverClosed = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    server.closeAllConnections?.()
    server.close()
  }

  function settleSuccess(value) {
    if (settled) return
    settled = true
    closeServer()
    resolveResult(value)
  }

  function settleError(err) {
    if (settled) return
    settled = true
    closeServer()
    rejectResult(err)
  }

  const renderHtml = (title, message, isError = false) => `<!doctype html>
<html>
<head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;text-align:center;padding:48px;background:${isError ? '#fff8f8' : '#f0fdf4'};color:${isError ? '#b91c1c' : '#15803d'};">
  <h2>${escapeHtml(title)}</h2>
  <p style="color:#4b5563;">${escapeHtml(message)}</p>
</body>
</html>`

  const server = createServer((req, res) => {
    try {
      const hostHeader = String(req.headers.host || '')
      const hostName = hostHeader.split(':')[0]
      if (!hostName || hostName !== DEFAULTS.listenHost) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' })
        res.end('Invalid Host')
        return
      }

      let parsedUrl
      try {
        parsedUrl = new URL(req.url || '/', `http://${hostHeader}`)
      }
      catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' })
        res.end('Bad Request')
        return
      }

      if (parsedUrl.pathname === '/favicon.ico') {
        res.writeHead(204, { Connection: 'close' })
        res.end()
        return
      }

      if (parsedUrl.pathname !== DEFAULTS.callbackPath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' })
        res.end('Not Found')
        return
      }

      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' })
        res.end('Method Not Allowed')
        return
      }

      const state = parsedUrl.searchParams.get('state') || ''
      const code = parsedUrl.searchParams.get('code') || ''
      const error = parsedUrl.searchParams.get('error') || ''
      const errorDescription = parsedUrl.searchParams.get('error_description') || ''

      if (!safeStateEqual(state, expectedState)) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' })
        res.end(renderHtml('State 验证失败', '授权请求状态校验未通过，已拒绝伪造回调。', true))
        return
      }

      if (error) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' })
        res.end(
          renderHtml('授权失败', errorDescription || error, true),
          () => settleError(fail(`登录授权被拒绝: ${error}`, 'unauthenticated', { oauthError: error })),
        )
        return
      }

      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' })
        res.end(
          renderHtml('授权失败', '回调缺少授权码，请在终端重新发起登录。', true),
          () => settleError(fail('回调缺少授权码 code', 'unauthenticated')),
        )
        return
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' })
      res.end(
        renderHtml('授权成功', '已完成教师过程记录读取身份验证，可关闭此窗口返回终端。', false),
        () => settleSuccess({ code, state }),
      )
    }
    catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' })
      res.end('Internal Server Error')
    }
  })

  server.on('error', (err) => {
    closeServer()
    rejectPort(err)
    if (!settled) {
      settled = true
      rejectResult(fail('回环回调监听失败', 'config'))
    }
  })

  server.listen(0, DEFAULTS.listenHost, () => {
    const address = server.address()
    const port = address && typeof address === 'object' ? address.port : 0
    if (Number.isInteger(port) && port >= DEFAULTS.minPort && port <= DEFAULTS.maxPort) {
      resolvePort(port)
      return
    }
    const err = fail('获取有效动态回环端口失败', 'config')
    closeServer()
    rejectPort(err)
    if (!settled) {
      settled = true
      rejectResult(err)
    }
  })

  timer = setTimeout(() => {
    settleError(fail(`等待浏览器登录回调超时 (${timeoutMs}ms)`, 'unauthenticated'))
  }, timeoutMs)

  return {
    getPort: () => portPromise,
    result: resultPromise,
    isListening: () => !serverClosed && server.listening,
    cancel: () => {
      closeServer()
    },
  }
}

export function resolveBrowserLaunch(url, platform = process.platform) {
  let parsed
  try {
    parsed = new URL(String(url ?? ''))
  }
  catch {
    throw fail('浏览器授权地址无效', 'config')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw fail('浏览器授权地址仅允许 http 或 https 协议', 'config')
  }
  const safeUrl = parsed.toString()
  if (platform === 'darwin') {
    return { command: 'open', args: [safeUrl], windowsHide: false }
  }
  if (platform === 'win32') {
    // Avoid cmd.exe so OAuth query `&` parameters cannot be truncated or interpreted as shell commands.
    return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', safeUrl], windowsHide: true }
  }
  return { command: 'xdg-open', args: [safeUrl], windowsHide: false }
}

export async function openBrowser(url, spawnFn = spawn) {
  const { command, args, windowsHide } = resolveBrowserLaunch(url)
  try {
    const cp = spawnFn(command, args, { stdio: 'ignore', detached: true, windowsHide })
    cp?.on?.('error', () => {})
    cp?.unref?.()
  }
  catch {
    // URL is already printed to stderr for manual opening
  }
}

export async function exchangeToken(cfg, code, verifier, localCallbackUrl, fetchImpl = globalThis.fetch) {
  const clientId = assertRoleClientId(cfg?.clientId)
  if (!cfg?.casdoorOrigin) {
    throw fail('缺少 Casdoor Origin', 'config')
  }
  const validLocalCallback = validateLoopbackCallbackUrl(localCallbackUrl)
  // RFC 6749 §4.1.3: Relay mode MUST pass relayPublicCallbackUrl as redirect_uri when exchanging the code.
  const tokenRedirectUri = cfg.relayPublicCallbackUrl
    ? validateHttpUrl(cfg.relayPublicCallbackUrl, 'Relay Public Callback URL')
    : validLocalCallback

  const tokenUrl = new URL('/api/login/oauth/access_token', `${stripSlash(cfg.casdoorOrigin)}/`).toString()
  let response
  try {
    response = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      credentials: 'omit',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: tokenRedirectUri,
        code_verifier: verifier,
      }),
    })
  }
  catch {
    throw fail('无法连接 Casdoor 登录服务', 'unreachable')
  }

  const body = await response.json().catch(() => null)
  const accessToken = body?.access_token || body?.data?.access_token
  if (!response.ok || !accessToken) {
    throw fail('换取教师访问令牌失败，请重新登录', 'unauthenticated')
  }
  const expiresIn = Number(body?.expires_in || body?.data?.expires_in || 0)
  return {
    accessToken,
    refreshToken: body?.refresh_token || body?.data?.refresh_token || '',
    expiresAt: expiresIn > 0 ? Math.floor(Date.now() / 1000) + expiresIn : 0,
    obtainedAt: new Date().toISOString(),
  }
}

export async function loginProject(options = {}) {
  const cfg = await loadRuntimeConfig(options)
  if (!cfg.cmsUrl) {
    throw fail('缺少 CMS Origin，请通过 --url 或环境变量 XAI_TEACHER_PAYLOAD_ORIGIN 配置。', 'config')
  }
  if (!cfg.casdoorOrigin) {
    throw fail('缺少 Casdoor Origin，请通过 --casdoor 或环境变量 XAI_CASDOOR_ENDPOINT 配置。', 'config')
  }
  const clientId = assertRoleClientId(cfg.clientId)

  await saveProjectConfig(
    cfg.projectKey,
    {
      cmsUrl: cfg.cmsUrl,
      casdoorOrigin: cfg.casdoorOrigin,
      clientId,
      scopes: cfg.scopes,
      ...(cfg.relayPublicCallbackUrl
        ? {
            relayStartUrl: cfg.relayStartUrl,
            relayPublicCallbackUrl: cfg.relayPublicCallbackUrl,
          }
        : { clearRelay: true }),
    },
    options.baseDir,
  )

  const pkce = createPkce()
  const timeoutMs = Number(options.timeoutMs ?? process.env.XAI_PROCESS_LOGIN_TIMEOUT_MS) || DEFAULTS.timeoutMs
  const listener = listenForCallback({
    expectedState: pkce.state,
    timeoutMs,
  })
  // Prevent unhandled-rejection warnings if callback rejects while openBrowserFn is still awaiting.
  listener.result.catch(() => {})

  let callbackResult
  let localCallbackUrl
  try {
    const port = await listener.getPort()
    localCallbackUrl = validateLoopbackCallbackUrl(`http://${DEFAULTS.listenHost}:${port}${DEFAULTS.callbackPath}`)
    const authorizeUrl = buildAuthorizeUrl(cfg, pkce, localCallbackUrl)

    if (options.onPromptUrl) {
      options.onPromptUrl(authorizeUrl)
    }
    else {
      console.error(`请在浏览器完成教师过程记录读取登录：\n${authorizeUrl}`)
    }

    if (!options.noOpen) {
      const opener = options.openBrowserFn || openBrowser
      await opener(authorizeUrl)
    }

    callbackResult = await listener.result
  }
  catch (error) {
    listener.cancel()
    throw error
  }

  const exchanged = await exchangeToken(
    cfg,
    callbackResult.code,
    pkce.verifier,
    localCallbackUrl,
    options.fetchFn,
  )

  const session = await saveSession(cfg.projectKey, exchanged, options.baseDir)
  return {
    session,
    config: cfg,
    redirectUri: localCallbackUrl,
  }
}

export function classifyApiError(status, body) {
  if (status === 0 || (status == null && body == null)) return 'unreachable'
  const code = body && typeof body === 'object' ? body.code : ''
  if (status === 401 || code === 'AUTH_UNAUTHENTICATED') return 'unauthenticated'
  if (status === 403 || code === 'AUTH_FORBIDDEN' || code === 'TEACHER_GROUP_REQUIRED' || code === 'STUDENT_GROUP_REQUIRED') {
    return 'forbidden'
  }
  if (code === 'COMMON_IDEMPOTENCY_IN_PROGRESS') return 'idempotency_in_progress'
  if (code === 'COMMON_IDEMPOTENCY_CONFLICT') return 'idempotency_conflict'
  if (code === 'COMMON_VERSION_MISMATCH') return 'version_mismatch'
  if (typeof code === 'string' && code.startsWith('PROCESS_RECORD_')) return code
  if (status === 404 || code === 'NOT_FOUND') return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 413) return 'too_large'
  if (status === 400 || code === 'COMMON_INVALID_ARGUMENT') return 'invalid_input'
  if (status >= 500 || code === 'COMMON_INTERNAL_ERROR') return 'internal'
  return 'api'
}

export function buildBearerHeaders(accessToken, customHeaders = {}, body = undefined) {
  const headers = {}
  const entries = customHeaders instanceof Headers
    ? customHeaders.entries()
    : Object.entries(customHeaders || {})
  for (const [key, value] of entries) {
    if (FORBIDDEN_DOWNSTREAM_HEADERS.has(key.toLowerCase())) continue
    headers[key] = value
  }
  headers.Authorization = `Bearer ${accessToken}`
  const hasContentType = Object.keys(headers).some(key => key.toLowerCase() === 'content-type')
  if (!hasContentType && typeof body === 'string') {
    const trimmed = body.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      headers['Content-Type'] = 'application/json'
    }
  }
  return headers
}

function buildAttemptSignal(requestTimeoutMs, externalSignal) {
  const signals = []
  if (externalSignal) signals.push(externalSignal)
  if (Number.isSafeInteger(requestTimeoutMs) && requestTimeoutMs > 0) {
    signals.push(AbortSignal.timeout(requestTimeoutMs))
  }
  if (signals.length === 0) return undefined
  if (signals.length === 1) return signals[0]
  return AbortSignal.any(signals)
}

async function performFetch(url, { method, accessToken, customHeaders, body, fetchImpl, signal, requestTimeoutMs, raw = false }) {
  const resolvedBody = typeof body === 'function' ? body() : body
  const attemptSignal = buildAttemptSignal(requestTimeoutMs, signal)
  let response
  try {
    response = await fetchImpl(url, {
      method,
      headers: buildBearerHeaders(accessToken, customHeaders, resolvedBody),
      credentials: 'omit',
      body: resolvedBody,
      ...(attemptSignal ? { signal: attemptSignal } : {}),
    })
  }
  catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw fail('过程记录服务端请求超时', 'timeout')
    }
    throw fail('无法连接过程记录服务端接口', 'unreachable')
  }

  if (raw && response.ok) {
    let bytes
    try {
      bytes = Buffer.from(await response.arrayBuffer())
    }
    catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw fail('过程记录文件流读取超时', 'timeout')
      }
      throw fail('读取过程记录文件流失败', 'unreachable')
    }
    return { response, bytes, json: null }
  }

  let text
  try {
    text = await response.text()
  }
  catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw fail('过程记录服务端响应读取超时', 'timeout')
    }
    throw fail('无法读取过程记录服务端响应', 'unreachable')
  }

  let json = null
  if (text) {
    try {
      json = JSON.parse(text)
    }
    catch {
      if (response.ok) {
        throw fail('服务端响应无法解析为 JSON', 'protocol')
      }
    }
  }
  return { response, bytes: null, json }
}

async function executeWithAuthRetry(options = {}, { raw = false } = {}) {
  const cfg = await loadRuntimeConfig(options)
  if (!cfg.cmsUrl) {
    throw fail('缺少 CMS Origin，请先通过 config set 或 --url 配置。', 'config')
  }

  const targetPath = String(options.path || '/')
  if (targetPath.startsWith('//') || /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(targetPath)) {
    throw fail('请求路径不允许包含协议或跨源主机', 'invalid_input')
  }
  const baseOrigin = new URL(cfg.cmsUrl).origin
  const targetUrlObj = new URL(targetPath.startsWith('/') ? targetPath : `/${targetPath}`, `${cfg.cmsUrl}/`)
  if (targetUrlObj.origin !== baseOrigin) {
    throw fail('请求目标跨出已配置的 CMS Origin', 'invalid_input')
  }
  const targetUrl = targetUrlObj.toString()

  const fetchImpl = options.fetchFn || globalThis.fetch
  const autoLogin = options.autoLogin !== false
  const signal = options.signal
  const requestTimeoutMs = options.requestTimeoutMs
  let session = await getSession(cfg.projectKey, options.baseDir)

  if (!session || isSessionExpired(session)) {
    if (!autoLogin) {
      throw fail('尚未登录或会话已过期，请先运行 login', 'unauthenticated')
    }
    const logged = await loginProject(options)
    session = logged.session
  }

  const method = String(options.method || 'GET').toUpperCase()

  let attempt = await performFetch(targetUrl, {
    method,
    accessToken: session.accessToken || session.access_token || session.token,
    customHeaders: options.headers,
    body: options.body,
    fetchImpl,
    signal,
    requestTimeoutMs,
    raw,
  })

  if (attempt.response.status === 401) {
    await clearSession(cfg.projectKey, options.baseDir)
    if (!autoLogin) {
      throw fail('登录凭据已失效，请重新运行 login', 'unauthenticated')
    }
    const relogged = await loginProject(options)
    attempt = await performFetch(targetUrl, {
      method,
      accessToken: relogged.session.accessToken,
      customHeaders: options.headers,
      body: options.body,
      fetchImpl,
      signal,
      requestTimeoutMs,
      raw,
    })
    if (attempt.response.status === 401) {
      await clearSession(cfg.projectKey, options.baseDir)
      throw fail('重新登录后身份仍未通过校验', 'unauthenticated')
    }
  }

  return { attempt, cfg }
}

export async function executeRequest(options = {}) {
  const { attempt, cfg } = await executeWithAuthRetry(options, { raw: false })
  const { response, json } = attempt
  if (!response.ok || !json || json.code !== 'OK') {
    const errorCode = classifyApiError(response.status, json)
    throw fail(json?.message || `请求失败 (${response.status})`, errorCode, {
      status: response.status,
      serverCode: json?.code || '',
    })
  }

  return {
    status: response.status,
    json,
    data: json.data,
    config: cfg,
  }
}

export async function executeRawRequest(options = {}) {
  const { attempt, cfg } = await executeWithAuthRetry(options, { raw: true })
  const { response, bytes, json } = attempt
  if (!response.ok) {
    const errorCode = classifyApiError(response.status, json)
    throw fail(json?.message || `请求失败 (${response.status})`, errorCode, {
      status: response.status,
      serverCode: json?.code || '',
    })
  }

  return {
    status: response.status,
    headers: response.headers,
    bytes: bytes ?? Buffer.alloc(0),
    config: cfg,
  }
}
