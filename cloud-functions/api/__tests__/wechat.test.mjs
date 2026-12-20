/**
 * 微信登录 / 昵称 / 评论归属的 API 集成测试（不连真实 Supabase 或微信）。
 *
 * 在本地起一个只实现本项目用到行为的假 PostgREST，假微信 jscode2session，
 * 然后请求真正的 Express app。验证的是 HTTP 契约、身份隔离、幂等与错误映射；
 * 真实数据库迁移 / 真实 wx.login / 真机仍需上线前另行验证（见 README）。
 */
import test, { before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

const realFetch = globalThis.fetch
let mockDb
let nextId = 1
let wechatReply
let wechatCalls
let avatarBlobs
let avatarStoreFail
let appServer
let fakeSupabase
let baseUrl
let app

function newId() {
  return `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`
}

function json(res, status, body) {
  const text = body === undefined ? '' : JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(text) }),
  })
  res.end(text)
}

function pick(row, select) {
  if (!row || !select || select === '*') return row
  const out = {}
  for (const col of select.split(',')) {
    if (col in row) out[col] = row[col]
  }
  return out
}

function wantsObject(req) {
  return String(req.headers.accept || '').includes('application/vnd.pgrst.object+json')
}

function filtersFrom(url) {
  return [...url.searchParams.entries()].filter(([key]) => !['select', 'order', 'limit', 'offset', 'columns'].includes(key))
}

function matching(rows, url) {
  return rows.filter((row) =>
    filtersFrom(url).every(([key, value]) => {
      if (value.startsWith('eq.')) return String(row[key]) === value.slice(3)
      if (value.startsWith('in.(') && value.endsWith(')')) {
        const list = value.slice(4, -1).split(',').map((v) => v.replace(/^"|"$/g, ''))
        return list.includes(String(row[key]))
      }
      if (value === 'is.null') return row[key] === null || row[key] === undefined
      throw new Error(`fake PostgREST: unsupported filter ${key}=${value}`)
    }),
  )
}

function postgrestError(res, status, code, message) {
  json(res, status, { code, message, details: null, hint: null })
}

async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : null
}

async function handleFakeSupabase(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1')
  const table = url.pathname.split('/').pop()
  const rows = mockDb[table]
  if (!rows) return postgrestError(res, 404, '404', `unknown table ${table}`)
  const select = url.searchParams.get('select') || '*'

  if (req.method === 'GET') {
    const data = matching(rows, url).map((r) => pick(r, select))
    if (wantsObject(req)) {
      if (data.length !== 1) return postgrestError(res, 406, 'PGRST116', 'JSON object requested, multiple (or no) rows returned')
      return json(res, 200, data[0])
    }
    return json(res, 200, data)
  }

  if (req.method === 'POST') {
    const input = await readJsonBody(req)
    const records = Array.isArray(input) ? input : [input]
    const created = []
    for (const record of records) {
      if (table === 'users') {
        if (record.wechat_openid && rows.some((r) => r.wechat_openid === record.wechat_openid)) {
          return postgrestError(res, 409, '23505', 'duplicate key value violates unique constraint "users_wechat_openid_key"')
        }
        if (record.github_id && rows.some((r) => r.github_id === record.github_id)) {
          return postgrestError(res, 409, '23505', 'duplicate key value violates unique constraint "users_github_id_key"')
        }
      }
      if (table === 'comments') {
        if (record.client_id && rows.some((r) => r.user_id === record.user_id && r.client_id === record.client_id)) {
          return postgrestError(res, 409, '23505', 'duplicate key value violates unique constraint "comments_client_id_unique"')
        }
        if (rows.some((r) => r.user_id === record.user_id && Date.now() - Date.parse(r.created_at) < 30_000)) {
          // 模拟数据库触发器的报错文本；API 应映射成 429 RATE_LIMITED。
          return postgrestError(res, 400, 'P0001', 'RATE_LIMITED')
        }
      }
      const row = {
        id: newId(),
        created_at: new Date().toISOString(),
        ...(table === 'users' ? { name: null, avatar_url: null, github_id: null, wechat_openid: null } : {}),
        ...record,
      }
      if (table === 'users' && row.github_id !== null) row.github_id = Number(row.github_id)
      rows.push(row)
      created.push(pick(row, select))
    }
    if (wantsObject(req)) return json(res, 201, created[0])
    return json(res, 201, created)
  }

  if (req.method === 'PATCH') {
    const patch = await readJsonBody(req)
    const targets = matching(rows, url)
    const updated = []
    for (const row of targets) {
      Object.assign(row, patch)
      updated.push(pick(row, select))
    }
    if (wantsObject(req)) {
      if (updated.length !== 1) return postgrestError(res, 406, 'PGRST116', 'JSON object requested, multiple (or no) rows returned')
      return json(res, 200, updated[0])
    }
    return json(res, 200, updated)
  }

  if (req.method === 'DELETE') {
    const targets = matching(rows, url)
    const index = rows
    const deleted = targets.map((r) => ({ ...r }))
    mockDb[table] = index.filter((r) => !targets.includes(r))
    if (select !== '*') return json(res, 200, deleted.map((r) => pick(r, select)))
    return json(res, 204)
  }

  return postgrestError(res, 405, '405', `unsupported method ${req.method}`)
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
}

