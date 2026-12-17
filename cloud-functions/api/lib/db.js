/**
 * 数据库入口。
 *
 * 用 EdgeOne 内置 PostgreSQL 的 HTTPS Data API（@edgeone/makers-pg），
 * 不用 pg / node-postgres 的 TCP 连接 —— 云端没有内网可达的 5432，
 * 而且绑定数据库后平台注入的本来就是这套地址和密钥。
 *
 * 环境变量（EdgeOne 绑定 PostgreSQL 后自动注入，别名默认 MY_PG）：
 *   MY_PG_URL         - Data API 地址
 *   MY_PG_SECRET_KEY  - 服务端私钥（sk_...），不受 RLS 限制，只放服务端
 */
import { createClient } from '@edgeone/makers-pg'

let cached = null

/** 取客户端（按 URL+KEY 缓存，避免每个请求都新建） */
export function getDb() {
  const url = process.env.MY_PG_URL
  const key = process.env.MY_PG_SECRET_KEY
  if (!url || !key) {
    const err = new Error('数据库还没配置（缺少 MY_PG_URL / MY_PG_SECRET_KEY）')
    err.code = 'DB_NOT_CONFIGURED'
    throw err
  }
  const cacheKey = `${url}:${key.length}`
  if (!cached || cached.cacheKey !== cacheKey) {
    cached = { cacheKey, client: createClient(url, key) }
  }
  return cached.client
}
