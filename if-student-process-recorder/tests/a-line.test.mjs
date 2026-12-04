import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  DEFAULTS,
  ROLE_PROFILE,
  assertRoleClientId,
  assertRoleProjectKey,
  buildAuthorizeUrl,
  buildBearerHeaders,
  createPkce,
  executeRequest,
  getSession,
  getSessionFilePath,
  isSessionExpired,
  listenForCallback,
  loginProject,
  openBrowser,
  redact,
  resolveBrowserLaunch,
  saveProjectConfig,
  saveSession,
  validateLoopbackCallbackUrl,
} from '../scripts/auth-client.mjs'
import {
  deduplicateProcessRecordAttachments,
  extractProcessRecordFileName,
  normalizeProcessRecordPath,
} from '../scripts/path-normalizer.mjs'
import { dispatch, parseArgs } from '../scripts/record.mjs'

const execFileAsync = promisify(execFile)

const ADMIN_CLIENT = 'f9000a01deab6f84d57c'
const TEACHER_CLIENT = '2a06575699b7fff7736f'
const SECRET_TOKEN_1 = 'stu_secret_token_alpha_001'
const SECRET_TOKEN_2 = 'stu_secret_token_beta_002'

const ENV_KEYS = [
  'INNERFIRE_AUTH_CONFIG_DIR',
  'XAI_STUDENT_PROCESS_CMS_URL',
  'XAI_STUDENT_PAYLOAD_ORIGIN',
  'XAI_PAYLOAD_ORIGIN',
  'XAI_STUDENT_PROCESS_CASDOOR_ORIGIN',
  'XAI_CASDOOR_ENDPOINT',
  'XAI_STUDENT_PROCESS_CLIENT_ID',
  'XAI_STUDENT_CLIENT_ID',
  'XAI_STUDENT_PROCESS_RELAY_START_URL',
  'XAI_PROCESS_RELAY_START_URL',
  'XAI_STUDENT_PROCESS_RELAY_CALLBACK_URL',
  'XAI_PROCESS_RELAY_CALLBACK_URL',
]

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function withEnv(fn) {
  const previous = new Map(ENV_KEYS.map(key => [key, process.env[key]]))
  const dir = mkdtempSync(join(tmpdir(), 'student-process-auth-'))
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.INNERFIRE_AUTH_CONFIG_DIR = dir
  process.env.XAI_STUDENT_PROCESS_CMS_URL = 'http://127.0.0.1:3100'
  process.env.XAI_STUDENT_PROCESS_CASDOOR_ORIGIN = 'http://127.0.0.1:8000'
  process.env.XAI_STUDENT_PROCESS_CLIENT_ID = 'student-local-client'
  try {
    return await fn(dir)
  }
  finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

function installFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url)
    calls.push({ url: href, init })
    return handler(href, init, original)
  }
  return {
    calls,
    original,
    restore() {
      globalThis.fetch = original
    },
  }
}

function seedForeignSession(baseDir, projectKey, tokenValue) {
  const dir = join(baseDir, 'projects', projectKey)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'session.json')
  const content = JSON.stringify({ projectKey, accessToken: tokenValue }, null, 2)
  writeFileSync(file, content, { mode: 0o600 })
  return { file, content }
}

