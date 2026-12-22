/**
 * 博客后端 API（Express，跑在 EdgeOne Makers 的 Node Functions 上）。
 *
 * 【它是什么】
 * 只做一件事：把原来放在 Supabase 里的「登录 + 评论」搬到自己写的接口里，
 * 数据存进 PostgreSQL —— 用的是 EdgeOne Makers 托管的 PostgreSQL（通过
 * @edgeone/makers-pg 的 HTTPS Data API 访问），只把它当数据库用：
 * 不用 Supabase Auth，也不依赖 RLS 策略。未配置 MY_PG_* 时回退到 Supabase（同样只当数据库用）。
 *
 * 【路由前缀】这个文件所在的目录名是 api，EdgeOne 框架模式会把 /api 前缀剥掉，
 * 所以这里写的路由都不带 /api（本地开发脚本会把整个 app 挂到 /api 上，两边一致）。
 *
 * 【为什么不用 RLS 了】数据库是服务端密钥访问（service_role / secret key），不走用户 JWT，
 * 所以权限判断必须写在代码里：没登录不能评论，删评论只能删自己的。
 * 这跟 Supabase 时「数据库层的安全策略」是同一个问题，换了个地方写。
 */

import express from 'express'
import multer from 'multer'
import { createHash, randomBytes } from 'node:crypto'
import { getDb } from './lib/db.js'
import { parseCookies, serializeCookie, clearCookie } from './lib/cookie.js'
import { signToken, verifyToken } from './lib/jwt.js'
import { buildAuthorizeUrl, exchangeCode, fetchGithubUser } from './lib/github.js'
import { exchangeWechatCode, validateWechatCode } from './lib/wechat.js'
import {
  AVATAR_MAX_BYTES,
  avatarContentType,
  avatarStoreKey,
  detectAvatarImage,
  isAvatarFileName,
  publicAvatarUrl,
  readAvatar,
  removeAvatar,
  saveAvatar,
} from './lib/avatars.js'
import {
  checkBannedWords,
  isUuid,
  isPostSlug,
  normalizeNickname,
  MAX_COMMENT_LENGTH,
} from './lib/validation.js'
import {
  AI_MAX_TOKENS,
  AI_TIMEOUT_MS,
  aiBaseUrl,
  aiModel,
  buildUpstreamMessages,
  checkAiRateLimit,
  clientIp,
  parseAiMessages,
} from './lib/ai.js'

const AUTH_COOKIE = 'p2026_auth'
const HINT_COOKIE = 'p2026_signed_in'
const STATE_COOKIE = 'p2026_oauth_state'
const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60
const STATE_TTL_SECONDS = 10 * 60
const APP_REDIRECT = 'nognorapp://auth'
// React Native 端独占的登录回调（Flutter 仍用 nognorapp://auth）：两个 App 各回各家，不弹选择框。
const RN_APP_REDIRECT = 'com.rongon.blog.rn://auth'
const APP_REDIRECTS = new Set([APP_REDIRECT, RN_APP_REDIRECT])
const LOGIN_CODE_TTL_SECONDS = 5 * 60
const USER_COLS = 'id, github_id, login, name, avatar_url, wechat_openid'

const app = express()
app.disable('x-powered-by')
app.use(express.json({ limit: '32kb' }))
// 头像走 multipart，只在这条路由上解析到内存，不动其它接口的 JSON 限制。
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: AVATAR_MAX_BYTES, files: 1, fields: 4 },
})

/*
 * CORS：给 Flutter Web 本地预览（http://localhost:<port>）跨域调接口用。
 * 生产站点同源，本来不需要 CORS；白名单只放站点自己 + localhost/127.0.0.1，
 * 其他 Origin 不返回 CORS 头（浏览器按默认策略拒绝）。
 */
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/

function isAllowedOrigin(origin) {
  const site = siteUrl()
  if (site && origin === site) return true
  return LOCAL_ORIGIN.test(origin)
}

app.use((req, res, next) => {
  const origin = req.headers.origin
  if (typeof origin === 'string' && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    res.setHeader('Access-Control-Max-Age', '43200')
  }
  if (req.method === 'OPTIONS') return res.status(204).end()
  next()
})

/* ---------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------- */

function siteUrl() {
  return String(process.env.SITE_URL || '').replace(/\/+$/, '')
}

function isSecure() {
  return siteUrl().startsWith('https://')
}

