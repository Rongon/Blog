/**
 * AI 聊天的数据层。
 *
 * 只认一个接口：POST /api/ai/chat。响应是 OpenAI 兼容的 SSE 流：
 *   data: {"choices":[{"delta":{"content":"..."}}]}
 *   data: [DONE]
 *
 * 【为什么用 fetch 而不是 EventSource】
 * EventSource 只能发 GET、不能带请求体；聊天要 POST 一段 JSON，所以
 * 业界标准写法就是 fetch + response.body.getReader()，自己按行读 SSE。
 *
 * 页面只需要调 streamChat(messages, onDelta, signal)，不需要知道上游是哪个模型。
 */

export type AiRole = 'user' | 'assistant'

export interface AiMessage {
  role: AiRole
  content: string
}

/** 和云函数 lib/ai.js 里的常量保持一致（前端先自己拦一道，省一次网络往返） */
export const AI_MAX_MESSAGE_LENGTH = 2000
/** 每次带最近 N 条历史发给后端（= 5 轮问答） */
export const AI_HISTORY_LIMIT = 10

export type AiErrorCode =
  | 'EMPTY'
  | 'TOO_LONG'
  | 'TOO_MANY'
  | 'INVALID'
  | 'RATE_LIMITED'
  | 'NOT_CONFIGURED'
  | 'UPSTREAM'
  | 'ABORTED'
  | 'NETWORK'
  | 'UNKNOWN'

export class AiChatError extends Error {
  code: AiErrorCode

  constructor(code: AiErrorCode, message: string) {
    super(message)
    this.name = 'AiChatError'
    this.code = code
  }
}

const KNOWN_CODES: AiErrorCode[] = [
  'EMPTY',
  'TOO_LONG',
  'TOO_MANY',
  'INVALID',
  'RATE_LIMITED',
  'NOT_CONFIGURED',
  'UPSTREAM',
  'ABORTED',
  'NETWORK',
  'UNKNOWN',
]

interface ApiErrorBody {
  error?: { code?: string; message?: string }
}

interface ChatChunk {
  choices?: Array<{ delta?: { content?: unknown } }>
  error?: { message?: string } | string
}

/** 把后端 { error: { code, message } } 翻译成 AiChatError */
async function toAiChatError(res: Response): Promise<AiChatError> {
  let code: AiErrorCode = 'UNKNOWN'
  let message = '请求失败了，稍后重试。'
  try {
    const json = (await res.json()) as ApiErrorBody
    const raw = json.error?.code
    if (raw && (KNOWN_CODES as string[]).includes(raw)) code = raw as AiErrorCode
    if (json.error?.message) message = json.error.message
  } catch {
    // 响应不是 JSON（例如网关直接回 HTML 错误页），保留默认文案
  }
  if (res.status === 429 && code === 'UNKNOWN') code = 'RATE_LIMITED'
  return new AiChatError(code, message)
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return err instanceof DOMException ? err.name === 'AbortError' : false
}

/**
 * 解析一个 SSE 事件块（两条空行之间的内容）。
 * 返回 true 表示收到 [DONE]，调用方应停止读取。
 * 抛出 AiChatError 表示上游在流里报了错。
 */
function consumeSseBlock(block: string, onDelta: (text: string) => void): boolean {
  for (const line of block.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload) continue
    if (payload === '[DONE]') return true

    let chunk: ChatChunk
    try {
      chunk = JSON.parse(payload) as ChatChunk
    } catch {
      continue // 不完整/非 JSON 的行直接跳过，不要让整条流崩掉
    }

    if (chunk.error) {
      const message =
        typeof chunk.error === 'string'
          ? chunk.error
          : typeof chunk.error.message === 'string'
            ? chunk.error.message
            : 'AI 回答出错了，稍后再试。'
      throw new AiChatError('UPSTREAM', message)
    }

    const delta = chunk.choices?.[0]?.delta?.content
    if (typeof delta === 'string' && delta) onDelta(delta)
  }
  return false
}

/**
 * 发起一次流式对话；每收到一段文本就回调 onDelta。
 * 传 signal 可以中止（「停止生成」按钮用 AbortController）。
 */
export async function streamChat(
  messages: AiMessage[],
  onDelta: (text: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  let res: Response
  try {
    res = await fetch('/api/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ messages }),
      signal,
    })
  } catch (err) {
    if (isAbortError(err, signal)) throw new AiChatError('ABORTED', '已停止生成。')
    throw new AiChatError('NETWORK', '网络开小差了，稍后再试。')
  }

  if (!res.ok) throw await toAiChatError(res)
  if (!res.body) throw new AiChatError('UNKNOWN', '这个浏览器不支持流式读取。')

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      // SSE 事件之间以空行分隔
      let sep = buffer.indexOf('\n\n')
      let finished = false
      while (sep !== -1) {
        const block = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        if (consumeSseBlock(block, onDelta)) {
          finished = true
          break
        }
        sep = buffer.indexOf('\n\n')
      }
      if (finished) break
    }

    // 流可能在最后一个事件后直接结束（没来得及补空行）
    if (buffer.trim()) consumeSseBlock(buffer.trim(), onDelta)
  } catch (err) {
    if (err instanceof AiChatError) throw err
    if (isAbortError(err, signal)) throw new AiChatError('ABORTED', '已停止生成。')
    throw new AiChatError('NETWORK', '连接中断了，稍后再试。')
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* 已经释放 */
    }
  }
}