describe('if-student-process-recorder JSO-406 auth', { concurrency: false }, () => {
  test('C-001 PKCE S256 and 32-byte state in direct zero-relay authorize URL', () => {
    const pkce = createPkce()
    assert.equal(pkce.state.length, 64)
    assert.match(pkce.state, /^[0-9a-f]{64}$/)
    assert.ok(pkce.verifier.length >= 43)
    const expectedChallenge = createHash('sha256').update(pkce.verifier).digest('base64url')
    assert.equal(pkce.challenge, expectedChallenge)
    assert.notEqual(pkce.verifier, pkce.challenge)

    const url = new URL(buildAuthorizeUrl({
      casdoorOrigin: 'http://127.0.0.1:8000',
      clientId: 'student-local-client',
      scopes: DEFAULTS.scopes,
    }, pkce, 'http://127.0.0.1:49152/callback'))

    assert.equal(url.origin, 'http://127.0.0.1:8000')
    assert.equal(url.pathname, '/login/oauth/authorize')
    assert.equal(url.searchParams.get('client_id'), 'student-local-client')
    assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:49152/callback')
    assert.equal(url.searchParams.get('response_type'), 'code')
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(url.searchParams.get('code_challenge'), pkce.challenge)
    assert.equal(url.searchParams.get('state'), pkce.state)
    assert.equal(url.searchParams.get('scope'), 'openid profile email')
    assert.equal(url.searchParams.has('code_verifier'), false)
    assert.equal(url.searchParams.has('client_secret'), false)
  })

  test('C-002 loopback listener binds 127.0.0.1:0, closes immediately after callback and timeout', async () => {
    const pkce = createPkce()
    const listener = listenForCallback({ expectedState: pkce.state, timeoutMs: 5000 })
    const port = await listener.getPort()
    assert.ok(port >= 1024 && port <= 65535)
    assert.equal(listener.isListening(), true)

    const cb = `http://127.0.0.1:${port}/callback?code=auth_code_1&state=${pkce.state}`
    const res = await fetch(cb)
    assert.equal(res.status, 200)
    const html = await res.text()
    assert.match(html, /授权成功/)

    const result = await listener.result
    assert.equal(result.code, 'auth_code_1')
    assert.equal(result.state, pkce.state)
    assert.equal(listener.isListening(), false)

    const timedOut = listenForCallback({ expectedState: 'a'.repeat(64), timeoutMs: 80 })
    await timedOut.getPort()
    await assert.rejects(() => timedOut.result, { code: 'unauthenticated' })
    assert.equal(timedOut.isListening(), false)
  })

  test('C-003 blocks invalid state, non-127.0.0.1 callbacks, invalid Host, and bad ports', async () => {
    assert.throws(() => validateLoopbackCallbackUrl('http://0.0.0.0:18000/callback'), { code: 'config' })
    assert.throws(() => validateLoopbackCallbackUrl('http://localhost:18000/callback'), { code: 'config' })
    assert.throws(() => validateLoopbackCallbackUrl('http://evil.example.com:18000/callback'), { code: 'config' })
    assert.throws(() => validateLoopbackCallbackUrl('https://127.0.0.1:18000/callback'), { code: 'config' })
    assert.throws(() => validateLoopbackCallbackUrl('http://127.0.0.1:80/callback'), { code: 'config' })
    assert.throws(() => validateLoopbackCallbackUrl('http://127.0.0.1:70000/callback'), { code: 'config' })
    assert.throws(() => validateLoopbackCallbackUrl('http://127.0.0.1:18000/other'), { code: 'config' })
    assert.equal(validateLoopbackCallbackUrl('http://127.0.0.1:45678/callback'), 'http://127.0.0.1:45678/callback')

    const pkce = createPkce()
    const listener = listenForCallback({ expectedState: pkce.state, timeoutMs: 5000 })
    const port = await listener.getPort()

    const forged = await fetch(`http://127.0.0.1:${port}/callback?code=forged&state=${'f'.repeat(64)}`)
    assert.equal(forged.status, 400)
    assert.match(await forged.text(), /State 验证失败/)

    const badHostStatus = await new Promise((resolveStatus, rejectStatus) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port,
        path: `/callback?code=x&state=${pkce.state}`,
        method: 'GET',
        headers: { Host: `localhost:${port}` },
      }, (res) => {
        res.resume()
        res.on('end', () => resolveStatus(res.statusCode))
      })
      req.on('error', rejectStatus)
      req.end()
    })
    assert.equal(badHostStatus, 400)

    const wrongPath = await fetch(`http://127.0.0.1:${port}/other`)
    assert.equal(wrongPath.status, 404)

    listener.cancel()
    assert.equal(listener.isListening(), false)
  })

  test('C-004 enforces 0600 session permissions, path traversal guard, and role isolation', async () => {
    await withEnv(async (dir) => {
      assert.throws(() => assertRoleProjectKey('../bad'), { code: 'config' })
      assert.throws(() => assertRoleProjectKey('ifas-cms'), { code: 'config' })
      assert.throws(() => assertRoleProjectKey('xai-student-submit'), { code: 'config' })
      assert.throws(() => assertRoleProjectKey('xai-teacher-process'), { code: 'config' })
      assert.throws(() => assertRoleClientId(ADMIN_CLIENT), { code: 'config' })
      assert.throws(() => assertRoleClientId(TEACHER_CLIENT), { code: 'config' })

      const saved = await saveSession(ROLE_PROFILE.defaultProjectKey, {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })
      assert.equal(saved.projectKey, 'xai-student-process')
      const sessionPath = getSessionFilePath('xai-student-process')
      assert.equal(sessionPath, join(dir, 'projects', 'xai-student-process', 'session.json'))
      assert.equal(statSync(sessionPath).mode & 0o777, 0o600)
      assert.equal(statSync(join(dir, 'projects', 'xai-student-process')).mode & 0o777, 0o700)

      const loaded = await getSession('xai-student-process')
      assert.equal(loaded.accessToken, SECRET_TOKEN_1)
      assert.equal(isSessionExpired(loaded), false)
    })
  })

  test('C-005 whoami without session triggers on-demand loopback login and sends Bearer-only request', async () => {
    await withEnv(async (dir) => {
      let seenTokenPayload = null
      const net = installFetch(async (url, init) => {
        if (url === 'http://127.0.0.1:8000/api/login/oauth/access_token') {
          seenTokenPayload = new URLSearchParams(String(init.body))
          return jsonResponse({ access_token: SECRET_TOKEN_1, expires_in: 3600 })
        }
        if (url === 'http://127.0.0.1:3100/v1/student/auth/context') {
          const headers = new Headers(init.headers)
          assert.equal(headers.get('authorization'), `Bearer ${SECRET_TOKEN_1}`)
          assert.equal(headers.get('cookie'), null)
          assert.equal(init.credentials, 'omit')
          return jsonResponse({
            code: 'OK',
            message: 'success',
            data: { subjectId: 'stu-001', avatar: '' },
            traceId: '018f0000-0000-7000-8000-000000000001',
          })
        }
        throw new Error(`Unexpected URL ${url}`)
      })

      try {
        let capturedAuthorizeUrl = ''
        const result = await dispatch({
          ...parseArgs(['whoami']),
          openBrowserFn: async (authorizeUrl) => {
            capturedAuthorizeUrl = authorizeUrl
            const parsed = new URL(authorizeUrl)
            const cb = parsed.searchParams.get('redirect_uri')
            const state = parsed.searchParams.get('state')
            assert.match(cb, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
            const cbUrl = new URL(cb)
            cbUrl.searchParams.set('code', 'stu_code_001')
            cbUrl.searchParams.set('state', state)
            const cbRes = await net.original(cbUrl.toString())
            assert.equal(cbRes.status, 200)
          },
          onPromptUrl: () => {},
        })

        assert.equal(result.authenticated, true)
        assert.equal(result.role, 'student')
        assert.equal(result.projectKey, 'xai-student-process')
        assert.equal(result.subjectId, 'stu-001')
        assert.equal(JSON.stringify(result).includes(SECRET_TOKEN_1), false)
        assert.equal(seenTokenPayload.get('redirect_uri'), new URL(capturedAuthorizeUrl).searchParams.get('redirect_uri'))

        const sessionPath = join(dir, 'projects', 'xai-student-process', 'session.json')
        assert.equal(statSync(sessionPath).mode & 0o777, 0o600)
      }
      finally {
        net.restore()
      }
    })
  })

  test('C-006 401 clears only student-process session, re-logins once, and preserves foreign sessions', async () => {
    await withEnv(async (dir) => {
      const adminSeed = seedForeignSession(dir, 'ifas-cms', 'admin-token-keep')
      const outcomeSeed = seedForeignSession(dir, 'xai-student-submit', 'outcome-token-keep')
      const teacherSeed = seedForeignSession(dir, 'xai-teacher-process', 'teacher-token-keep')

      await saveSession('xai-student-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      let contextCalls = 0
      const net = installFetch(async (url, init) => {
        if (url === 'http://127.0.0.1:8000/api/login/oauth/access_token') {
          return jsonResponse({ access_token: SECRET_TOKEN_2, expires_in: 3600 })
        }
        if (url === 'http://127.0.0.1:3100/v1/student/auth/context') {
          contextCalls += 1
          const auth = new Headers(init.headers).get('authorization')
          if (auth === `Bearer ${SECRET_TOKEN_1}`) {
            return jsonResponse({ code: 'AUTH_UNAUTHENTICATED', message: 'expired' }, 401)
          }
          if (auth === `Bearer ${SECRET_TOKEN_2}`) {
            return jsonResponse({
              code: 'OK',
              message: 'success',
              data: { subjectId: 'stu-002', avatar: '' },
              traceId: '018f0000-0000-7000-8000-000000000002',
            })
          }
        }
        throw new Error(`Unexpected call ${url}`)
      })

      try {
        const res = await dispatch({
          ...parseArgs(['whoami']),
          openBrowserFn: async (authorizeUrl) => {
            const parsed = new URL(authorizeUrl)
            const cb = new URL(parsed.searchParams.get('redirect_uri'))
            cb.searchParams.set('code', 'stu_code_002')
            cb.searchParams.set('state', parsed.searchParams.get('state'))
            await net.original(cb.toString())
          },
          onPromptUrl: () => {},
        })

        assert.equal(contextCalls, 2)
        assert.equal(res.subjectId, 'stu-002')
        assert.equal(JSON.stringify(res).includes(SECRET_TOKEN_1), false)
        assert.equal(JSON.stringify(res).includes(SECRET_TOKEN_2), false)
        assert.equal((await getSession('xai-student-process')).accessToken, SECRET_TOKEN_2)

        assert.equal(readFileSync(adminSeed.file, 'utf8'), adminSeed.content)
        assert.equal(readFileSync(outcomeSeed.file, 'utf8'), outcomeSeed.content)
        assert.equal(readFileSync(teacherSeed.file, 'utf8'), teacherSeed.content)
      }
      finally {
        net.restore()
      }

      // Repeated 401 stops after max 1 retry
      let repeatedCalls = 0
      const always401 = installFetch(async (url) => {
        if (url === 'http://127.0.0.1:8000/api/login/oauth/access_token') {
          return jsonResponse({ access_token: 'still-bad-token', expires_in: 3600 })
        }
        if (url === 'http://127.0.0.1:3100/v1/student/auth/context') {
          repeatedCalls += 1
          return jsonResponse({ code: 'AUTH_UNAUTHENTICATED', message: 'invalid' }, 401)
        }
        throw new Error(`Unexpected URL ${url}`)
      })
      try {
        await assert.rejects(
          () => executeRequest({
            path: '/v1/student/auth/context',
            openBrowserFn: async (authorizeUrl) => {
              const parsed = new URL(authorizeUrl)
              const cb = new URL(parsed.searchParams.get('redirect_uri'))
              cb.searchParams.set('code', 'bad_code')
              cb.searchParams.set('state', parsed.searchParams.get('state'))
              await always401.original(cb.toString())
            },
            onPromptUrl: () => {},
          }),
          { code: 'unauthenticated' },
        )
        assert.equal(repeatedCalls, 2)
        assert.equal(await getSession('xai-student-process'), null)
      }
      finally {
        always401.restore()
      }
    })
  })

  test('C-007 403 forbidden never retries login and --no-login avoids network when unauthenticated', async () => {
    await withEnv(async (dir) => {
      const noNet = installFetch(() => {
        throw new Error('fetch must not run')
      })
      try {
        await assert.rejects(() => dispatch(parseArgs(['whoami', '--no-login'])), { code: 'unauthenticated' })
        assert.equal(noNet.calls.length, 0)
      }
      finally {
        noNet.restore()
      }

      await saveSession('xai-student-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      let loginTriggered = false
      let calls = 0
      const forbiddenNet = installFetch(async () => {
        calls += 1
        return jsonResponse({ code: 'STUDENT_GROUP_REQUIRED', message: '无权执行此操作' }, 403)
      })
      try {
        await assert.rejects(
          () => executeRequest({
            path: '/v1/student/auth/context',
            openBrowserFn: async () => {
              loginTriggered = true
            },
          }),
          { code: 'forbidden' },
        )
        assert.equal(calls, 1)
        assert.equal(loginTriggered, false)
        assert.equal(existsSync(join(dir, 'exports')), false)
      }
      finally {
        forbiddenNet.restore()
      }
    })
  })

  test('C-008 conditional Relay mode obeys RFC 6749 §4.1.3 redirect_uri and 302 error passthrough', async () => {
    await withEnv(async () => {
      // Local mock Relay server implementing 302 Found redirect
      let relayMode = 'success'
      const relayServer = createServer((req, res) => {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
        if (reqUrl.pathname === '/cli-auth/process-records/start') {
          const callback = reqUrl.searchParams.get('callback')
          const state = reqUrl.searchParams.get('state')
          const role = reqUrl.searchParams.get('role')
          assert.equal(role, 'student')
          validateLoopbackCallbackUrl(callback)
          const target = new URL(callback)
          target.searchParams.set('state', state)
          if (relayMode === 'error') {
            target.searchParams.set('error', 'access_denied')
            target.searchParams.set('error_description', '<script>denied</script>')
          }
          else {
            target.searchParams.set('code', 'relay_auth_code_999')
          }
          res.writeHead(302, {
            Location: target.toString(),
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
          })
          res.end()
          return
        }
        res.writeHead(404)
        res.end('Not found')
      })

      await new Promise(resolvePort => relayServer.listen(0, '127.0.0.1', resolvePort))
      const relayPort = relayServer.address().port
      const relayBase = `http://127.0.0.1:${relayPort}`
      const relayPublicCallbackUrl = `${relayBase}/cli-auth/process-records/relay`

      process.env.XAI_STUDENT_PROCESS_RELAY_START_URL = `${relayBase}/cli-auth/process-records/start`
      process.env.XAI_STUDENT_PROCESS_RELAY_CALLBACK_URL = relayPublicCallbackUrl

      let tokenExchangeBody = null
      const net = installFetch(async (url, init) => {
        if (url === 'http://127.0.0.1:8000/api/login/oauth/access_token') {
          tokenExchangeBody = new URLSearchParams(String(init.body))
          return jsonResponse({ access_token: SECRET_TOKEN_1, expires_in: 3600 })
        }
        throw new Error(`Unexpected fetch ${url}`)
      })

      try {
        const result = await loginProject({
          onPromptUrl: () => {},
          openBrowserFn: async (authorizeUrl) => {
            const parsed = new URL(authorizeUrl)
            assert.equal(parsed.origin, relayBase)
            assert.equal(parsed.pathname, '/cli-auth/process-records/start')
            const firstRes = await net.original(authorizeUrl, { redirect: 'manual' })
            assert.equal(firstRes.status, 302)
            const location = firstRes.headers.get('location')
            assert.match(location, /^http:\/\/127\.0\.0\.1:\d+\/callback\?/)
            const cbRes = await net.original(location)
            assert.equal(cbRes.status, 200)
          },
        })

        assert.equal(result.config.authMode, 'relay')
        assert.equal(tokenExchangeBody.get('grant_type'), 'authorization_code')
        assert.equal(tokenExchangeBody.get('code'), 'relay_auth_code_999')
        assert.equal(tokenExchangeBody.get('redirect_uri'), relayPublicCallbackUrl)
        assert.notEqual(tokenExchangeBody.get('redirect_uri'), result.redirectUri)
        assert.ok(tokenExchangeBody.get('code_verifier'))

        // Verify 302 error passthrough & HTML escaping
        relayMode = 'error'
        let errorHtml = ''
        await assert.rejects(
          () => loginProject({
            onPromptUrl: () => {},
            openBrowserFn: async (authorizeUrl) => {
              const firstRes = await net.original(authorizeUrl, { redirect: 'manual' })
              assert.equal(firstRes.status, 302)
              const location = firstRes.headers.get('location')
              const cbRes = await net.original(location)
              assert.equal(cbRes.status, 400)
              errorHtml = await cbRes.text()
            },
          }),
          { code: 'unauthenticated' },
        )
        assert.equal(errorHtml.includes('<script>'), false)
        assert.equal(errorHtml.includes('&lt;script&gt;denied&lt;/script&gt;'), true)
      }
      finally {
        net.restore()
        relayServer.closeAllConnections?.()
        relayServer.close()
      }
    })
  })

  test('C-009 config persistence, clear-relay, logout, redact, and help stay clean', async () => {
    await withEnv(async () => {
      delete process.env.XAI_STUDENT_PROCESS_CMS_URL
      delete process.env.XAI_STUDENT_PROCESS_CASDOOR_ORIGIN
      delete process.env.XAI_STUDENT_PROCESS_CLIENT_ID

      const savedCfg = await dispatch(parseArgs([
        'config',
        'set',
        '--url',
        'http://localhost:3000/',
        '--casdoor',
        'http://localhost:8000/',
        '--client-id',
        'local-stu-client',
        '--relay-callback-url',
        'http://localhost:3000/cli-auth/process-records/relay',
      ]))
      assert.equal(savedCfg.cmsUrl, 'http://localhost:3000')
      assert.equal(savedCfg.casdoorOrigin, 'http://localhost:8000')
      assert.equal(savedCfg.clientId, 'local-stu-client')
      assert.equal(savedCfg.authMode, 'relay')
      assert.equal(savedCfg.relayStartUrl, 'http://localhost:3000/cli-auth/process-records/start')

      const clearedRelay = await dispatch(parseArgs(['config', 'set', '--clear-relay']))
      assert.equal(clearedRelay.authMode, 'direct')
      assert.equal(clearedRelay.relayPublicCallbackUrl, '')

      await saveProjectConfig('xai-student-process', { cmsUrl: 'http://localhost:3000' })
      await saveSession('xai-student-process', { accessToken: SECRET_TOKEN_1 })
      const out = await dispatch(parseArgs(['logout']))
      assert.equal(out.loggedOut, true)
      assert.equal(out.cleared, true)
      assert.equal(await getSession('xai-student-process'), null)

      const cleaned = redact({
        ok: true,
        nested: {
          accessToken: SECRET_TOKEN_1,
          access_token: SECRET_TOKEN_1,
          refreshToken: 'r',
          code_verifier: 'v',
          codeVerifier: 'v',
          cookie: 'c',
          Authorization: 'Bearer x',
          'Set-Cookie': 's=1',
          label: 'safe',
        },
      })
      assert.deepEqual(cleaned, { ok: true, nested: { label: 'safe' } })

      const helpOut = await dispatch(parseArgs(['--help']))
      assert.match(helpOut.help, /127\.0\.0\.1:0\/callback/)
      assert.match(helpOut.help, /xai-student-process/)
      assert.equal(helpOut.help.includes(ADMIN_CLIENT), false)
      assert.equal(helpOut.help.includes(TEACHER_CLIENT), false)
      assert.equal(helpOut.help.includes('innerfireai.com'), false)
    })
  })

  test('C-010 openBrowser validates http(s), avoids cmd.exe on win32, and handles ENOENT without crashing', async () => {
    assert.throws(() => resolveBrowserLaunch('javascript:alert(1)'), { code: 'config' })
    assert.throws(() => resolveBrowserLaunch('file:///etc/passwd'), { code: 'config' })
    assert.throws(() => resolveBrowserLaunch('not-a-url'), { code: 'config' })

    const winLaunch = resolveBrowserLaunch('https://auth.example.com/login?a=1&b=2', 'win32')
    assert.equal(winLaunch.command, 'rundll32.exe')
    assert.deepEqual(winLaunch.args, ['url.dll,FileProtocolHandler', 'https://auth.example.com/login?a=1&b=2'])
    assert.equal(winLaunch.windowsHide, true)

    await openBrowser('https://127.0.0.1:8000/login?a=1&b=2', (_cmd, args, opts) => {
      return spawn('__nonexistent_browser_launcher_jso406__', args, opts)
    })
    await new Promise(resolveWait => setTimeout(resolveWait, 50))
  })

  test('C-011 symlink CLI invocation resolves realpath and prints JSON help', () => {
    const skillRoot = dirname(dirname(fileURLToPath(import.meta.url)))
    const dir = mkdtempSync(join(tmpdir(), 'student-symlink-'))
    try {
      const linkDir = join(dir, 'if-student-process-recorder')
      symlinkSync(skillRoot, linkDir)
      const stdout = execFileSync(process.execPath, [join(linkDir, 'scripts', 'record.mjs'), '--help', '--json'], {
        encoding: 'utf8',
      })
      const parsed = JSON.parse(stdout)
      assert.equal(parsed.ok, true)
      assert.match(parsed.help, /xai-student-process/)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('C-012 executeRequest retries non-JSON 401, blocks //evil cross-origin paths, and preserves Headers', async () => {
    await withEnv(async () => {
      const noNet = installFetch(() => {
        throw new Error('fetch must not run')
      })
      try {
        await assert.rejects(() => executeRequest({ path: '//evil.example/steal' }), { code: 'invalid_input' })
        await assert.rejects(() => executeRequest({ path: 'https://evil.example/steal' }), { code: 'invalid_input' })
        assert.equal(noNet.calls.length, 0)
      }
      finally {
        noNet.restore()
      }

      const hdrs = buildBearerHeaders(SECRET_TOKEN_1, new Headers({
        'Idempotency-Key': 'idem-123',
        Cookie: 'session=evil',
        'X-Client-Principal': 'spoof',
        'X-User-Id': 'spoof',
        'X-User-Role': 'admin',
      }))
      assert.equal(hdrs.Authorization, `Bearer ${SECRET_TOKEN_1}`)
      assert.equal(hdrs['idempotency-key'], 'idem-123')
      assert.equal(hdrs.cookie, undefined)
      assert.equal(hdrs['x-client-principal'], undefined)
      assert.equal(hdrs['x-user-id'], undefined)
      assert.equal(hdrs['x-user-role'], undefined)

      await saveSession('xai-student-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      let contextCalls = 0
      const net = installFetch(async (url, init) => {
        if (url === 'http://127.0.0.1:8000/api/login/oauth/access_token') {
          return jsonResponse({ access_token: SECRET_TOKEN_2, expires_in: 3600 })
        }
        if (url === 'http://127.0.0.1:3100/v1/student/auth/context') {
          contextCalls += 1
          const auth = new Headers(init.headers).get('authorization')
          if (auth === `Bearer ${SECRET_TOKEN_1}`) {
            return new Response('Unauthorized', { status: 401, headers: { 'content-type': 'text/plain' } })
          }
          assert.equal(new Headers(init.headers).get('idempotency-key'), 'idem-456')
          assert.equal(new Headers(init.headers).get('cookie'), null)
          return jsonResponse({
            code: 'OK',
            message: 'success',
            data: { subjectId: 'stu-003', avatar: '' },
            traceId: '018f0000-0000-7000-8000-000000000003',
          })
        }
        throw new Error(`Unexpected URL ${url}`)
      })

      try {
        const res = await executeRequest({
          path: '/v1/student/auth/context',
          headers: new Headers({ 'Idempotency-Key': 'idem-456', Cookie: 'drop=1' }),
          openBrowserFn: async (authorizeUrl) => {
            const parsed = new URL(authorizeUrl)
            const cb = new URL(parsed.searchParams.get('redirect_uri'))
            cb.searchParams.set('code', 'stu_code_003')
            cb.searchParams.set('state', parsed.searchParams.get('state'))
            await net.original(cb.toString())
          },
          onPromptUrl: () => {},
        })
        assert.equal(contextCalls, 2)
        assert.equal(res.data.subjectId, 'stu-003')
      }
      finally {
        net.restore()
      }
    })
  })
})

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

async function readRawRequestBody(req) {
  const chunks = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

function findForbiddenKeys(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return null
  if (seen.has(value)) return null
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenKeys(item, seen)
      if (hit) return hit
    }
    return null
  }
  for (const [key, nested] of Object.entries(value)) {
    if (key.toLowerCase().includes('submission')) return key
    const hit = findForbiddenKeys(nested, seen)
    if (hit) return hit
  }
  return null
}

function createMockProcessRecordServer(options = {}) {
  const requests = []
  const filesBySha = new Map()
  const filesById = new Map()
  const draftsByKey = new Map()
  const sessionsByKey = new Map()
  const commitsByIdempotencyKey = new Map()
  const closedMilestones = new Set()
  const completedSchedules = new Set()
  let closeNextCommitMilestoneId = null
  let forceTranscriptHashMismatchOnce = Boolean(options.forceTranscriptHashMismatchOnce)
  let delayNextCommitMs = 0
  let commitCallCount = 0
  let fileUploadCount = 0
  let draftUpsertCount = 0
  let multipartDraftUploadCount = 0
  let jsonReuseDraftCount = 0
  let sessionSeq = 0
  let mappingSeq = 0
  let transcriptVersionSeq = 0

  const getSessionState = (milestoneId, sessionId, target) => {
    const key = `${milestoneId}:${sessionId}`
    let session = sessionsByKey.get(key)
    if (!session) {
      sessionSeq += 1
      session = {
        key,
        sessionIdRef: `01930000-2222-7000-8000-${String(sessionSeq).padStart(12, '0')}`,
        sessionId,
        target,
        lifecycleState: 'draft_only',
        latestTranscriptVersionNo: 0,
        latestTranscriptVersionId: null,
        latestTranscriptFileObjectId: null,
        latestTranscriptSha256: null,
        latestTranscriptByteLength: 0,
        commitRevision: 0,
        lastDraftRevision: 0,
        lastCommittedAt: null,
        transcriptVersions: [],
        latestByPath: new Map(),
        activeByPath: new Map(),
        allHistoricalRows: [],
      }
      sessionsByKey.set(key, session)
    }
    return session
  }

  const computeDiffSummary = (session, draftTranscriptSha256, draftResources) => {
    const hasPublishedBaseline = session.lifecycleState === 'published' && session.latestTranscriptVersionNo >= 1
    const transcriptChanged = !hasPublishedBaseline || draftTranscriptSha256 !== session.latestTranscriptSha256
    const addedResources = []
    const updatedResources = []
    const removedResources = []
    let unchangedResourceCount = 0

    const draftPaths = new Set()
    const sortedResources = [...draftResources].sort((a, b) => (a.normalizedPath < b.normalizedPath ? -1 : a.normalizedPath > b.normalizedPath ? 1 : 0))
    for (const resource of sortedResources) {
      draftPaths.add(resource.normalizedPath)
      const active = session.activeByPath.get(resource.normalizedPath)
      if (!active) {
        const prior = session.latestByPath.get(resource.normalizedPath)
        addedResources.push({
          normalizedPath: resource.normalizedPath,
          fileName: resource.fileName,
          contentSha256: resource.contentSha256,
          fileSize: resource.fileSize,
          previousVersionNo: prior ? prior.versionNo : null,
          nextVersionNo: prior ? prior.versionNo + 1 : 1,
        })
      }
      else if (active.contentSha256 !== resource.contentSha256) {
        updatedResources.push({
          normalizedPath: resource.normalizedPath,
          fileName: resource.fileName,
          contentSha256: resource.contentSha256,
          fileSize: resource.fileSize,
          previousVersionNo: active.versionNo,
          nextVersionNo: active.versionNo + 1,
        })
      }
      else {
        unchangedResourceCount += 1
      }
    }

    for (const [normalizedPath, active] of session.activeByPath.entries()) {
      if (!draftPaths.has(normalizedPath)) {
        removedResources.push({
          normalizedPath: active.normalizedPath,
          fileName: active.fileName,
          contentSha256: active.contentSha256,
          fileSize: active.fileSize,
          previousVersionNo: active.versionNo,
          nextVersionNo: null,
        })
      }
    }
    removedResources.sort((a, b) => (a.normalizedPath < b.normalizedPath ? -1 : a.normalizedPath > b.normalizedPath ? 1 : 0))

    const resourcesChanged = addedResources.length > 0 || updatedResources.length > 0 || removedResources.length > 0
    return {
      hasPublishedBaseline,
      latestPublishedTranscriptVersionNo: session.latestTranscriptVersionNo,
      latestPublishedTranscriptSha256: session.latestTranscriptSha256,
      latestPublishedCommitRevision: session.commitRevision,
      transcriptChanged,
      resourcesChanged,
      wouldCreateNewCommit: transcriptChanged || resourcesChanged,
      addedResources,
      updatedResources,
      removedResources,
      unchangedResourceCount,
    }
  }

  const defaultCatalog = options.catalog || {
    schemaVersion: 1,
    role: 'student',
    courseSchedules: [
      {
        scheduleId: '01930000-0000-7000-8000-000000000101',
        snapshotId: '01930000-0000-7000-8000-000000000102',
        scheduleName: 'AI 工程实践（秋）',
        derivedStatus: 'learning',
        startsAt: '2026-09-01T00:00:00.000Z',
        endsAt: null,
        milestones: [
          {
            target: {
              targetType: 'schedule_milestone',
              parentScheduleId: '01930000-0000-7000-8000-000000000101',
              scheduleSnapshotId: '01930000-0000-7000-8000-000000000102',
              milestoneId: '01930000-0000-7000-8000-000000000103',
            },
            milestoneId: '01930000-0000-7000-8000-000000000103',
            milestoneName: '里程碑 1：需求梳理',
            milestonePosition: 1,
            chapterId: '01930000-0000-7000-8000-000000000104',
            chapterName: '第一章',
            chapterPosition: 1,
            chapterOpen: true,
            milestoneOpen: true,
            isOpen: true,
            allowedActions: ['write', 'read'],
          },
          {
            target: {
              targetType: 'schedule_milestone',
              parentScheduleId: '01930000-0000-7000-8000-000000000101',
              scheduleSnapshotId: '01930000-0000-7000-8000-000000000102',
              milestoneId: '01930000-0000-7000-8000-000000000105',
            },
            milestoneId: '01930000-0000-7000-8000-000000000105',
            milestoneName: '里程碑 2：未开放阶段',
            milestonePosition: 2,
            chapterId: '01930000-0000-7000-8000-000000000104',
            chapterName: '第一章',
            chapterPosition: 1,
            chapterOpen: true,
            milestoneOpen: false,
            isOpen: false,
            allowedActions: ['read'],
          },
        ],
      },
      {
        scheduleId: '01930000-0000-7000-8000-000000000111',
        snapshotId: '01930000-0000-7000-8000-000000000112',
        scheduleName: '未开课日程',
        derivedStatus: 'pending',
        startsAt: '2026-11-01T00:00:00.000Z',
        endsAt: null,
        milestones: [
          {
            target: {
              targetType: 'schedule_milestone',
              parentScheduleId: '01930000-0000-7000-8000-000000000111',
              scheduleSnapshotId: '01930000-0000-7000-8000-000000000112',
              milestoneId: '01930000-0000-7000-8000-000000000113',
            },
            milestoneId: '01930000-0000-7000-8000-000000000113',
            milestoneName: '待开课里程碑',
            milestonePosition: 1,
            chapterId: null,
            chapterName: null,
            chapterPosition: null,
            chapterOpen: true,
            milestoneOpen: true,
            isOpen: true,
            allowedActions: ['read'],
          },
        ],
      },
    ],
    practiceChecklists: [
      {
        practiceChecklistId: '01930000-0000-7000-8000-000000000201',
        title: 'V1.3 实践任务清单',
        derivedStatus: 'learning',
        startsAt: '2026-09-01T00:00:00.000Z',
        endsAt: null,
        tasks: [
          {
            practiceTaskId: '01930000-0000-7000-8000-000000000202',
            subScheduleId: '01930000-0000-7000-8000-000000000203',
            snapshotId: '01930000-0000-7000-8000-000000000204',
            taskTitle: '实验任务 A',
            position: 1,
            taskOpen: true,
            subScheduleDerivedStatus: 'learning',
            milestones: [
              {
                target: {
                  targetType: 'practice_milestone',
                  parentPracticeChecklistId: '01930000-0000-7000-8000-000000000201',
                  practiceTaskId: '01930000-0000-7000-8000-000000000202',
                  scheduleSnapshotId: '01930000-0000-7000-8000-000000000204',
                  milestoneId: '01930000-0000-7000-8000-000000000205',
                },
                milestoneId: '01930000-0000-7000-8000-000000000205',
                milestoneName: '实践里程碑 P1',
                milestonePosition: 1,
                chapterId: '01930000-0000-7000-8000-000000000206',
                chapterName: '实践章节',
                chapterPosition: 1,
                chapterOpen: true,
                milestoneOpen: true,
                isOpen: true,
                allowedActions: ['write', 'read'],
              },
            ],
          },
        ],
      },
    ],
  }

  const sendJson = (res, status, body) => {
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'private, no-store',
    })
    res.end(JSON.stringify(body))
  }

  const sendOk = (res, status, data) => {
    sendJson(res, status, {
      code: 'OK',
      message: 'success',
      data,
      traceId: '01930000-0000-7000-8000-000000009999',
    })
  }

  const sendErr = (res, status, code, message) => {
    sendJson(res, status, {
      code,
      message,
      traceId: '01930000-0000-7000-8000-000000009999',
    })
  }

  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
      const rawBody = await readRawRequestBody(req)
      const cookieHeader = req.headers.cookie ?? null
      const authHeader = req.headers.authorization ?? null

      requests.push({
        method: req.method,
        pathname: reqUrl.pathname,
        search: reqUrl.search,
        headers: { ...req.headers },
        cookieHeader,
        authHeader,
        rawBody,
      })

      if (cookieHeader !== null) {
        return sendErr(res, 403, 'CLIENT_COOKIE_PRESENT', '禁止携带 Cookie')
      }
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return sendErr(res, 401, 'AUTH_UNAUTHENTICATED', '缺少 Bearer Token')
      }
      if (options.validToken && authHeader !== `Bearer ${options.validToken}`) {
        return sendErr(res, 401, 'AUTH_UNAUTHENTICATED', 'Token 无效')
      }

      if (req.method === 'GET' && reqUrl.pathname === '/v1/student/process-records/targets') {
        const onlyOpen = reqUrl.searchParams.get('onlyOpen') === 'true'
        const targetType = reqUrl.searchParams.get('targetType') || 'all'
        const applyMilestoneOverride = (m) => {
          if (!closedMilestones.has(m.milestoneId)) return m
          return {
            ...m,
            milestoneOpen: false,
            isOpen: false,
            allowedActions: ['read'],
          }
        }
        const courseSchedules = targetType === 'practice_milestone'
          ? []
          : defaultCatalog.courseSchedules
              .filter(schedule => !completedSchedules.has(schedule.scheduleId))
              .map((schedule) => {
                const milestones = schedule.milestones.map(applyMilestoneOverride)
                return {
                  ...schedule,
                  milestones: onlyOpen ? milestones.filter(m => m.isOpen && schedule.derivedStatus === 'learning') : milestones,
                }
              })
              .filter(schedule => schedule.milestones.length > 0)
        const practiceChecklists = targetType === 'schedule_milestone'
          ? []
          : defaultCatalog.practiceChecklists
              .map(checklist => ({
                ...checklist,
                tasks: checklist.tasks
                  .map((task) => {
                    const milestones = task.milestones.map(applyMilestoneOverride)
                    return {
                      ...task,
                      milestones: onlyOpen
                        ? milestones.filter(m => m.isOpen && task.taskOpen && checklist.derivedStatus === 'learning' && task.subScheduleDerivedStatus === 'learning')
                        : milestones,
                    }
                  })
                  .filter(task => task.milestones.length > 0),
              }))
              .filter(checklist => checklist.tasks.length > 0)

        return sendOk(res, 200, {
          schemaVersion: 1,
          role: 'student',
          courseSchedules,
          practiceChecklists,
        })
      }

      if (req.method === 'POST' && reqUrl.pathname === '/v1/student/process-records/precheck') {
        const json = JSON.parse(rawBody.toString('utf8'))
        const forbidden = findForbiddenKeys(json)
        if (forbidden) return sendErr(res, 400, 'PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN', `forbidden ${forbidden}`)
        const session = sessionsByKey.get(`${json.target.milestoneId}:${json.sessionId}`)
        const transcriptMatched = Boolean(
          json.transcriptSha256
          && session?.latestTranscriptSha256
          && session.latestTranscriptSha256 === json.transcriptSha256,
        )
        const attachmentSha256s = Array.isArray(json.attachmentSha256s) ? json.attachmentSha256s : []
        const matchedFiles = []
        const missingSha256s = []
        for (const sha of attachmentSha256s) {
          const existing = filesBySha.get(sha)
          if (existing) {
            matchedFiles.push({
              contentSha256: sha,
              fileObjectId: existing.fileObjectId,
              byteLength: existing.byteLength,
              mimeType: existing.mimeType,
            })
          }
          else {
            missingSha256s.push(sha)
          }
        }
        return sendOk(res, 200, {
          schemaVersion: 1,
          sessionExists: Boolean(session),
          transcriptMatched,
          matchedFiles,
          missingSha256s,
        })
      }

      if (req.method === 'POST' && reqUrl.pathname === '/v1/student/process-records/files') {
        const form = await new Response(rawBody, {
          headers: { 'content-type': req.headers['content-type'] || '' },
        }).formData()
        const target = JSON.parse(String(form.get('target') || '{}'))
        const sessionId = String(form.get('sessionId') || '')
        const forbidden = findForbiddenKeys(target)
        if (forbidden || !sessionId) return sendErr(res, 400, 'COMMON_INVALID_ARGUMENT', 'invalid upload metadata')
        const file = form.get('file')
        if (!file || typeof file === 'string') return sendErr(res, 400, 'COMMON_INVALID_ARGUMENT', 'missing file')
        const bytes = Buffer.from(await file.arrayBuffer())
        const sha = sha256Hex(bytes)
        fileUploadCount += 1
        let record = filesBySha.get(sha)
        let deduplicated = true
        if (!record) {
          deduplicated = false
          record = {
            fileObjectId: `01930000-0000-7000-8000-${String(filesById.size + 1).padStart(12, '0')}`,
            contentSha256: sha,
            byteLength: bytes.byteLength,
            mimeType: file.type || 'application/octet-stream',
            bytes,
          }
          filesBySha.set(sha, record)
          filesById.set(record.fileObjectId, record)
        }
        return sendOk(res, deduplicated ? 200 : 201, {
          schemaVersion: 1,
          fileObjectId: record.fileObjectId,
          contentSha256: record.contentSha256,
          byteLength: record.byteLength,
          mimeType: record.mimeType,
          deduplicated,
        })
      }

      if (req.method === 'GET' && reqUrl.pathname === '/v1/student/process-records/drafts') {
        const rawTarget = reqUrl.searchParams.get('target')
        const sessionId = reqUrl.searchParams.get('sessionId')
        if (!rawTarget || !sessionId) {
          return sendErr(res, 400, 'COMMON_INVALID_ARGUMENT', 'missing target or sessionId')
        }
        const target = JSON.parse(rawTarget)
        const forbidden = findForbiddenKeys(target)
        if (forbidden) return sendErr(res, 400, 'PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN', `forbidden ${forbidden}`)
        const key = `${target.milestoneId}:${sessionId}`
        const draftState = draftsByKey.get(key)
        const session = sessionsByKey.get(key)
        if (!draftState || !session) {
          return sendErr(res, 404, 'PROCESS_RECORD_DRAFT_NOT_FOUND', '当前会话不存在未提交草稿')
        }
        const totalResourceBytes = draftState.resources.reduce((acc, r) => acc + r.fileSize, 0)
        return sendOk(res, 200, {
          schemaVersion: 1,
          draftId: draftState.draftId,
          sessionIdRef: session.sessionIdRef,
          sessionId,
          lifecycleState: session.lifecycleState,
          draftRevision: draftState.draftRevision,
          draftTranscriptMode: draftState.draftTranscriptMode,
          draftTranscriptSha256: draftState.transcriptSha256,
          draftTranscriptByteLength: draftState.transcriptByteLength,
          expiresAt: '2027-01-01T00:00:00.000Z',
          preview: {
            transcriptByteLength: draftState.transcriptByteLength,
            transcriptSha256: draftState.transcriptSha256,
            resourceCount: draftState.resources.length,
            totalResourceBytes,
            resources: draftState.resources,
          },
          diffSummary: computeDiffSummary(session, draftState.transcriptSha256, draftState.resources),
        })
      }

      if (req.method === 'PUT' && reqUrl.pathname === '/v1/student/process-records/drafts') {
        const contentType = String(req.headers['content-type'] || '')
        const buildPreviewResources = rawResources => (rawResources || []).map((item) => {
          const normalizedPath = normalizeProcessRecordPath(item.sourcePath)
          const fileName = extractProcessRecordFileName(normalizedPath)
          const uploaded = filesById.get(item.fileObjectId)
          if (!uploaded) throw new Error(`Missing uploaded fileObjectId ${item.fileObjectId}`)
          return {
            sourcePath: item.sourcePath,
            normalizedPath,
            fileName,
            fileObjectId: item.fileObjectId,
            contentSha256: uploaded.contentSha256,
            mimeType: uploaded.mimeType,
            fileSize: uploaded.byteLength,
          }
        })

        let metadata
        let draftTranscriptMode
        let transcriptBytes = null
        let transcriptSha256
        let transcriptByteLength

        if (/^application\/json(?:\s*;.*)?$/i.test(contentType)) {
          metadata = JSON.parse(rawBody.toString('utf8'))
          const forbidden = findForbiddenKeys(metadata)
          if (forbidden) return sendErr(res, 400, 'PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN', `forbidden ${forbidden}`)
          const session = sessionsByKey.get(`${metadata.target.milestoneId}:${metadata.sessionId}`)
          if (forceTranscriptHashMismatchOnce) {
            forceTranscriptHashMismatchOnce = false
            return sendErr(res, 409, 'PROCESS_RECORD_TRANSCRIPT_HASH_MISMATCH', '会话最新正式正文摘要已变更，请上传完整 .md 文件')
          }
          if (
            !session
            || session.lifecycleState !== 'published'
            || session.latestTranscriptSha256 !== metadata.reuseLatestTranscriptSha256
          ) {
            return sendErr(res, 409, 'PROCESS_RECORD_TRANSCRIPT_HASH_MISMATCH', '会话最新正式正文摘要不一致，请上传完整 .md 文件')
          }
          jsonReuseDraftCount += 1
          draftTranscriptMode = 'reuse_latest_formal'
          transcriptSha256 = session.latestTranscriptSha256
          transcriptByteLength = session.latestTranscriptByteLength
        }
        else {
          const form = await new Response(rawBody, {
            headers: { 'content-type': contentType },
          }).formData()
          metadata = JSON.parse(String(form.get('metadata') || '{}'))
          const forbidden = findForbiddenKeys(metadata)
          if (forbidden) return sendErr(res, 400, 'PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN', `forbidden ${forbidden}`)
          const file = form.get('file')
          if (!file || typeof file === 'string') return sendErr(res, 400, 'COMMON_INVALID_ARGUMENT', 'missing transcript file')
          transcriptBytes = Buffer.from(await file.arrayBuffer())
          transcriptSha256 = sha256Hex(transcriptBytes)
          transcriptByteLength = transcriptBytes.byteLength
          multipartDraftUploadCount += 1
          draftTranscriptMode = 'uploaded'
        }

        draftUpsertCount += 1
        const session = getSessionState(metadata.target.milestoneId, metadata.sessionId, metadata.target)
        session.lastDraftRevision += 1
        const draftRevision = session.lastDraftRevision
        const existingDraft = draftsByKey.get(session.key)
        const draftId = existingDraft?.draftId || `01930000-1111-7000-8000-${String(draftUpsertCount).padStart(12, '0')}`
        const previewResources = buildPreviewResources(metadata.resources)
        const totalResourceBytes = previewResources.reduce((acc, r) => acc + r.fileSize, 0)

        const draftState = {
          draftId,
          sessionId: metadata.sessionId,
          target: metadata.target,
          draftRevision,
          draftTranscriptMode,
          transcriptBytes,
          transcriptSha256,
          transcriptByteLength,
          resources: previewResources,
        }
        draftsByKey.set(session.key, draftState)

        return sendOk(res, 200, {
          schemaVersion: 1,
          draftId,
          sessionIdRef: session.sessionIdRef,
          draftRevision,
          draftTranscriptMode,
          draftTranscriptSha256: transcriptSha256,
          draftTranscriptByteLength: transcriptByteLength,
          expiresAt: '2027-01-01T00:00:00.000Z',
          preview: {
            transcriptByteLength,
            transcriptSha256,
            resourceCount: previewResources.length,
            totalResourceBytes,
            resources: previewResources,
          },
        })
      }

      if (req.method === 'DELETE' && reqUrl.pathname === '/v1/student/process-records/drafts') {
        const body = JSON.parse(rawBody.toString('utf8'))
        const forbidden = findForbiddenKeys(body)
        if (forbidden) return sendErr(res, 400, 'PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN', `forbidden ${forbidden}`)
        const key = `${body.target.milestoneId}:${body.sessionId}`
        const session = sessionsByKey.get(key)
        const draftState = draftsByKey.get(key)
        if (!session || !draftState) {
          return sendErr(res, 404, 'PROCESS_RECORD_DRAFT_NOT_FOUND', '当前会话不存在可放弃的草稿')
        }
        draftsByKey.delete(key)
        return sendOk(res, 200, {
          schemaVersion: 1,
          discarded: true,
          sessionIdRef: session.sessionIdRef,
          draftId: draftState.draftId,
          draftRevision: draftState.draftRevision,
          lastDraftRevision: session.lastDraftRevision,
        })
      }

      if (req.method === 'POST' && reqUrl.pathname === '/v1/student/process-records/commits') {
        const idempotencyKey = req.headers['idempotency-key']
        if (!idempotencyKey || typeof idempotencyKey !== 'string') {
          return sendErr(res, 400, 'COMMON_INVALID_ARGUMENT', '缺少 Idempotency-Key')
        }
        const body = JSON.parse(rawBody.toString('utf8'))
        const forbidden = findForbiddenKeys(body)
        if (forbidden) return sendErr(res, 400, 'PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN', `forbidden ${forbidden}`)
        commitCallCount += 1

        const requestFingerprint = JSON.stringify({
          target: body.target,
          sessionId: body.sessionId,
          draftId: body.draftId,
          expectedDraftRevision: body.expectedDraftRevision,
          expectedTranscriptSha256: body.expectedTranscriptSha256,
        })

        const existingCommit = commitsByIdempotencyKey.get(idempotencyKey)
        if (existingCommit) {
          if (existingCommit.requestFingerprint !== requestFingerprint) {
            return sendErr(res, 409, 'COMMON_IDEMPOTENCY_CONFLICT', '幂等键已用于其他提交参数')
          }
          return sendOk(res, existingCommit.data.unchanged ? 200 : 201, existingCommit.data)
        }

        if (closedMilestones.has(body.target.milestoneId) || closeNextCommitMilestoneId === body.target.milestoneId) {
          if (closeNextCommitMilestoneId === body.target.milestoneId) {
            closedMilestones.add(body.target.milestoneId)
            closeNextCommitMilestoneId = null
          }
          return sendErr(res, 409, 'PROCESS_RECORD_TARGET_CLOSED', '目标里程碑已被教师关闭，禁止提交')
        }

        const key = `${body.target.milestoneId}:${body.sessionId}`
        const session = sessionsByKey.get(key)
        const draftState = draftsByKey.get(key)
        if (!session || !draftState) {
          return sendErr(res, 404, 'PROCESS_RECORD_DRAFT_NOT_FOUND', '草稿不存在')
        }
        if (
          draftState.draftId !== body.draftId
          || draftState.draftRevision !== body.expectedDraftRevision
          || draftState.transcriptSha256 !== body.expectedTranscriptSha256
        ) {
          return sendErr(res, 412, 'COMMON_VERSION_MISMATCH', '草稿版本不匹配')
        }

        const diff = computeDiffSummary(session, draftState.transcriptSha256, draftState.resources)
        let commitData

        if (!diff.wouldCreateNewCommit) {
          const activeResources = [...session.activeByPath.values()].sort((a, b) => (a.normalizedPath < b.normalizedPath ? -1 : a.normalizedPath > b.normalizedPath ? 1 : 0))
          commitData = {
            schemaVersion: 1,
            sessionIdRef: session.sessionIdRef,
            sessionId: body.sessionId,
            unchanged: true,
            commitRevision: session.commitRevision,
            latestTranscriptVersionNo: session.latestTranscriptVersionNo,
            transcriptVersionId: session.latestTranscriptVersionId,
            transcriptFileObjectId: session.latestTranscriptFileObjectId,
            transcriptSha256: session.latestTranscriptSha256,
            transcriptByteLength: session.latestTranscriptByteLength,
            activeResourceCount: activeResources.length,
            activeResourceTotalBytes: activeResources.reduce((acc, r) => acc + r.fileSize, 0),
            committedAt: session.lastCommittedAt,
            resources: activeResources,
          }
        }
        else {
          const nextCommitRevision = session.commitRevision + 1
          const draftPaths = new Set(draftState.resources.map(r => r.normalizedPath))
          for (const [normalizedPath, activeRow] of session.activeByPath.entries()) {
            if (!draftPaths.has(normalizedPath)) {
              activeRow.isActive = false
              activeRow.deactivatedInCommitRevision = nextCommitRevision
              session.activeByPath.delete(normalizedPath)
            }
          }

          const sortedDraftResources = [...draftState.resources].sort((a, b) => (a.normalizedPath < b.normalizedPath ? -1 : a.normalizedPath > b.normalizedPath ? 1 : 0))
          const activeMappings = []
          for (const resource of sortedDraftResources) {
            const latestRow = session.latestByPath.get(resource.normalizedPath)
            if (latestRow && latestRow.isActive && latestRow.contentSha256 === resource.contentSha256) {
              activeMappings.push({ ...latestRow })
              continue
            }
            let nextVersionNo = 1
            if (latestRow) {
              latestRow.isLatest = false
              nextVersionNo = latestRow.versionNo + 1
            }
            mappingSeq += 1
            const newRow = {
              id: `01930000-5555-7000-8000-${String(mappingSeq).padStart(12, '0')}`,
              sourcePath: resource.sourcePath,
              normalizedPath: resource.normalizedPath,
              fileName: resource.fileName,
              versionNo: nextVersionNo,
              isLatest: true,
              isActive: true,
              fileObjectId: resource.fileObjectId,
              contentSha256: resource.contentSha256,
              mimeType: resource.mimeType,
              fileSize: resource.fileSize,
              introducedInCommitRevision: nextCommitRevision,
            }
            session.latestByPath.set(resource.normalizedPath, newRow)
            session.activeByPath.set(resource.normalizedPath, newRow)
            session.allHistoricalRows.push(newRow)
            activeMappings.push({ ...newRow })
          }

          if (diff.transcriptChanged) {
            session.latestTranscriptVersionNo += 1
            transcriptVersionSeq += 1
            session.latestTranscriptVersionId = `01930000-3333-7000-8000-${String(transcriptVersionSeq).padStart(12, '0')}`
            session.latestTranscriptFileObjectId = `01930000-4444-7000-8000-${String(transcriptVersionSeq).padStart(12, '0')}`
            session.latestTranscriptSha256 = draftState.transcriptSha256
            session.latestTranscriptByteLength = draftState.transcriptByteLength
            session.transcriptVersions.push({
              versionNo: session.latestTranscriptVersionNo,
              sha256: draftState.transcriptSha256,
              bytes: draftState.transcriptBytes,
              commitRevision: nextCommitRevision,
            })
          }

          session.lifecycleState = 'published'
          session.commitRevision = nextCommitRevision
          session.lastCommittedAt = new Date().toISOString()

          commitData = {
            schemaVersion: 1,
            sessionIdRef: session.sessionIdRef,
            sessionId: body.sessionId,
            unchanged: false,
            commitRevision: session.commitRevision,
            latestTranscriptVersionNo: session.latestTranscriptVersionNo,
            transcriptVersionId: session.latestTranscriptVersionId,
            transcriptFileObjectId: session.latestTranscriptFileObjectId,
            transcriptSha256: session.latestTranscriptSha256,
            transcriptByteLength: session.latestTranscriptByteLength,
            activeResourceCount: activeMappings.length,
            activeResourceTotalBytes: activeMappings.reduce((acc, r) => acc + r.fileSize, 0),
            committedAt: session.lastCommittedAt,
            resources: activeMappings,
          }
        }

        commitsByIdempotencyKey.set(idempotencyKey, {
          requestFingerprint,
          rawBodyText: rawBody.toString('utf8'),
          data: commitData,
        })
        draftsByKey.delete(key)

        const delayMs = delayNextCommitMs > 0
          ? delayNextCommitMs
          : (options.delayFirstCommitMs && commitCallCount === 1 ? options.delayFirstCommitMs : 0)
        if (delayMs > 0) {
          if (delayNextCommitMs > 0) delayNextCommitMs = 0
          await new Promise(resolveDelay => setTimeout(resolveDelay, delayMs))
          if (res.writableEnded || res.destroyed) return
        }

        return sendOk(res, commitData.unchanged ? 200 : 201, commitData)
      }

      return sendErr(res, 404, 'NOT_FOUND', `Unhandled ${req.method} ${reqUrl.pathname}`)
    }
    catch (err) {
      return sendErr(res, 500, 'COMMON_INTERNAL_ERROR', err?.message || 'mock server error')
    }
  })

  return {
    async start() {
      await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
      const port = server.address().port
      return `http://127.0.0.1:${port}`
    },
    stop() {
      server.closeAllConnections?.()
      server.close()
    },
    setMilestoneClosed(milestoneId, closed = true) {
      if (closed) closedMilestones.add(milestoneId)
      else closedMilestones.delete(milestoneId)
    },
    setScheduleCompleted(scheduleId, completed = true) {
      if (completed) completedSchedules.add(scheduleId)
      else completedSchedules.delete(scheduleId)
    },
    closeMilestoneOnNextCommit(milestoneId) {
      closeNextCommitMilestoneId = milestoneId
    },
    triggerTranscriptHashMismatchOnce() {
      forceTranscriptHashMismatchOnce = true
    },
    delayNextCommit(ms) {
      delayNextCommitMs = ms
    },
    getStats() {
      return {
        requests,
        commitCallCount,
        fileUploadCount,
        draftUpsertCount,
        multipartDraftUploadCount,
        jsonReuseDraftCount,
        uploadedTranscripts: [...requests]
          .filter(r => r.method === 'PUT' && r.pathname === '/v1/student/process-records/drafts')
          .map(r => r.rawBody),
        commitRequests: requests.filter(r => r.method === 'POST' && r.pathname === '/v1/student/process-records/commits'),
      }
    },
    getCommitsMap() {
      return commitsByIdempotencyKey
    },
    getDraftsMap() {
      return draftsByKey
    },
    getSessionsMap() {
      return sessionsByKey
    },
  }
}

