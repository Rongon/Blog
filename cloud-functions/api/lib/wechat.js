/**
 * 微信小程序登录：服务端拿 wx.login 的临时 code 换 openid。
 *
 * AppSecret 只从服务端环境变量读取，绝不返回给客户端；session_key 不落库、不返回。
 * 官方文档：https://developers.weixin.qq.com/miniprogram/dev/api-backend/open-api/login/auth.code2Session.html
 */

const JSCODE2SESSION_URL = 'https://api.weixin.qq.com/sns/jscode2session'
const WECHAT_TIMEOUT_MS = 5000

/**
 * wx.login 的 code 是短时、一次性的不透明字符串。
 * 不做过窄的字符集判断（微信并未承诺固定编码），只限制长度并排除空白/控制字符，
 * 避免被当成任意内容塞进上游 URL。
 */
export function validateWechatCode(raw) {
  if (typeof raw !== 'string') return { ok: false }
  const value = raw.trim()
  if (!value || value.length > 256 || !/^[\x21-\x7e]+$/.test(value)) return { ok: false }
  return { ok: true, value }
}

/**
 * 调 jscode2session。成功只返回 openid（不返回也不保存 session_key）。
 * 失败的错误对象只带分类 / 微信 errcode，不带请求 URL，避免把 AppSecret 带进日志。
 */
export async function exchangeWechatCode({ code, appId, appSecret, fetchImpl = fetch }) {
  if (!appId || !appSecret) {
    const err = new Error('微信登录服务还没配置好')
    err.code = 'WECHAT_NOT_CONFIGURED'
    throw err
  }

  const q = new URLSearchParams({
    appid: appId,
    secret: appSecret,
    js_code: code,
    grant_type: 'authorization_code',
  })

  let res
  try {
    res = await fetchImpl(`${JSCODE2SESSION_URL}?${q.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(WECHAT_TIMEOUT_MS),
    })
  } catch (cause) {
    const err = new Error('微信登录接口请求失败')
    err.code = 'WECHAT_NETWORK'
    err.cause = cause
    throw err
  }

  if (!res.ok) {
    const err = new Error(`微信登录接口返回 HTTP ${res.status}`)
    err.code = 'WECHAT_HTTP_ERROR'
    throw err
  }

  let data
  try {
    data = await res.json()
  } catch {
    const err = new Error('微信登录接口返回了非 JSON 内容')
    err.code = 'WECHAT_BAD_RESPONSE'
    throw err
  }

  if (!data || data.errcode || typeof data.openid !== 'string' || !data.openid.trim()) {
    const err = new Error('微信登录没有返回有效身份')
    err.code = data && data.errcode ? 'WECHAT_API_ERROR' : 'WECHAT_BAD_RESPONSE'
    err.wechatErrcode = data && data.errcode ? data.errcode : undefined
    throw err
  }

  return { openid: data.openid.trim() }
}