before(async () => {
  mockDb = { users: [], comments: [], login_codes: [] }
  wechatCalls = []
  wechatReply = { openid: 'o-test-user-1', session_key: 'must-not-leak-or-store' }

  fakeSupabase = http.createServer((req, res) => {
    handleFakeSupabase(req, res).catch((err) => postgrestError(res, 500, 'FAKE', err.message))
  })
  await listen(fakeSupabase)

  Object.assign(process.env, {
    SUPABASE_URL: `http://127.0.0.1:${fakeSupabase.address().port}`,
    SUPABASE_SECRET_KEY: 'dummy-service-key',
    JWT_SECRET: 'dummy-jwt-secret-for-tests-only',
    SITE_URL: 'https://www.nognor.com',
    WECHAT_APPID: 'wx-test-appid',
    WECHAT_APP_SECRET: 'dummy-wechat-secret',
  })

  globalThis.fetch = async (input, init = {}) => {
    const href = typeof input === 'string' ? input : input.url
    const url = new URL(href)
    if (url.hostname === 'api.weixin.qq.com') {
      wechatCalls.push({ url, method: init.method || 'GET' })
      if (wechatReply.throwNetwork) throw new TypeError('simulated network failure')
      return new Response(JSON.stringify(wechatReply), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return realFetch(input, init)
  }

  const { setAvatarStoreForTests } = await import('../lib/avatars.js')
  avatarBlobs = new Map()
  setAvatarStoreForTests({
    async set(key, value) {
      if (avatarStoreFail) throw new Error('simulated blob outage')
      avatarBlobs.set(key, Buffer.from(value))
    },
    async get(key) {
      if (avatarStoreFail) throw new Error('simulated blob outage')
      const value = avatarBlobs.get(key)
      if (!value) return null
      return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
    },
    async delete(key) { avatarBlobs.delete(key) },
  })

  app = (await import('../[[default]].js')).default
  appServer = http.createServer(app)
  await listen(appServer)
  baseUrl = `http://127.0.0.1:${appServer.address().port}`
})

after(async () => {
  globalThis.fetch = realFetch
  await new Promise((resolve) => appServer?.close(resolve))
  await new Promise((resolve) => fakeSupabase?.close(resolve))
})

beforeEach(() => {
  mockDb.users.length = 0
  mockDb.comments.length = 0
  mockDb.login_codes.length = 0
  nextId = 1
  wechatCalls.length = 0
  wechatReply = { openid: 'o-test-user-1', session_key: 'must-not-leak-or-store' }
  avatarBlobs.clear()
  avatarStoreFail = false
})

async function call(path, { method = 'GET', body, token, headers = {} } = {}) {
  const res = await realFetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null, text }
}

async function login(openid = 'o-test-user-1') {
  wechatReply = { openid, session_key: 'must-not-leak-or-store' }
  const res = await call('/auth/wechat/login', { method: 'POST', body: { code: `code-${openid}` } })
  assert.equal(res.status, 200)
  return res.json
}

async function uploadAvatar(token, bytes, {
  field = 'avatar',
  filename = 'avatar.png',
  contentType = 'image/png',
} = {}) {
  const form = new FormData()
  if (field) form.append(field, new Blob([bytes], { type: contentType }), filename)
  const res = await realFetch(`${baseUrl}/auth/me/avatar`, {
    method: 'POST',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: form,
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null, text }
}

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

test('微信登录：code 换 openid，新用户入库，只回 token 和公开资料', async () => {
  const res = await call('/auth/wechat/login', { method: 'POST', body: { code: 'wx-one-time-code' } })
  assert.equal(res.status, 200)
  assert.match(res.json.token, /^[\w-]+\.[\w-]+\.[\w-]+$/)
  assert.deepEqual(res.json.user, { id: res.json.user.id, login: '微信用户', name: null, avatarUrl: null })
  assert.equal(mockDb.users.length, 1)
  const row = mockDb.users[0]
  assert.equal(row.wechat_openid, 'o-test-user-1')
  assert.equal(row.github_id, null)
  assert.equal(row.avatar_url, null)
  assert.equal(row.session_key, undefined)
  assert.equal(JSON.stringify(mockDb).includes('must-not-leak-or-store'), false)
  assert.equal(res.text.includes('o-test-user-1'), false)
  assert.equal(res.text.includes('must-not-leak-or-store'), false)
  assert.equal(res.text.includes('dummy-wechat-secret'), false)

  assert.equal(wechatCalls.length, 1)
  const upstream = wechatCalls[0].url
  assert.equal(upstream.pathname, '/sns/jscode2session')
  assert.equal(upstream.searchParams.get('appid'), 'wx-test-appid')
  assert.equal(upstream.searchParams.get('js_code'), 'wx-one-time-code')
  assert.equal(upstream.searchParams.get('secret'), 'dummy-wechat-secret')

  const { verifyToken } = await import('../lib/jwt.js')
  const payload = verifyToken(res.json.token, process.env.JWT_SECRET)
  assert.equal(payload.sub, row.id)
  assert.equal(payload.name, '')
})

test('同一个微信 openid 再次登录复用同一个用户，不重复插入', async () => {
  const first = await login('o-repeat')
  const second = await login('o-repeat')
  assert.equal(mockDb.users.length, 1)
  assert.equal(second.user.id, first.user.id)
})

test('无效请求 / 微信错误映射 / 缺配置，都不创建用户', async () => {
  let res = await call('/auth/wechat/login', { method: 'POST', body: { code: '' } })
  assert.equal(res.status, 400)
  assert.equal(res.json.error.code, 'INVALID')
  assert.equal(wechatCalls.length, 0)

  res = await call('/auth/wechat/login', { method: 'POST', body: { code: 'not valid with spaces' } })
  assert.equal(res.status, 400)
  assert.equal(wechatCalls.length, 0)

  wechatReply = { errcode: 40029, errmsg: 'invalid code' }
  res = await call('/auth/wechat/login', { method: 'POST', body: { code: 'expired-code' } })
  assert.equal(res.status, 401)
  assert.equal(res.json.error.code, 'INVALID')
  assert.equal(res.text.includes('dummy-wechat-secret'), false)
  assert.equal(res.text.includes('invalid code'), false)

  wechatReply = { errcode: -1, errmsg: 'system busy' }
  res = await call('/auth/wechat/login', { method: 'POST', body: { code: 'busy-code' } })
  assert.equal(res.status, 502)
  assert.equal(res.json.error.code, 'UPSTREAM')

  mockDb.users.length = 0
  const oldSecret = process.env.WECHAT_APP_SECRET
  delete process.env.WECHAT_APP_SECRET
  try {
    res = await call('/auth/wechat/login', { method: 'POST', body: { code: 'valid-code' } })
    assert.equal(res.status, 500)
    assert.equal(res.json.error.code, 'NOT_CONFIGURED')
    assert.equal(wechatCalls.length, 2)
  } finally {
    process.env.WECHAT_APP_SECRET = oldSecret
  }
  assert.equal(mockDb.users.length, 0)
})

test('昵称：1–24 码点、trim、禁控制字符/禁词；PUT/PATCH 都能改，/auth/me 与 token 都更新', async () => {
  const { token } = await login('o-name')
  let res = await call('/auth/me', { token })
  assert.equal(res.status, 200)
  assert.equal(res.json.user.name, null)

  for (const bad of ['', '   ', 'x'.repeat(25), '第一行\n第二行', '加微信领福利', '😀'.repeat(25)]) {
    res = await call('/auth/me', { method: 'PATCH', token, body: { name: bad } })
    assert.equal(res.status, 400, `should reject ${JSON.stringify(bad)}`)
  }
  assert.equal(mockDb.users[0].name, null)

  res = await call('/auth/me', { method: 'PUT', token, body: { name: '  Rongon 😀  ' } })
  assert.equal(res.status, 200)
  assert.equal(res.json.user.name, 'Rongon 😀')
  assert.equal(res.json.token.includes('.'), true)
  assert.equal(mockDb.users[0].name, 'Rongon 😀')
  const updatedToken = res.json.token
  const { verifyToken } = await import('../lib/jwt.js')
  assert.equal(verifyToken(updatedToken, process.env.JWT_SECRET).name, 'Rongon 😀')

  const fresh = await call('/auth/me', { token: updatedToken })
  assert.equal(fresh.json.user.name, 'Rongon 😀')
  const maxName = '😀'.repeat(24)
  res = await call('/auth/me', { method: 'PATCH', token: updatedToken, body: { name: maxName } })
  assert.equal(res.status, 200)
  assert.equal(res.json.user.name, maxName)
})

test('评论：微信用户必须先设昵称；用改名前旧 token 评论也回新昵称；幂等不重复', async () => {
  const first = await login('o-comment')
  let res = await call('/comments', {
    method: 'POST',
    token: first.token,
    body: { postSlug: 'hello-world', body: '你好', clientId: 'client-1' },
  })
  assert.equal(res.status, 400)
  assert.equal(res.json.error.code, 'NICKNAME_REQUIRED')
  assert.equal(mockDb.comments.length, 0)

  res = await call('/auth/me', { method: 'PATCH', token: first.token, body: { name: '阿龙' } })
  assert.equal(res.status, 200)

  // 故意继续用改名前签发的旧 token：服务端以 users.name 为准，不回显旧名。
  res = await call('/comments', {
    method: 'POST',
    token: first.token,
    body: { postSlug: 'hello-world', body: '第一梯队的评论', clientId: 'client-1' },
  })
  assert.equal(res.status, 201)
  assert.equal(res.json.comment.authorName, '阿龙')
  const commentId = res.json.comment.id
  assert.equal(mockDb.comments.length, 1)

  res = await call('/comments', {
    method: 'POST',
    token: first.token,
    body: { postSlug: 'hello-world', body: '第一梯队的评论', clientId: 'client-1' },
  })
  assert.equal(res.status, 200)
  assert.equal(res.json.comment.id, commentId)
  assert.equal(res.json.comment.authorName, '阿龙')
  assert.equal(mockDb.comments.length, 1)

  res = await call('/comments?post=hello-world')
  assert.equal(res.status, 200)
  assert.equal(res.json.comments.length, 1)
  assert.equal(res.json.comments[0].authorName, '阿龙')
})

test('微信账号之间评论隔离；自己的能删，别人的 403；删后不存在仍 403', async () => {
  const a = await login('o-user-a')
  const b = await login('o-user-b')
  assert.notEqual(a.user.id, b.user.id)
  for (const [account, name] of [[a, '甲'], [b, '乙']]) {
    const patched = await call('/auth/me', { method: 'PATCH', token: account.token, body: { name } })
    assert.equal(patched.status, 200)
  }
  let res = await call('/comments', {
    method: 'POST',
    token: a.token,
    body: { postSlug: 'hello-world', body: '甲的评论', clientId: 'same-client-id' },
  })
  assert.equal(res.status, 201)
  const id = res.json.comment.id

  res = await call(`/comments/${id}`, { method: 'DELETE', token: b.token })
  assert.equal(res.status, 403)
  assert.equal(res.json.error.code, 'FORBIDDEN')
  assert.equal(mockDb.comments.length, 1)

  res = await call(`/comments/${id}`, { method: 'DELETE', token: a.token })
  assert.equal(res.status, 204)
  assert.equal(mockDb.comments.length, 0)

  res = await call(`/comments/${id}`, { method: 'DELETE', token: a.token })
  assert.equal(res.status, 403)
})

test('GitHub 用户无 name 仍按 login 展示并可评论；不需要重设昵称', async () => {
  const { signToken } = await import('../lib/jwt.js')
  const row = {
    id: newId(),
    github_id: 12345,
    login: 'octocat',
    name: null,
    avatar_url: null,
    wechat_openid: null,
    created_at: new Date().toISOString(),
  }
  mockDb.users.push(row)
  const token = signToken({ sub: row.id, login: row.login, name: '' }, process.env.JWT_SECRET, 3600)
  const res = await call('/comments', {
    method: 'POST',
    token,
    body: { postSlug: 'hello-world', body: '来自网页端的评论', clientId: 'gh-1' },
  })
  assert.equal(res.status, 201)
  assert.equal(res.json.comment.authorName, 'octocat')
  assert.equal(mockDb.comments.length, 1)
})

test('未登录不能改昵称/发评论；CORS 预检允许 PUT 和 PATCH', async () => {
  let res = await call('/auth/me', { method: 'PATCH', body: { name: '无名' } })
  assert.equal(res.status, 401)
  res = await call('/comments', { method: 'POST', body: { postSlug: 'hello-world', body: 'x', clientId: 'x' } })
  assert.equal(res.status, 401)

  res = await call('/auth/me', {
    method: 'OPTIONS',
    headers: { origin: 'https://www.nognor.com', 'access-control-request-method': 'PATCH' },
  })
  assert.equal(res.status, 204)
  assert.match(res.headers.get('access-control-allow-methods'), /PATCH/)
  assert.match(res.headers.get('access-control-allow-methods'), /PUT/)
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://www.nognor.com')
})

test('60 秒内发第二条不同评论由数据库触发器拦截，映射为 429 RATE_LIMITED', async () => {
  const account = await login('o-rate')
  await call('/auth/me', { method: 'PATCH', token: account.token, body: { name: '慢一点' } })
  let res = await call('/comments', {
    method: 'POST',
    token: account.token,
    body: { postSlug: 'hello-world', body: '第一条', clientId: 'rate-1' },
  })
  assert.equal(res.status, 201)
  res = await call('/comments', {
    method: 'POST',
    token: account.token,
    body: { postSlug: 'hello-world', body: '第二条', clientId: 'rate-2' },
  })
  assert.equal(res.status, 429)
  assert.equal(res.json.error.code, 'RATE_LIMITED')
  assert.equal(mockDb.comments.length, 1)
})

test('头像上传：必须登录、字段名固定、只认真实图片内容且限制 2MB', async () => {
  let res = await uploadAvatar('', PNG_BYTES)
  assert.equal(res.status, 401)

  const account = await login('o-avatar-guard')
  res = await uploadAvatar(account.token, PNG_BYTES, { field: 'file' })
  assert.equal(res.status, 400)
  assert.equal(res.json.error.code, 'INVALID_UPLOAD')

  res = await uploadAvatar(account.token, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), {
    filename: 'evil.svg',
    contentType: 'image/svg+xml',
  })
  assert.equal(res.status, 415)
  assert.equal(res.json.error.code, 'UNSUPPORTED_AVATAR')
  assert.equal(avatarBlobs.size, 0)
  assert.equal(mockDb.users[0].avatar_url, null)

  const tooBig = Buffer.alloc(2 * 1024 * 1024 + 1, 0)
  tooBig[0] = 0xff
  tooBig[1] = 0xd8
  tooBig[2] = 0xff
  res = await uploadAvatar(account.token, tooBig, { filename: 'big.jpg', contentType: 'image/jpeg' })
  assert.equal(res.status, 413)
  assert.equal(res.json.error.code, 'AVATAR_TOO_LARGE')
  assert.equal(avatarBlobs.size, 0)
  assert.equal(mockDb.users[0].avatar_url, null)
})

test('头像上传：存 Blob，库里存相对地址，接口返回绝对 URL，评论带作者头像，可公开读取', async () => {
  const account = await login('o-avatar')
  const named = await call('/auth/me', { method: 'PUT', token: account.token, body: { name: '小满' } })
  assert.equal(named.status, 200)

  const uploaded = await uploadAvatar(account.token, PNG_BYTES, { filename: 'me.png', contentType: 'image/png' })
  assert.equal(uploaded.status, 200)
  const avatarUrl = uploaded.json.user.avatarUrl
  assert.match(avatarUrl, /^https:\/\/www\.nognor\.com\/api\/avatars\/[a-f0-9]{32}\.png$/)
  const path = new URL(avatarUrl).pathname
  const file = path.split('/').pop()
  assert.equal(uploaded.json.user.name, '小满')
  assert.equal(mockDb.users[0].avatar_url, path)
  assert.equal(mockDb.users[0].name, '小满')
  assert.deepEqual(avatarBlobs.get(`avatars/${file}`), PNG_BYTES)
  assert.equal(uploaded.text.includes(PNG_BYTES.toString('base64')), false)

  const { verifyToken } = await import('../lib/jwt.js')
  const payload = verifyToken(uploaded.json.token, process.env.JWT_SECRET)
  assert.equal(payload.sub, mockDb.users[0].id)
  assert.equal(payload.name, '小满')

  // 旧 token 仍然有效，/auth/me 从数据库读到新头像的绝对地址。
  const me = await call('/auth/me', { token: account.token })
  assert.equal(me.status, 200)
  assert.equal(me.json.user.avatarUrl, avatarUrl)

  // 测试直接挂 Express（没有 EdgeOne 的 /api 前缀剥离）；本地 dev-api 也把 app 挂在 /api 上。
  const raw = await realFetch(`${baseUrl}${path.replace(/^\/api/, '')}`)
  assert.equal(raw.status, 200)
  assert.equal(raw.headers.get('content-type'), 'image/png')
  assert.match(raw.headers.get('cache-control'), /immutable/)
  assert.equal(raw.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()), PNG_BYTES)

  const token = uploaded.json.token
  const posted = await call('/comments', {
    method: 'POST',
    token,
    body: { postSlug: 'avatar-post', body: '带头像的评论', clientId: 'avatar-comment-1' },
  })
  assert.equal(posted.status, 201)
  assert.equal(posted.json.comment.authorName, '小满')
  assert.equal(posted.json.comment.authorAvatarUrl, avatarUrl)

  const listed = await call('/comments?post=avatar-post')
  assert.equal(listed.status, 200)
  assert.equal(listed.json.comments[0].authorAvatarUrl, avatarUrl)

  for (const badPath of ['/avatars/not-a-file.png', '/avatars/../users.png', '/avatars/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png']) {
    const missing = await realFetch(`${baseUrl}${badPath}`)
    assert.equal(missing.status, 404, badPath)
  }
})