describe('if-student-process-recorder JSO-407 V5 first upload & commit', { concurrency: false }, () => {
  test('Scenario 1: targets list, preview without --yes, and --yes commit with raw .md & 3-path/2-sha dedup', async () => {
    await withEnv(async (dir) => {
      const mockServer = createMockProcessRecordServer({ validToken: SECRET_TOKEN_1 })
      const cmsUrl = await mockServer.start()
      process.env.XAI_STUDENT_PROCESS_CMS_URL = cmsUrl

      await saveSession('xai-student-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      const workDir = join(dir, 'workspace')
      mkdirSync(join(workDir, 'dir-a'), { recursive: true })
      mkdirSync(join(workDir, 'dir-b'), { recursive: true })

      const mdPath = join(workDir, 'session-log.md')
      const originalMdContent = '# 实验过程记录\n\n本地原始 Markdown 正文，包含图片引用 ![图1](./dir-a/arch.png) 与绝对不可被改写的文本。\n'
      writeFileSync(mdPath, originalMdContent, 'utf8')
      const originalMdBytes = readFileSync(mdPath)

      // 3 distinct normalized paths, where 2 share the exact same SHA-256 bytes!
      const sharedPngBytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x01, 0x02, 0x03, 0x04])
      const uniqueTxtBytes = Buffer.from('trace-output-log\n', 'utf8')
      const file1 = join(workDir, 'dir-a', 'arch.png')
      const file2 = join(workDir, 'dir-b', 'arch-copy.png')
      const file3 = join(workDir, 'notes.txt')
      writeFileSync(file1, sharedPngBytes)
      writeFileSync(file2, sharedPngBytes)
      writeFileSync(file3, uniqueTxtBytes)

      const recordScript = join(dirname(dirname(fileURLToPath(import.meta.url))), 'scripts', 'record.mjs')

      try {
        // 1. targets list
        const { stdout: targetsStdout } = await execFileAsync(
          process.execPath,
          [recordScript, 'targets', 'list', '--only-open', '--json'],
          { encoding: 'utf8', env: process.env },
        )
        const targetsResult = JSON.parse(targetsStdout)
        assert.equal(targetsResult.ok, true)
        assert.equal(targetsResult.courseSchedules.length, 1)
        assert.equal(targetsResult.practiceChecklists.length, 1)
        const practiceTarget = targetsResult.practiceChecklists[0].tasks[0].milestones[0].target
        assert.equal(practiceTarget.targetType, 'practice_milestone')

        // 2. upload WITHOUT --yes -> preview only, NEVER calls /commits
        const { stdout: previewStdout } = await execFileAsync(
          process.execPath,
          [
            recordScript,
            'upload',
            '--target',
            JSON.stringify(practiceTarget),
            '--session-id',
            'agent/2026:abc',
            '--transcript',
            mdPath,
            '--attachment',
            file1,
            '--attachment',
            file2,
            '--attachment',
            file3,
            '--json',
          ],
          { encoding: 'utf8', env: process.env },
        )
        const previewResult = JSON.parse(previewStdout)
        assert.equal(previewResult.ok, true)
        assert.equal(previewResult.mode, 'preview')
        assert.equal(previewResult.committed, false)
        assert.equal(previewResult.sessionId, 'agent/2026:abc')
        assert.equal(previewResult.draftRevision, 1)
        assert.equal(previewResult.preview.resourceCount, 3)
        assert.equal(previewResult.deduplication.uniquePhysicalUploads, 2)
        assert.equal(mockServer.getStats().commitCallCount, 0)
        assert.equal(mockServer.getStats().fileUploadCount, 2)

        const previewIdsByPath = new Map(previewResult.preview.resources.map(r => [r.normalizedPath, r.fileObjectId]))
        assert.equal(previewIdsByPath.get(normalizeProcessRecordPath(file1)), previewIdsByPath.get(normalizeProcessRecordPath(file2)))
        assert.notEqual(previewIdsByPath.get(normalizeProcessRecordPath(file1)), previewIdsByPath.get(normalizeProcessRecordPath(file3)))

        // 3. upload WITH --yes -> precheck skips already uploaded files (0 new uploads), commits .md v1 + 3 mappings v1
        const { stdout: commitStdout } = await execFileAsync(
          process.execPath,
          [
            recordScript,
            'upload',
            '--target-type',
            'practice_milestone',
            '--practice-checklist-id',
            practiceTarget.parentPracticeChecklistId,
            '--practice-task-id',
            practiceTarget.practiceTaskId,
            '--milestone-id',
            practiceTarget.milestoneId,
            '--session-id',
            'agent/2026:abc',
            '--transcript',
            mdPath,
            '--attachment',
            file1,
            '--attachment',
            file2,
            '--attachment',
            file3,
            '--yes',
            '--json',
          ],
          { encoding: 'utf8', env: process.env },
        )
        const commitResult = JSON.parse(commitStdout)
        assert.equal(commitResult.ok, true)
        assert.equal(commitResult.mode, 'commit')
        assert.equal(commitResult.committed, true)
        assert.equal(commitResult.latestTranscriptVersionNo, 1)
        assert.equal(commitResult.commitRevision, 1)
        assert.equal(commitResult.activeResourceCount, 3)
        assert.equal(commitResult.resources.length, 3)
        assert.ok(commitResult.idempotencyKey)

        // Mock server stats assertions
        const stats = mockServer.getStats()
        assert.equal(stats.fileUploadCount, 2)
        assert.equal(stats.commitCallCount, 1)
        assert.ok(stats.commitRequests[0].headers['idempotency-key'])

        // Zero Cookie, zero submissionId, sessionId never in URL path
        for (const reqInfo of stats.requests) {
          assert.equal(reqInfo.cookieHeader, null)
          assert.equal(reqInfo.authHeader, `Bearer ${SECRET_TOKEN_1}`)
          assert.equal(reqInfo.pathname.includes('agent'), false)
          assert.equal(reqInfo.pathname.includes('2026:abc'), false)
          if (reqInfo.headers['content-type']?.includes('application/json')) {
            const parsed = JSON.parse(reqInfo.rawBody.toString('utf8'))
            assert.equal(findForbiddenKeys(parsed), null)
          }
        }

        // Local .md unchanged byte-for-byte & uploaded .md matches local bytes 100%
        assert.deepEqual(readFileSync(mdPath), originalMdBytes)
        const lastDraft = mockServer.getStats().requests.filter(r => r.method === 'PUT' && r.pathname === '/v1/student/process-records/drafts').pop()
        const parsedForm = await new Response(lastDraft.rawBody, {
          headers: { 'content-type': lastDraft.headers['content-type'] },
        }).formData()
        const uploadedMdBytes = Buffer.from(await parsedForm.get('file').arrayBuffer())
        assert.deepEqual(uploadedMdBytes, originalMdBytes)
        assert.equal(uploadedMdBytes.toString('utf8').includes('xai-process-file://'), false)
      }
      finally {
        mockServer.stop()
      }
    })
  })

  test('Scenario 2: blocks course_report, parent targets, non-learning, closed, ambiguous, bad md, path conflict, submissionId', async () => {
    await withEnv(async (dir) => {
      const mockServer = createMockProcessRecordServer({ validToken: SECRET_TOKEN_1 })
      const cmsUrl = await mockServer.start()
      process.env.XAI_STUDENT_PROCESS_CMS_URL = cmsUrl

      await saveSession('xai-student-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      const workDir = join(dir, 's2')
      mkdirSync(workDir, { recursive: true })
      const validMd = join(workDir, 'valid.md')
      const emptyMd = join(workDir, 'empty.md')
      const badUtf8Md = join(workDir, 'bad-utf8.md')
      const notMd = join(workDir, 'notes.txt')
      const attA = join(workDir, 'att-a.txt')
      const attB = join(workDir, 'att-b.txt')
      writeFileSync(validMd, '# Valid\n', 'utf8')
      writeFileSync(emptyMd, '')
      writeFileSync(badUtf8Md, Buffer.from([0xFF, 0xFE, 0x80, 0x81]))
      writeFileSync(notMd, 'plain text', 'utf8')
      writeFileSync(attA, 'alpha', 'utf8')
      writeFileSync(attB, 'beta', 'utf8')

      try {
        // 1. --submission-id / submissionId forbidden
        assert.throws(() => parseArgs(['upload', '--submission-id', 'sub-1']), {
          code: 'PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN',
        })
        assert.throws(() => parseArgs(['upload', '--submissionId=sub-1']), {
          code: 'PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN',
        })
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--target',
            JSON.stringify({
              targetType: 'schedule_milestone',
              parentScheduleId: '01930000-0000-7000-8000-000000000101',
              scheduleSnapshotId: '01930000-0000-7000-8000-000000000102',
              milestoneId: '01930000-0000-7000-8000-000000000103',
              submissionId: 'sub-999',
            }),
            '--session-id',
            's-1',
            '--transcript',
            validMd,
          ])),
          { code: 'PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN' },
        )

        // 2. course_report / parent-only targets blocked
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--target-type',
            'course_report',
            '--milestone-id',
            '01930000-0000-7000-8000-000000000103',
            '--session-id',
            's-1',
            '--transcript',
            validMd,
          ])),
          { code: 'PROCESS_RECORD_TARGET_INVALID' },
        )
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--schedule-id',
            '01930000-0000-7000-8000-000000000101',
            '--session-id',
            's-1',
            '--transcript',
            validMd,
          ])),
          { code: 'PROCESS_RECORD_TARGET_INVALID' },
        )
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--practice-checklist-id',
            '01930000-0000-7000-8000-000000000201',
            '--session-id',
            's-1',
            '--transcript',
            validMd,
          ])),
          { code: 'PROCESS_RECORD_TARGET_INVALID' },
        )

        // 3. Multiple milestones without explicit unique target -> never picks first silently
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--session-id',
            's-1',
            '--transcript',
            validMd,
          ])),
          { code: 'PROCESS_RECORD_TARGET_INVALID' },
        )

        // 4. Non-learning schedule & closed milestone blocked locally before precheck/files/drafts/commits
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--milestone-id',
            '01930000-0000-7000-8000-000000000113',
            '--session-id',
            's-1',
            '--transcript',
            validMd,
          ])),
          { code: 'PROCESS_RECORD_TARGET_CLOSED' },
        )
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--milestone-id',
            '01930000-0000-7000-8000-000000000105',
            '--session-id',
            's-1',
            '--transcript',
            validMd,
          ])),
          { code: 'PROCESS_RECORD_TARGET_CLOSED' },
        )

        // 5. Empty .md, invalid UTF-8 .md, non-.md blocked
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--milestone-id',
            '01930000-0000-7000-8000-000000000103',
            '--session-id',
            's-1',
            '--transcript',
            emptyMd,
          ])),
          { code: 'invalid_input' },
        )
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--milestone-id',
            '01930000-0000-7000-8000-000000000103',
            '--session-id',
            's-1',
            '--transcript',
            badUtf8Md,
          ])),
          { code: 'PROCESS_RECORD_FILE_TYPE_FORBIDDEN' },
        )
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--milestone-id',
            '01930000-0000-7000-8000-000000000103',
            '--session-id',
            's-1',
            '--transcript',
            notMd,
          ])),
          { code: 'PROCESS_RECORD_FILE_TYPE_FORBIDDEN' },
        )

        // 6. Conflicting normalizedPath with different SHA-256 content blocked locally
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--milestone-id',
            '01930000-0000-7000-8000-000000000103',
            '--session-id',
            's-1',
            '--transcript',
            validMd,
            '--resource',
            JSON.stringify({ localPath: attA, sourcePath: './docs/note.txt' }),
            '--resource',
            JSON.stringify({ localPath: attB, sourcePath: 'docs/sub/../note.txt' }),
          ])),
          { code: 'PROCESS_RECORD_CONFLICTING_PATH_IN_REQUEST' },
        )

        // 7. Oversized > 10 MiB .md blocked locally
        const oversizedMd = join(workDir, 'oversized.md')
        writeFileSync(oversizedMd, Buffer.alloc(10 * 1024 * 1024 + 1, 0x61))
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--milestone-id',
            '01930000-0000-7000-8000-000000000103',
            '--session-id',
            's-1',
            '--transcript',
            oversizedMd,
          ])),
          { code: 'PROCESS_RECORD_FILE_TOO_LARGE' },
        )

        // Verify none of the blocked calls touched /precheck, /files, /drafts, or /commits
        const stats = mockServer.getStats()
        assert.equal(stats.fileUploadCount, 0)
        assert.equal(stats.draftUpsertCount, 0)
        assert.equal(stats.commitCallCount, 0)
      }
      finally {
        mockServer.stop()
      }

      // 7. Ambiguous milestoneId across two schedules/tasks -> PROCESS_RECORD_TARGET_AMBIGUOUS
      const dupMilestoneId = '01930000-0000-7000-8000-000000000888'
      const dupServer = createMockProcessRecordServer({
        validToken: SECRET_TOKEN_1,
        catalog: {
          schemaVersion: 1,
          role: 'student',
          courseSchedules: [
            {
              scheduleId: '01930000-0000-7000-8000-000000000701',
              snapshotId: '01930000-0000-7000-8000-000000000702',
              scheduleName: '课程 A',
              derivedStatus: 'learning',
              startsAt: '2026-09-01T00:00:00.000Z',
              endsAt: null,
              milestones: [
                {
                  target: {
                    targetType: 'schedule_milestone',
                    parentScheduleId: '01930000-0000-7000-8000-000000000701',
                    scheduleSnapshotId: '01930000-0000-7000-8000-000000000702',
                    milestoneId: dupMilestoneId,
                  },
                  milestoneId: dupMilestoneId,
                  milestoneName: '同名里程碑 A',
                  milestonePosition: 1,
                  chapterId: null,
                  chapterName: null,
                  chapterPosition: null,
                  chapterOpen: true,
                  milestoneOpen: true,
                  isOpen: true,
                  allowedActions: ['write', 'read'],
                },
              ],
            },
            {
              scheduleId: '01930000-0000-7000-8000-000000000703',
              snapshotId: '01930000-0000-7000-8000-000000000704',
              scheduleName: '课程 B',
              derivedStatus: 'learning',
              startsAt: '2026-09-01T00:00:00.000Z',
              endsAt: null,
              milestones: [
                {
                  target: {
                    targetType: 'schedule_milestone',
                    parentScheduleId: '01930000-0000-7000-8000-000000000703',
                    scheduleSnapshotId: '01930000-0000-7000-8000-000000000704',
                    milestoneId: dupMilestoneId,
                  },
                  milestoneId: dupMilestoneId,
                  milestoneName: '同名里程碑 B',
                  milestonePosition: 1,
                  chapterId: null,
                  chapterName: null,
                  chapterPosition: null,
                  chapterOpen: true,
                  milestoneOpen: true,
                  isOpen: true,
                  allowedActions: ['write', 'read'],
                },
              ],
            },
          ],
          practiceChecklists: [],
        },
      })
      const dupCmsUrl = await dupServer.start()
      process.env.XAI_STUDENT_PROCESS_CMS_URL = dupCmsUrl
      try {
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--milestone-id',
            dupMilestoneId,
            '--session-id',
            's-1',
            '--transcript',
            validMd,
          ])),
          { code: 'PROCESS_RECORD_TARGET_AMBIGUOUS' },
        )
      }
      finally {
        dupServer.stop()
      }
    })
  })

  test('Scenario 3a: commit timeout preserves files, never claims success, prints Idempotency-Key, and retries idempotently', async () => {
    await withEnv(async (dir) => {
      const mockServer = createMockProcessRecordServer({
        validToken: SECRET_TOKEN_1,
        delayFirstCommitMs: 500,
      })
      const cmsUrl = await mockServer.start()
      process.env.XAI_STUDENT_PROCESS_CMS_URL = cmsUrl

      await saveSession('xai-student-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      const workDir = join(dir, 's3')
      mkdirSync(workDir, { recursive: true })
      const mdPath = join(workDir, 'transcript.md')
      const attPath = join(workDir, 'diagram.png')
      const mdBytes = Buffer.from('# Timeout Retry Test\n\nContent stays untouched.\n', 'utf8')
      const pngBytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xAA, 0xBB])
      writeFileSync(mdPath, mdBytes)
      writeFileSync(attPath, pngBytes)

      const recordScript = join(dirname(dirname(fileURLToPath(import.meta.url))), 'scripts', 'record.mjs')
      const milestoneId = '01930000-0000-7000-8000-000000000103'

      try {
        // Attempt 1: hits timeout while POST /commits is delayed (mock server finishes first commit in background)
        let firstFailedPayload = null
        try {
          await execFileAsync(
            process.execPath,
            [
              recordScript,
              'upload',
              '--target-type',
              'schedule_milestone',
              '--milestone-id',
              milestoneId,
              '--session-id',
              'agent/2026:timeout-case',
              '--transcript',
              mdPath,
              '--attachment',
              attPath,
              '--timeout-ms',
              '120',
              '--yes',
              '--json',
            ],
            { env: process.env },
          )
          assert.fail('Expected first commit attempt to fail on timeout')
        }
        catch (err) {
          assert.equal(err.code, 1)
          firstFailedPayload = JSON.parse(err.stdout)
        }

        assert.equal(firstFailedPayload.ok, false)
        assert.equal(firstFailedPayload.code, 'timeout')
        assert.equal(firstFailedPayload.committed, false)
        assert.ok(firstFailedPayload.idempotencyKey)
        assert.match(firstFailedPayload.retryHint, new RegExp(firstFailedPayload.idempotencyKey))

        // Local files remain completely intact
        assert.deepEqual(readFileSync(mdPath), mdBytes)
        assert.deepEqual(readFileSync(attPath), pngBytes)

        // Wait for mock server background first commit handler to finish writing its idempotency record
        await new Promise(resolveWait => setTimeout(resolveWait, 450))
        assert.equal(mockServer.getDraftsMap().size, 0)

        // Attempt 2: retry with --idempotency-key <key>, sends identical Idempotency-Key & exact commit body
        const { stdout: retryStdout } = await execFileAsync(
          process.execPath,
          [
            recordScript,
            'upload',
            '--target-type',
            'schedule_milestone',
            '--milestone-id',
            milestoneId,
            '--session-id',
            'agent/2026:timeout-case',
            '--transcript',
            mdPath,
            '--attachment',
            attPath,
            '--idempotency-key',
            firstFailedPayload.idempotencyKey,
            '--yes',
            '--json',
          ],
          { encoding: 'utf8', env: process.env },
        )
        const retryResult = JSON.parse(retryStdout)
        assert.equal(retryResult.ok, true)
        assert.equal(retryResult.committed, true)
        assert.equal(retryResult.idempotencyKey, firstFailedPayload.idempotencyKey)
        assert.equal(retryResult.latestTranscriptVersionNo, 1)
        assert.equal(retryResult.commitRevision, 1)

        // Assert server did NOT run a second PUT /drafts, and received identical Idempotency-Key & JSON body
        const stats = mockServer.getStats()
        assert.equal(stats.draftUpsertCount, 1)
        assert.equal(stats.commitRequests.length, 2)
        assert.equal(stats.commitRequests[0].headers['idempotency-key'], stats.commitRequests[1].headers['idempotency-key'])
        assert.deepEqual(
          JSON.parse(stats.commitRequests[0].rawBody.toString('utf8')),
          JSON.parse(stats.commitRequests[1].rawBody.toString('utf8')),
        )

        // Human-readable non-JSON targets list output
        const { stdout: textTargetsOut } = await execFileAsync(
          process.execPath,
          [recordScript, 'targets', 'list', '--target-type', 'schedule_milestone'],
          { encoding: 'utf8', env: process.env },
        )
        assert.match(textTargetsOut, /课程日程/)
        assert.match(textTargetsOut, /target=/)
      }
      finally {
        mockServer.stop()
      }
    })
  })

  test('Scenario 3b: path-normalizer.mjs 100% parity with xai cross-platform rules & local deduplication', () => {
    // 1. Trim & NFC normalization
    assert.equal(normalizeProcessRecordPath('  cafe\u0301/note.md  '), 'caf\u00e9/note.md')

    // 2. Backslashes & Windows drive letter lowercasing ONLY (non-drive segment case preserved!)
    assert.equal(normalizeProcessRecordPath('C:\\Users\\Alice\\Docs\\README.md'), 'c:/Users/Alice/Docs/README.md')
    assert.equal(normalizeProcessRecordPath('D:/Projects/App/readme.md'), 'd:/Projects/App/readme.md')
    assert.notEqual(
      normalizeProcessRecordPath('docs/README.md'),
      normalizeProcessRecordPath('docs/readme.md'),
    )

    // 3. Slash collapsing & relative/POSIX segments
    assert.equal(normalizeProcessRecordPath('./a/./b/../c//d.txt'), 'a/c/d.txt')
    assert.equal(normalizeProcessRecordPath('../shared//sub/./img.png'), '../shared/sub/img.png')
    assert.equal(normalizeProcessRecordPath('/var//log/../tmp/out.log'), '/var/tmp/out.log')
    assert.equal(normalizeProcessRecordPath('/../../etc/hosts'), '/etc/hosts')

    // 4. UNC paths
    assert.equal(normalizeProcessRecordPath('\\\\Files\\Share\\\\sub\\..\\a.png'), '//Files/Share/a.png')
    assert.throws(() => normalizeProcessRecordPath('//Files/Share'), { code: 'invalid_input' })
    assert.throws(() => normalizeProcessRecordPath('//Files/Share/../secret.txt'), { code: 'invalid_input' })

    // 5. Reject control chars, empty, > 2048, filename > 512, bare drive, pure directory paths
    assert.throws(() => normalizeProcessRecordPath(''), { code: 'invalid_input' })
    assert.throws(() => normalizeProcessRecordPath('   '), { code: 'invalid_input' })
    assert.throws(() => normalizeProcessRecordPath('a\x00b.txt'), { code: 'invalid_input' })
    assert.throws(() => normalizeProcessRecordPath('a\nb.txt'), { code: 'invalid_input' })
    assert.throws(() => normalizeProcessRecordPath('a\x7fb.txt'), { code: 'invalid_input' })
    assert.throws(() => normalizeProcessRecordPath('C:'), { code: 'invalid_input' })
    assert.throws(() => normalizeProcessRecordPath('/'), { code: 'invalid_input' })
    assert.throws(() => normalizeProcessRecordPath('docs/'), { code: 'invalid_input' })
    assert.throws(() => normalizeProcessRecordPath('docs/.'), { code: 'invalid_input' })
    assert.throws(() => normalizeProcessRecordPath('docs/..'), { code: 'invalid_input' })
    assert.throws(() => normalizeProcessRecordPath('..'), { code: 'invalid_input' })
    assert.throws(() => normalizeProcessRecordPath(`a/${'x'.repeat(2050)}.txt`), { code: 'invalid_input' })
    assert.throws(() => normalizeProcessRecordPath(`a/${'x'.repeat(513)}`), { code: 'invalid_input' })

    // 6. extractProcessRecordFileName
    assert.equal(extractProcessRecordFileName('c:/Users/Alice/README.md'), 'README.md')
    assert.equal(extractProcessRecordFileName('note.md'), 'note.md')
    assert.throws(() => extractProcessRecordFileName('docs/'), { code: 'invalid_input' })

    // 7. deduplicateProcessRecordAttachments
    const shaA = 'a'.repeat(64)
    const shaB = 'b'.repeat(64)

    // Same normalizedPath + same SHA-256 -> deduplicated to 1
    const sameRes = deduplicateProcessRecordAttachments([
      { sourcePath: './docs/a.png', contentSha256: shaA },
      { sourcePath: 'docs\\sub\\..\\a.png', contentSha256: shaA },
    ])
    assert.equal(sameRes.entries.length, 1)
    assert.equal(sameRes.uniqueFiles.length, 1)

    // Same normalizedPath + different SHA-256 -> PROCESS_RECORD_CONFLICTING_PATH_IN_REQUEST
    assert.throws(
      () => deduplicateProcessRecordAttachments([
        { sourcePath: './docs/a.png', contentSha256: shaA },
        { sourcePath: 'docs/sub/../a.png', contentSha256: shaB },
      ]),
      { code: 'PROCESS_RECORD_CONFLICTING_PATH_IN_REQUEST' },
    )

    // Different normalizedPath + same SHA-256 -> 2 entries, 1 unique physical upload
    const sharedRes = deduplicateProcessRecordAttachments([
      { sourcePath: 'docs/README.md', contentSha256: shaA },
      { sourcePath: 'docs/readme.md', contentSha256: shaA },
      { sourcePath: 'docs/other.txt', contentSha256: shaB },
    ])
    assert.equal(sharedRes.entries.length, 3)
    assert.equal(sharedRes.uniqueFiles.length, 2)
    assert.deepEqual(sharedRes.uniqueSha256s, [shaA, shaB])
  })

  test('Scenario 4: 401 re-login on FormData upload/commit, --timeout-ms isolated from login timeout, and sourcePath MIME inference', async () => {
    await withEnv(async (dir) => {
      const mockServer = createMockProcessRecordServer({ validToken: SECRET_TOKEN_2 })
      const cmsUrl = await mockServer.start()
      process.env.XAI_STUDENT_PROCESS_CMS_URL = cmsUrl

      // Expired-on-server token 1 triggers 401 on first request (or during upload)
      await saveSession('xai-student-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      const workDir = join(dir, 's4')
      mkdirSync(workDir, { recursive: true })
      const mdPath = join(workDir, 'relogin.md')
      const binLocalPath = join(workDir, 'raw-data.bin')
      writeFileSync(mdPath, '# 401 Retry\n', 'utf8')
      writeFileSync(binLocalPath, 'plain text content', 'utf8')

      let loginSawSlowCallback = false
      const net = installFetch(async (url, init) => {
        if (url === 'http://127.0.0.1:8000/api/login/oauth/access_token') {
          return jsonResponse({ access_token: SECRET_TOKEN_2, expires_in: 3600 })
        }
        return net.original(url, init)
      })

      try {
        // requestTimeoutMs is short (150ms), while login callback takes 220ms (> 150ms) -> must NOT time out login!
        const result = await dispatch({
          ...parseArgs([
            'upload',
            '--milestone-id',
            '01930000-0000-7000-8000-000000000103',
            '--session-id',
            'agent/2026:relogin',
            '--transcript',
            mdPath,
            '--resource',
            JSON.stringify({ localPath: binLocalPath, sourcePath: 'logs/output.txt' }),
            '--timeout-ms',
            '150',
            '--yes',
          ]),
          openBrowserFn: async (authorizeUrl) => {
            await new Promise(resolveWait => setTimeout(resolveWait, 220))
            loginSawSlowCallback = true
            const parsed = new URL(authorizeUrl)
            const cb = new URL(parsed.searchParams.get('redirect_uri'))
            cb.searchParams.set('code', 'relogin_code')
            cb.searchParams.set('state', parsed.searchParams.get('state'))
            await net.original(cb.toString())
          },
          onPromptUrl: () => {},
        })

        assert.equal(loginSawSlowCallback, true)
        assert.equal(result.committed, true)
        assert.equal(result.resources.length, 1)
        // MIME inferred from sourcePath (.txt -> text/plain), NOT localPath (.bin)
        assert.equal(result.resources[0].mimeType, 'text/plain')
        assert.equal(result.resources[0].normalizedPath, 'logs/output.txt')
      }
      finally {
        net.restore()
        mockServer.stop()
      }
    })
  })

  test('Scenario 5: target validation edge cases (--target missing targetType, mixed flags, practice taskOpen/status/write)', async () => {
    await withEnv(async (dir) => {
      const workDir = join(dir, 's5')
      mkdirSync(workDir, { recursive: true })
      const mdPath = join(workDir, 'test.md')
      writeFileSync(mdPath, '# Target Edge Cases\n', 'utf8')

      // 1. --target missing targetType & mixing --target with decomposed flags
      await assert.rejects(
        () => dispatch(parseArgs([
          'upload',
          '--target',
          JSON.stringify({ milestoneId: '01930000-0000-7000-8000-000000000103' }),
          '--session-id',
          's-1',
          '--transcript',
          mdPath,
        ])),
        { code: 'PROCESS_RECORD_TARGET_INVALID' },
      )
      await assert.rejects(
        () => dispatch(parseArgs([
          'upload',
          '--target',
          JSON.stringify({
            targetType: 'schedule_milestone',
            parentScheduleId: '01930000-0000-7000-8000-000000000101',
            scheduleSnapshotId: '01930000-0000-7000-8000-000000000102',
            milestoneId: '01930000-0000-7000-8000-000000000103',
          }),
          '--milestone-id',
          '01930000-0000-7000-8000-000000000103',
          '--session-id',
          's-1',
          '--transcript',
          mdPath,
        ])),
        { code: 'PROCESS_RECORD_TARGET_INVALID' },
      )

      const mockServer = createMockProcessRecordServer({
        validToken: SECRET_TOKEN_1,
        catalog: {
          schemaVersion: 1,
          role: 'student',
          courseSchedules: [],
          practiceChecklists: [
            {
              practiceChecklistId: '01930000-0000-7000-8000-000000000301',
              title: '实践清单',
              derivedStatus: 'learning',
              startsAt: '2026-09-01T00:00:00.000Z',
              endsAt: null,
              tasks: [
                {
                  practiceTaskId: '01930000-0000-7000-8000-000000000302',
                  subScheduleId: '01930000-0000-7000-8000-000000000303',
                  snapshotId: '01930000-0000-7000-8000-000000000304',
                  taskTitle: '关闭的任务',
                  position: 1,
                  taskOpen: false,
                  subScheduleDerivedStatus: 'learning',
                  milestones: [
                    {
                      target: {
                        targetType: 'practice_milestone',
                        parentPracticeChecklistId: '01930000-0000-7000-8000-000000000301',
                        practiceTaskId: '01930000-0000-7000-8000-000000000302',
                        scheduleSnapshotId: '01930000-0000-7000-8000-000000000304',
                        milestoneId: '01930000-0000-7000-8000-000000000305',
                      },
                      milestoneId: '01930000-0000-7000-8000-000000000305',
                      milestoneName: 'taskOpen=false 里程碑',
                      milestonePosition: 1,
                      chapterId: null,
                      chapterName: null,
                      chapterPosition: null,
                      chapterOpen: true,
                      milestoneOpen: true,
                      isOpen: true,
                      allowedActions: ['write', 'read'],
                    },
                  ],
                },
                {
                  practiceTaskId: '01930000-0000-7000-8000-000000000312',
                  subScheduleId: '01930000-0000-7000-8000-000000000313',
                  snapshotId: '01930000-0000-7000-8000-000000000314',
                  taskTitle: '待开课子日程任务',
                  position: 2,
                  taskOpen: true,
                  subScheduleDerivedStatus: 'pending',
                  milestones: [
                    {
                      target: {
                        targetType: 'practice_milestone',
                        parentPracticeChecklistId: '01930000-0000-7000-8000-000000000301',
                        practiceTaskId: '01930000-0000-7000-8000-000000000312',
                        scheduleSnapshotId: '01930000-0000-7000-8000-000000000314',
                        milestoneId: '01930000-0000-7000-8000-000000000315',
                      },
                      milestoneId: '01930000-0000-7000-8000-000000000315',
                      milestoneName: 'subSchedule=pending 里程碑',
                      milestonePosition: 1,
                      chapterId: null,
                      chapterName: null,
                      chapterPosition: null,
                      chapterOpen: true,
                      milestoneOpen: true,
                      isOpen: true,
                      allowedActions: ['write', 'read'],
                    },
                  ],
                },
                {
                  practiceTaskId: '01930000-0000-7000-8000-000000000322',
                  subScheduleId: '01930000-0000-7000-8000-000000000323',
                  snapshotId: '01930000-0000-7000-8000-000000000324',
                  taskTitle: '只读任务',
                  position: 3,
                  taskOpen: true,
                  subScheduleDerivedStatus: 'learning',
                  milestones: [
                    {
                      target: {
                        targetType: 'practice_milestone',
                        parentPracticeChecklistId: '01930000-0000-7000-8000-000000000301',
                        practiceTaskId: '01930000-0000-7000-8000-000000000322',
                        scheduleSnapshotId: '01930000-0000-7000-8000-000000000324',
                        milestoneId: '01930000-0000-7000-8000-000000000325',
                      },
                      milestoneId: '01930000-0000-7000-8000-000000000325',
                      milestoneName: '无 write 权限里程碑',
                      milestonePosition: 1,
                      chapterId: null,
                      chapterName: null,
                      chapterPosition: null,
                      chapterOpen: true,
                      milestoneOpen: true,
                      isOpen: true,
                      allowedActions: ['read'],
                    },
                  ],
                },
              ],
            },
          ],
        },
      })
      const cmsUrl = await mockServer.start()
      process.env.XAI_STUDENT_PROCESS_CMS_URL = cmsUrl
      await saveSession('xai-student-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      try {
        for (const blockedMilestoneId of [
          '01930000-0000-7000-8000-000000000305',
          '01930000-0000-7000-8000-000000000315',
          '01930000-0000-7000-8000-000000000325',
        ]) {
          await assert.rejects(
            () => dispatch(parseArgs([
              'upload',
              '--milestone-id',
              blockedMilestoneId,
              '--session-id',
              's-1',
              '--transcript',
              mdPath,
            ])),
            { code: 'PROCESS_RECORD_TARGET_CLOSED' },
          )
        }
      }
      finally {
        mockServer.stop()
      }
    })
  })

  test('Scenario 6: idempotency retry conflict, closed-after-timeout replay, 409/412 server status differentiation', async () => {
    await withEnv(async (dir) => {
      const workDir = join(dir, 's6')
      mkdirSync(workDir, { recursive: true })
      const mdPath = join(workDir, 'doc.md')
      const att1 = join(workDir, 'a.txt')
      const att2 = join(workDir, 'b.txt')
      writeFileSync(mdPath, '# Initial Content\n', 'utf8')
      writeFileSync(att1, 'file-1', 'utf8')
      writeFileSync(att2, 'file-2', 'utf8')

      let closeMilestoneAfterFirstCommit = false
      let commitBehavior = 'timeout_once_then_replay'

      // Custom controlled server for 409/412 & close-after-commit tests
      let attemptCount = 0
      const savedCommits = new Map()
      const customServer = createServer(async (req, res) => {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
        const rawBody = await readRawRequestBody(req)
        const send = (status, body) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(body))
        }
        if (req.method === 'GET' && reqUrl.pathname === '/v1/student/process-records/targets') {
          return send(200, {
            code: 'OK',
            message: 'success',
            traceId: '01930000-0000-7000-8000-000000009999',
            data: {
              schemaVersion: 1,
              role: 'student',
              courseSchedules: [
                {
                  scheduleId: '01930000-0000-7000-8000-000000000101',
                  snapshotId: '01930000-0000-7000-8000-000000000102',
                  scheduleName: '课程',
                  derivedStatus: 'learning',
                  startsAt: '2026-09-01T00:00:00.000Z',
                  endsAt: null,
                  milestones: [
                    {
                      target: {
                        targetType: 'schedule_milestone',
                        parentScheduleId: '01930000-0000-7000-8000-000000000101',
                        scheduleSnapshotId: '01930000-0000-7000-8000-000000000102',
                        milestoneId: '01930000-0000-7000-8000-000000000103',
                      },
                      milestoneId: '01930000-0000-7000-8000-000000000103',
                      milestoneName: 'M1',
                      milestonePosition: 1,
                      chapterId: null,
                      chapterName: null,
                      chapterPosition: null,
                      chapterOpen: true,
                      milestoneOpen: !closeMilestoneAfterFirstCommit,
                      isOpen: !closeMilestoneAfterFirstCommit,
                      allowedActions: closeMilestoneAfterFirstCommit ? ['read'] : ['write', 'read'],
                    },
                  ],
                },
              ],
              practiceChecklists: [],
            },
          })
        }
        if (req.method === 'POST' && reqUrl.pathname === '/v1/student/process-records/precheck') {
          const json = JSON.parse(rawBody.toString('utf8'))
          return send(200, {
            code: 'OK',
            message: 'success',
            traceId: '01930000-0000-7000-8000-000000009999',
            data: {
              schemaVersion: 1,
              sessionExists: false,
              transcriptMatched: false,
              matchedFiles: [],
              missingSha256s: json.attachmentSha256s || [],
            },
          })
        }
        if (req.method === 'POST' && reqUrl.pathname === '/v1/student/process-records/files') {
          const form = await new Response(rawBody, {
            headers: { 'content-type': req.headers['content-type'] || '' },
          }).formData()
          const bytes = Buffer.from(await form.get('file').arrayBuffer())
          const sha = sha256Hex(bytes)
          return send(201, {
            code: 'OK',
            message: 'success',
            traceId: '01930000-0000-7000-8000-000000009999',
            data: {
              schemaVersion: 1,
              fileObjectId: `01930000-9999-7000-8000-${sha.slice(0, 12)}`,
              contentSha256: sha,
              byteLength: bytes.byteLength,
              mimeType: 'text/plain',
              deduplicated: false,
            },
          })
        }
        if (req.method === 'PUT' && reqUrl.pathname === '/v1/student/process-records/drafts') {
          const form = await new Response(rawBody, {
            headers: { 'content-type': req.headers['content-type'] || '' },
          }).formData()
          const bytes = Buffer.from(await form.get('file').arrayBuffer())
          const sha = sha256Hex(bytes)
          return send(200, {
            code: 'OK',
            message: 'success',
            traceId: '01930000-0000-7000-8000-000000009999',
            data: {
              schemaVersion: 1,
              draftId: '01930000-aaaa-7000-8000-000000000001',
              sessionIdRef: '01930000-bbbb-7000-8000-000000000001',
              draftRevision: 1,
              draftTranscriptMode: 'uploaded',
              draftTranscriptSha256: sha,
              draftTranscriptByteLength: bytes.byteLength,
              expiresAt: '2027-01-01T00:00:00.000Z',
              preview: {
                transcriptByteLength: bytes.byteLength,
                transcriptSha256: sha,
                resourceCount: 0,
                totalResourceBytes: 0,
                resources: [],
              },
            },
          })
        }
        if (req.method === 'POST' && reqUrl.pathname === '/v1/student/process-records/commits') {
          attemptCount += 1
          const key = req.headers['idempotency-key']
          if (commitBehavior === '409_in_progress') {
            return send(409, {
              code: 'COMMON_IDEMPOTENCY_IN_PROGRESS',
              message: '相同提交请求正在处理中',
              traceId: '01930000-0000-7000-8000-000000009999',
            })
          }
          if (commitBehavior === '409_closed') {
            return send(409, {
              code: 'PROCESS_RECORD_TARGET_CLOSED',
              message: '里程碑已关闭',
              traceId: '01930000-0000-7000-8000-000000009999',
            })
          }
          if (commitBehavior === '412_mismatch') {
            return send(412, {
              code: 'COMMON_VERSION_MISMATCH',
              message: '草稿版本不匹配',
              traceId: '01930000-0000-7000-8000-000000009999',
            })
          }
          const body = JSON.parse(rawBody.toString('utf8'))
          const data = {
            schemaVersion: 1,
            sessionIdRef: '01930000-bbbb-7000-8000-000000000001',
            sessionId: body.sessionId,
            unchanged: false,
            commitRevision: 1,
            latestTranscriptVersionNo: 1,
            transcriptVersionId: '01930000-cccc-7000-8000-000000000001',
            transcriptFileObjectId: '01930000-dddd-7000-8000-000000000001',
            transcriptSha256: body.expectedTranscriptSha256,
            transcriptByteLength: 18,
            activeResourceCount: 2,
            activeResourceTotalBytes: 12,
            committedAt: '2026-12-04T10:00:00.000Z',
            resources: [],
          }
          if (attemptCount === 1) {
            savedCommits.set(key, data)
            closeMilestoneAfterFirstCommit = true
            await new Promise(resolveWait => setTimeout(resolveWait, 300))
            if (!res.writableEnded && !res.destroyed) {
              return send(201, {
                code: 'OK',
                message: 'success',
                traceId: '01930000-0000-7000-8000-000000009999',
                data,
              })
            }
            return
          }
          return send(201, {
            code: 'OK',
            message: 'success',
            traceId: '01930000-0000-7000-8000-000000009999',
            data: savedCommits.get(key) || data,
          })
        }
        return send(404, { code: 'NOT_FOUND', message: 'not found' })
      })

      await new Promise(resolveListen => customServer.listen(0, '127.0.0.1', resolveListen))
      const customUrl = `http://127.0.0.1:${customServer.address().port}`
      process.env.XAI_STUDENT_PROCESS_CMS_URL = customUrl
      await saveSession('xai-student-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      const recordScript = join(dirname(dirname(fileURLToPath(import.meta.url))), 'scripts', 'record.mjs')

      try {
        // 1. First --yes times out after server received commit & closed milestone
        let timedOutErr
        try {
          await execFileAsync(
            process.execPath,
            [
              recordScript,
              'upload',
              '--milestone-id',
              '01930000-0000-7000-8000-000000000103',
              '--session-id',
              's-close-replay',
              '--transcript',
              mdPath,
              '--attachment',
              att1,
              '--attachment',
              att2,
              '--timeout-ms',
              '100',
              '--yes',
              '--json',
            ],
            { env: process.env },
          )
          assert.fail('Expected timeout')
        }
        catch (err) {
          timedOutErr = JSON.parse(err.stdout)
        }
        const savedKey = timedOutErr.idempotencyKey
        assert.ok(savedKey)

        // Wait for server background commit to complete & close milestone
        await new Promise(resolveWait => setTimeout(resolveWait, 260))
        assert.equal(closeMilestoneAfterFirstCommit, true)

        // 2. Modifying .md while reusing savedKey MUST fail with COMMON_IDEMPOTENCY_CONFLICT
        const modifiedMd = join(workDir, 'changed.md')
        writeFileSync(modifiedMd, '# Different Content\n', 'utf8')
        await assert.rejects(
          () => dispatch(parseArgs([
            'upload',
            '--milestone-id',
            '01930000-0000-7000-8000-000000000103',
            '--session-id',
            's-close-replay',
            '--transcript',
            modifiedMd,
            '--attachment',
            att1,
            '--attachment',
            att2,
            '--idempotency-key',
            savedKey,
            '--yes',
          ])),
          { code: 'COMMON_IDEMPOTENCY_CONFLICT' },
        )

        // 3. Replaying with original .md & swapped attachment order STILL succeeds even after milestone closed!
        const replayRes = await dispatch(parseArgs([
          'upload',
          '--milestone-id',
          '01930000-0000-7000-8000-000000000103',
          '--session-id',
          's-close-replay',
          '--transcript',
          mdPath,
          '--attachment',
          att2,
          '--attachment',
          att1,
          '--idempotency-key',
          savedKey,
          '--yes',
        ]))
        assert.equal(replayRes.committed, true)
        assert.equal(replayRes.idempotencyKey, savedKey)

        // 4. 409 COMMON_IDEMPOTENCY_IN_PROGRESS keeps pending commit & prints Idempotency-Key
        closeMilestoneAfterFirstCommit = false
        commitBehavior = '409_in_progress'
        let inProgressPayload
        try {
          await execFileAsync(
            process.execPath,
            [
              recordScript,
              'upload',
              '--milestone-id',
              '01930000-0000-7000-8000-000000000103',
              '--session-id',
              's-in-progress',
              '--transcript',
              mdPath,
              '--yes',
              '--json',
            ],
            { env: process.env },
          )
          assert.fail('Expected 409 in-progress failure')
        }
        catch (err) {
          inProgressPayload = JSON.parse(err.stdout)
        }
        assert.equal(inProgressPayload.code, 'idempotency_in_progress')
        assert.equal(inProgressPayload.committed, false)
        assert.ok(inProgressPayload.idempotencyKey)

        // 5. 409 PROCESS_RECORD_TARGET_CLOSED is NOT misclassified as idempotency_conflict, and terminal 4xx cleans pending commit
        commitBehavior = '409_closed'
        let closedPayload
        try {
          await execFileAsync(
            process.execPath,
            [
              recordScript,
              'upload',
              '--milestone-id',
              '01930000-0000-7000-8000-000000000103',
              '--session-id',
              's-closed-409',
              '--transcript',
              mdPath,
              '--yes',
              '--json',
            ],
            { env: process.env },
          )
          assert.fail('Expected 409 target closed failure')
        }
        catch (err) {
          closedPayload = JSON.parse(err.stdout)
        }
        assert.equal(closedPayload.code, 'PROCESS_RECORD_TARGET_CLOSED')
        assert.equal(closedPayload.idempotencyKey, undefined)

        // 6. 412 COMMON_VERSION_MISMATCH maps to version_mismatch and does NOT emit retryHint
        commitBehavior = '412_mismatch'
        let mismatchPayload
        try {
          await execFileAsync(
            process.execPath,
            [
              recordScript,
              'upload',
              '--milestone-id',
              '01930000-0000-7000-8000-000000000103',
              '--session-id',
              's-412',
              '--transcript',
              mdPath,
              '--yes',
              '--json',
            ],
            { env: process.env },
          )
          assert.fail('Expected 412 version mismatch failure')
        }
        catch (err) {
          mismatchPayload = JSON.parse(err.stdout)
        }
        assert.equal(mismatchPayload.code, 'version_mismatch')
        assert.equal(mismatchPayload.idempotencyKey, undefined)
      }
      finally {
        customServer.closeAllConnections?.()
        customServer.close()
      }
    })
  })
})

