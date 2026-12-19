/**
 * 服务端校验（Express 层）。
 *
 * 客户端 `src/data/bannedWords.ts` 里有一份同样的词表，那份是「省一次请求」用的；
 * 这一份才是**边界**：改前端、直接调 API 也过不去。
 * 两处词表需要保持一致（改词时两边一起改）。
 */

export const MAX_COMMENT_LENGTH = 1000
export const MAX_NICKNAME_LENGTH = 24

const BANNED_WORDS = [
  '代开发票',
  '加微信',
  '博彩',
  '刷单',
  '办证',
  '贷款',
  '色情',
  '赌博',
]

/** 和前端同一套判断：去掉所有空白再子串匹配 */
export function checkBannedWords(text) {
  const normalized = String(text).replace(/\s+/g, '')
  const hit = BANNED_WORDS.find((w) => normalized.includes(w))
  return hit ? { ok: false, word: hit } : { ok: true }
}

export function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''))
}

/** 文章的 slug：只允许常见字符，长度限死（防被当索引用） */
export function isPostSlug(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && /^[A-Za-z0-9\-_./]+$/.test(value)
}

/**
 * 校验并规范化用户自填昵称（小程序昵称，不用微信头像）。
 * 长度按 Unicode 码点算（一个 emoji 算一个字），首尾空白去掉；不允许换行/控制字符。
 * 词表继续复用评论禁词：昵称会公开展示在评论上，不能借昵称绕过。
 */
export function normalizeNickname(raw) {
  if (typeof raw !== 'string') return { ok: false, code: 'INVALID', message: '昵称格式不对。' }
  const value = raw.trim().normalize('NFC')
  const length = [...value].length
  if (length === 0) return { ok: false, code: 'EMPTY', message: '昵称不能是空的。' }
  if (length > MAX_NICKNAME_LENGTH) {
    return { ok: false, code: 'TOO_LONG', message: `昵称最多 ${MAX_NICKNAME_LENGTH} 个字。` }
  }
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    return { ok: false, code: 'INVALID', message: '昵称里不能有换行或控制字符。' }
  }
  const banned = checkBannedWords(value)
  if (!banned.ok) {
    return { ok: false, code: 'BANNED', message: `昵称里有不允许出现的词（${banned.word}），改一下再保存。` }
  }
  return { ok: true, value }
}

/** 限流窗口（秒）——和数据库触发器里的 30 秒保持一致 */
export const RATE_LIMIT_SECONDS = 30
