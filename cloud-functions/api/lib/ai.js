/**
 * AI 聊天的模型调用层（EdgeOne Makers Models，OpenAI 兼容 chat/completions）。
 *
 * 【这个文件负责什么】
 *   1. 校验前端发来的 messages —— 防线在服务端（L1）
 *   2. 按 IP 计数的内存限流 —— 只是「劝退」，不是安全边界（L2）
 *   3. 组装发给上游的请求参数（模型名 / system 提示 / max_tokens 都在这里定死）
 *
 * 路由（[[default]].js 里的 POST /ai/chat）负责串联它们、并把上游流透传回浏览器。
 *
 * 【为什么 system 提示只能由服务端加】
 * 前端可以随便改自己请求里的 messages，但改不了这里的 system 提示 ——
 * 角色/参数是「服务端说」而不是「浏览器说」，这是让模型行为可控的前提。
 * 同理 model / max_tokens / temperature 都由服务端写死，请求体里传什么都不看。
 */

export const AI_MAX_MESSAGES = 10
export const AI_MAX_MESSAGE_LENGTH = 2000
export const AI_MAX_TOTAL_LENGTH = 8000
export const AI_MAX_TOKENS = 800
/** 30 秒没收到上游任何一个分片就中止；每收到一片会重新计时 */
export const AI_TIMEOUT_MS = 30_000
export const AI_SYSTEM_PROMPT = '你是一个乐于助人的 AI 助手，用中文简洁回答。'

/* ---------- L2：同 IP 内存限流（每分钟 10 次 / 每 24 小时 200 次） ---------- */

const RATE_WINDOW_MS = 60_000
const RATE_MAX_PER_MINUTE = 10
const RATE_MAX_PER_DAY = 200
const DAY_MS = 24 * 60 * 60 * 1000
/** ip -> 该 IP 最近的请求时间戳（升序） */
const buckets = new Map()

export function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim()
  const real = req.headers['x-real-ip']
  if (typeof real === 'string' && real.trim()) return real.trim()
  return req.socket?.remoteAddress || 'unknown'
}

/**
 * 记一次请求并通过返回 true；超限返回 false。
 * 注意：这是函数实例内存里的 Map，多实例/重启会各自清零 —— 对 demo 来说
 * 「挡住脚本连续刷」就够了，不是严格的分布式限流（文档里也写明了这个局限）。
 */
export function checkAiRateLimit(ip) {
  const now = Date.now()
  const dayAgo = now - DAY_MS
  let stamps = buckets.get(ip)
  if (!stamps) {
    stamps = []
    buckets.set(ip, stamps)
  }

  // 丢掉 24 小时以前的记录
  let cut = 0
  while (cut < stamps.length && stamps[cut] < dayAgo) cut++
  if (cut > 0) stamps.splice(0, cut)

  const lastMinute = stamps.filter((t) => t > now - RATE_WINDOW_MS).length
  if (lastMinute >= RATE_MAX_PER_MINUTE || stamps.length >= RATE_MAX_PER_DAY) return false

  stamps.push(now)

  // Map 别无限长：demo 级别，超过 5000 个 IP 时删掉最早加入的那个
  if (buckets.size > 5000) {
    const oldest = buckets.keys().next().value
    if (oldest !== undefined) buckets.delete(oldest)
  }
  return true
}

/* ---------- L1：请求体校验 ---------- */

/**
 * 校验前端传来的 messages。
 * 返回 { ok: true, messages } 或 { ok: false, code, message }。
 * 只接受 user / assistant —— 前端传 system 会被拒，system 只由服务端拼。
 */
export function parseAiMessages(input) {
  if (!Array.isArray(input)) return { ok: false, code: 'INVALID', message: '消息格式不对。' }
  if (input.length === 0) return { ok: false, code: 'EMPTY', message: '说点什么再发送。' }
  if (input.length > AI_MAX_MESSAGES) {
    return { ok: false, code: 'TOO_MANY', message: `一次最多带 ${AI_MAX_MESSAGES} 条消息，清空对话后重新问吧。` }
  }

  const messages = []
  let total = 0
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') return { ok: false, code: 'INVALID', message: '消息格式不对。' }
    const role = raw.role
    if (role !== 'user' && role !== 'assistant') return { ok: false, code: 'INVALID', message: '消息角色不对。' }
    const content = typeof raw.content === 'string' ? raw.content.trim() : ''
    if (!content) return { ok: false, code: 'EMPTY', message: '消息不能是空的。' }
    if (content.length > AI_MAX_MESSAGE_LENGTH) {
      return { ok: false, code: 'TOO_LONG', message: `单条消息最多 ${AI_MAX_MESSAGE_LENGTH} 个字。` }
    }
    total += content.length
    messages.push({ role, content })
  }

  if (total > AI_MAX_TOTAL_LENGTH) {
    return { ok: false, code: 'TOO_LONG', message: '对话太长了，清空对话后重新问吧。' }
  }
  return { ok: true, messages }
}

/* ---------- 上游配置 ---------- */

export function aiBaseUrl() {
  return String(process.env.AI_BASE_URL || 'https://ai-gateway.edgeone.link/v1').replace(/\/+$/, '')
}

export function aiModel() {
  return process.env.AI_MODEL || '@makers/deepseek-flash'
}

/** 服务端发给上游的 messages：system 在最前，其余原样（已校验过形状） */
export function buildUpstreamMessages(messages) {
  return [{ role: 'system', content: AI_SYSTEM_PROMPT }, ...messages]
}
