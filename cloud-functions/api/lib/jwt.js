/**
 * 极简 JWT（HS256），只用 node:crypto。
 *
 * 为什么自己写：
 *   只需要「签一个 subject、验它、看 exp」，标准 JSON Web Token 的 HS256 部分
 *   就是 base64url(header) + "." + base64url(payload) + "." + HMAC-SHA256。
 *   不想为这点东西多引一个包。
 *
 * 没实现的部分（也不打算实现）：算法协商（只认 HS256，不接受 alg:none）、
 * 密钥轮换、refresh token。登录态过期就重新点 GitHub 登录。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

const HEADER = { alg: 'HS256', typ: 'JWT' }

function base64url(input) {
  return Buffer.from(input).toString('base64url')
}

function sign(data, secret) {
  return createHmac('sha256', secret).update(data).digest('base64url')
}

/**
 * 签发。payload 里只放必要字段（sub = 用户 uuid，登录名用于排查）。
 * exp 单位是秒。
 */
export function signToken(payload, secret, ttlSeconds = 7 * 24 * 60 * 60) {
  if (!secret) throw new Error('JWT 签名密钥缺失')
  const now = Math.floor(Date.now() / 1000)
  const body = { ...payload, iat: now, exp: now + ttlSeconds }
  const data = `${base64url(JSON.stringify(HEADER))}.${base64url(JSON.stringify(body))}`
  return `${data}.${sign(data, secret)}`
}

/**
 * 验证。签名不对、过期、格式不对都返回 null（不抛错，调用方统一当「没登录」）。
 * 用 timingSafeEqual 比较签名，避免按字节比较的耗时侧信道。
 */
export function verifyToken(token, secret) {
  if (!token || !secret) return null
  const parts = String(token).split('.')
  if (parts.length !== 3) return null
  const [head, body, sig] = parts
  const expected = sign(`${head}.${body}`, secret)
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    if (typeof payload.exp !== 'number') return null
    if (payload.exp <= Math.floor(Date.now() / 1000)) return null
    return payload
  } catch {
    return null
  }
}
