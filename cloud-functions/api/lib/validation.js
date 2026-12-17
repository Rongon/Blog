/**
 * 服务端校验（Express 层）。
 *
 * 客户端 `src/data/bannedWords.ts` 里有一份同样的词表，那份是「省一次请求」用的；
 * 这一份才是**边界**：改前端、直接调 API 也过不去。
 * 两处词表需要保持一致（改词时两边一起改）。
 */

export const MAX_COMMENT_LENGTH = 1000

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

/** 限流窗口（秒）——和数据库触发器里的 30 秒保持一致 */
export const RATE_LIMIT_SECONDS = 30
