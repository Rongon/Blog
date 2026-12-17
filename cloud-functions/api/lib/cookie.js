/**
 * Cookie 工具：解析请求里的 Cookie，拼响应里的 Set-Cookie。
 *
 * 没引第三方库：需求只是「读几个键」和「写几个带固定属性的键」，
 * 自己写二十行比多一个依赖更清楚。
 */

/**
 * 把 `Cookie: a=1; b=2` 解析成对象。
 * 值做一次 decodeURIComponent —— 写的时候 encode 过，读回来要对上。
 */
export function parseCookies(header) {
  const out = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    const key = part.slice(0, i).trim()
    if (!key) continue
    const raw = part.slice(i + 1).trim()
    try {
      out[key] = decodeURIComponent(raw)
    } catch {
      out[key] = raw
    }
  }
  return out
}

/**
 * 拼一条 Set-Cookie 的值。
 *
 * 默认 HttpOnly + SameSite=Lax：
 *   - HttpOnly  → 页面 JS 读不到（XSS 偷不走登录态）
 *   - SameSite=Lax → 别的站点的请求不会带上它（防 CSRF）
 *   - Secure    → 只在 https 下发送；本地 http 调试要关掉（由调用方按 SITE_URL 判断）
 */
export function serializeCookie(name, value, options = {}) {
  const { maxAge, path = '/', httpOnly = true, sameSite = 'Lax', secure = false } = options
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `SameSite=${sameSite}`]
  if (maxAge != null) parts.push(`Max-Age=${Math.floor(maxAge)}`)
  if (httpOnly) parts.push('HttpOnly')
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

/** 清掉一个 cookie（Max-Age=0） */
export function clearCookie(name, options = {}) {
  return serializeCookie(name, '', { ...options, maxAge: 0 })
}
