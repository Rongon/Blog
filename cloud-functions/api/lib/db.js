/**
 * 数据库入口。
 *
 * 主数据源：EdgeOne Makers 托管的 PostgreSQL。把数据库绑定到项目（别名 MY_PG）后，
 * 函数会自动拿到 MY_PG_URL / MY_PG_PUBLISHABLE_KEY / MY_PG_SECRET_KEY；
 * 这里只用服务端密钥 MY_PG_SECRET_KEY（service_role，绕过 RLS），
 * 通过 @edgeone/makers-pg 的 HTTPS Data API 访问（不用 pg 的 TCP 连接）。
 *
 * 可选回退：Supabase 托管的 PostgreSQL（通过 @supabase/postgrest-js 访问），
 * 只有没配 MY_PG_* 而配了 SUPABASE_URL + SUPABASE_SECRET_KEY 时才会用到。
 * 两种方式都只把数据库当数据库用：不用 Supabase Auth、也不依赖 RLS 策略
 * （登录和权限判断都在 Express 代码里）。
 *
 * 环境变量（线上在 EdgeOne 控制台「环境变量」里配，本地放 .env.local）：
 *   MY_PG_URL            - EdgeOne PostgreSQL 的 Data API 地址（绑定项目后自动注入）
 *   MY_PG_SECRET_KEY     - 服务端密钥（sk_...），只放服务端，不加 VITE_ 前缀
 *   SUPABASE_URL / SUPABASE_SECRET_KEY - 可选回退（旧数据源）
 */
import { PostgrestClient } from '@supabase/postgrest-js'
import { createClient as createEdgeClient } from '@edgeone/makers-pg'

let cached = null

function resolveConfig() {
  const pgUrl = process.env.MY_PG_URL
  const pgKey = process.env.MY_PG_SECRET_KEY
  if (pgUrl && pgKey) {
    return { provider: 'edgeone', url: pgUrl, key: pgKey }
  }
  const supabaseUrl = process.env.SUPABASE_URL
  const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
  if (supabaseUrl && supabaseKey) {
    return { provider: 'supabase', url: supabaseUrl, key: supabaseKey }
  }
  const err = new Error('数据库还没配置（缺少 MY_PG_URL / MY_PG_SECRET_KEY）')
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
