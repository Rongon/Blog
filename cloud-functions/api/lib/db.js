/**
 * 数据库入口。
 *
 * 用 Supabase 托管的 PostgreSQL，但**只把 Supabase 当数据库用**：
 * 通过 @supabase/postgrest-js 的 HTTPS Data API（PostgREST）访问（不用 pg 的 TCP 连接），
 * 不用 Supabase Auth、也不依赖 RLS 策略（登录和权限判断都在 Express 代码里）。
 *
 * 为什么不用 @supabase/supabase-js：它创建客户端时会初始化 Realtime，
 * 在 Node 20 及以下没有原生 WebSocket 会直接抛错；而这个项目从不使用 Realtime。
 *
 * 环境变量（线上在 EdgeOne 控制台「环境变量」里配，本地放 .env.local）：
 *   SUPABASE_URL         - 项目 URL（https://xxxx.supabase.co）
 *   SUPABASE_SECRET_KEY  - 服务端密钥（service_role / secret key），只放服务端，不加 VITE_ 前缀
 *
 * 备选：EdgeOne 内置 PostgreSQL（MY_PG_URL / MY_PG_SECRET_KEY）。两个都配时优先 Supabase。
 */
import { PostgrestClient } from '@supabase/postgrest-js'
import { createClient as createEdgeClient } from '@edgeone/makers-pg'

let cached = null

function resolveConfig() {
  const supabaseUrl = process.env.SUPABASE_URL
  const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
  if (supabaseUrl && supabaseKey) {
    return { provider: 'supabase', url: supabaseUrl, key: supabaseKey }
  }
  const pgUrl = process.env.MY_PG_URL
  const pgKey = process.env.MY_PG_SECRET_KEY
  if (pgUrl && pgKey) {
    return { provider: 'edgeone', url: pgUrl, key: pgKey }
  }
  const err = new Error('数据库还没配置（缺少 SUPABASE_URL / SUPABASE_SECRET_KEY）')
  err.code = 'DB_NOT_CONFIGURED'
  throw err
}

/** 取客户端（按 provider + URL + KEY 缓存，避免每个请求都新建） */
export function getDb() {
  const cfg = resolveConfig()
  const cacheKey = `${cfg.provider}:${cfg.url}:${cfg.key.length}`
  if (!cached || cached.cacheKey !== cacheKey) {
    const client =
      cfg.provider === 'supabase'
        ? new PostgrestClient(new URL('rest/v1', cfg.url).href, {
            headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}` },
            schema: 'public',
          })
        : createEdgeClient(cfg.url, cfg.key)
    cached = { cacheKey, client }
  }
  return cached.client
}
