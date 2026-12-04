import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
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
import { dispatch, parseArgs } from '../scripts/read.mjs'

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
