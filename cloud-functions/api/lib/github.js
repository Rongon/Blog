/**
 * GitHub OAuth 的四个 HTTP 调用，全用 Node 自带 fetch（Node 20+）。
 */

const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize'
const TOKEN_URL = 'https://github.com/login/oauth/access_token'
const USER_URL = 'https://api.github.com/user'

/** 拼 GitHub 授权页地址。scope=read:user 只读公开资料（昵称、头像），不碰仓库。 */
export function buildAuthorizeUrl({ clientId, redirectUri, state }) {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'read:user',
    state,
  })
  return `${AUTHORIZE_URL}?${q.toString()}`
}

/** 用 code 换 access_token（GitHub 的接口默认回表单，加 Accept 拿 JSON）。 */
export async function exchangeCode({ clientId, clientSecret, code, redirectUri }) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
    }),
  })
  const json = await res.json().catch(() => ({}))
  if (!json.access_token) {
    const err = new Error(json.error_description || json.error || 'GitHub 拒绝发放令牌')
    err.code = 'GITHUB_TOKEN_EXCHANGE_FAILED'
    throw err
  }
  return json.access_token
}

/** 用 access_token 读 GitHub 用户信息。 */
export async function fetchGithubUser(accessToken) {
  const res = await fetch(USER_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'rongon-blog',
    },
  })
  if (!res.ok) {
    const err = new Error(`GitHub 用户接口返回 ${res.status}`)
    err.code = 'GITHUB_USER_FETCH_FAILED'
    throw err
  }
  const u = await res.json()
  const githubId = Number(u.id)
  if (!Number.isFinite(githubId) || githubId <= 0 || typeof u.login !== 'string' || !u.login) {
    const err = new Error('GitHub 返回的用户信息不完整')
    err.code = 'GITHUB_USER_INCOMPLETE'
    throw err
  }
  return {
    githubId,
    login: u.login,
    name: typeof u.name === 'string' && u.name.trim() ? u.name.trim() : null,
    avatarUrl: typeof u.avatar_url === 'string' ? u.avatar_url : null,
  }
}