/**
 * 登录跳转白名单：不带参数 = 回站点首页；App 传 nognorapp://auth（Flutter）或
 * com.rongon.blog.rn://auth（React Native）；也可以传站点自身地址。
 * 其他值一律拒绝（防止被当成开放跳转，把 code/state 带到别人站上）。
 */
function normalizeRedirect(raw) {
  const site = siteUrl()
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (APP_REDIRECTS.has(value)) return value
  if (!value) return site ? `${site}/` : ''
  if (site && (value === `${site}/` || value === site)) return `${site}/`
  return ''
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function fail(res, status, code, message) {
  return res.status(status).json({ error: { code, message } })
}

/** 从请求里读登录态（验 JWT，不查库）。Web 用 cookie，App 用 Authorization: Bearer。没登录返回 null。 */
function readSession(req) {
  const header = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
  let token = ''
  if (/^Bearer\s+/i.test(header)) {
    token = header.replace(/^Bearer\s+/i, '').trim()
  } else {
    token = parseCookies(req.headers.cookie)[AUTH_COOKIE] || ''
  }
  if (!token) return null
  const payload = verifyToken(token, process.env.JWT_SECRET)
  if (!payload || typeof payload.sub !== 'string') return null
  return payload
}

function displayName(user) {
  const name = typeof user.name === 'string' ? user.name.trim() : ''
  return name || user.login || '匿名'
}

/** 数据库里的用户行 → 给前端的 shape */
function shapeUser(row) {
  return {
    id: row.id,
    login: row.login,
    name: row.name ?? null,
    avatarUrl: publicAvatarUrl(row.avatar_url, siteUrl()),
  }
}

function shapeComment(row, user) {
  return {
    id: row.id,
    postSlug: row.post_slug,
    authorId: row.user_id,
    authorName: user ? displayName(user) : '匿名',
    authorAvatarUrl: user ? publicAvatarUrl(user.avatar_url, siteUrl()) : null,
    body: row.content,
    createdAt: row.created_at,
    clientId: row.client_id ?? '',
  }
}

/* ---------------------------------------------------------------
 * GitHub OAuth
 * ------------------------------------------------------------- */

app.get('/auth/github/login', (req, res) => {
  const clientId = process.env.GITHUB_CLIENT_ID
  const site = siteUrl()
  if (!clientId || !process.env.GITHUB_CLIENT_SECRET || !process.env.JWT_SECRET || !site) {
    return fail(res, 500, 'NOT_CONFIGURED', '登录服务还没配置好。')
  }

  const target = normalizeRedirect(typeof req.query.redirect_uri === 'string' ? req.query.redirect_uri : '')
  if (!target) return fail(res, 400, 'INVALID', '登录跳转地址不在允许范围内。')

  const state = randomBytes(24).toString('hex')
  const secure = isSecure()
  res.setHeader('Set-Cookie', [
    serializeCookie(STATE_COOKIE, JSON.stringify({ state, target }), {
      path: '/api/auth',
      maxAge: STATE_TTL_SECONDS,
      httpOnly: true,
      sameSite: 'Lax',
      secure,
    }),
  ])

  return res.redirect(
    302,
    buildAuthorizeUrl({
      clientId,
      redirectUri: `${site}/api/auth/github/callback`,
      state,
    }),
  )
})

app.get('/auth/github/callback', async (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code : ''
  const state = typeof req.query.state === 'string' ? req.query.state : ''
  const cookies = parseCookies(req.headers.cookie)
  let savedState = null
  try {
    savedState = JSON.parse(cookies[STATE_COOKIE] || '')
  } catch {
    savedState = null
  }
  const expected = savedState && typeof savedState.state === 'string' ? savedState.state : ''
  const target = savedState ? normalizeRedirect(savedState.target) : ''

  if (!code || !state || !expected || state !== expected || !target) {
    return fail(res, 400, 'INVALID', '登录请求已失效，请重新点一次「登录」。')
  }

  const site = siteUrl()
  if (!site) return fail(res, 500, 'NOT_CONFIGURED', '登录服务还没配置好。')

  try {
    const accessToken = await exchangeCode({
      clientId: process.env.GITHUB_CLIENT_ID,
      clientSecret: process.env.GITHUB_CLIENT_SECRET,
      code,
      redirectUri: `${site}/api/auth/github/callback`,
    })
    const gh = await fetchGithubUser(accessToken)

    const db = getDb()
    // 先按 github_id 找，找不到再插入。按唯一键「upsert」而不是主键 upsert：
    // SDK 的 upsert 只按主键合并，而 github_id 不是主键。
    const found = await db
      .from('users')
      .select('id, github_id, login, name, avatar_url')
      .eq('github_id', gh.githubId)
      .maybeSingle()
    if (found.error) throw found.error

    let row = found.data
    if (row) {
      // 昵称/头像可能变了，顺手更新
      const updated = await db
        .from('users')
        .update({ login: gh.login, name: gh.name, avatar_url: gh.avatarUrl })
        .eq('id', row.id)
        .select('id, github_id, login, name, avatar_url')
        .single()
      if (updated.error) throw updated.error
      row = updated.data
    } else {
      const inserted = await db
        .from('users')
        .insert({
          github_id: gh.githubId,
          login: gh.login,
          name: gh.name,
          avatar_url: gh.avatarUrl,
        })
        .select('id, github_id, login, name, avatar_url')
        .single()
      if (inserted.error) {
        // 并发下另一个请求刚插入了同一个 github_id：按唯一约束冲突处理，再查一次
        if (inserted.error.code === '23505') {
          const again = await db
            .from('users')
            .select('id, github_id, login, name, avatar_url')
            .eq('github_id', gh.githubId)
            .single()
          if (again.error) throw again.error
          row = again.data
        } else {
          throw inserted.error
        }
      } else {
        row = inserted.data
      }
    }

    const secure = isSecure()

    if (APP_REDIRECTS.has(target)) {
      // App 登录（Flutter 回 nognorapp://auth，RN 回 com.rongon.blog.rn://auth）：
      // App 不读 cookie，改用 5 分钟有效的一次性登录码（只看 sha256，表泄露也拿不到原码）
      const codeValue = randomBytes(32).toString('hex')
      const inserted = await db
        .from('login_codes')
        .insert({
          code_hash: sha256Hex(codeValue),
          user_id: row.id,
          expires_at: new Date(Date.now() + LOGIN_CODE_TTL_SECONDS * 1000).toISOString(),
        })
        .select('code_hash')
        .single()
      if (inserted.error) throw inserted.error

      res.setHeader('Set-Cookie', [clearCookie(STATE_COOKIE, { path: '/api/auth', secure })])
      return res.redirect(302, `${target}?code=${codeValue}`)
    }

    const token = signToken({ sub: row.id, login: row.login, name: row.name ?? '' }, process.env.JWT_SECRET, TOKEN_TTL_SECONDS)
    res.setHeader('Set-Cookie', [
      serializeCookie(AUTH_COOKIE, token, {
        path: '/',
        maxAge: TOKEN_TTL_SECONDS,
        httpOnly: true,
        sameSite: 'Lax',
        secure,
      }),
      // 给前端「同步看一眼有没有登录过」用的小标记：不是凭证，不含身份信息，
      // 只用来决定要不要把 AuthMenu 这个异步组件挂上去（优化项 8 的那套）。
      serializeCookie(HINT_COOKIE, '1', {
        path: '/',
        maxAge: TOKEN_TTL_SECONDS,
        httpOnly: false,
        sameSite: 'Lax',
        secure,
      }),
      clearCookie(STATE_COOKIE, { path: '/api/auth', secure }),
    ])

    return res.redirect(302, `${site}/`)
  } catch (err) {
    console.error('[auth/github/callback]', err)
    return fail(res, 502, 'UNKNOWN', 'GitHub 登录没能完成，请再试一次。')
  }
})

/**
 * App 用一次性登录码换 Bearer token（7 天）。
 * 码只能用一次：update 的 where 里带 used_at is null 和 expires_at > now，原子「取走」。
 */
app.post('/auth/token', async (req, res) => {
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : ''
  if (!/^[0-9a-f]{64}$/.test(code)) return fail(res, 400, 'INVALID', '登录码不对，请重新登录。')

  try {
    const db = getDb()
    const nowIso = new Date().toISOString()
    const claimed = await db
      .from('login_codes')
      .update({ used_at: nowIso })
      .eq('code_hash', sha256Hex(code))
      .is('used_at', null)
      .gt('expires_at', nowIso)
      .select('user_id')
      .single()
    if (claimed.error) {
      if (claimed.error.code === 'PGRST116') {
        return fail(res, 400, 'INVALID', '登录码已失效，请重新登录。')
      }
      throw claimed.error
    }
    if (!claimed.data) return fail(res, 400, 'INVALID', '登录码已失效，请重新登录。')

    const found = await db
      .from('users')
      .select('id, github_id, login, name, avatar_url')
      .eq('id', claimed.data.user_id)
      .maybeSingle()
    if (found.error) throw found.error
    if (!found.data) return fail(res, 400, 'INVALID', '登录码已失效，请重新登录。')

    const token = signToken(
      { sub: found.data.id, login: found.data.login, name: found.data.name ?? '' },
      process.env.JWT_SECRET,
      TOKEN_TTL_SECONDS,
    )
    return res.status(200).json({ token, user: shapeUser(found.data) })
  } catch (err) {
    console.error('[auth/token]', err)
    return fail(res, 500, 'UNKNOWN', '登录没能完成，请再试一次。')
  }
})

/* ---------------------------------------------------------------
 * 登录态
 * ------------------------------------------------------------- */

/**
 * 微信小程序登录：wx.login 的 code → 服务端 jscode2session 换 openid → 找/建用户 → 7 天 Bearer token。
 * 一个微信 openid 对应一个 users 行；不复用 GitHub 用户，也不把 openid 当作可展示的 login。
 */
app.post('/auth/wechat/login', async (req, res) => {
  const checkedCode = validateWechatCode(req.body?.code)
  if (!checkedCode.ok) return fail(res, 400, 'INVALID', '微信登录参数不对，请重新登录。')

  const appId = process.env.WECHAT_APPID
  const appSecret = process.env.WECHAT_APP_SECRET
  const jwtSecret = process.env.JWT_SECRET
  if (!appId || !appSecret || !jwtSecret) {
    return fail(res, 500, 'NOT_CONFIGURED', '登录服务还没配置好。')
  }

  let openid
  try {
    const result = await exchangeWechatCode({ code: checkedCode.value, appId, appSecret })
    openid = result.openid
  } catch (err) {
    console.error('[auth/wechat/login] jscode2session', err?.wechatErrcode ?? err?.code ?? 'UNKNOWN')
    if (err?.wechatErrcode === 40029 || err?.wechatErrcode === 40163) {
      return fail(res, 401, 'INVALID', '微信登录码无效或已过期，请重新登录。')
    }
    if (err?.wechatErrcode === 45011) {
      return fail(res, 429, 'RATE_LIMITED', '微信登录请求太频繁，请稍后再试。')
    }
    return fail(res, 502, 'UPSTREAM', '微信登录暂时不可用，请稍后再试。')
  }

  try {
    const db = getDb()
    const found = await db
      .from('users')
      .select(USER_COLS)
      .eq('wechat_openid', openid)
      .maybeSingle()
    if (found.error) throw found.error

    let row = found.data
    if (!row) {
      const inserted = await db
        .from('users')
        .insert({ wechat_openid: openid, login: '微信用户', name: null, avatar_url: null })
        .select(USER_COLS)
        .single()
      if (inserted.error) {
        if (inserted.error.code === '23505') {
          const again = await db
            .from('users')
            .select(USER_COLS)
            .eq('wechat_openid', openid)
            .single()
          if (again.error) throw again.error
          row = again.data
        } else {
          throw inserted.error
        }
      } else {
        row = inserted.data
      }
    }
    if (!row) throw new Error('微信用户记录为空')

    const token = signToken(
      { sub: row.id, login: row.login, name: row.name ?? '' },
      jwtSecret,
      TOKEN_TTL_SECONDS,
    )
    return res.status(200).json({ token, user: shapeUser(row) })
  } catch (err) {
    console.error('[auth/wechat/login] db', err?.code || 'UNKNOWN')
    return fail(res, 500, 'UNKNOWN', '登录没能完成，请再试一次。')
  }
})

app.get('/auth/me', async (req, res) => {
  const session = readSession(req)
  if (!session) return fail(res, 401, 'UNAUTHORIZED', '还没登录。')

  try {
    const db = getDb()
    const found = await db
      .from('users')
      .select('id, github_id, login, name, avatar_url')
      .eq('id', session.sub)
      .maybeSingle()
    if (found.error) throw found.error
    if (!found.data) return fail(res, 401, 'UNAUTHORIZED', '登录状态已失效，请重新登录。')
    return res.json({ user: shapeUser(found.data) })
  } catch (err) {
    console.error('[auth/me]', err)
    return fail(res, 500, 'UNKNOWN', '服务器出了点问题，稍后重试。')
  }
})

/**
 * 用户通过微信官方资料填写组件提交的昵称。只改当前登录用户自己的 name。
 * 评论列表与发表评论都会重新查 users 当前姓名，所以这里同时也发一张带新 name 的 token，
 * 客户端替换旧 token 后，不必等 7 天过期才看到新昵称。
 */
async function updateMyNickname(req, res) {
  const session = readSession(req)
  if (!session) return fail(res, 401, 'UNAUTHORIZED', '还没登录。')

  const checkedName = normalizeNickname(req.body?.name)
  if (!checkedName.ok) return fail(res, 400, checkedName.code, checkedName.message)

  try {
    const db = getDb()
    const updated = await db
      .from('users')
      .update({ name: checkedName.value })
      .eq('id', session.sub)
      .select(USER_COLS)
      .maybeSingle()
    if (updated.error) throw updated.error
    if (!updated.data) return fail(res, 401, 'UNAUTHORIZED', '登录状态已失效，请重新登录。')

    const token = signToken(
      { sub: updated.data.id, login: updated.data.login, name: updated.data.name ?? '' },
      process.env.JWT_SECRET,
      TOKEN_TTL_SECONDS,
    )
    return res.json({ token, user: shapeUser(updated.data) })
  } catch (err) {
    console.error('[auth/me update]', err?.code || 'UNKNOWN')
    return fail(res, 500, 'UNKNOWN', '昵称没能保存，稍后重试。')
  }
}

// 微信小程序的 wx.request 不把 PATCH 列为合法 method，所以小程序走 PUT；Web/Flutter 仍可走 PATCH。
app.patch('/auth/me', updateMyNickname)
app.put('/auth/me', updateMyNickname)

/** 只放行单张最多 2MB 的 multipart 字段 avatar；错误统一成前端能读的 JSON。 */
function receiveAvatar(req, res, next) {
  if (!readSession(req)) return fail(res, 401, 'UNAUTHORIZED', '还没登录。')
  avatarUpload.single('avatar')(req, res, (err) => {
    if (!err) return next()
    if (err.code === 'LIMIT_FILE_SIZE') {
      return fail(res, 413, 'AVATAR_TOO_LARGE', '头像不能超过 2 MB。')
    }
    return fail(res, 400, 'INVALID_UPLOAD', '头像上传格式不对，请重新选择图片。')
  })
}

/**
 * 当前用户上传头像（小程序 chooseAvatar 后的临时文件由客户端以 multipart 字段 avatar 提交）。
 * 字节存 Pages Blob，users.avatar_url 只存相对地址；评论和用户接口输出绝对 URL。
 */
app.post('/auth/me/avatar', receiveAvatar, async (req, res) => {
  const session = readSession(req)
  if (!session) return fail(res, 401, 'UNAUTHORIZED', '还没登录。')
  if (!req.file || !Buffer.isBuffer(req.file.buffer)) {
    return fail(res, 400, 'INVALID_UPLOAD', '请选择一张头像图片。')
  }
  const ext = detectAvatarImage(req.file.buffer)
  if (!ext) return fail(res, 415, 'UNSUPPORTED_AVATAR', '仅支持 JPG、PNG 或 WebP 图片。')

  let saved
  try {
    saved = await saveAvatar(req.file.buffer, ext)
  } catch (err) {
    console.error('[auth/me/avatar] store', err?.code || err?.message || 'UNKNOWN')
    return fail(res, 503, 'STORAGE_UNAVAILABLE', '头像存储暂时不可用，请稍后再试。')
  }

  let updated
  let previousKey = ''
  try {
    const db = getDb()
    const previous = await db
      .from('users')
      .select('avatar_url')
      .eq('id', session.sub)
      .maybeSingle()
    if (previous.error) throw previous.error
    if (!previous.data) {
      await removeAvatar(saved.key)
      return fail(res, 401, 'UNAUTHORIZED', '登录状态已失效，请重新登录。')
    }
    previousKey = avatarStoreKey(previous.data.avatar_url)
    const result = await db
      .from('users')
      .update({ avatar_url: saved.path })
      .eq('id', session.sub)
      .select(USER_COLS)
      .maybeSingle()
    if (result.error) throw result.error
    if (!result.data) {
      await removeAvatar(saved.key)
      return fail(res, 401, 'UNAUTHORIZED', '登录状态已失效，请重新登录。')
    }
    updated = result.data
  } catch (err) {
    console.error('[auth/me/avatar] db', err?.code || err?.message || 'UNKNOWN')
    await removeAvatar(saved.key)
    return fail(res, 500, 'UNKNOWN', '头像没能保存，稍后重试。')
  }

  if (previousKey && previousKey !== saved.key) await removeAvatar(previousKey)
  try {
    const token = signToken(
      { sub: updated.id, login: updated.login, name: updated.name ?? '' },
      process.env.JWT_SECRET,
      TOKEN_TTL_SECONDS,
    )
    return res.json({ token, user: shapeUser(updated) })
  } catch (err) {
    console.error('[auth/me/avatar] token', err?.message || 'UNKNOWN')
    return fail(res, 500, 'UNKNOWN', '头像已保存，请重新进入页面刷新资料。')
  }
})

/** 公开读取头像：严格文件名白名单，防止路径穿越；内容类型由扩展名决定并禁嗅探。 */
/** 恢复默认头像：清当前用户自己的 avatar_url；站内上传的 Blob 同步清理。 */
app.delete('/auth/me/avatar', async (req, res) => {
  const session = readSession(req)
  if (!session) return fail(res, 401, 'UNAUTHORIZED', '还没登录。')

  try {
    const db = getDb()
    const previous = await db
      .from('users')
      .select('avatar_url')
      .eq('id', session.sub)
      .maybeSingle()
    if (previous.error) throw previous.error
    if (!previous.data) return fail(res, 401, 'UNAUTHORIZED', '登录状态已失效，请重新登录。')

    const previousKey = avatarStoreKey(previous.data.avatar_url)
    const updated = await db
      .from('users')
      .update({ avatar_url: null })
      .eq('id', session.sub)
      .select(USER_COLS)
      .maybeSingle()
    if (updated.error) throw updated.error
    if (!updated.data) return fail(res, 401, 'UNAUTHORIZED', '登录状态已失效，请重新登录。')
    if (previousKey) await removeAvatar(previousKey)
    return res.status(200).json({ user: shapeUser(updated.data) })
  } catch (err) {
    console.error('[auth/me/avatar delete]', err?.code || err?.message || 'UNKNOWN')
    return fail(res, 500, 'UNKNOWN', '头像没能移除，稍后重试。')
  }
})

app.get('/avatars/:file', async (req, res) => {
  const file = req.params.file
  if (!isAvatarFileName(file)) return fail(res, 404, 'NOT_FOUND', '头像不存在。')
  const contentType = avatarContentType(file)
  if (!contentType) return fail(res, 404, 'NOT_FOUND', '头像不存在。')
  try {
    const data = await readAvatar(file)
    if (!data || !data.byteLength) return fail(res, 404, 'NOT_FOUND', '头像不存在。')
    res.setHeader('Content-Type', contentType)
    // 头像是可替换、可移除的个人资料：不能让 CDN 把旧文件缓存成“永久”。
    res.setHeader('Cache-Control', 'no-store, max-age=0')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    return res.status(200).send(Buffer.from(data))
  } catch (err) {
    console.error('[avatars GET]', err?.code || err?.message || 'UNKNOWN')
    return fail(res, 503, 'STORAGE_UNAVAILABLE', '头像暂时加载不了，请稍后再试。')
  }
})

app.post('/auth/logout', (req, res) => {
  const secure = isSecure()
  res.setHeader('Set-Cookie', [
    clearCookie(AUTH_COOKIE, { path: '/', secure }),
    clearCookie(HINT_COOKIE, { path: '/', httpOnly: false, secure }),
  ])
  return res.status(204).end()
})

/* ---------------------------------------------------------------
 * 评论
 * ------------------------------------------------------------- */

app.get('/comments', async (req, res) => {
  const postSlug = typeof req.query.post === 'string' ? req.query.post : ''
  if (!isPostSlug(postSlug)) return fail(res, 400, 'INVALID', '文章参数不对。')

  try {
    const db = getDb()
    const rows = await db
      .from('comments')
      .select('id, created_at, post_slug, user_id, content, client_id')
      .eq('post_slug', postSlug)
      .order('created_at', { ascending: false })
      .limit(200)
    if (rows.error) throw rows.error

    const userIds = [...new Set((rows.data ?? []).map((r) => r.user_id))]
    const usersById = new Map()
    if (userIds.length > 0) {
      const users = await db.from('users').select('id, login, name, avatar_url').in('id', userIds)
      if (users.error) throw users.error
      for (const u of users.data ?? []) usersById.set(u.id, u)
    }

    return res.json({
      comments: (rows.data ?? []).map((r) => shapeComment(r, usersById.get(r.user_id))),
    })
  } catch (err) {
    console.error('[comments GET]', err)
    return fail(res, 500, 'UNKNOWN', '加载评论失败，稍后重试。')
  }
})

app.post('/comments', async (req, res) => {
  const session = readSession(req)
  if (!session) return fail(res, 401, 'UNAUTHORIZED', '登录状态过期了，重新登录一下。')

  const body = req.body ?? {}
  const postSlug = typeof body.postSlug === 'string' ? body.postSlug : ''
  const text = typeof body.body === 'string' ? body.body.trim() : ''
  const clientId = typeof body.clientId === 'string' ? body.clientId.trim().slice(0, 100) : ''

  if (!isPostSlug(postSlug)) return fail(res, 400, 'INVALID', '文章参数不对。')
  if (!text) return fail(res, 400, 'EMPTY', '评论不能是空的。')
  if (text.length > MAX_COMMENT_LENGTH) return fail(res, 400, 'TOO_LONG', `最多 ${MAX_COMMENT_LENGTH} 个字。`)
  const banned = checkBannedWords(text)
  if (!banned.ok) return fail(res, 400, 'BANNED', `内容里有不允许出现的词（${banned.word}），改一下再发。`)
  if (!clientId) return fail(res, 400, 'INVALID', '幂等键缺失，刷新页面再试。')

  const db = getDb()
  const INSERT_COLS = 'id, created_at, post_slug, user_id, content, client_id'

  // 昵称是可变资料，不信任 JWT 里签发时的旧 name；也从库里确认用户仍存在。
  // 同时，微信账号先设昵称再评论（GitHub 账号没有 name 时仍可用 login 展示，不受影响）。
  let author
  try {
    const found = await db
      .from('users')
      .select('id, login, name, avatar_url, wechat_openid')
      .eq('id', session.sub)
      .maybeSingle()
    if (found.error) throw found.error
    if (!found.data) return fail(res, 401, 'UNAUTHORIZED', '登录状态已经失效，请重新登录。')
    author = found.data
    const hasName = typeof author.name === 'string' && author.name.trim() !== ''
    if (author.wechat_openid && !hasName) {
      return fail(res, 400, 'NICKNAME_REQUIRED', '先设置一个昵称，再来发表评论。')
    }
  } catch (err) {
    console.error('[comments POST] author', err?.code || 'UNKNOWN')
    return fail(res, 500, 'UNKNOWN', '请求失败了，稍后重试。')
  }

  // 先查幂等：同一个人、同一个 client_id 已经写过 → 直接返回那条（重试不算失败）
  async function findExisting() {
    const existing = await db
      .from('comments')
      .select(INSERT_COLS)
      .eq('user_id', session.sub)
      .eq('client_id', clientId)
      .maybeSingle()
    if (existing.error) throw existing.error
    return existing.data ? shapeComment(existing.data, author) : null
  }

  try {
    const already = await findExisting()
    if (already) return res.status(200).json({ comment: already })
  } catch (err) {
    console.error('[comments POST] lookup', err)
    return fail(res, 500, 'UNKNOWN', '请求失败了，稍后重试。')
  }

  try {
    const inserted = await db
      .from('comments')
      .insert({ post_slug: postSlug, user_id: session.sub, content: text, client_id: clientId })
      .select(INSERT_COLS)
      .single()
    if (inserted.error) throw inserted.error
    return res.status(201).json({
      comment: shapeComment(inserted.data, author),
    })
  } catch (err) {
    const message = String(err?.message || '')
    const code = err?.code

    // 并发重试 / 频率限制：先看那条是不是已经写进去了（和原来 supabase 版本的兜底一致）
    try {
      const existing = await findExisting()
      if (existing) return res.status(200).json({ comment: existing })
    } catch {
      /* 查询也失败就按下面的错误映射处理 */
    }

    if (message.includes('RATE_LIMITED')) {
      return fail(res, 429, 'RATE_LIMITED', '发得太快了，等 30 秒再发下一条。')
    }
    if (code === '23505') return fail(res, 409, 'DUPLICATE', '这条评论已经发出去了。')
    if (code === '23514') return fail(res, 400, 'INVALID', `内容长度不对（1–${MAX_COMMENT_LENGTH} 字）。`)
    if (code === '42501') return fail(res, 403, 'FORBIDDEN', '没有权限做这件事。')

    console.error('[comments POST]', err)
    return fail(res, 500, 'UNKNOWN', '请求失败了，稍后重试。')
  }
})

app.delete('/comments/:id', async (req, res) => {
  const session = readSession(req)
  if (!session) return fail(res, 401, 'UNAUTHORIZED', '登录状态过期了，重新登录一下。')
  if (!isUuid(req.params.id)) return fail(res, 400, 'INVALID', '评论 id 不对。')

  try {
    const db = getDb()
    const deleted = await db
      .from('comments')
      .delete()
      .eq('id', req.params.id)
      .eq('user_id', session.sub)
      .select('id')
    if (deleted.error) throw deleted.error
    if (!deleted.data || deleted.data.length === 0) {
      // 删不到只有两种可能：评论不存在，或者不是自己的。
      // 两种情况对外用同一句话，不泄露「这条评论存在但不归你」。
      return fail(res, 403, 'FORBIDDEN', '没有权限删这条评论。')
    }
    return res.status(204).end()
  } catch (err) {
    console.error('[comments DELETE]', err)
    return fail(res, 500, 'UNKNOWN', '删除失败了，稍后重试。')
  }
})

/* ---------------------------------------------------------------
 * AI 聊天（EdgeOne Makers Models，流式）
 *
 * 浏览器只调这里，模型的 API Key 只在服务端环境变量里。
 * 上游返回 OpenAI 兼容的 SSE 流，这里原样透传（不攒包），前端逐行解析。
 * ------------------------------------------------------------- */

app.post('/ai/chat', async (req, res) => {
  if (!(await checkAiRateLimit(clientIp(req)))) {
    return fail(res, 429, 'RATE_LIMITED', '问得有点快，歇一会儿再问吧。')
  }

  const parsed = parseAiMessages(req.body?.messages)
  if (!parsed.ok) return fail(res, 400, parsed.code, parsed.message)

  const apiKey = process.env.MAKERS_MODELS_KEY
  if (!apiKey) return fail(res, 500, 'NOT_CONFIGURED', 'AI 服务还没配置好。')

  const controller = new AbortController()
  let timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS)
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS)
  }
  const cleanup = () => clearTimeout(timer)
  // 浏览器断开（用户关掉页面/点了停止）时，别让上游继续生成
  res.on('close', () => {
    cleanup()
    controller.abort()
  })

  let upstream
  try {
    upstream = await fetch(`${aiBaseUrl()}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: aiModel(),
        stream: true,
        max_tokens: AI_MAX_TOKENS,
        temperature: 0.7,
        messages: buildUpstreamMessages(parsed.messages),
      }),
      signal: controller.signal,
    })
  } catch (err) {
    cleanup()
    console.error('[ai/chat] upstream', err)
    if (res.headersSent) return res.end()
    return fail(res, 502, 'UPSTREAM', 'AI 暂时连不上，稍后重试。')
  }

  if (!upstream.ok || !upstream.body) {
    cleanup()
    const detail = await upstream.text().catch(() => '')
    console.error('[ai/chat] upstream', upstream.status, detail.slice(0, 500))
    if (res.headersSent) return res.end()
    return fail(res, 502, 'UPSTREAM', 'AI 暂时不可用，稍后重试。')
  }

  // SSE：不缓冲、不压缩、不缓存。flushHeaders 让浏览器立刻拿到响应头。
  res.status(200)
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  if (typeof res.flushHeaders === 'function') res.flushHeaders()

  const reader = upstream.body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      arm()
      if (res.writableEnded) break
      res.write(value)
    }
  } catch (err) {
    if (err?.name !== 'AbortError') console.error('[ai/chat] stream', err)
  } finally {
    cleanup()
    try {
      await reader.cancel()
    } catch {
      /* 流已经结束，取消失败无所谓 */
    }
    if (!res.writableEnded) res.end()
  }
})

/* ---------------------------------------------------------------
 * 兜底
 * ------------------------------------------------------------- */

app.use((req, res) => fail(res, 404, 'NOT_FOUND', '接口不存在。'))

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  // 请求体不是合法 JSON 等出错时落到这里
  console.error('[api] unhandled', err)
  return fail(res, 500, 'UNKNOWN', '服务器出了点问题，稍后重试。')
})

export default app
