/**
 * 把慢版产物 dist-naive 合进主站产物 dist/naive/，并生成两版的 SPA 回退页。
 *
 * 产物结构（同一个域名、同一份产物，一次部署全部上线）：
 *   dist/          快版（优化后）
 *   dist/naive/    慢版（优化前）
 *
 * 为什么要 404.html：静态服务器（EdgeOne、GitHub Pages 都是）直接访问
 * /articles/xxx 时磁盘上没有这个文件，找不到就给 404 页面，由前端路由接管。
 *
 * 用法：node scripts/merge-naive.mjs
 */

import { cp, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const DIST = join(ROOT, 'dist')
const NAIVE = join(ROOT, 'dist-naive')

function fail(msg) {
  console.error(`✗ ${msg}`)
  process.exit(1)
}

if (!existsSync(join(DIST, 'index.html'))) fail('dist/index.html 不存在 —— 快版没构建成功？')
if (!existsSync(NAIVE)) fail('dist-naive 不存在 —— 慢版没构建成功？')

// 快版：404 回退
await cp(join(DIST, 'index.html'), join(DIST, '404.html'))

// 慢版：入口改名、404 回退
const naiveEntry = join(NAIVE, 'index.naive.html')
const naiveIndex = join(NAIVE, 'index.html')
if (existsSync(naiveEntry)) await rename(naiveEntry, naiveIndex)
if (!existsSync(naiveIndex)) fail('dist-naive 里找不到 index.naive.html / index.html')
await cp(naiveIndex, join(NAIVE, '404.html'))

// 合进 dist/naive/
const target = join(DIST, 'naive')
await rm(target, { recursive: true, force: true })
await mkdir(target, { recursive: true })
await cp(NAIVE, target, { recursive: true })

// 自检：两版入口都在，慢版带原图
const must = [
  join(DIST, 'index.html'),
  join(DIST, '404.html'),
  join(target, 'index.html'),
  join(target, '404.html'),
  join(target, 'images'),
]
for (const f of must) {
  if (!existsSync(f)) fail(`合并后缺文件：${f}`)
}

const countJpg = async (dir) => {
  let n = 0
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) n += await countJpg(p)
    else if (/\.jpe?g$/i.test(e.name)) n += 1
  }
  return n
}
const jpgs = await countJpg(join(target, 'images'))
if (jpgs === 0) fail('慢版 images 里没有原图 —— 记得先跑 node scripts/copy-naive-images.mjs')

console.log(`合并完成：dist/naive/ 原图 ${jpgs} 张；快版 / ，慢版 /naive/`)
