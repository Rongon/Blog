/**
 * 登录状态。
 *
 * 【为什么用 Pinia】登录状态要被很多互不相关的组件读：顶栏（显示昵称/退出）、
 * 评论区（决定是显示输入框还是「登录后评论」）、登录页（登录成功后跳回去）。
 * 靠 props 一层层传会很痛苦，所以放在一个全局 store 里。
 *
 * 【真相源是什么】不是这个 store，是服务端的 httpOnly Cookie（JWT）。
 * 页面 JS 读不到那个 Cookie（故意的：XSS 偷不走），
 * 所以这个 store 只是登录态的一份**镜像**，靠 /api/auth/me 问出来。
 */

import { computed, ref } from 'vue'
import { defineStore } from 'pinia'

export interface AuthUser {
  id: string
  login: string
  name: string | null
  avatarUrl: string | null
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuthError'
  }
}

export const useAuthStore = defineStore('auth', () => {
  const user = ref<AuthUser | null>(null)
  /** 首次 /api/auth/me 是否已经完成。没完成之前不要急着显示「未登录」 */
  const ready = ref(false)

  const isLoggedIn = computed(() => Boolean(user.value))

  /**
   * 评论区显示的名字。按顺序找：
   * 1. GitHub 的 name（真实姓名，可能没设）
   * 2. GitHub 用户名（一定有）
   * 3. 实在没有再兜底「匿名」
   */
  const displayName = computed(() => {
    const u = user.value
    if (!u) return ''
    return u.name?.trim() || u.login || '匿名'
  })

  let started = false

  /**
   * 应用启动时调一次（或者登录组件挂载时调）。
   * 问一次服务端「我现在是谁」，并把结果镜像进 store。
   */
  async function init() {
    if (started) return
    started = true

    try {
      const res = await fetch('/api/auth/me', { headers: { Accept: 'application/json' } })
      if (res.ok) {
        const json = (await res.json()) as { user?: AuthUser }
        user.value = json.user ?? null
      } else {
        user.value = null
      }
    } catch {
      user.value = null
    } finally {
      ready.value = true
    }
  }

  /**
   * 用 GitHub 登录。
   *
   * 【它做了什么】整页跳去我们自己的 /api/auth/github/login，
   * 那个地址回 302 到 GitHub 授权页；用户点「Authorize」后，
   * GitHub 回调到 /api/auth/github/callback，服务端换 token、建用户、
   * 写 cookie、再把人送回站点首页。回来时浏览器已经带着登录 cookie 了。
   *
   * 【nextPath 是干什么的】从文章页点登录时，把当前地址存进 sessionStorage，
   * 回到站点后由 AuthMenu 负责再送回去 —— 因为这一跳是整页刷新，Vue 的状态全没了。
   */
  async function signInWithGitHub(nextPath = '/'): Promise<void> {
    if (nextPath && nextPath !== '/') {
      sessionStorage.setItem('p2026:after-login', nextPath)
    }
    window.location.href = '/api/auth/github/login'
  }

  async function signOut() {
    try {
      await fetch('/api/auth/logout', { method: 'POST' })
    } catch {
      // 网络失败也把本地镜像清掉：下次 init() 会以服务端为准
    }
    user.value = null
  }

  return {
    ready,
    user,
    isLoggedIn,
    displayName,
    init,
    signInWithGitHub,
    signOut,
  }
})