test('换头像：新文件生效并清理旧 Blob；存储或数据库失败不伪装成功', async () => {
  const account = await login('o-avatar-replace')
  const first = await uploadAvatar(account.token, PNG_BYTES, { filename: 'first.png', contentType: 'image/png' })
  assert.equal(first.status, 200)
  const firstUrl = first.json.user.avatarUrl
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('test-jpeg-body')])
  const second = await uploadAvatar(account.token, jpeg, { filename: 'second.jpg', contentType: 'image/jpeg' })
  assert.equal(second.status, 200)
  assert.match(second.json.user.avatarUrl, /\.jpg$/)
  assert.notEqual(second.json.user.avatarUrl, firstUrl)
  assert.equal(avatarBlobs.size, 1)
  const publicPath = (value) => new URL(value).pathname.replace(/^\/api/, '')
  const oldRaw = await realFetch(`${baseUrl}${publicPath(firstUrl)}`)
  assert.equal(oldRaw.status, 404)
  const newRaw = await realFetch(`${baseUrl}${publicPath(second.json.user.avatarUrl)}`)
  assert.equal(newRaw.status, 200)
  assert.equal(newRaw.headers.get('content-type'), 'image/jpeg')
  assert.deepEqual(Buffer.from(await newRaw.arrayBuffer()), jpeg)

  avatarStoreFail = true
  const failed = await uploadAvatar(second.json.token, PNG_BYTES)
  assert.equal(failed.status, 503)
  assert.equal(failed.json.error.code, 'STORAGE_UNAVAILABLE')
  assert.equal(mockDb.users[0].avatar_url, new URL(second.json.user.avatarUrl).pathname)
  const down = await realFetch(`${baseUrl}${publicPath(second.json.user.avatarUrl)}`)
  assert.equal(down.status, 503)
})

