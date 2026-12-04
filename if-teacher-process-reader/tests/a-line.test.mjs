import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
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
  executeRawRequest,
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
import { dispatch, parseArgs } from '../scripts/read.mjs'

const execFileAsync = promisify(execFile)

const ADMIN_CLIENT = 'f9000a01deab6f84d57c'
const STUDENT_CLIENT = '415e7652f294f1923793'
const SECRET_TOKEN_1 = 'tch_secret_token_alpha_001'
const SECRET_TOKEN_2 = 'tch_secret_token_beta_002'

const ENV_KEYS = [
  'INNERFIRE_AUTH_CONFIG_DIR',
  'XAI_TEACHER_PROCESS_CMS_URL',
  'XAI_TEACHER_PAYLOAD_ORIGIN',
  'XAI_PAYLOAD_ORIGIN',
  'XAI_TEACHER_PROCESS_CASDOOR_ORIGIN',
  'XAI_CASDOOR_ENDPOINT',
  'XAI_TEACHER_PROCESS_CLIENT_ID',
  'XAI_TEACHER_CLIENT_ID',
  'XAI_TEACHER_PROCESS_RELAY_START_URL',
  'XAI_PROCESS_RELAY_START_URL',
  'XAI_TEACHER_PROCESS_RELAY_CALLBACK_URL',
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
  const dir = mkdtempSync(join(tmpdir(), 'teacher-process-auth-'))
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.INNERFIRE_AUTH_CONFIG_DIR = dir
  process.env.XAI_TEACHER_PROCESS_CMS_URL = 'http://127.0.0.1:3200'
  process.env.XAI_TEACHER_PROCESS_CASDOOR_ORIGIN = 'http://127.0.0.1:8000'
  process.env.XAI_TEACHER_PROCESS_CLIENT_ID = 'teacher-local-client'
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

describe('if-teacher-process-reader JSO-406 auth', { concurrency: false }, () => {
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
      clientId: 'teacher-local-client',
      scopes: DEFAULTS.scopes,
    }, pkce, 'http://127.0.0.1:49153/callback'))

    assert.equal(url.origin, 'http://127.0.0.1:8000')
    assert.equal(url.pathname, '/login/oauth/authorize')
    assert.equal(url.searchParams.get('client_id'), 'teacher-local-client')
    assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:49153/callback')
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

    const cb = `http://127.0.0.1:${port}/callback?code=tch_code_1&state=${pkce.state}`
    const res = await fetch(cb)
    assert.equal(res.status, 200)
    const html = await res.text()
    assert.match(html, /授权成功/)

    const result = await listener.result
    assert.equal(result.code, 'tch_code_1')
    assert.equal(result.state, pkce.state)
    assert.equal(listener.isListening(), false)

    const timedOut = listenForCallback({ expectedState: 'b'.repeat(64), timeoutMs: 80 })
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
    assert.equal(validateLoopbackCallbackUrl('http://127.0.0.1:45679/callback'), 'http://127.0.0.1:45679/callback')

    const pkce = createPkce()
    const listener = listenForCallback({ expectedState: pkce.state, timeoutMs: 5000 })
    const port = await listener.getPort()

    const forged = await fetch(`http://127.0.0.1:${port}/callback?code=forged&state=${'e'.repeat(64)}`)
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
      assert.throws(() => assertRoleProjectKey('xai-teacher-download'), { code: 'config' })
      assert.throws(() => assertRoleProjectKey('xai-student-process'), { code: 'config' })
      assert.throws(() => assertRoleClientId(ADMIN_CLIENT), { code: 'config' })
      assert.throws(() => assertRoleClientId(STUDENT_CLIENT), { code: 'config' })

      const saved = await saveSession(ROLE_PROFILE.defaultProjectKey, {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })
      assert.equal(saved.projectKey, 'xai-teacher-process')
      const sessionPath = getSessionFilePath('xai-teacher-process')
      assert.equal(sessionPath, join(dir, 'projects', 'xai-teacher-process', 'session.json'))
      assert.equal(statSync(sessionPath).mode & 0o777, 0o600)
      assert.equal(statSync(join(dir, 'projects', 'xai-teacher-process')).mode & 0o777, 0o700)

      const loaded = await getSession('xai-teacher-process')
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
        if (url === 'http://127.0.0.1:3200/v1/teacher/auth/context') {
          const headers = new Headers(init.headers)
          assert.equal(headers.get('authorization'), `Bearer ${SECRET_TOKEN_1}`)
          assert.equal(headers.get('cookie'), null)
          assert.equal(init.credentials, 'omit')
          return jsonResponse({
            code: 'OK',
            message: 'success',
            data: { subjectId: 'tch-001', avatar: '' },
            traceId: '018f0000-0000-7000-8000-000000000011',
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
            cbUrl.searchParams.set('code', 'tch_code_001')
            cbUrl.searchParams.set('state', state)
            const cbRes = await net.original(cbUrl.toString())
            assert.equal(cbRes.status, 200)
          },
          onPromptUrl: () => {},
        })

        assert.equal(result.authenticated, true)
        assert.equal(result.role, 'teacher')
        assert.equal(result.projectKey, 'xai-teacher-process')
        assert.equal(result.subjectId, 'tch-001')
        assert.equal(JSON.stringify(result).includes(SECRET_TOKEN_1), false)
        assert.equal(seenTokenPayload.get('redirect_uri'), new URL(capturedAuthorizeUrl).searchParams.get('redirect_uri'))

        const sessionPath = join(dir, 'projects', 'xai-teacher-process', 'session.json')
        assert.equal(statSync(sessionPath).mode & 0o777, 0o600)
      }
      finally {
        net.restore()
      }
    })
  })

  test('C-006 401 clears only teacher-process session, re-logins once, and preserves foreign sessions', async () => {
    await withEnv(async (dir) => {
      const adminSeed = seedForeignSession(dir, 'ifas-cms', 'admin-token-keep')
      const outcomeSeed = seedForeignSession(dir, 'xai-teacher-download', 'outcome-token-keep')
      const studentSeed = seedForeignSession(dir, 'xai-student-process', 'student-token-keep')

      await saveSession('xai-teacher-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      let contextCalls = 0
      const net = installFetch(async (url, init) => {
        if (url === 'http://127.0.0.1:8000/api/login/oauth/access_token') {
          return jsonResponse({ access_token: SECRET_TOKEN_2, expires_in: 3600 })
        }
        if (url === 'http://127.0.0.1:3200/v1/teacher/auth/context') {
          contextCalls += 1
          const auth = new Headers(init.headers).get('authorization')
          if (auth === `Bearer ${SECRET_TOKEN_1}`) {
            return jsonResponse({ code: 'AUTH_UNAUTHENTICATED', message: 'expired' }, 401)
          }
          if (auth === `Bearer ${SECRET_TOKEN_2}`) {
            return jsonResponse({
              code: 'OK',
              message: 'success',
              data: { subjectId: 'tch-002', avatar: '' },
              traceId: '018f0000-0000-7000-8000-000000000012',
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
            cb.searchParams.set('code', 'tch_code_002')
            cb.searchParams.set('state', parsed.searchParams.get('state'))
            await net.original(cb.toString())
          },
          onPromptUrl: () => {},
        })

        assert.equal(contextCalls, 2)
        assert.equal(res.subjectId, 'tch-002')
        assert.equal(JSON.stringify(res).includes(SECRET_TOKEN_1), false)
        assert.equal(JSON.stringify(res).includes(SECRET_TOKEN_2), false)
        assert.equal((await getSession('xai-teacher-process')).accessToken, SECRET_TOKEN_2)

        assert.equal(readFileSync(adminSeed.file, 'utf8'), adminSeed.content)
        assert.equal(readFileSync(outcomeSeed.file, 'utf8'), outcomeSeed.content)
        assert.equal(readFileSync(studentSeed.file, 'utf8'), studentSeed.content)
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
        if (url === 'http://127.0.0.1:3200/v1/teacher/auth/context') {
          repeatedCalls += 1
          return jsonResponse({ code: 'AUTH_UNAUTHENTICATED', message: 'invalid' }, 401)
        }
        throw new Error(`Unexpected URL ${url}`)
      })
      try {
        await assert.rejects(
          () => executeRequest({
            path: '/v1/teacher/auth/context',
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
        assert.equal(await getSession('xai-teacher-process'), null)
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

      await saveSession('xai-teacher-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      let loginTriggered = false
      let calls = 0
      const forbiddenNet = installFetch(async () => {
        calls += 1
        return jsonResponse({ code: 'TEACHER_GROUP_REQUIRED', message: '无权执行此操作' }, 403)
      })
      try {
        await assert.rejects(
          () => executeRequest({
            path: '/v1/teacher/auth/context',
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
      let relayMode = 'success'
      const relayServer = createServer((req, res) => {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
        if (reqUrl.pathname === '/cli-auth/process-records/start') {
          const callback = reqUrl.searchParams.get('callback')
          const state = reqUrl.searchParams.get('state')
          const role = reqUrl.searchParams.get('role')
          assert.equal(role, 'teacher')
          validateLoopbackCallbackUrl(callback)
          const target = new URL(callback)
          target.searchParams.set('state', state)
          if (relayMode === 'error') {
            target.searchParams.set('error', 'access_denied')
            target.searchParams.set('error_description', '<script>denied</script>')
          }
          else {
            target.searchParams.set('code', 'relay_tch_code_999')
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

      process.env.XAI_TEACHER_PROCESS_RELAY_START_URL = `${relayBase}/cli-auth/process-records/start`
      process.env.XAI_TEACHER_PROCESS_RELAY_CALLBACK_URL = relayPublicCallbackUrl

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
        assert.equal(tokenExchangeBody.get('code'), 'relay_tch_code_999')
        assert.equal(tokenExchangeBody.get('redirect_uri'), relayPublicCallbackUrl)
        assert.notEqual(tokenExchangeBody.get('redirect_uri'), result.redirectUri)
        assert.ok(tokenExchangeBody.get('code_verifier'))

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
      delete process.env.XAI_TEACHER_PROCESS_CMS_URL
      delete process.env.XAI_TEACHER_PROCESS_CASDOOR_ORIGIN
      delete process.env.XAI_TEACHER_PROCESS_CLIENT_ID

      const savedCfg = await dispatch(parseArgs([
        'config',
        'set',
        '--url',
        'http://localhost:3000/',
        '--casdoor',
        'http://localhost:8000/',
        '--client-id',
        'local-tch-client',
        '--relay-callback-url',
        'http://localhost:3000/cli-auth/process-records/relay',
      ]))
      assert.equal(savedCfg.cmsUrl, 'http://localhost:3000')
      assert.equal(savedCfg.casdoorOrigin, 'http://localhost:8000')
      assert.equal(savedCfg.clientId, 'local-tch-client')
      assert.equal(savedCfg.authMode, 'relay')
      assert.equal(savedCfg.relayStartUrl, 'http://localhost:3000/cli-auth/process-records/start')

      const clearedRelay = await dispatch(parseArgs(['config', 'set', '--clear-relay']))
      assert.equal(clearedRelay.authMode, 'direct')
      assert.equal(clearedRelay.relayPublicCallbackUrl, '')

      await saveProjectConfig('xai-teacher-process', { cmsUrl: 'http://localhost:3000' })
      await saveSession('xai-teacher-process', { accessToken: SECRET_TOKEN_1 })
      const out = await dispatch(parseArgs(['logout']))
      assert.equal(out.loggedOut, true)
      assert.equal(out.cleared, true)
      assert.equal(await getSession('xai-teacher-process'), null)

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
      assert.match(helpOut.help, /xai-teacher-process/)
      assert.equal(helpOut.help.includes(ADMIN_CLIENT), false)
      assert.equal(helpOut.help.includes(STUDENT_CLIENT), false)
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
    const dir = mkdtempSync(join(tmpdir(), 'teacher-symlink-'))
    try {
      const linkDir = join(dir, 'if-teacher-process-reader')
      symlinkSync(skillRoot, linkDir)
      const stdout = execFileSync(process.execPath, [join(linkDir, 'scripts', 'read.mjs'), '--help', '--json'], {
        encoding: 'utf8',
      })
      const parsed = JSON.parse(stdout)
      assert.equal(parsed.ok, true)
      assert.match(parsed.help, /xai-teacher-process/)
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

      await saveSession('xai-teacher-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      let contextCalls = 0
      const net = installFetch(async (url, init) => {
        if (url === 'http://127.0.0.1:8000/api/login/oauth/access_token') {
          return jsonResponse({ access_token: SECRET_TOKEN_2, expires_in: 3600 })
        }
        if (url === 'http://127.0.0.1:3200/v1/teacher/auth/context') {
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
            data: { subjectId: 'tch-003', avatar: '' },
            traceId: '018f0000-0000-7000-8000-000000000013',
          })
        }
        throw new Error(`Unexpected URL ${url}`)
      })

      try {
        const res = await executeRequest({
          path: '/v1/teacher/auth/context',
          headers: new Headers({ 'Idempotency-Key': 'idem-456', Cookie: 'drop=1' }),
          openBrowserFn: async (authorizeUrl) => {
            const parsed = new URL(authorizeUrl)
            const cb = new URL(parsed.searchParams.get('redirect_uri'))
            cb.searchParams.set('code', 'tch_code_003')
            cb.searchParams.set('state', parsed.searchParams.get('state'))
            await net.original(cb.toString())
          },
          onPromptUrl: () => {},
        })
        assert.equal(contextCalls, 2)
        assert.equal(res.data.subjectId, 'tch-003')
      }
      finally {
        net.restore()
      }
    })
  })
})

function sha256(bytesOrStr) {
  return createHash('sha256').update(bytesOrStr).digest('hex')
}

async function readRequestBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'private, no-store',
  })
  res.end(payload)
}

function createTeacherProcessMockServer() {
  const SCHEDULE_ID = '0198bb5d-87f0-7000-8000-000000000101'
  const SNAPSHOT_ID = '0198bb5d-87f0-7000-8000-000000000102'
  const MILESTONE_M1 = '0198bb5d-87f0-7000-8000-000000000103'
  const MILESTONE_M_OTHER = '0198bb5d-87f0-7000-8000-000000000104'
  const OTHER_SCHEDULE_ID = '0198bb5d-87f0-7000-8000-000000000105'
  const OTHER_SNAPSHOT_ID = '0198bb5d-87f0-7000-8000-000000000106'

  const CHECKLIST_ID = '0198bb5d-87f0-7000-8000-000000000201'
  const PRACTICE_TASK_ID = '0198bb5d-87f0-7000-8000-000000000202'
  const PRACTICE_SUB_SCHEDULE_ID = '0198bb5d-87f0-7000-8000-000000000203'
  const PRACTICE_SNAPSHOT_ID = '0198bb5d-87f0-7000-8000-000000000204'
  const PRACTICE_MILESTONE_P1 = '0198bb5d-87f0-7000-8000-000000000205'

  const FILE_DIAGRAM_V1 = '0198bb5d-87f0-7000-8000-000000000301'
  const FILE_DIAGRAM_V2 = '0198bb5d-87f0-7000-8000-000000000302'
  const FILE_NOTES_V1 = '0198bb5d-87f0-7000-8000-000000000303'
  const FILE_LEGACY_INACTIVE = '0198bb5d-87f0-7000-8000-000000000304'
  const FILE_REPORT_A = '0198bb5d-87f0-7000-8000-000000000305'
  const FILE_REPORT_B = '0198bb5d-87f0-7000-8000-000000000306'
  const FILE_PRACTICE_LOG = '0198bb5d-87f0-7000-8000-000000000307'
  const FILE_README_UPPER = '0198bb5d-87f0-7000-8000-000000000308'
  const FILE_README_LOWER = '0198bb5d-87f0-7000-8000-000000000309'
  const FILE_DOUBLE_DOT = '0198bb5d-87f0-7000-8000-000000000310'

  const MD_V1 = Buffer.from('# Session 001 v1\n\nInitial draft committed.\nRefer: docs/diagram.png\n', 'utf8')
  const MD_V2 = Buffer.from('# Session 001 v2\n\nUpdated analysis with `diagram.png` and `report.md`.\n', 'utf8')
  const MD_PRACTICE_V1 = Buffer.from('# Practice Session\n\nChecked `run.log`.\n', 'utf8')

  const BYTES_DIAGRAM_V1 = Buffer.from('PNG_V1_ORIGINAL_BYTES', 'utf8')
  const BYTES_DIAGRAM_V2 = Buffer.from('PNG_V2_UPDATED_BYTES_LONGER', 'utf8')
  const BYTES_NOTES_V1 = Buffer.from('notes summary v1', 'utf8')
  const BYTES_LEGACY_V1 = Buffer.from('legacy inactive attachment v1', 'utf8')
  const BYTES_REPORT_A = Buffer.from('# Report A', 'utf8')
  const BYTES_REPORT_B = Buffer.from('# Report B', 'utf8')
  const BYTES_PRACTICE_LOG = Buffer.from('practice run ok\n', 'utf8')
  const BYTES_README_UPPER = Buffer.from('UPPERCASE README CONTENT', 'utf8')
  const BYTES_README_LOWER = Buffer.from('lowercase readme content', 'utf8')
  const BYTES_DOUBLE_DOT = Buffer.from('diff v1..v2 content', 'utf8')

  const m1Target = {
    targetType: 'schedule_milestone',
    parentScheduleId: SCHEDULE_ID,
    scheduleSnapshotId: SNAPSHOT_ID,
    milestoneId: MILESTONE_M1,
  }
  const otherTarget = {
    targetType: 'schedule_milestone',
    parentScheduleId: OTHER_SCHEDULE_ID,
    scheduleSnapshotId: OTHER_SNAPSHOT_ID,
    milestoneId: MILESTONE_M_OTHER,
  }
  const p1Target = {
    targetType: 'practice_milestone',
    parentPracticeChecklistId: CHECKLIST_ID,
    practiceTaskId: PRACTICE_TASK_ID,
    scheduleSnapshotId: PRACTICE_SNAPSHOT_ID,
    milestoneId: PRACTICE_MILESTONE_P1,
  }

  const fileStore = new Map([
    [FILE_DIAGRAM_V1, { bytes: BYTES_DIAGRAM_V1, fileName: 'diagram.png', mimeType: 'image/png', versionNo: 1, isLatest: false, isActive: false }],
    [FILE_DIAGRAM_V2, { bytes: BYTES_DIAGRAM_V2, fileName: 'diagram.png', mimeType: 'image/png', versionNo: 2, isLatest: true, isActive: true }],
    [FILE_NOTES_V1, { bytes: BYTES_NOTES_V1, fileName: 'summary.txt', mimeType: 'text/plain', versionNo: 1, isLatest: true, isActive: true }],
    [FILE_LEGACY_INACTIVE, { bytes: BYTES_LEGACY_V1, fileName: 'legacy.txt', mimeType: 'text/plain', versionNo: 1, isLatest: true, isActive: false }],
    [FILE_REPORT_A, { bytes: BYTES_REPORT_A, fileName: 'report.md', mimeType: 'text/markdown', versionNo: 1, isLatest: true, isActive: true }],
    [FILE_REPORT_B, { bytes: BYTES_REPORT_B, fileName: 'report.md', mimeType: 'text/markdown', versionNo: 1, isLatest: true, isActive: true }],
    [FILE_PRACTICE_LOG, { bytes: BYTES_PRACTICE_LOG, fileName: 'run.log', mimeType: 'text/plain', versionNo: 1, isLatest: true, isActive: true }],
    [FILE_README_UPPER, { bytes: BYTES_README_UPPER, fileName: 'README.md', mimeType: 'text/markdown', versionNo: 1, isLatest: true, isActive: true }],
    [FILE_README_LOWER, { bytes: BYTES_README_LOWER, fileName: 'readme.md', mimeType: 'text/markdown', versionNo: 1, isLatest: true, isActive: true }],
    [FILE_DOUBLE_DOT, { bytes: BYTES_DOUBLE_DOT, fileName: 'v1..v2.diff', mimeType: 'text/plain', versionNo: 1, isLatest: true, isActive: true }],
  ])

  const resourcesAllStuA = [
    {
      id: '0198bb5d-87f0-7000-8000-000000000401',
      sourcePath: 'docs/diagram.png',
      normalizedPath: 'docs/diagram.png',
      fileName: 'diagram.png',
      versionNo: 2,
      isLatest: true,
      isActive: true,
      fileObjectId: FILE_DIAGRAM_V2,
      contentSha256: sha256(BYTES_DIAGRAM_V2),
      mimeType: 'image/png',
      fileSize: BYTES_DIAGRAM_V2.byteLength,
    },
    {
      id: '0198bb5d-87f0-7000-8000-000000000402',
      sourcePath: 'docs/diagram.png',
      normalizedPath: 'docs/diagram.png',
      fileName: 'diagram.png',
      versionNo: 1,
      isLatest: false,
      isActive: false,
      fileObjectId: FILE_DIAGRAM_V1,
      contentSha256: sha256(BYTES_DIAGRAM_V1),
      mimeType: 'image/png',
      fileSize: BYTES_DIAGRAM_V1.byteLength,
    },
    {
      id: '0198bb5d-87f0-7000-8000-000000000403',
      sourcePath: '/Users/alice/notes/summary.txt',
      normalizedPath: '/Users/alice/notes/summary.txt',
      fileName: 'summary.txt',
      versionNo: 1,
      isLatest: true,
      isActive: true,
      fileObjectId: FILE_NOTES_V1,
      contentSha256: sha256(BYTES_NOTES_V1),
      mimeType: 'text/plain',
      fileSize: BYTES_NOTES_V1.byteLength,
    },
    {
      id: '0198bb5d-87f0-7000-8000-000000000404',
      sourcePath: 'old/legacy.txt',
      normalizedPath: 'old/legacy.txt',
      fileName: 'legacy.txt',
      versionNo: 1,
      isLatest: true,
      isActive: false,
      fileObjectId: FILE_LEGACY_INACTIVE,
      contentSha256: sha256(BYTES_LEGACY_V1),
      mimeType: 'text/plain',
      fileSize: BYTES_LEGACY_V1.byteLength,
    },
    {
      id: '0198bb5d-87f0-7000-8000-000000000405',
      sourcePath: 'a/report.md',
      normalizedPath: 'a/report.md',
      fileName: 'report.md',
      versionNo: 1,
      isLatest: true,
      isActive: true,
      fileObjectId: FILE_REPORT_A,
      contentSha256: sha256(BYTES_REPORT_A),
      mimeType: 'text/markdown',
      fileSize: BYTES_REPORT_A.byteLength,
    },
    {
      id: '0198bb5d-87f0-7000-8000-000000000406',
      sourcePath: 'b/report.md',
      normalizedPath: 'b/report.md',
      fileName: 'report.md',
      versionNo: 1,
      isLatest: true,
      isActive: true,
      fileObjectId: FILE_REPORT_B,
      contentSha256: sha256(BYTES_REPORT_B),
      mimeType: 'text/markdown',
      fileSize: BYTES_REPORT_B.byteLength,
    },
  ]

  const requests = []
  const faultMode = {
    tamperTranscriptBytes: false,
    tamperAttachmentBytes: false,
    traversalDisposition: false,
    traversalResourceFileName: false,
    traversalRelativeNormalizedPath: false,
    requireReloginOnce: false,
    requireRawReloginOnTranscript: false,
  }

  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = reqUrl.pathname
    const headers = req.headers
    const auth = headers.authorization || ''

    assert.equal(headers.cookie, undefined, `Cookie must never be sent to ${pathname}`)

    const bodyText = req.method === 'POST' ? await readRequestBody(req) : ''
    requests.push({
      method: req.method,
      pathname,
      searchParams: Object.fromEntries(reqUrl.searchParams.entries()),
      authorization: auth,
      bodyText,
    })

    if (faultMode.requireReloginOnce && auth === `Bearer ${SECRET_TOKEN_1}`) {
      return sendJson(res, 401, {
        code: 'AUTH_UNAUTHENTICATED',
        message: 'token expired',
        traceId: '0198bb5d-87f0-7000-8000-000000000901',
      })
    }
    if (
      faultMode.requireRawReloginOnTranscript
      && pathname.endsWith('/transcript')
      && auth === `Bearer ${SECRET_TOKEN_1}`
    ) {
      return sendJson(res, 401, {
        code: 'AUTH_UNAUTHENTICATED',
        message: 'raw stream token expired',
        traceId: '0198bb5d-87f0-7000-8000-000000000901',
      })
    }
    if (auth !== `Bearer ${SECRET_TOKEN_1}` && auth !== `Bearer ${SECRET_TOKEN_2}`) {
      return sendJson(res, 401, {
        code: 'AUTH_UNAUTHENTICATED',
        message: 'missing or invalid token',
        traceId: '0198bb5d-87f0-7000-8000-000000000902',
      })
    }

    if (req.method === 'GET' && pathname === '/v1/teacher/auth/context') {
      return sendJson(res, 200, {
        code: 'OK',
        message: 'success',
        data: { subjectId: 'org/teacher-1', avatar: '' },
        traceId: '0198bb5d-87f0-7000-8000-000000000903',
      })
    }

    if (req.method === 'GET' && pathname === '/v1/teacher/process-records/targets') {
      const onlyOpen = reqUrl.searchParams.get('onlyOpen') === 'true'
      const targetType = reqUrl.searchParams.get('targetType') || 'all'
      const courseSchedules = targetType === 'practice_milestone'
        ? []
        : [
            {
              scheduleId: SCHEDULE_ID,
              snapshotId: SNAPSHOT_ID,
              scheduleName: 'AI 工程实践（2026 秋）',
              derivedStatus: 'learning',
              startsAt: '2026-09-01T00:00:00.000Z',
              endsAt: null,
              milestones: [
                {
                  target: m1Target,
                  milestoneId: MILESTONE_M1,
                  milestoneName: '里程碑 1：需求调研与原型',
                  milestonePosition: 0,
                  chapterId: '0198bb5d-87f0-7000-8000-000000000199',
                  chapterName: '第一章',
                  chapterPosition: 0,
                  chapterOpen: true,
                  milestoneOpen: true,
                  isOpen: true,
                  allowedActions: ['read'],
                },
                ...(!onlyOpen
                  ? [
                      {
                        target: {
                          targetType: 'schedule_milestone',
                          parentScheduleId: SCHEDULE_ID,
                          scheduleSnapshotId: SNAPSHOT_ID,
                          milestoneId: '0198bb5d-87f0-7000-8000-000000000109',
                        },
                        milestoneId: '0198bb5d-87f0-7000-8000-000000000109',
                        milestoneName: '里程碑 0（已关闭归档）',
                        milestonePosition: 1,
                        chapterId: null,
                        chapterName: null,
                        chapterPosition: null,
                        chapterOpen: true,
                        milestoneOpen: false,
                        isOpen: false,
                        allowedActions: ['read'],
                      },
                    ]
                  : []),
              ],
            },
          ]

      const practiceChecklists = targetType === 'schedule_milestone'
        ? []
        : [
            {
              practiceChecklistId: CHECKLIST_ID,
              title: 'V1.3 综合实践清单',
              derivedStatus: 'learning',
              startsAt: '2026-10-01T00:00:00.000Z',
              endsAt: null,
              tasks: [
                {
                  practiceTaskId: PRACTICE_TASK_ID,
                  subScheduleId: PRACTICE_SUB_SCHEDULE_ID,
                  snapshotId: PRACTICE_SNAPSHOT_ID,
                  taskTitle: '实践任务一：日志审计',
                  position: 0,
                  taskOpen: true,
                  subScheduleDerivedStatus: 'learning',
                  milestones: [
                    {
                      target: p1Target,
                      milestoneId: PRACTICE_MILESTONE_P1,
                      milestoneName: '实践里程碑 P1',
                      milestonePosition: 0,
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
          ]

      return sendJson(res, 200, {
        code: 'OK',
        message: 'success',
        data: {
          schemaVersion: 1,
          role: 'teacher',
          courseSchedules,
          practiceChecklists,
        },
        traceId: '0198bb5d-87f0-7000-8000-000000000904',
      })
    }

    const sessionsMatch = /^\/v1\/teacher\/process-records\/milestones\/([^/]+)\/sessions$/.exec(pathname)
    if (req.method === 'GET' && sessionsMatch) {
      const milestoneId = sessionsMatch[1]
      if (milestoneId === MILESTONE_M_OTHER) {
        return sendJson(res, 403, {
          code: 'TEACHER_GROUP_REQUIRED',
          message: '无权访问他人课程里程碑',
          traceId: '0198bb5d-87f0-7000-8000-000000000905',
        })
      }
      if (milestoneId === PRACTICE_MILESTONE_P1) {
        assert.equal(reqUrl.searchParams.get('targetType'), 'practice_milestone')
        assert.equal(reqUrl.searchParams.get('parentPracticeChecklistId'), CHECKLIST_ID)
        assert.equal(reqUrl.searchParams.get('practiceTaskId'), PRACTICE_TASK_ID)
        assert.equal(reqUrl.searchParams.get('milestoneId'), PRACTICE_MILESTONE_P1)
        return sendJson(res, 200, {
          code: 'OK',
          message: 'success',
          data: {
            schemaVersion: 1,
            target: p1Target,
            items: [
              {
                sessionIdRef: '0198bb5d-87f0-7000-8000-000000000509',
                sessionId: 'prac-001',
                sessionKey: 'ses-' + 'b'.repeat(32),
                studentExternalId: 'org/stu-a',
                studentDisplayNameSnapshot: '学生甲',
                sourceType: 'skill_upload',
                lifecycleState: 'published',
                latestTranscriptVersionNo: 1,
                latestTranscriptSha256: sha256(MD_PRACTICE_V1),
                activeResourceCount: 1,
                activeResourceTotalBytes: BYTES_PRACTICE_LOG.byteLength,
                commitRevision: 1,
                lastCommittedAt: '2026-12-03T10:00:00.000Z',
              },
            ],
            nextCursor: null,
          },
          traceId: '0198bb5d-87f0-7000-8000-000000000906',
        })
      }
      if (milestoneId !== MILESTONE_M1) {
        return sendJson(res, 404, {
          code: 'PROCESS_RECORD_TARGET_NOT_FOUND',
          message: '里程碑不存在',
          traceId: '0198bb5d-87f0-7000-8000-000000000907',
        })
      }
      assert.equal(reqUrl.searchParams.get('targetType'), 'schedule_milestone')
      assert.equal(reqUrl.searchParams.get('parentScheduleId'), SCHEDULE_ID)
      assert.equal(reqUrl.searchParams.get('scheduleSnapshotId'), SNAPSHOT_ID)
      assert.equal(reqUrl.searchParams.get('milestoneId'), MILESTONE_M1)

      // Published sessions only (student B with draft_only is excluded; student C dropped/withdrawn still published & auditable).
      const allPublished = [
        {
          sessionIdRef: '0198bb5d-87f0-7000-8000-000000000501',
          sessionId: 'agent/2026:001',
          sessionKey: 'ses-' + 'a'.repeat(32),
          studentExternalId: 'org/stu-a',
          studentDisplayNameSnapshot: '学生甲',
          sourceType: 'skill_upload',
          lifecycleState: 'published',
          latestTranscriptVersionNo: 2,
          latestTranscriptSha256: sha256(MD_V2),
          activeResourceCount: 4,
          activeResourceTotalBytes: BYTES_DIAGRAM_V2.byteLength + BYTES_NOTES_V1.byteLength + BYTES_REPORT_A.byteLength + BYTES_REPORT_B.byteLength,
          commitRevision: 3,
          lastCommittedAt: '2026-12-04T10:00:00.000Z',
        },
        {
          sessionIdRef: '0198bb5d-87f0-7000-8000-000000000502',
          sessionId: 'dropped-stu-001',
          sessionKey: 'ses-' + 'c'.repeat(32),
          studentExternalId: 'org/stu-withdrawn',
          studentDisplayNameSnapshot: '已退课学生丙',
          sourceType: 'skill_upload',
          lifecycleState: 'published',
          latestTranscriptVersionNo: 1,
          latestTranscriptSha256: sha256(MD_V1),
          activeResourceCount: 0,
          activeResourceTotalBytes: 0,
          commitRevision: 1,
          lastCommittedAt: '2026-12-02T08:00:00.000Z',
        },
      ]

      const studentFilter = reqUrl.searchParams.get('studentExternalId')
      const sourceFilter = reqUrl.searchParams.get('sourceType')
      const updatedAfter = reqUrl.searchParams.get('updatedAfter')
      let filtered = allPublished
      if (studentFilter) filtered = filtered.filter(i => i.studentExternalId === studentFilter)
      if (sourceFilter) filtered = filtered.filter(i => i.sourceType === sourceFilter)
      if (updatedAfter) filtered = filtered.filter(i => Date.parse(i.lastCommittedAt) > Date.parse(updatedAfter))

      return sendJson(res, 200, {
        code: 'OK',
        message: 'success',
        data: {
          schemaVersion: 1,
          target: m1Target,
          items: filtered,
          nextCursor: null,
        },
        traceId: '0198bb5d-87f0-7000-8000-000000000908',
      })
    }

    const detailMatch = /^\/v1\/teacher\/process-records\/milestones\/([^/]+)\/session-detail$/.exec(pathname)
    if (req.method === 'GET' && detailMatch) {
      const milestoneId = detailMatch[1]
      if (milestoneId === MILESTONE_M_OTHER) {
        return sendJson(res, 403, {
          code: 'TEACHER_GROUP_REQUIRED',
          message: '无权访问他人课程里程碑',
          traceId: '0198bb5d-87f0-7000-8000-000000000909',
        })
      }
      const studentExternalId = reqUrl.searchParams.get('studentExternalId')
      const sessionId = reqUrl.searchParams.get('sessionId')

      if (milestoneId === PRACTICE_MILESTONE_P1 && studentExternalId === 'org/stu-a' && sessionId === 'prac-001') {
        assert.equal(reqUrl.searchParams.get('targetType'), 'practice_milestone')
        assert.equal(reqUrl.searchParams.get('parentPracticeChecklistId'), CHECKLIST_ID)
        assert.equal(reqUrl.searchParams.get('practiceTaskId'), PRACTICE_TASK_ID)
        return sendJson(res, 200, {
          code: 'OK',
          message: 'success',
          data: {
            schemaVersion: 1,
            target: p1Target,
            session: {
              sessionIdRef: '0198bb5d-87f0-7000-8000-000000000509',
              sessionId: 'prac-001',
              sessionKey: 'ses-' + 'b'.repeat(32),
              studentExternalId: 'org/stu-a',
              studentDisplayNameSnapshot: '学生甲',
              sourceType: 'skill_upload',
              lifecycleState: 'published',
              latestTranscriptVersionNo: 1,
              latestTranscriptSha256: sha256(MD_PRACTICE_V1),
              activeResourceCount: 1,
              activeResourceTotalBytes: BYTES_PRACTICE_LOG.byteLength,
              commitRevision: 1,
              lastCommittedAt: '2026-12-03T10:00:00.000Z',
            },
            transcript: {
              id: '0198bb5d-87f0-7000-8000-000000000609',
              versionNo: 1,
              isLatest: true,
              fileObjectId: '0198bb5d-87f0-7000-8000-000000000709',
              contentSha256: sha256(MD_PRACTICE_V1),
              byteLength: MD_PRACTICE_V1.byteLength,
              commitRevision: 1,
              committedAt: '2026-12-03T10:00:00.000Z',
            },
            transcriptVersions: [
              {
                id: '0198bb5d-87f0-7000-8000-000000000609',
                versionNo: 1,
                isLatest: true,
                fileObjectId: '0198bb5d-87f0-7000-8000-000000000709',
                contentSha256: sha256(MD_PRACTICE_V1),
                byteLength: MD_PRACTICE_V1.byteLength,
                commitRevision: 1,
                committedAt: '2026-12-03T10:00:00.000Z',
              },
            ],
            resources: [
              {
                id: '0198bb5d-87f0-7000-8000-000000000409',
                sourcePath: 'logs/run.log',
                normalizedPath: 'logs/run.log',
                fileName: 'run.log',
                versionNo: 1,
                isLatest: true,
                isActive: true,
                fileObjectId: FILE_PRACTICE_LOG,
                contentSha256: sha256(BYTES_PRACTICE_LOG),
                mimeType: 'text/plain',
                fileSize: BYTES_PRACTICE_LOG.byteLength,
              },
            ],
          },
          traceId: '0198bb5d-87f0-7000-8000-000000000910',
        })
      }

      if (milestoneId !== MILESTONE_M1) {
        return sendJson(res, 404, {
          code: 'PROCESS_RECORD_TARGET_NOT_FOUND',
          message: '指定的已发布过程记录会话不存在',
          traceId: '0198bb5d-87f0-7000-8000-000000000911',
        })
      }
      assert.equal(reqUrl.searchParams.get('targetType'), 'schedule_milestone')
      assert.equal(reqUrl.searchParams.get('parentScheduleId'), SCHEDULE_ID)
      assert.equal(reqUrl.searchParams.get('scheduleSnapshotId'), SNAPSHOT_ID)
      assert.equal(reqUrl.searchParams.get('milestoneId'), MILESTONE_M1)

      if (studentExternalId === 'org/stu-withdrawn' && sessionId === 'dropped-stu-001') {
        return sendJson(res, 200, {
          code: 'OK',
          message: 'success',
          data: {
            schemaVersion: 1,
            target: m1Target,
            session: {
              sessionIdRef: '0198bb5d-87f0-7000-8000-000000000502',
              sessionId: 'dropped-stu-001',
              sessionKey: 'ses-' + 'c'.repeat(32),
              studentExternalId: 'org/stu-withdrawn',
              studentDisplayNameSnapshot: '已退课学生丙',
              sourceType: 'skill_upload',
              lifecycleState: 'published',
              latestTranscriptVersionNo: 1,
              latestTranscriptSha256: sha256(MD_V1),
              activeResourceCount: 0,
              activeResourceTotalBytes: 0,
              commitRevision: 1,
              lastCommittedAt: '2026-12-02T08:00:00.000Z',
            },
            transcript: {
              id: '0198bb5d-87f0-7000-8000-000000000602',
              versionNo: 1,
              isLatest: true,
              fileObjectId: '0198bb5d-87f0-7000-8000-000000000702',
              contentSha256: sha256(MD_V1),
              byteLength: MD_V1.byteLength,
              commitRevision: 1,
              committedAt: '2026-12-02T08:00:00.000Z',
            },
            transcriptVersions: [
              {
                id: '0198bb5d-87f0-7000-8000-000000000602',
                versionNo: 1,
                isLatest: true,
                fileObjectId: '0198bb5d-87f0-7000-8000-000000000702',
                contentSha256: sha256(MD_V1),
                byteLength: MD_V1.byteLength,
                commitRevision: 1,
                committedAt: '2026-12-02T08:00:00.000Z',
              },
            ],
            resources: [],
          },
          traceId: '0198bb5d-87f0-7000-8000-000000000912',
        })
      }

      if (studentExternalId === 'org/stu-a' && sessionId === 'case-collision-001') {
        return sendJson(res, 200, {
          code: 'OK',
          message: 'success',
          data: {
            schemaVersion: 1,
            target: m1Target,
            session: {
              sessionIdRef: '0198bb5d-87f0-7000-8000-000000000503',
              sessionId: 'case-collision-001',
              sessionKey: 'ses-' + 'd'.repeat(32),
              studentExternalId: 'org/stu-a',
              studentDisplayNameSnapshot: '学生甲',
              sourceType: 'skill_upload',
              lifecycleState: 'published',
              latestTranscriptVersionNo: 1,
              latestTranscriptSha256: sha256(MD_V1),
              activeResourceCount: 3,
              activeResourceTotalBytes: BYTES_README_UPPER.byteLength + BYTES_README_LOWER.byteLength + BYTES_DOUBLE_DOT.byteLength,
              commitRevision: 1,
              lastCommittedAt: '2026-12-04T10:05:00.000Z',
            },
            transcript: {
              id: '0198bb5d-87f0-7000-8000-000000000603',
              versionNo: 1,
              isLatest: true,
              fileObjectId: '0198bb5d-87f0-7000-8000-000000000703',
              contentSha256: sha256(MD_V1),
              byteLength: MD_V1.byteLength,
              commitRevision: 1,
              committedAt: '2026-12-04T10:05:00.000Z',
            },
            transcriptVersions: [
              {
                id: '0198bb5d-87f0-7000-8000-000000000603',
                versionNo: 1,
                isLatest: true,
                fileObjectId: '0198bb5d-87f0-7000-8000-000000000703',
                contentSha256: sha256(MD_V1),
                byteLength: MD_V1.byteLength,
                commitRevision: 1,
                committedAt: '2026-12-04T10:05:00.000Z',
              },
            ],
            resources: [
              {
                id: '0198bb5d-87f0-7000-8000-000000000407',
                sourcePath: 'a/README.md',
                normalizedPath: 'a/README.md',
                fileName: 'README.md',
                versionNo: 1,
                isLatest: true,
                isActive: true,
                fileObjectId: FILE_README_UPPER,
                contentSha256: sha256(BYTES_README_UPPER),
                mimeType: 'text/markdown',
                fileSize: BYTES_README_UPPER.byteLength,
              },
              {
                id: '0198bb5d-87f0-7000-8000-000000000408',
                sourcePath: 'b/readme.md',
                normalizedPath: 'b/readme.md',
                fileName: 'readme.md',
                versionNo: 1,
                isLatest: true,
                isActive: true,
                fileObjectId: FILE_README_LOWER,
                contentSha256: sha256(BYTES_README_LOWER),
                mimeType: 'text/markdown',
                fileSize: BYTES_README_LOWER.byteLength,
              },
              {
                id: '0198bb5d-87f0-7000-8000-000000000410',
                sourcePath: 'diffs/v1..v2.diff',
                normalizedPath: 'diffs/v1..v2.diff',
                fileName: 'v1..v2.diff',
                versionNo: 1,
                isLatest: true,
                isActive: true,
                fileObjectId: FILE_DOUBLE_DOT,
                contentSha256: sha256(BYTES_DOUBLE_DOT),
                mimeType: 'text/plain',
                fileSize: BYTES_DOUBLE_DOT.byteLength,
              },
            ],
          },
          traceId: '0198bb5d-87f0-7000-8000-000000000912',
        })
      }

      if (studentExternalId !== 'org/stu-a' || sessionId !== 'agent/2026:001') {
        return sendJson(res, 404, {
          code: 'PROCESS_RECORD_TARGET_NOT_FOUND',
          message: '指定的已发布过程记录会话不存在',
          traceId: '0198bb5d-87f0-7000-8000-000000000913',
        })
      }

      const transcriptVersions = [
        {
          id: '0198bb5d-87f0-7000-8000-000000000601',
          versionNo: 1,
          isLatest: false,
          fileObjectId: '0198bb5d-87f0-7000-8000-000000000701',
          contentSha256: sha256(MD_V1),
          byteLength: MD_V1.byteLength,
          commitRevision: 1,
          committedAt: '2026-12-04T09:00:00.000Z',
        },
        {
          id: '0198bb5d-87f0-7000-8000-000000000602',
          versionNo: 2,
          isLatest: true,
          fileObjectId: '0198bb5d-87f0-7000-8000-000000000702',
          contentSha256: sha256(MD_V2),
          byteLength: MD_V2.byteLength,
          commitRevision: 2,
          committedAt: '2026-12-04T10:00:00.000Z',
        },
      ]

      const requestedTv = reqUrl.searchParams.get('transcriptVersion')
      const tvNo = requestedTv ? Number(requestedTv) : 2
      const selectedTranscript = transcriptVersions.find(v => v.versionNo === tvNo)
      if (!selectedTranscript) {
        return sendJson(res, 404, {
          code: 'PROCESS_RECORD_TARGET_NOT_FOUND',
          message: '指定的正式过程记录 .md 版本不存在',
          traceId: '0198bb5d-87f0-7000-8000-000000000914',
        })
      }

      const rv = reqUrl.searchParams.get('resourceVersion')
      const includeHistory = reqUrl.searchParams.get('includeHistory') === 'true'
      let resources
      if (rv) {
        resources = resourcesAllStuA.filter(r => r.versionNo === Number(rv))
      }
      else if (includeHistory) {
        resources = resourcesAllStuA
      }
      else {
        resources = resourcesAllStuA.filter(r => r.isLatest && r.isActive)
      }

      if (faultMode.traversalResourceFileName) {
        resources = [
          {
            ...resources[0],
            fileName: '../evil',
          },
        ]
      }
      else if (faultMode.traversalRelativeNormalizedPath) {
        resources = [
          {
            ...resources[0],
            normalizedPath: '../evil',
            fileName: 'evil',
          },
        ]
      }

      return sendJson(res, 200, {
        code: 'OK',
        message: 'success',
        data: {
          schemaVersion: 1,
          target: m1Target,
          session: {
            sessionIdRef: '0198bb5d-87f0-7000-8000-000000000501',
            sessionId: 'agent/2026:001',
            sessionKey: 'ses-' + 'a'.repeat(32),
            studentExternalId: 'org/stu-a',
            studentDisplayNameSnapshot: '学生甲',
            sourceType: 'skill_upload',
            lifecycleState: 'published',
            latestTranscriptVersionNo: 2,
            latestTranscriptSha256: sha256(MD_V2),
            activeResourceCount: 4,
            activeResourceTotalBytes: BYTES_DIAGRAM_V2.byteLength + BYTES_NOTES_V1.byteLength + BYTES_REPORT_A.byteLength + BYTES_REPORT_B.byteLength,
            commitRevision: 3,
            lastCommittedAt: '2026-12-04T10:00:00.000Z',
          },
          transcript: selectedTranscript,
          transcriptVersions,
          resources,
        },
        traceId: '0198bb5d-87f0-7000-8000-000000000915',
      })
    }

    const transcriptMatch = /^\/v1\/teacher\/process-records\/milestones\/([^/]+)\/transcript$/.exec(pathname)
    if (req.method === 'GET' && transcriptMatch) {
      const milestoneId = transcriptMatch[1]
      const studentExternalId = reqUrl.searchParams.get('studentExternalId')
      const sessionId = reqUrl.searchParams.get('sessionId')

      if (milestoneId === PRACTICE_MILESTONE_P1 && studentExternalId === 'org/stu-a' && sessionId === 'prac-001') {
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': "attachment; filename*=UTF-8''transcript-v1.md",
          'x-content-sha256': sha256(MD_PRACTICE_V1),
          'cache-control': 'private, no-store',
        })
        res.end(MD_PRACTICE_V1)
        return
      }

      assert.equal(reqUrl.searchParams.get('targetType'), 'schedule_milestone')
      assert.equal(reqUrl.searchParams.get('parentScheduleId'), SCHEDULE_ID)
      assert.equal(reqUrl.searchParams.get('scheduleSnapshotId'), SNAPSHOT_ID)
      assert.equal(reqUrl.searchParams.get('milestoneId'), MILESTONE_M1)

      const tv = reqUrl.searchParams.get('transcriptVersion') ? Number(reqUrl.searchParams.get('transcriptVersion')) : 2
      const bytes = (studentExternalId === 'org/stu-withdrawn' || sessionId === 'case-collision-001')
        ? MD_V1
        : (tv === 1 ? MD_V1 : MD_V2)
      const expectedHash = sha256(bytes)
      const bodyBytes = faultMode.tamperTranscriptBytes ? Buffer.from('TAMPERED_MD_BYTES', 'utf8') : bytes
      res.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': `attachment; filename*=UTF-8''transcript-v${tv}.md`,
        'x-content-sha256': expectedHash,
        'cache-control': 'private, no-store',
      })
      res.end(bodyBytes)
      return
    }

    const fileMatch = /^\/v1\/teacher\/process-records\/milestones\/([^/]+)\/files\/([^/]+)\/content$/.exec(pathname)
    if (req.method === 'GET' && fileMatch) {
      const milestoneId = fileMatch[1]
      const fileObjectId = fileMatch[2]
      const studentExternalId = reqUrl.searchParams.get('studentExternalId')
      const sessionId = reqUrl.searchParams.get('sessionId')
      assert.ok(studentExternalId, 'studentExternalId query param must be present')
      assert.ok(sessionId, 'sessionId query param must be present')
      assert.equal(reqUrl.searchParams.get('milestoneId'), milestoneId)

      const stored = fileStore.get(fileObjectId)
      if (!stored) {
        return sendJson(res, 404, {
          code: 'PROCESS_RECORD_TARGET_NOT_FOUND',
          message: '文件不存在',
          traceId: '0198bb5d-87f0-7000-8000-000000000916',
        })
      }

      const resourceVersion = reqUrl.searchParams.get('resourceVersion')
      const includeHistory = reqUrl.searchParams.get('includeHistory') === 'true'
      if (resourceVersion) {
        if (stored.versionNo !== Number(resourceVersion)) {
          return sendJson(res, 404, {
            code: 'PROCESS_RECORD_TARGET_NOT_FOUND',
            message: '指定版本附件不存在',
            traceId: '0198bb5d-87f0-7000-8000-000000000917',
          })
        }
      }
      else if (!includeHistory && (!stored.isLatest || !stored.isActive)) {
        return sendJson(res, 404, {
          code: 'PROCESS_RECORD_TARGET_NOT_FOUND',
          message: '非活跃附件默认禁止拉取',
          traceId: '0198bb5d-87f0-7000-8000-000000000918',
        })
      }

      const dispositionName = faultMode.traversalDisposition
        ? encodeURIComponent('../evil')
        : encodeURIComponent(stored.fileName)
      const bodyBytes = faultMode.tamperAttachmentBytes && fileObjectId === FILE_NOTES_V1
        ? Buffer.from('TAMPERED_ATTACHMENT_PAYLOAD', 'utf8')
        : stored.bytes

      res.writeHead(200, {
        'content-type': stored.mimeType,
        'content-disposition': `attachment; filename*=UTF-8''${dispositionName}`,
        'x-content-sha256': sha256(stored.bytes),
        'cache-control': 'private, no-store',
      })
      res.end(bodyBytes)
      return
    }

    const resolveMatch = /^\/v1\/teacher\/process-records\/milestones\/([^/]+)\/resolve-path$/.exec(pathname)
    if (req.method === 'POST' && resolveMatch) {
      const milestoneId = resolveMatch[1]
      const parsedBody = JSON.parse(bodyText)
      assert.equal(parsedBody.target.milestoneId, milestoneId)
      assert.equal(parsedBody.studentExternalId, 'org/stu-a')
      assert.equal(parsedBody.sessionId, 'agent/2026:001')

      const ref = parsedBody.reference
      if (ref === 'docs/diagram.png') {
        const activeDiagram = resourcesAllStuA[0]
        return sendJson(res, 200, {
          code: 'OK',
          message: 'success',
          data: {
            schemaVersion: 1,
            target: m1Target,
            studentExternalId: parsedBody.studentExternalId,
            sessionId: parsedBody.sessionId,
            matchStatus: 'resolved',
            matchType: 'exact_source_path',
            fileObjectId: activeDiagram.fileObjectId,
            resourceVersionNo: activeDiagram.versionNo,
            sourcePath: activeDiagram.sourcePath,
            normalizedPath: activeDiagram.normalizedPath,
            fileName: activeDiagram.fileName,
            contentSha256: activeDiagram.contentSha256,
            mimeType: activeDiagram.mimeType,
            fileSize: activeDiagram.fileSize,
            downloadPath: `/v1/teacher/process-records/milestones/${milestoneId}/files/${activeDiagram.fileObjectId}/content?targetType=schedule_milestone&parentScheduleId=${SCHEDULE_ID}&scheduleSnapshotId=${SNAPSHOT_ID}&studentExternalId=org%2Fstu-a&sessionId=agent%2F2026%3A001`,
            candidates: [
              {
                fileObjectId: activeDiagram.fileObjectId,
                resourceVersionNo: activeDiagram.versionNo,
                matchType: 'exact_source_path',
                sourcePath: activeDiagram.sourcePath,
                normalizedPath: activeDiagram.normalizedPath,
                fileName: activeDiagram.fileName,
                contentSha256: activeDiagram.contentSha256,
                mimeType: activeDiagram.mimeType,
                fileSize: activeDiagram.fileSize,
              },
            ],
          },
          traceId: '0198bb5d-87f0-7000-8000-000000000919',
        })
      }

      if (ref === 'report.md') {
        const cands = [resourcesAllStuA[4], resourcesAllStuA[5]].map(r => ({
          fileObjectId: r.fileObjectId,
          resourceVersionNo: r.versionNo,
          matchType: 'file_name',
          sourcePath: r.sourcePath,
          normalizedPath: r.normalizedPath,
          fileName: r.fileName,
          contentSha256: r.contentSha256,
          mimeType: r.mimeType,
          fileSize: r.fileSize,
        }))
        return sendJson(res, 200, {
          code: 'OK',
          message: 'success',
          data: {
            schemaVersion: 1,
            target: m1Target,
            studentExternalId: parsedBody.studentExternalId,
            sessionId: parsedBody.sessionId,
            matchStatus: 'ambiguous',
            matchType: 'file_name',
            candidates: cands,
          },
          traceId: '0198bb5d-87f0-7000-8000-000000000920',
        })
      }

      // Neither inactive files (old/legacy.txt) nor cross-session/cross-milestone files fall back.
      return sendJson(res, 200, {
        code: 'OK',
        message: 'success',
        data: {
          schemaVersion: 1,
          target: m1Target,
          studentExternalId: parsedBody.studentExternalId,
          sessionId: parsedBody.sessionId,
          matchStatus: 'unresolved',
          matchType: null,
          candidates: [],
        },
        traceId: '0198bb5d-87f0-7000-8000-000000000921',
      })
    }

    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not Found', traceId: '0198bb5d-87f0-7000-8000-000000000999' })
  })

  return {
    server,
    requests,
    faultMode,
    ids: {
      SCHEDULE_ID,
      SNAPSHOT_ID,
      MILESTONE_M1,
      MILESTONE_M_OTHER,
      OTHER_SCHEDULE_ID,
      OTHER_SNAPSHOT_ID,
      CHECKLIST_ID,
      PRACTICE_TASK_ID,
      PRACTICE_SNAPSHOT_ID,
      PRACTICE_MILESTONE_P1,
      FILE_DIAGRAM_V1,
      FILE_DIAGRAM_V2,
      FILE_NOTES_V1,
      FILE_LEGACY_INACTIVE,
      FILE_PRACTICE_LOG,
      FILE_README_UPPER,
      FILE_README_LOWER,
      FILE_DOUBLE_DOT,
    },
    targets: {
      m1Target,
      otherTarget,
      p1Target,
    },
    blobs: {
      MD_V1,
      MD_V2,
      MD_PRACTICE_V1,
      BYTES_DIAGRAM_V1,
      BYTES_DIAGRAM_V2,
      BYTES_NOTES_V1,
      BYTES_LEGACY_V1,
      BYTES_REPORT_A,
      BYTES_REPORT_B,
      BYTES_PRACTICE_LOG,
      BYTES_README_UPPER,
      BYTES_README_LOWER,
      BYTES_DOUBLE_DOT,
    },
    async start() {
      await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
      const port = server.address().port
      return `http://127.0.0.1:${port}`
    },
    stop() {
      server.closeAllConnections?.()
      server.close()
    },
  }
}

describe('if-teacher-process-reader JSO-409 read-only workflow', { concurrency: false }, () => {
  test('Scenario 1: targets list -> sessions list (no drafts) -> default pull latest .md v2 + active files with full closure & SHA-256', async () => {
    await withEnv(async (dir) => {
      const mock = createTeacherProcessMockServer()
      const baseUrl = await mock.start()
      process.env.XAI_TEACHER_PROCESS_CMS_URL = baseUrl

      await saveSession('xai-teacher-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      const readScript = join(dirname(dirname(fileURLToPath(import.meta.url))), 'scripts', 'read.mjs')

      try {
        // 1. targets list (all + onlyOpen + practice_milestone)
        const { stdout: targetsStdout } = await execFileAsync(process.execPath, [readScript, 'targets', 'list', '--json'], {
          encoding: 'utf8',
          env: process.env,
        })
        const targetsRes = JSON.parse(targetsStdout)
        assert.equal(targetsRes.ok, true)
        assert.equal(targetsRes.role, 'teacher')
        assert.equal(targetsRes.summary.courseScheduleCount, 1)
        assert.equal(targetsRes.summary.practiceChecklistCount, 1)
        assert.equal(targetsRes.summary.practiceTaskCount, 1)
        assert.equal(targetsRes.summary.totalMilestones, 3)

        const { stdout: openTargetsStdout } = await execFileAsync(process.execPath, [
          readScript,
          'targets',
          'list',
          '--only-open',
          '--target-type',
          'schedule_milestone',
          '--json',
        ], { encoding: 'utf8', env: process.env })
        const openTargetsRes = JSON.parse(openTargetsStdout)
        assert.equal(openTargetsRes.courseSchedules[0].milestones.length, 1)
        assert.equal(openTargetsRes.practiceChecklists.length, 0)

        // 2. sessions list on M1 (lightweight summaries only, no draft_only Student B, no content downloaded)
        const { stdout: sessionsStdout } = await execFileAsync(process.execPath, [
          readScript,
          'sessions',
          'list',
          '--target',
          JSON.stringify(mock.targets.m1Target),
          '--student',
          'org/stu-a',
          '--source-type',
          'skill_upload',
          '--updated-after',
          '2026-12-01T00:00:00.000Z',
          '--limit',
          '10',
          '--json',
        ], { encoding: 'utf8', env: process.env })
        const sessionsRes = JSON.parse(sessionsStdout)
        assert.equal(sessionsRes.ok, true)
        assert.equal(sessionsRes.items.length, 1)
        assert.equal(sessionsRes.items[0].sessionId, 'agent/2026:001')
        assert.equal(sessionsRes.items[0].lifecycleState, 'published')
        assert.equal(sessionsRes.items[0].latestTranscriptVersionNo, 2)

        // 3. default pull on M1 for Student A
        const outDir = join(dir, 'pull-latest')
        const { stdout: pullStdout } = await execFileAsync(process.execPath, [
          readScript,
          'pull',
          '--target',
          JSON.stringify(mock.targets.m1Target),
          '--student',
          'org/stu-a',
          '--session-id',
          'agent/2026:001',
          '--out-dir',
          outDir,
          '--json',
        ], { encoding: 'utf8', env: process.env })
        const pullRes = JSON.parse(pullStdout)
        assert.equal(pullRes.ok, true)
        assert.equal(pullRes.transcript.versionNo, 2)
        assert.equal(pullRes.transcript.verifiedSha256, true)
        assert.equal(pullRes.resources.length, 4) // only active latest: diagram v2, summary, report a, report b

        // 1:1 exact bytes of .md v2
        const writtenMd = readFileSync(pullRes.transcriptPath)
        assert.equal(Buffer.compare(writtenMd, mock.blobs.MD_V2), 0)

        // Manifest & active files written and verified; inactive legacy file excluded
        const manifest = JSON.parse(readFileSync(pullRes.manifestPath, 'utf8'))
        assert.equal(manifest.transcript.versionNo, 2)
        assert.equal(manifest.resources.some(r => r.fileObjectId === mock.ids.FILE_LEGACY_INACTIVE), false)
        assert.equal(manifest.resources.some(r => r.fileObjectId === mock.ids.FILE_DIAGRAM_V1), false)
        const diagramEntry = manifest.resources.find(r => r.fileObjectId === mock.ids.FILE_DIAGRAM_V2)
        assert.ok(diagramEntry)
        assert.equal(Buffer.compare(readFileSync(join(outDir, diagramEntry.localPath)), mock.blobs.BYTES_DIAGRAM_V2), 0)

        // Every request kept sessionId & studentExternalId out of URL path and carried full closure query params
        for (const reqInfo of mock.requests) {
          assert.equal(reqInfo.pathname.includes('agent/2026:001'), false)
          assert.equal(reqInfo.pathname.includes('org/stu-a'), false)
          assert.equal(reqInfo.authorization, `Bearer ${SECRET_TOKEN_1}`)
        }

        // 4. practice_milestone pull via decomposed flags + partial --milestone-id lookup
        const pOutDir = join(dir, 'pull-practice')
        const { stdout: pracPullStdout } = await execFileAsync(process.execPath, [
          readScript,
          'pull',
          '--milestone-id',
          mock.ids.PRACTICE_MILESTONE_P1,
          '--student',
          'org/stu-a',
          '--session-id',
          'prac-001',
          '--out-dir',
          pOutDir,
          '--json',
        ], { encoding: 'utf8', env: process.env })
        const pracPullRes = JSON.parse(pracPullStdout)
        assert.equal(pracPullRes.ok, true)
        assert.equal(Buffer.compare(readFileSync(pracPullRes.transcriptPath), mock.blobs.MD_PRACTICE_V1), 0)
        assert.equal(
          Buffer.compare(readFileSync(join(pOutDir, pracPullRes.resources[0].localPath)), mock.blobs.BYTES_PRACTICE_LOG),
          0,
        )
      }
      finally {
        mock.stop()
      }
    })
  })

  test('Scenario 2: historical --transcript-version / --resource-version / --include-history pull and three-state resolve-file', async () => {
    await withEnv(async (dir) => {
      const mock = createTeacherProcessMockServer()
      const baseUrl = await mock.start()
      process.env.XAI_TEACHER_PROCESS_CMS_URL = baseUrl

      await saveSession('xai-teacher-process', {
        accessToken: SECRET_TOKEN_1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })

      const readScript = join(dirname(dirname(fileURLToPath(import.meta.url))), 'scripts', 'read.mjs')

      try {
        // 1. Historical v1 transcript + v1 resource version
        const histV1Dir = join(dir, 'pull-hist-v1')
        const { stdout: histV1Out } = await execFileAsync(process.execPath, [
          readScript,
          'pull',
          '--target-type',
          'schedule_milestone',
          '--schedule-id',
          mock.ids.SCHEDULE_ID,
          '--snapshot-id',
          mock.ids.SNAPSHOT_ID,
          '--milestone-id',
          mock.ids.MILESTONE_M1,
          '--student',
          'org/stu-a',
          '--session-id',
          'agent/2026:001',
          '--transcript-version',
          '1',
          '--resource-version',
          '1',
          '--out-dir',
          histV1Dir,
          '--json',
        ], { encoding: 'utf8', env: process.env })
        const histV1 = JSON.parse(histV1Out)
        assert.equal(histV1.ok, true)
        assert.equal(histV1.transcript.versionNo, 1)
        assert.equal(Buffer.compare(readFileSync(histV1.transcriptPath), mock.blobs.MD_V1), 0)
        const v1Diagram = histV1.resources.find(r => r.fileObjectId === mock.ids.FILE_DIAGRAM_V1)
        assert.ok(v1Diagram)
        assert.equal(Buffer.compare(readFileSync(join(histV1Dir, v1Diagram.localPath)), mock.blobs.BYTES_DIAGRAM_V1), 0)

        // 2. --include-history downloads both v1/v2 and inactive files into non-colliding paths
        const fullHistDir = join(dir, 'pull-include-history')
        const { stdout: fullHistOut } = await execFileAsync(process.execPath, [
          readScript,
          'pull',
          '--target',
          JSON.stringify(mock.targets.m1Target),
          '--student',
          'org/stu-a',
          '--session-id',
          'agent/2026:001',
          '--include-history',
          '--out-dir',
          fullHistDir,
          '--json',
        ], { encoding: 'utf8', env: process.env })
        const fullHist = JSON.parse(fullHistOut)
        assert.equal(fullHist.ok, true)
        assert.equal(fullHist.resources.length, 6)
        const legacyItem = fullHist.resources.find(r => r.fileObjectId === mock.ids.FILE_LEGACY_INACTIVE)
        assert.ok(legacyItem)
        assert.equal(legacyItem.isActive, false)
        assert.equal(Buffer.compare(readFileSync(join(fullHistDir, legacyItem.localPath)), mock.blobs.BYTES_LEGACY_V1), 0)

        // 3. Three-state resolve-file: resolved / ambiguous (no default) / unresolved (no fallback)
        const { stdout: resolvedOut } = await execFileAsync(process.execPath, [
          readScript,
          'resolve-file',
          '--target',
          JSON.stringify(mock.targets.m1Target),
          '--student',
          'org/stu-a',
          '--session-id',
          'agent/2026:001',
          '--reference',
          'docs/diagram.png',
          '--json',
        ], { encoding: 'utf8', env: process.env })
        const resolved = JSON.parse(resolvedOut)
        assert.equal(resolved.ok, true)
        assert.equal(resolved.matchStatus, 'resolved')
        assert.equal(resolved.fileObjectId, mock.ids.FILE_DIAGRAM_V2)
        assert.match(resolved.downloadPath, /^\/v1\/teacher\/process-records\/milestones\//)

        const { stdout: ambiguousOut } = await execFileAsync(process.execPath, [
          readScript,
          'resolve-file',
          '--target',
          JSON.stringify(mock.targets.m1Target),
          '--student',
          'org/stu-a',
          '--session-id',
          'agent/2026:001',
          '--reference',
          'report.md',
          '--json',
        ], { encoding: 'utf8', env: process.env })
        const ambiguous = JSON.parse(ambiguousOut)
        assert.equal(ambiguous.ok, true)
        assert.equal(ambiguous.matchStatus, 'ambiguous')
        assert.equal(ambiguous.candidates.length, 2)
        assert.equal(ambiguous.fileObjectId, undefined)
        assert.equal(ambiguous.downloadPath, undefined)

        const { stdout: unresolvedOut } = await execFileAsync(process.execPath, [
          readScript,
          'resolve-file',
          '--target',
          JSON.stringify(mock.targets.m1Target),
          '--student',
          'org/stu-a',
          '--session-id',
          'agent/2026:001',
          '--reference',
          'old/legacy.txt',
          '--json',
        ], { encoding: 'utf8', env: process.env })
        const unresolved = JSON.parse(unresolvedOut)
        assert.equal(unresolved.ok, true)
        assert.equal(unresolved.matchStatus, 'unresolved')
        assert.equal(unresolved.matchType, null)
        assert.deepEqual(unresolved.candidates, [])
      }
      finally {
        mock.stop()
      }
    })
  })

  test('Scenario 3: withdrawn student auditable, 401/403/404 never create --out-dir, anti-tamper & traversal cleanup, read-only guardrails', async () => {
    await withEnv(async (dir) => {
      const mock = createTeacherProcessMockServer()
      const baseUrl = await mock.start()
      process.env.XAI_TEACHER_PROCESS_CMS_URL = baseUrl

      const readScript = join(dirname(dirname(fileURLToPath(import.meta.url))), 'scripts', 'read.mjs')

      try {
        // 1. Unauthenticated (--no-login) pull -> fails and does NOT create --out-dir
        const unauthOutDir = join(dir, 'unauth-out')
        await assert.rejects(
          () => execFileAsync(process.execPath, [
            readScript,
            'pull',
            '--target',
            JSON.stringify(mock.targets.m1Target),
            '--student',
            'org/stu-a',
            '--session-id',
            'agent/2026:001',
            '--out-dir',
            unauthOutDir,
            '--no-login',
            '--json',
          ], { encoding: 'utf8', env: process.env }),
          (err) => {
            const parsed = JSON.parse(err.stdout)
            assert.equal(parsed.ok, false)
            assert.equal(parsed.code, 'unauthenticated')
            return true
          },
        )
        assert.equal(existsSync(unauthOutDir), false)

        await saveSession('xai-teacher-process', {
          accessToken: SECRET_TOKEN_1,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        })

        // 2. Withdrawn student published records remain auditable
        const withdrawnDir = join(dir, 'withdrawn-out')
        const { stdout: withdrawnOut } = await execFileAsync(process.execPath, [
          readScript,
          'pull',
          '--target',
          JSON.stringify(mock.targets.m1Target),
          '--student',
          'org/stu-withdrawn',
          '--session-id',
          'dropped-stu-001',
          '--out-dir',
          withdrawnDir,
          '--json',
        ], { encoding: 'utf8', env: process.env })
        const withdrawnRes = JSON.parse(withdrawnOut)
        assert.equal(withdrawnRes.ok, true)
        assert.equal(Buffer.compare(readFileSync(withdrawnRes.transcriptPath), mock.blobs.MD_V1), 0)

        // 3. 403 on M_other -> fails and does NOT create --out-dir
        const forbiddenOutDir = join(dir, 'forbidden-out')
        await assert.rejects(
          () => execFileAsync(process.execPath, [
            readScript,
            'pull',
            '--target',
            JSON.stringify(mock.targets.otherTarget),
            '--student',
            'org/stu-a',
            '--session-id',
            'agent/2026:001',
            '--out-dir',
            forbiddenOutDir,
            '--json',
          ], { encoding: 'utf8', env: process.env }),
          (err) => {
            const parsed = JSON.parse(err.stdout)
            assert.equal(parsed.ok, false)
            assert.equal(parsed.code, 'forbidden')
            return true
          },
        )
        assert.equal(existsSync(forbiddenOutDir), false)

        // 4. 404 on unknown session -> fails and does NOT create --out-dir
        const notFoundOutDir = join(dir, 'notfound-out')
        await assert.rejects(
          () => execFileAsync(process.execPath, [
            readScript,
            'pull',
            '--target',
            JSON.stringify(mock.targets.m1Target),
            '--student',
            'org/stu-a',
            '--session-id',
            'missing-session',
            '--out-dir',
            notFoundOutDir,
            '--json',
          ], { encoding: 'utf8', env: process.env }),
          (err) => {
            const parsed = JSON.parse(err.stdout)
            assert.equal(parsed.ok, false)
            assert.equal(parsed.code, 'PROCESS_RECORD_TARGET_NOT_FOUND')
            return true
          },
        )
        assert.equal(existsSync(notFoundOutDir), false)

        // 5. Tampered transcript bytes -> fails and does NOT create --out-dir
        mock.faultMode.tamperTranscriptBytes = true
        const tamperedMdDir = join(dir, 'tampered-md-out')
        await assert.rejects(
          () => execFileAsync(process.execPath, [
            readScript,
            'pull',
            '--target',
            JSON.stringify(mock.targets.m1Target),
            '--student',
            'org/stu-a',
            '--session-id',
            'agent/2026:001',
            '--out-dir',
            tamperedMdDir,
            '--json',
          ], { encoding: 'utf8', env: process.env }),
          (err) => {
            const parsed = JSON.parse(err.stdout)
            assert.equal(parsed.ok, false)
            assert.equal(parsed.code, 'sha256_mismatch')
            return true
          },
        )
        assert.equal(existsSync(tamperedMdDir), false)
        mock.faultMode.tamperTranscriptBytes = false

        // 6. Tampered attachment bytes -> fails and cleans up ALL residual files & --out-dir
        mock.faultMode.tamperAttachmentBytes = true
        const tamperedAttDir = join(dir, 'tampered-att-out')
        await assert.rejects(
          () => execFileAsync(process.execPath, [
            readScript,
            'pull',
            '--target',
            JSON.stringify(mock.targets.m1Target),
            '--student',
            'org/stu-a',
            '--session-id',
            'agent/2026:001',
            '--out-dir',
            tamperedAttDir,
            '--json',
          ], { encoding: 'utf8', env: process.env }),
          (err) => {
            const parsed = JSON.parse(err.stdout)
            assert.equal(parsed.ok, false)
            assert.equal(parsed.code, 'sha256_mismatch')
            return true
          },
        )
        assert.equal(existsSync(tamperedAttDir), false)
        mock.faultMode.tamperAttachmentBytes = false

        // 7. Path traversal via resource.fileName / relative normalizedPath / Content-Disposition '../evil'
        for (const modeKey of ['traversalResourceFileName', 'traversalRelativeNormalizedPath', 'traversalDisposition']) {
          mock.faultMode[modeKey] = true
          const travDir = join(dir, `trav-${modeKey}`)
          await assert.rejects(
            () => execFileAsync(process.execPath, [
              readScript,
              'pull',
              '--target',
              JSON.stringify(mock.targets.m1Target),
              '--student',
              'org/stu-a',
              '--session-id',
              'agent/2026:001',
              '--out-dir',
              travDir,
              '--json',
            ], { encoding: 'utf8', env: process.env }),
            (err) => {
              const parsed = JSON.parse(err.stdout)
              assert.equal(parsed.ok, false)
              assert.equal(parsed.code, 'security')
              return true
            },
          )
          assert.equal(existsSync(travDir), false)
          assert.equal(existsSync(join(dir, 'evil')), false)
          mock.faultMode[modeKey] = false
        }

        // 8. Symlink escape inside pre-existing --out-dir is blocked
        const escapedOutside = join(dir, 'outside-secret')
        mkdirSync(escapedOutside, { recursive: true })
        const preExistingOut = join(dir, 'symlink-trap-out')
        mkdirSync(preExistingOut, { recursive: true })
        symlinkSync(escapedOutside, join(preExistingOut, 'files'))
        await assert.rejects(
          () => execFileAsync(process.execPath, [
            readScript,
            'pull',
            '--target',
            JSON.stringify(mock.targets.m1Target),
            '--student',
            'org/stu-a',
            '--session-id',
            'agent/2026:001',
            '--out-dir',
            preExistingOut,
            '--json',
          ], { encoding: 'utf8', env: process.env }),
          (err) => {
            const parsed = JSON.parse(err.stdout)
            assert.equal(parsed.ok, false)
            assert.equal(parsed.code, 'security')
            return true
          },
        )
        assert.equal(existsSync(join(escapedOutside, 'v2')), false)
        assert.equal(existsSync(join(preExistingOut, 'transcript-v2.md')), false)

        // 9. Raw stream (executeRawRequest) 401 retry once succeeds cleanly + case-insensitive collision guard
        const reqOffset = mock.requests.length
        mock.faultMode.requireRawReloginOnTranscript = true
        const retryDir = join(dir, 'raw-retry-out')
        const rawRetryRes = await dispatch({
          ...parseArgs([
            'pull',
            '--target',
            JSON.stringify(mock.targets.m1Target),
            '--student',
            'org/stu-a',
            '--session-id',
            'case-collision-001',
            '--out-dir',
            retryDir,
          ]),
          fetchFn: async (url, init) => {
            if (String(url) === 'http://127.0.0.1:8000/api/login/oauth/access_token') {
              return jsonResponse({ access_token: SECRET_TOKEN_2, expires_in: 3600 })
            }
            return fetch(url, init)
          },
          openBrowserFn: async (authorizeUrl) => {
            const parsed = new URL(authorizeUrl)
            const cb = new URL(parsed.searchParams.get('redirect_uri'))
            cb.searchParams.set('code', 'tch_retry_code')
            cb.searchParams.set('state', parsed.searchParams.get('state'))
            await fetch(cb.toString())
          },
          onPromptUrl: () => {},
        })
        assert.equal(rawRetryRes.transcript.verifiedSha256, true)

        // Verify executeRawRequest itself received 401 on /transcript with SECRET_TOKEN_1 and retried once with SECRET_TOKEN_2
        const transcriptCallsDuringRetry = mock.requests
          .slice(reqOffset)
          .filter(r => r.pathname.endsWith('/transcript'))
        assert.equal(transcriptCallsDuringRetry.length, 2)
        assert.equal(transcriptCallsDuringRetry[0].authorization, `Bearer ${SECRET_TOKEN_1}`)
        assert.equal(transcriptCallsDuringRetry[1].authorization, `Bearer ${SECRET_TOKEN_2}`)
        assert.equal((await getSession('xai-teacher-process')).accessToken, SECRET_TOKEN_2)

        // Verify case-insensitive APFS/NTFS safe distinct paths for README.md vs readme.md + double-dot v1..v2.diff
        const upperItem = rawRetryRes.resources.find(r => r.fileObjectId === mock.ids.FILE_README_UPPER)
        const lowerItem = rawRetryRes.resources.find(r => r.fileObjectId === mock.ids.FILE_README_LOWER)
        const doubleDotItem = rawRetryRes.resources.find(r => r.fileObjectId === mock.ids.FILE_DOUBLE_DOT)
        assert.ok(upperItem && lowerItem && doubleDotItem)
        assert.notEqual(upperItem.localPath.toLowerCase(), lowerItem.localPath.toLowerCase())
        assert.equal(Buffer.compare(readFileSync(join(retryDir, upperItem.localPath)), mock.blobs.BYTES_README_UPPER), 0)
        assert.equal(Buffer.compare(readFileSync(join(retryDir, lowerItem.localPath)), mock.blobs.BYTES_README_LOWER), 0)
        assert.equal(Buffer.compare(readFileSync(join(retryDir, doubleDotItem.localPath)), mock.blobs.BYTES_DOUBLE_DOT), 0)
        mock.faultMode.requireRawReloginOnTranscript = false

        // Also test standalone executeRawRequest 401 -> clearSession -> loginProject -> retry 1x directly
        await saveSession('xai-teacher-process', {
          accessToken: SECRET_TOKEN_1,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        })
        mock.faultMode.requireRawReloginOnTranscript = true
        const rawReqOffset = mock.requests.length
        const rawRes = await executeRawRequest({
          path: `/v1/teacher/process-records/milestones/${mock.ids.MILESTONE_M1}/transcript?targetType=schedule_milestone&parentScheduleId=${mock.ids.SCHEDULE_ID}&scheduleSnapshotId=${mock.ids.SNAPSHOT_ID}&milestoneId=${mock.ids.MILESTONE_M1}&studentExternalId=org%2Fstu-withdrawn&sessionId=dropped-stu-001`,
          fetchFn: async (url, init) => {
            if (String(url) === 'http://127.0.0.1:8000/api/login/oauth/access_token') {
              return jsonResponse({ access_token: SECRET_TOKEN_2, expires_in: 3600 })
            }
            return fetch(url, init)
          },
          openBrowserFn: async (authorizeUrl) => {
            const parsed = new URL(authorizeUrl)
            const cb = new URL(parsed.searchParams.get('redirect_uri'))
            cb.searchParams.set('code', 'tch_raw_direct_code')
            cb.searchParams.set('state', parsed.searchParams.get('state'))
            await fetch(cb.toString())
          },
          onPromptUrl: () => {},
        })
        const standaloneTranscriptCalls = mock.requests
          .slice(rawReqOffset)
          .filter(r => r.pathname.endsWith('/transcript'))
        assert.equal(standaloneTranscriptCalls.length, 2)
        assert.equal(standaloneTranscriptCalls[0].authorization, `Bearer ${SECRET_TOKEN_1}`)
        assert.equal(standaloneTranscriptCalls[1].authorization, `Bearer ${SECRET_TOKEN_2}`)
        assert.equal(rawRes.headers.get('x-content-sha256'), sha256(mock.blobs.MD_V1))
        assert.equal(Buffer.compare(rawRes.bytes, mock.blobs.MD_V1), 0)
        mock.faultMode.requireRawReloginOnTranscript = false

        // 10. Read-only & non-aggregation guardrails: help has zero write/delete commands and write verbs are rejected
        const helpOut = await dispatch(parseArgs(['--help']))
        assert.match(helpOut.help, /纯只读/)
        for (const cmd of ['upload', 'commit', 'commits', 'draft', 'drafts', 'delete', 'remove', 'rm', 'write', 'submit', 'discard']) {
          assert.equal(new RegExp(`\\bread\\.mjs\\s+${cmd}\\b`).test(helpOut.help), false)
          assert.throws(() => parseArgs([cmd]), { code: 'invalid_input' })
        }
        await assert.rejects(
          () => dispatch(parseArgs(['sessions', 'list', '--schedule-id', mock.ids.SCHEDULE_ID])),
          { code: 'PROCESS_RECORD_TARGET_INVALID' },
        )
        await assert.rejects(
          () => dispatch(parseArgs(['sessions', 'list', '--practice-checklist-id', mock.ids.CHECKLIST_ID])),
          { code: 'PROCESS_RECORD_TARGET_INVALID' },
        )
        assert.throws(
          () => parseArgs(['sessions', 'list', '--milestone-id', mock.ids.MILESTONE_M1, '--submission-id', 'sub-1']),
          { code: 'PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN' },
        )
        assert.throws(
          () => parseArgs(['pull', '--course-report', '--milestone-id', mock.ids.MILESTONE_M1]),
          { code: 'PROCESS_RECORD_TARGET_INVALID' },
        )
        // 11. Human-readable text output for targets list / sessions list / pull / resolve-file (without --json)
        const { stdout: textTargets } = await execFileAsync(process.execPath, [readScript, 'targets', 'list'], {
          encoding: 'utf8',
          env: process.env,
        })
        assert.match(textTargets, /课程日程/)
        assert.match(textTargets, /V1\.3 实践清单/)

        const { stdout: textSessions } = await execFileAsync(process.execPath, [
          readScript,
          'sessions',
          'list',
          '--target',
          JSON.stringify(mock.targets.m1Target),
        ], { encoding: 'utf8', env: process.env })
        assert.match(textSessions, /已发布过程会话列表/)

        const { stdout: textResolve } = await execFileAsync(process.execPath, [
          readScript,
          'resolve-file',
          '--target',
          JSON.stringify(mock.targets.m1Target),
          '--student',
          'org/stu-a',
          '--session-id',
          'agent/2026:001',
          '--reference',
          'report.md',
        ], { encoding: 'utf8', env: process.env })
        assert.match(textResolve, /\[ambiguous · 命中 2 个候选/)

        const textPullDir = join(dir, 'text-pull-out')
        const { stdout: textPull } = await execFileAsync(process.execPath, [
          readScript,
          'pull',
          '--target',
          JSON.stringify(mock.targets.m1Target),
          '--student',
          'org/stu-withdrawn',
          '--session-id',
          'dropped-stu-001',
          '--out-dir',
          textPullDir,
        ], { encoding: 'utf8', env: process.env })
        assert.match(textPull, /\[过程记录只读拉取完成\]/)
      }
      finally {
        mock.stop()
      }
    })
  })
})
