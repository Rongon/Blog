/**
 * 本地跑后端：把 cloud-functions/api 那个 Express app 挂到 /api，监听 8787。
 *
 * 为什么不用 edgeone 的 dev 命令：
 *   1. 本地联调（Vite 5173 + 这个 8787）快、可控；
 *   2. 挂载前缀和 EdgeOne 线上一致（都剥掉 /api），只是这里用 app.use('/api', api) 模拟。
 *
 * 环境变量放 .env.local（已被 .gitignore 的 *.local 忽略）：
 *   GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET / JWT_SECRET / SITE_URL
 *   MY_PG_URL / MY_PG_SECRET_KEY（参考 .env.example；旧的 SUPABASE_* 仅作回退）
 */
import process from 'node:process'
import { existsSync } from 'node:fs'

const envFile = '.env.local'
if (existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile)
  } catch (err) {
    console.error(`[dev-api] 读取 ${envFile} 失败：`, err)
    process.exit(1)
  }
}

const express = (await import('express')).default
const { default: api } = await import('../cloud-functions/api/[[default]].js')

const app = express()
app.use('/api', api)

const port = Number(process.env.PORT || 8787)
app.listen(port, '127.0.0.1', () => {
  console.log(`[dev-api] http://127.0.0.1:${port}/api`)
})