test('外站头像（GitHub）原样保留，不当作站内 Blob 删除或改写', async () => {
  const { signToken } = await import('../lib/jwt.js')
  const avatar = 'https://avatars.githubusercontent.com/u/12345?v=4'
  const row = {
    id: newId(),
    github_id: 23456,
    login: 'gh-avatar',
    name: '外部头像',
    avatar_url: avatar,
    wechat_openid: null,
    created_at: new Date().toISOString(),
  }
  mockDb.users.push(row)
  const token = signToken({ sub: row.id, login: row.login, name: row.name }, process.env.JWT_SECRET, 3600)
  const me = await call('/auth/me', { token })
  assert.equal(me.json.user.avatarUrl, avatar)
  const posted = await call('/comments', {
    method: 'POST',
    token,
    body: { postSlug: 'gh-avatar-post', body: '外部头像评论', clientId: 'gh-avatar-1' },
  })
  assert.equal(posted.status, 201)
  assert.equal(posted.json.comment.authorAvatarUrl, avatar)
})

test('移除头像：需登录，清空库字段并删除站内 Blob，可重复调用', async () => {
  let res = await call('/auth/me/avatar', { method: 'DELETE' })
  assert.equal(res.status, 401)

  const account = await login('o-avatar-remove')
  const uploaded = await uploadAvatar(account.token, PNG_BYTES, { filename: 'remove.png', contentType: 'image/png' })
  assert.equal(uploaded.status, 200)
  const rawPath = new URL(uploaded.json.user.avatarUrl).pathname.replace(/^\/api/, '')
  assert.equal(avatarBlobs.size, 1)

  res = await call('/auth/me/avatar', { method: 'DELETE', token: uploaded.json.token })
  assert.equal(res.status, 200)
  assert.equal(res.json.user.avatarUrl, null)
  assert.equal(mockDb.users[0].avatar_url, null)
  assert.equal(avatarBlobs.size, 0)
  const gone = await realFetch(`${baseUrl}${rawPath}`)
  assert.equal(gone.status, 404)

  res = await call('/auth/me/avatar', { method: 'DELETE', token: uploaded.json.token })
  assert.equal(res.status, 200)
  assert.equal(res.json.user.avatarUrl, null)
})
