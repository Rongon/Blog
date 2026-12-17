/**
 * 登录态的「同步可见的小线索」。
 *
 * 【为什么还需要这个文件】优化项 8 把登录 UI 拆成了异步 chunk，
 * 顶栏要**同步**判断「这个访客登录过没有」，才决定要不要把 AuthMenu 挂上去。
 * 但真正的登录凭证现在在服务端的 httpOnly Cookie 里，页面 JS 读不到（故意的）。
 * 所以服务端在登录成功时，额外下发一个不含任何身份信息的提示 Cookie
 * `p2026_signed_in=1`（非 httpOnly，好让这里能同步读到）。
 *
 * 它只是一个「要不要去加载 AuthMenu」的提示，不是凭证：
 * 就算被伪造，顶栏也只会多加载一个组件，然后 /api/auth/me 会回答「没登录」。
 */

const HINT_COOKIE = 'p2026_signed_in'

/**
 * 浏览器里有没有「这个访客登录过」的提示。
 *
 * 注意它只能回答「有没有」，不能回答「登录态还有效吗」——
 * 有效性得问服务端（/api/auth/me，Cookie 里的 JWT 可能早就过期了）。
 */
export function hasStoredSession(): boolean {
  try {
    return document.cookie
      .split(';')
      .some((part) => part.trim() === `${HINT_COOKIE}=1`)
  } catch {
    // 某些受限环境下访问 document.cookie 可能抛异常，当作未登录即可
    return false
  }
}