describe('if-student-process-recorder JSO-408 V5 resume, dual-dim dedup & draft lifecycle', { concurrency: false }, () => {
  test('Scenario 1: resume with .md + img modified, metrics.csv unchanged, old.txt removed -> .md v2 & resource v2/v1/deactivated', async () => {
    await withEnv(async (dir) => {
      const mockServer = createMockProcessRecordServer({ validToken: SECRET_TOKEN_1 })
      const cmsUrl = await mockServer.start()
      process.env.XAI_STUDENT_PROCESS_CMS_URL = cmsUrl

      await saveSession('xai-student-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      const workDir = join(dir, 'jso408-s1')
      mkdirSync(join(workDir, 'data'), { recursive: true })
      mkdirSync(join(workDir, 'assets'), { recursive: true })
      mkdirSync(join(workDir, 'tmp'), { recursive: true })

      const mdPath = join(workDir, 'session.md')
      const metricsPath = join(workDir, 'data', 'metrics.csv')
      const imgPath = join(workDir, 'assets', 'diagram.png')
      const oldPath = join(workDir, 'tmp', 'old.txt')

      writeFileSync(mdPath, '# 阶段一记录\n\n首次提交正文。\n', 'utf8')
      writeFileSync(metricsPath, 'epoch,loss\n1,0.42\n', 'utf8')
      writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x10]))
      writeFileSync(oldPath, 'temporary notes v1\n', 'utf8')

      const milestoneId = '01930000-0000-7000-8000-000000000103'
      const sessionId = 'agent/2026:local-001'
      const recordScript = join(dirname(dirname(fileURLToPath(import.meta.url))), 'scripts', 'record.mjs')

      try {
        // 1. Initial formal commit (.md v1, metrics.csv v1, diagram.png v1, old.txt v1)
        const v1Commit = await dispatch(parseArgs([
          'upload',
          '--milestone-id',
          milestoneId,
          '--session-id',
          sessionId,
          '--transcript',
          mdPath,
          '--attachment',
          metricsPath,
          '--attachment',
          imgPath,
          '--attachment',
          oldPath,
          '--yes',
        ]))
        assert.equal(v1Commit.committed, true)
        assert.equal(v1Commit.unchanged, false)
        assert.equal(v1Commit.latestTranscriptVersionNo, 1)
        assert.equal(v1Commit.commitRevision, 1)
        assert.equal(v1Commit.activeResourceCount, 3)
        assert.equal(mockServer.getStats().fileUploadCount, 3)

        // 2. Resume edits: update .md + diagram.png, keep metrics.csv unchanged, remove old.txt
        const updatedMdBytes = Buffer.from('# 阶段二续传记录\n\n更新了实验分析与图片。\n', 'utf8')
        writeFileSync(mdPath, updatedMdBytes)
        writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x20, 0x30]))

        // 3. Preview without --yes shows .md v1 -> v2 and resource Diff (added/updated/unchanged/removed)
        const { stdout: previewTextOut } = await execFileAsync(
          process.execPath,
          [
            recordScript,
            'upload',
            '--milestone-id',
            milestoneId,
            '--session-id',
            sessionId,
            '--transcript',
            mdPath,
            '--attachment',
            metricsPath,
            '--attachment',
            imgPath,
          ],
          { encoding: 'utf8', env: process.env },
        )
        assert.match(previewTextOut, /v1 -> v2/)
        assert.match(previewTextOut, /diagram\.png \(v1 -> v2\)/)
        assert.match(previewTextOut, /复用不变: 1 项/)
        assert.match(previewTextOut, /old\.txt \(原 v1 -> 标 isActive=false/)
        assert.match(previewTextOut, /\(userId, milestoneId, sessionId\)/)

        // Precheck skipped metrics.csv and uploaded ONLY the new diagram.png (3 + 1 = 4)
        assert.equal(mockServer.getStats().fileUploadCount, 4)

        // 4. Commit with --yes -> .md v2, diagram.png v2, metrics.csv v1, old.txt deactivated
        const { stdout: commitTextOut } = await execFileAsync(
          process.execPath,
          [
            recordScript,
            'upload',
            '--milestone-id',
            milestoneId,
            '--session-id',
            sessionId,
            '--transcript',
            mdPath,
            '--attachment',
            metricsPath,
            '--attachment',
            imgPath,
            '--yes',
          ],
          { encoding: 'utf8', env: process.env },
        )
        assert.match(commitTextOut, /commitRevision=2, latestTranscriptVersionNo=2/)
        assert.match(commitTextOut, /不可变 \.md 升版 v1 -> v2/)
        assert.match(commitTextOut, /unchanged=1, deactivated=1/)
        assert.match(commitTextOut, /diagram\.png \(v1 -> v2\)/)
        assert.match(commitTextOut, /deactivated:.*old\.txt \(原 v1 -> isActive=false\)/)

        // Still only 4 physical attachment uploads (metrics.csv skipped on both preview and commit; new img uploaded once)
        assert.equal(mockServer.getStats().fileUploadCount, 4)

        // Verify local .md untouched byte-for-byte & server preserved v1 + v2 transcripts & deactivated old.txt row
        assert.deepEqual(readFileSync(mdPath), updatedMdBytes)
        const sessionState = mockServer.getSessionsMap().get(`${milestoneId}:${sessionId}`)
        assert.equal(sessionState.transcriptVersions.length, 2)
        assert.equal(sessionState.latestTranscriptVersionNo, 2)
        const metricsRow = sessionState.activeByPath.get(normalizeProcessRecordPath(metricsPath))
        const imgRow = sessionState.activeByPath.get(normalizeProcessRecordPath(imgPath))
        const oldLatestRow = sessionState.latestByPath.get(normalizeProcessRecordPath(oldPath))
        assert.equal(metricsRow.versionNo, 1)
        assert.equal(imgRow.versionNo, 2)
        assert.equal(oldLatestRow.versionNo, 1)
        assert.equal(oldLatestRow.isActive, false)
        assert.equal(oldLatestRow.deactivatedInCommitRevision, 2)
      }
      finally {
        mockServer.stop()
      }
    })
  })

  test('Scenario 2: unchanged .md uses JSON reuseLatestTranscriptSha256 (0 multipart .md uploads) + 409 mismatch auto-fallback', async () => {
    await withEnv(async (dir) => {
      const mockServer = createMockProcessRecordServer({ validToken: SECRET_TOKEN_1 })
      const cmsUrl = await mockServer.start()
      process.env.XAI_STUDENT_PROCESS_CMS_URL = cmsUrl

      await saveSession('xai-student-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      const workDir = join(dir, 'jso408-s2')
      mkdirSync(join(workDir, 'extra'), { recursive: true })
      const mdPath = join(workDir, 'transcript.md')
      const extraPng = join(workDir, 'extra', 'chart.png')
      const mdBytes = Buffer.from('# 稳定版正文\n\n这段正文后续不再变动。\n', 'utf8')
      writeFileSync(mdPath, mdBytes)
      writeFileSync(extraPng, Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x77, 0x88]))

      const milestoneId = '01930000-0000-7000-8000-000000000103'
      const sessionId = 'agent/2026:reuse-001'

      try {
        // 1. Seed .md v1
        const initRes = await dispatch(parseArgs([
          'upload',
          '--milestone-id',
          milestoneId,
          '--session-id',
          sessionId,
          '--transcript',
          mdPath,
          '--yes',
        ]))
        assert.equal(initRes.latestTranscriptVersionNo, 1)
        assert.equal(mockServer.getStats().multipartDraftUploadCount, 1)
        assert.equal(mockServer.getStats().jsonReuseDraftCount, 0)

        // 2. Unchanged .md + new chart.png -> preview uses application/json reuseLatestTranscriptSha256 (0 new multipart!)
        const previewReuse = await dispatch(parseArgs([
          'upload',
          '--milestone-id',
          milestoneId,
          '--session-id',
          sessionId,
          '--transcript',
          mdPath,
          '--attachment',
          extraPng,
        ]))
        assert.equal(previewReuse.mode, 'preview')
        assert.equal(previewReuse.transcript.matchedLatestFormal, true)
        assert.equal(previewReuse.transcript.uploadSkipped, true)
        assert.equal(previewReuse.transcript.fallbackToMultipart, false)
        assert.equal(previewReuse.transcript.action, 'reuse_latest_formal')
        assert.equal(previewReuse.transcript.previousVersionNo, 1)
        assert.equal(previewReuse.transcript.nextVersionNo, 1)
        assert.equal(previewReuse.draftTranscriptMode, 'reuse_latest_formal')
        assert.equal(mockServer.getStats().multipartDraftUploadCount, 1)
        assert.equal(mockServer.getStats().jsonReuseDraftCount, 1)

        // Verify the PUT /drafts request actually sent application/json with reuseLatestTranscriptSha256
        const lastPut = mockServer.getStats().requests.filter(r => r.method === 'PUT' && r.pathname === '/v1/student/process-records/drafts').pop()
        assert.match(String(lastPut.headers['content-type']), /^application\/json/i)
        const lastPutJson = JSON.parse(lastPut.rawBody.toString('utf8'))
        assert.equal(lastPutJson.reuseLatestTranscriptSha256, sha256Hex(mdBytes))
        assert.equal(lastPutJson.resources.length, 1)

        // 3. Commit with --yes -> still 0 additional multipart .md uploads, .md stays v1, chart.png gets v1
        const commitReuse = await dispatch(parseArgs([
          'upload',
          '--milestone-id',
          milestoneId,
          '--session-id',
          sessionId,
          '--transcript',
          mdPath,
          '--attachment',
          extraPng,
          '--yes',
        ]))
        assert.equal(commitReuse.committed, true)
        assert.equal(commitReuse.unchanged, false)
        assert.equal(commitReuse.transcriptUploadSkipped, true)
        assert.equal(commitReuse.latestTranscriptVersionNo, 1)
        assert.equal(commitReuse.commitRevision, 2)
        assert.equal(commitReuse.resources.length, 1)
        assert.equal(commitReuse.resources[0].versionNo, 1)
        assert.equal(mockServer.getStats().multipartDraftUploadCount, 1)
        assert.equal(mockServer.getStats().jsonReuseDraftCount, 2)

        // 4. 409 PROCESS_RECORD_TRANSCRIPT_HASH_MISMATCH on JSON PUT /drafts -> auto-fallback once to multipart intact .md
        mockServer.triggerTranscriptHashMismatchOnce()
        const extra2 = join(workDir, 'extra', 'notes2.txt')
        writeFileSync(extra2, 'second attachment\n', 'utf8')

        const fallbackRes = await dispatch(parseArgs([
          'upload',
          '--milestone-id',
          milestoneId,
          '--session-id',
          sessionId,
          '--transcript',
          mdPath,
          '--attachment',
          extraPng,
          '--attachment',
          extra2,
        ]))
        assert.equal(fallbackRes.mode, 'preview')
        assert.equal(fallbackRes.transcript.matchedLatestFormal, false)
        assert.equal(fallbackRes.transcript.uploadSkipped, false)
        assert.equal(fallbackRes.transcript.fallbackToMultipart, true)
        assert.equal(fallbackRes.draftTranscriptMode, 'uploaded')
        assert.equal(mockServer.getStats().multipartDraftUploadCount, 2)
        assert.deepEqual(readFileSync(mdPath), mdBytes)
      }
      finally {
        mockServer.stop()
      }
    })
  })

  test('Scenario 3: draft overwrite, draft show/discard + 404, unchanged:true, target-closed failure, timeout retry, multi-milestone sessionId isolation', async () => {
    await withEnv(async (dir) => {
      const mockServer = createMockProcessRecordServer({ validToken: SECRET_TOKEN_1 })
      const cmsUrl = await mockServer.start()
      process.env.XAI_STUDENT_PROCESS_CMS_URL = cmsUrl

      await saveSession('xai-student-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      const workDir = join(dir, 'jso408-s3')
      mkdirSync(workDir, { recursive: true })
      const mdPath = join(workDir, 'flow.md')
      const attPath = join(workDir, 'run.log')
      const originalMd = Buffer.from('# Formal Baseline\n\nv1 body\n', 'utf8')
      writeFileSync(mdPath, originalMd)
      writeFileSync(attPath, 'log line 1\n', 'utf8')

      const milestone1 = '01930000-0000-7000-8000-000000000103'
      const milestonePractice = '01930000-0000-7000-8000-000000000205'
      const sharedSessionId = 'agent/2026:shared-session'
      const recordScript = join(dirname(dirname(fileURLToPath(import.meta.url))), 'scripts', 'record.mjs')

      try {
        // 0. draft show / discard reject forbidden --submission-id & upload-only flags, --timeout-ms rejects trailing chars, and return 404 when no draft exists
        assert.throws(() => parseArgs(['upload', '--timeout-ms', '100ms']), {
          code: 'invalid_input',
        })
        assert.throws(() => parseArgs(['draft', 'show', '--submission-id', 'sub-1']), {
          code: 'PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN',
        })
        await assert.rejects(
          () => dispatch(parseArgs([
            'draft',
            'show',
            '--milestone-id',
            milestone1,
            '--session-id',
            sharedSessionId,
            '--yes',
          ])),
          { code: 'invalid_input' },
        )
        await assert.rejects(
          () => dispatch(parseArgs([
            'draft',
            'show',
            '--milestone-id',
            milestone1,
            '--session-id',
            sharedSessionId,
          ])),
          { code: 'PROCESS_RECORD_DRAFT_NOT_FOUND' },
        )
        await assert.rejects(
          () => dispatch(parseArgs([
            'draft',
            'discard',
            '--milestone-id',
            milestone1,
            '--session-id',
            sharedSessionId,
          ])),
          { code: 'PROCESS_RECORD_DRAFT_NOT_FOUND' },
        )

        // 1. Publish formal baseline v1 on milestone1
        const formalV1 = await dispatch(parseArgs([
          'upload',
          '--milestone-id',
          milestone1,
          '--session-id',
          sharedSessionId,
          '--transcript',
          mdPath,
          '--attachment',
          attPath,
          '--yes',
        ]))
        assert.equal(formalV1.latestTranscriptVersionNo, 1)
        assert.equal(formalV1.commitRevision, 1)

        // 2. Create draft rev 2 then directly overwrite with draft rev 3 (no DRAFT_ALREADY_EXISTS block!)
        const draftMdV1 = Buffer.from('# Draft Attempt 1\n', 'utf8')
        writeFileSync(mdPath, draftMdV1)
        const d1 = await dispatch(parseArgs([
          'upload',
          '--milestone-id',
          milestone1,
          '--session-id',
          sharedSessionId,
          '--transcript',
          mdPath,
          '--attachment',
          attPath,
        ]))
        assert.equal(d1.draftRevision, 2)

        const draftMdV2 = Buffer.from('# Draft Attempt 2 Overwrite\n', 'utf8')
        writeFileSync(mdPath, draftMdV2)
        const d2 = await dispatch(parseArgs([
          'upload',
          '--milestone-id',
          milestone1,
          '--session-id',
          sharedSessionId,
          '--transcript',
          mdPath,
          '--attachment',
          attPath,
        ]))
        assert.equal(d2.draftRevision, 3)
        assert.equal(d2.draftId, d1.draftId)

        // Published baseline stays completely untouched while draft is uncommitted
        const sessionM1 = mockServer.getSessionsMap().get(`${milestone1}:${sharedSessionId}`)
        assert.equal(sessionM1.latestTranscriptVersionNo, 1)
        assert.equal(sessionM1.latestTranscriptSha256, sha256Hex(originalMd))

        // 3. draft show returns structured recovery summary & diffSummary, never puts sessionId in URL path
        const { stdout: showStdout } = await execFileAsync(
          process.execPath,
          [
            recordScript,
            'draft',
            'show',
            '--milestone-id',
            milestone1,
            '--session-id',
            sharedSessionId,
            '--json',
          ],
          { encoding: 'utf8', env: process.env },
        )
        const showJson = JSON.parse(showStdout)
        assert.equal(showJson.ok, true)
        assert.equal(showJson.mode, 'draft_show')
        assert.equal(showJson.draftId, d2.draftId)
        assert.equal(showJson.draftRevision, 3)
        assert.equal(showJson.draftTranscriptMode, 'uploaded')
        assert.equal(showJson.diffSummary.transcriptChanged, true)
        assert.equal(showJson.diffSummary.latestPublishedTranscriptVersionNo, 1)
        for (const reqInfo of mockServer.getStats().requests) {
          assert.equal(reqInfo.pathname.includes('shared-session'), false)
        }

        // 4. draft discard removes active draft and keeps formal v1 completely intact
        const { stdout: discardText } = await execFileAsync(
          process.execPath,
          [
            recordScript,
            'draft',
            'discard',
            '--milestone-id',
            milestone1,
            '--session-id',
            sharedSessionId,
          ],
          { encoding: 'utf8', env: process.env },
        )
        assert.match(discardText, /草稿已放弃/)
        assert.match(discardText, /正式 \.md 与资源映射保持完整无损/)
        assert.equal(mockServer.getDraftsMap().has(`${milestone1}:${sharedSessionId}`), false)
        assert.equal(sessionM1.latestTranscriptVersionNo, 1)
        assert.equal(sessionM1.commitRevision, 1)
        await assert.rejects(
          () => dispatch(parseArgs([
            'draft',
            'show',
            '--milestone-id',
            milestone1,
            '--session-id',
            sharedSessionId,
          ])),
          { code: 'PROCESS_RECORD_DRAFT_NOT_FOUND' },
        )

        // 5. No-change upload & commit -> unchanged: true short-circuit without version bumps
        writeFileSync(mdPath, originalMd)
        const { stdout: unchangedStdout } = await execFileAsync(
          process.execPath,
          [
            recordScript,
            'upload',
            '--milestone-id',
            milestone1,
            '--session-id',
            sharedSessionId,
            '--transcript',
            mdPath,
            '--attachment',
            attPath,
            '--yes',
          ],
          { encoding: 'utf8', env: process.env },
        )
        assert.match(unchangedStdout, /\.md 与文件清单均无变化，未生成新版本/)
        assert.match(unchangedStdout, /unchanged=true/)
        assert.equal(sessionM1.latestTranscriptVersionNo, 1)
        assert.equal(sessionM1.commitRevision, 1)

        // 6. Same sessionId on another milestone (practice_milestone) creates completely independent record
        const practiceRes = await dispatch(parseArgs([
          'upload',
          '--milestone-id',
          milestonePractice,
          '--session-id',
          sharedSessionId,
          '--transcript',
          mdPath,
          '--yes',
        ]))
        assert.equal(practiceRes.committed, true)
        assert.equal(practiceRes.latestTranscriptVersionNo, 1)
        assert.equal(practiceRes.commitRevision, 1)
        assert.equal(mockServer.getSessionsMap().size, 2)
        assert.match(practiceRes.sessionScope.note, /独立留档，互不干扰/)

        // 7. Timeout on resume commit -> prints Idempotency-Key & safe idempotent retry does NOT double-bump version
        const v2Md = Buffer.from('# Formal V2\n\nTimeout retry test.\n', 'utf8')
        writeFileSync(mdPath, v2Md)
        mockServer.delayNextCommit(400)
        let timeoutPayload
        try {
          await execFileAsync(
            process.execPath,
            [
              recordScript,
              'upload',
              '--milestone-id',
              milestone1,
              '--session-id',
              sharedSessionId,
              '--transcript',
              mdPath,
              '--attachment',
              attPath,
              '--timeout-ms',
              '100',
              '--yes',
              '--json',
            ],
            { env: process.env },
          )
          assert.fail('Expected timeout on resume commit')
        }
        catch (err) {
          timeoutPayload = JSON.parse(err.stdout)
        }
        assert.equal(timeoutPayload.code, 'timeout')
        assert.equal(timeoutPayload.committed, false)
        assert.ok(timeoutPayload.idempotencyKey)
        await new Promise(resolveWait => setTimeout(resolveWait, 380))

        const replayedResume = await dispatch(parseArgs([
          'upload',
          '--milestone-id',
          milestone1,
          '--session-id',
          sharedSessionId,
          '--transcript',
          mdPath,
          '--attachment',
          attPath,
          '--idempotency-key',
          timeoutPayload.idempotencyKey,
          '--yes',
        ]))
        assert.equal(replayedResume.committed, true)
        assert.equal(replayedResume.latestTranscriptVersionNo, 2)
        assert.equal(replayedResume.commitRevision, 2)
        assert.deepEqual(readFileSync(mdPath), v2Md)

        // 8. Teacher closes milestone mid-flight right before POST /commits -> 409 PROCESS_RECORD_TARGET_CLOSED, committed: false, local files intact
        const v3Md = Buffer.from('# Formal V3 Blocked\n', 'utf8')
        writeFileSync(mdPath, v3Md)
        mockServer.closeMilestoneOnNextCommit(milestone1)
        let closedCommitPayload
        try {
          await execFileAsync(
            process.execPath,
            [
              recordScript,
              'upload',
              '--milestone-id',
              milestone1,
              '--session-id',
              sharedSessionId,
              '--transcript',
              mdPath,
              '--attachment',
              attPath,
              '--yes',
              '--json',
            ],
            { env: process.env },
          )
          assert.fail('Expected PROCESS_RECORD_TARGET_CLOSED on POST /commits')
        }
        catch (err) {
          closedCommitPayload = JSON.parse(err.stdout)
        }
        assert.equal(closedCommitPayload.ok, false)
        assert.equal(closedCommitPayload.code, 'PROCESS_RECORD_TARGET_CLOSED')
        assert.equal(closedCommitPayload.committed, false)
        assert.equal(closedCommitPayload.idempotencyKey, undefined)
        assert.match(closedCommitPayload.error, /本地.*\.md/)
        assert.deepEqual(readFileSync(mdPath), v3Md)
        assert.equal(readFileSync(attPath, 'utf8'), 'log line 1\n')

        // draft show still works on closed milestone with read permission!
        const showWhileClosed = await dispatch(parseArgs([
          'draft',
          'show',
          '--milestone-id',
          milestone1,
          '--session-id',
          sharedSessionId,
        ]))
        assert.equal(showWhileClosed.found, true)
        assert.equal(showWhileClosed.draftTranscriptSha256, sha256Hex(v3Md))

        // When schedule becomes completed (omitted from /targets), draft show with explicit --target JSON still succeeds,
        // while incomplete --milestone-id selector fails safely with PROCESS_RECORD_TARGET_NOT_FOUND.
        mockServer.setScheduleCompleted('01930000-0000-7000-8000-000000000101', true)
        await assert.rejects(
          () => dispatch(parseArgs([
            'draft',
            'show',
            '--milestone-id',
            milestone1,
            '--session-id',
            sharedSessionId,
          ])),
          { code: 'PROCESS_RECORD_TARGET_NOT_FOUND' },
        )
        const showOnCompleted = await dispatch(parseArgs([
          'draft',
          'show',
          '--target',
          JSON.stringify({
            targetType: 'schedule_milestone',
            parentScheduleId: '01930000-0000-7000-8000-000000000101',
            scheduleSnapshotId: '01930000-0000-7000-8000-000000000102',
            milestoneId: milestone1,
          }),
          '--session-id',
          sharedSessionId,
        ]))
        assert.equal(showOnCompleted.found, true)
        assert.equal(showOnCompleted.milestone.derivedStatus, 'completed_or_unlisted')
        assert.equal(showOnCompleted.draftTranscriptSha256, sha256Hex(v3Md))
      }
      finally {
        mockServer.stop()
      }
    })
  })
})
