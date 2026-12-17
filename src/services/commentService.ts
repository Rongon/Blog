/**
 * 评论的数据层（适配器）。
 *
 * 【为什么单独一层】页面只认这里的三个函数：list / create / remove。
 * 它们背后是自己的后端（/api/comments，Express + PostgreSQL），页面不需要知道。
 * 想换存储，只改这个文件，组件一行都不用动。
 *
 * 【这一层负责的四件事】
 *   1. 数据形状转换：后端返回的就是前端的 camelCase，这里只做默认值兜底
 *   2. 错误翻译：把后端 { error: { code, message } } 变成 CommentError
 *   3. 幂等：clientId 由调用方生成；后端把 (user_id, client_id) 唯一约束当成功兜底
 *   4. 可取消：把 AbortSignal 传给底层的 fetch
 */

import { checkBannedWords, MAX_COMMENT_LENGTH } from '@/data/bannedWords'

const API = '/api/comments'

/** 页面上用的评论 */
export interface Comment {
  id: string
  postSlug: string
  authorId: string
  authorName: string
  body: string
  createdAt: string
  /** 客户端生成的幂等键 */
  clientId: string
  /** 乐观更新用：这条还在路上（本地临时态，不来自服务端） */
  pending?: boolean
}

export interface CreateCommentInput {
  postSlug: string
  body: string
  /** 幂等键。同一条评论重试时必须传同一个值 */
  clientId: string
}

/**
 * 错误码。写成一个联合类型而不是 `string`，是为了让「拼错」变成编译错误：
 * 调用方的 switch / if 一旦写错分支，编译器当场报出来，而不是安静地永远不命中。
 */
export type CommentErrorCode =
  | 'EMPTY'
  | 'TOO_LONG'
  | 'BANNED'
  | 'RATE_LIMITED'
  | 'DUPLICATE'
  | 'INVALID'
  | 'FORBIDDEN'
  | 'UNAUTHORIZED'
  | 'UNKNOWN'

/** 带错误码的评论异常，页面靠 code 决定怎么提示 */
export class CommentError extends Error {
  code: CommentErrorCode

  constructor(code: CommentErrorCode, message: string) {
    super(message)
    this.name = 'CommentError'
    this.code = code
  }
}

const KNOWN_CODES: CommentErrorCode[] = [
  'EMPTY',
  'TOO_LONG',
  'BANNED',
  'RATE_LIMITED',
  'DUPLICATE',
  'INVALID',
  'FORBIDDEN',
  'UNAUTHORIZED',
  'UNKNOWN',
]

interface ApiErrorBody {
  error?: { code?: string; message?: string }
}

/** 把后端的 { error: { code, message } } 翻译成 CommentError */
async function toCommentError(res: Response): Promise<CommentError> {
  let code: CommentErrorCode = 'UNKNOWN'
  let message = '请求失败了，稍后重试。'
  try {
    const json = (await res.json()) as ApiErrorBody
    const raw = json.error?.code
    if (raw && (KNOWN_CODES as string[]).includes(raw)) code = raw as CommentErrorCode
    if (json.error?.message) message = json.error.message
  } catch {
    // 响应不是 JSON（比如网关直接回了 HTML 错误页），保留默认文案
  }
  if (res.status === 401 && code === 'UNKNOWN') code = 'UNAUTHORIZED'
  if (res.status === 429 && code === 'UNKNOWN') code = 'RATE_LIMITED'
  return new CommentError(code, message)
}

/** 取某篇文章的评论，按时间倒序 */
export async function listComments(postSlug: string, signal?: AbortSignal): Promise<Comment[]> {
  const res = await fetch(`${API}?post=${encodeURIComponent(postSlug)}`, {
    headers: { Accept: 'application/json' },
    signal,
  })
  if (!res.ok) throw await toCommentError(res)
  const json = (await res.json()) as { comments?: Comment[] }
  return json.comments ?? []
}

/**
 * 发一条评论。
 *
 * 【幂等是怎么做到的】clientId 由调用方生成，同一次「发表」重试时保持不变。
 * 数据库上 (user_id, client_id) 有唯一约束，所以第二次插入必然冲突；
 * 后端会把冲突当成成功，把已经存在的那条读回来返回——用户看到的结果一样，
 * 也不会出现两条一模一样的评论。这就是「请求幂等」在代码里的样子。
 */
export async function createComment(input: CreateCommentInput): Promise<Comment> {
  const text = input.body.trim()

  if (!text) throw new CommentError('EMPTY', '评论不能是空的。')
  if (text.length > MAX_COMMENT_LENGTH) {
    throw new CommentError('TOO_LONG', `最多 ${MAX_COMMENT_LENGTH} 个字。`)
  }

  const banned = checkBannedWords(text)
  if (!banned.ok) {
    throw new CommentError('BANNED', `内容里有不允许出现的词（${banned.word}），改一下再发。`)
  }

  const res = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ postSlug: input.postSlug, body: text, clientId: input.clientId }),
  })
  if (!res.ok) throw await toCommentError(res)
  const json = (await res.json()) as { comment?: Comment }
  if (!json.comment) throw new CommentError('UNKNOWN', '服务端返回的数据不对，稍后重试。')
  return json.comment
}

/** 删自己的评论。删别人的后端会回 403。 */
export async function deleteComment(id: string): Promise<void> {
  const res = await fetch(`${API}/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (res.status === 204) return
  if (!res.ok) throw await toCommentError(res)
}
