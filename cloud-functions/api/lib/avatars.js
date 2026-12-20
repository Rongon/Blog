/**
 * 用户头像：把小程序 chooseAvatar 选中的图片存到 EdgeOne Pages Blob。
 *
 * 只接收位图（JPEG / PNG / WebP），按文件头判断真实格式，不相信客户端声明的
 * Content-Type；文件名由服务端随机生成，数据库只存站内相对地址。
 */

import { randomBytes } from 'node:crypto'
import { getStore } from '@edgeone/pages-blob'

export const AVATAR_MAX_BYTES = 2 * 1024 * 1024
const STORE_NAME = 'blog-avatars'
const FILE_PATTERN = /^[a-f0-9]{32}\.(jpg|png|webp)$/

const IMAGE_TYPES = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
}

/** 按魔数识别位图，返回扩展名；不是支持的格式返回 null。 */
export function detectAvatarImage(buffer) {
  if (!buffer || typeof buffer.length !== 'number') return null
  const b = Buffer.from(buffer)
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (
    b.length >= 8 &&
    b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
    b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a
  ) return 'png'
  if (
    b.length >= 12 &&
    b.toString('ascii', 0, 4) === 'RIFF' &&
    b.toString('ascii', 8, 12) === 'WEBP'
  ) return 'webp'
  return null
}

export function isAvatarFileName(value) {
  return typeof value === 'string' && FILE_PATTERN.test(value)
}

export function avatarContentType(fileName) {
  const ext = String(fileName).split('.').pop()
  return IMAGE_TYPES[ext] || null
}

/** 站内头像相对地址 → 可公开访问的绝对地址；外站（例如 GitHub）头像原样返回。 */
export function publicAvatarUrl(value, site) {
  if (typeof value !== 'string' || !value) return null
  if (value.startsWith('/api/avatars/')) return `${site}${value}`
  return value
}

/** 从库里的头像地址还原 Blob key（只认本服务生成的头像，外站 URL 不动）。 */
export function avatarStoreKey(value) {
  if (typeof value !== 'string' || !value.startsWith('/api/avatars/')) return ''
  const file = value.slice('/api/avatars/'.length)
  return isAvatarFileName(file) ? `avatars/${file}` : ''
}

let memoryStore = null
let injectedStore = null

/**
 * 本地 dev-api / 单元测试没有 Makers 的 Blob 凭证。
 * 生产环境要求显式配置：只有设置了 AVATAR_STORE_MEMORY=1 或测试注入才走内存。
 */
function avatarStore() {
  if (injectedStore) return injectedStore
  if (process.env.AVATAR_STORE_MEMORY === '1') {
    if (!memoryStore) {
      const blobs = new Map()
      memoryStore = {
        async set(key, value) { blobs.set(key, Buffer.from(value).toString('base64')) },
        async get(key, options) {
          const stored = blobs.get(key)
          if (!stored) return options?.type === 'json' ? null : null
          const bytes = Buffer.from(stored, 'base64')
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        },
        async delete(key) { blobs.delete(key) },
      }
    }
    return memoryStore
  }
  return getStore({ name: STORE_NAME, consistency: 'strong' })
}

export async function saveAvatar(buffer, ext) {
  const file = `${randomBytes(16).toString('hex')}.${ext}`
  const key = `avatars/${file}`
  const store = avatarStore()
  const bytes = Buffer.from(buffer)
  const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  await store.set(key, body, { cacheControl: 'public, max-age=31536000, immutable' })
  return { file, key, path: `/api/avatars/${file}` }
}

export async function readAvatar(file) {
  const store = avatarStore()
  return store.get(`avatars/${file}`, { type: 'arrayBuffer', consistency: 'strong' })
}

/** 尽力清理被替换/保存失败的旧头像；清理失败不影响主流程。 */
export async function removeAvatar(key) {
  if (!key) return
  try {
    await avatarStore().delete(key)
  } catch (err) {
    console.warn('[avatars] cleanup failed:', err?.message || err)
  }
}

/** 仅测试注入（node:test 用），传 null 可恢复真实 store。 */
export function setAvatarStoreForTests(store) {
  injectedStore = store
  memoryStore = null
}
