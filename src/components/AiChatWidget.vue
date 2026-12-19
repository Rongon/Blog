<script setup lang="ts">
/**
 * 全站的 AI 聊天小工具：右下角一个悬浮圆按钮，点开是一个对话面板。
 *
 * 【它只做 UI 和状态】
 * 发消息 / 读 SSE 流在 `services/aiChat.ts`，Markdown 渲染在 `services/aiMarkdown.ts`
 * （后者连同 highlight.js 一起只在第一次打开面板时才动态加载，不拖首页）。
 *
 * 【多轮对话存在哪】组件内存里的 messages 数组（只把最近 10 条发给后端）。
 * 刷新页面就清空，不落数据库 —— 个人站点的小 demo，这样足够。
 *
 * 【优化前（naive）版本不显示它】vite.config.ts 里用 alias 把它替换成空组件。
 */
import { nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import {
  AI_HISTORY_LIMIT,
  AI_MAX_MESSAGE_LENGTH,
  AiChatError,
  streamChat,
  type AiMessage,
  type AiRole,
} from '@/services/aiChat'
import { loadMarkdownRenderer } from '@/services/aiMarkdown'

interface ChatMessage {
  id: number
  role: AiRole
  content: string
  /** Markdown 渲染后的 HTML（只有 assistant 消息有） */
  html?: string
}

const open = ref(false)
const input = ref('')
const messages = ref<ChatMessage[]>([])
const streaming = ref(false)
const error = ref('')
const scroller = ref<HTMLElement | null>(null)
const textarea = ref<HTMLTextAreaElement | null>(null)
const fab = ref<HTMLButtonElement | null>(null)

let nextId = 1
let controller: AbortController | null = null
let renderer: ((text: string) => string) | null = null
let renderTimer: number | null = null
let renderTarget: ChatMessage | null = null

async function ensureRenderer(): Promise<((text: string) => string) | null> {
  if (!renderer) {
    try {
      renderer = await loadMarkdownRenderer()
    } catch {
      renderer = null
    }
  }
  return renderer
}

/** 流式期间节流：60ms 渲染一次，只渲染正在写的那条消息 */
function scheduleRender(msg: ChatMessage) {
  renderTarget = msg
  if (renderTimer !== null) return
  renderTimer = window.setTimeout(() => {
    renderTimer = null
    const target = renderTarget
    renderTarget = null
    if (!target) return
    void ensureRenderer().then((r) => {
      if (r && target.content) target.html = r(target.content)
    })
  }, 60)
}

function scrollToBottom() {
  void nextTick(() => {
    const el = scroller.value
    if (el) el.scrollTop = el.scrollHeight
  })
}

async function send() {
  if (streaming.value) return
  const text = input.value.trim()
  if (!text) return
  if (text.length > AI_MAX_MESSAGE_LENGTH) {
    error.value = `单条消息最多 ${AI_MAX_MESSAGE_LENGTH} 个字。`
    return
  }

  const history: AiMessage[] = messages.value
    .filter((m) => m.content.trim() !== '')
    .map((m) => ({ role: m.role, content: m.content }))
  const outgoing: AiMessage[] = [...history, { role: 'user' as const, content: text }].slice(-AI_HISTORY_LIMIT)

  error.value = ''
  input.value = ''
  messages.value.push({ id: nextId++, role: 'user', content: text })
  const assistant = reactive<ChatMessage>({ id: nextId++, role: 'assistant', content: '' })
  messages.value.push(assistant)

  const myController = new AbortController()
  controller = myController
  streaming.value = true
  scrollToBottom()
  void ensureRenderer()

  try {
    await streamChat(
      outgoing,
      (delta) => {
        assistant.content += delta
        scheduleRender(assistant)
        scrollToBottom()
      },
      myController.signal,
    )

    if (!assistant.content) {
      error.value = 'AI 没有给出回答，稍后再试。'
      const index = messages.value.indexOf(assistant)
      if (index !== -1) messages.value.splice(index, 1)
    } else {
      const r = await ensureRenderer()
      if (r) assistant.html = r(assistant.content)
    }
  } catch (err) {
    if (err instanceof AiChatError) {
      if (err.code !== 'ABORTED') error.value = err.message
    } else {
      error.value = '出了点问题，稍后再试。'
    }
  } finally {
    if (controller === myController) {
      controller = null
      streaming.value = false
    }
    scrollToBottom()
  }
}

function stop() {
  controller?.abort()
}

function clearChat() {
  const active = controller
  controller = null
  active?.abort()
  streaming.value = false
  messages.value = []
  error.value = ''
  input.value = ''
  // 清空后输入框回到可用状态
  void nextTick(() => textarea.value?.focus())
}

function close() {
  open.value = false
}

function onTextareaKeydown(event: KeyboardEvent) {
  // 中文输入法选词时的 Enter 不算发送
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    void send()
  }
}

function onGlobalKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && open.value) close()
}

watch(open, async (isOpen) => {
  if (isOpen) {
    void ensureRenderer()
    await nextTick()
    textarea.value?.focus()
    scrollToBottom()
  } else {
    fab.value?.focus()
  }
})

onMounted(() => document.addEventListener('keydown', onGlobalKeydown))

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onGlobalKeydown)
  controller?.abort()
  if (renderTimer !== null) window.clearTimeout(renderTimer)
})
</script>

<template>
  <div class="aic">
    <section v-if="open" class="aic-panel" role="dialog" aria-label="AI 助手">
      <header class="aic-head">
        <span class="aic-kicker">ASK AI</span>
        <h2 class="aic-title">AI 助手</h2>
        <div class="aic-actions">
          <button v-if="messages.length > 0" class="aic-tool" type="button" @click="clearChat">清空</button>
          <button class="aic-tool aic-close" type="button" aria-label="关闭 AI 助手" @click="close">×</button>
        </div>
      </header>

      <div ref="scroller" class="aic-msgs">
        <div v-if="messages.length === 0" class="aic-empty">
          <p>随便问点什么，都会由这个网站背后的模型直接回答。</p>
          <p class="aic-empty-sub">内容由 AI 生成，仅供参考。</p>
        </div>

        <div v-for="m in messages" :key="m.id" class="aic-row" :class="m.role">
          <span class="aic-who">{{ m.role === 'user' ? '你' : 'AI' }}</span>
          <div v-if="m.role === 'user'" class="aic-user">{{ m.content }}</div>
          <div v-else class="aic-ai">
            <div v-if="m.html" class="aic-md" v-html="m.html"></div>
            <span v-else class="aic-typing" aria-hidden="true">···</span>
          </div>
        </div>

        <p v-if="error" class="aic-error" role="alert">{{ error }}</p>
      </div>

      <form class="aic-form" @submit.prevent="send">
        <textarea
          ref="textarea"
          v-model="input"
          class="aic-input"
          rows="2"
          :maxlength="AI_MAX_MESSAGE_LENGTH"
          placeholder="说点什么…（Enter 发送，Shift+Enter 换行）"
          @keydown="onTextareaKeydown"
        ></textarea>
        <button v-if="streaming" class="aic-btn aic-stop" type="button" @click="stop">停止</button>
        <button v-else class="aic-btn" type="submit" :disabled="!input.trim()">发送</button>
      </form>

      <p class="aic-foot">内容由 AI 生成，仅供参考</p>
    </section>

    <button
      ref="fab"
      class="aic-fab"
      type="button"
      :aria-expanded="open"
      aria-label="AI 助手"
      title="AI 助手"
      @click="open = !open"
    >
      AI
    </button>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/breakpoints' as *;

.aic-fab {
  position: fixed;
  right: 24px;
  bottom: 24px;
  z-index: 900;
  width: 46px;
  height: 46px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  font-family: var(--font-mono);
  font-size: 13px;
  letter-spacing: 0.06em;
  color: var(--ink);
  background: var(--bg);
  border: 1px solid var(--ink);
  border-radius: 50%;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.12);
  cursor: pointer;
  transition:
    background 0.16s ease,
    color 0.16s ease;

  &:hover {
    background: var(--ink);
    color: var(--bg);
  }
}

.aic-panel {
  position: fixed;
  right: 24px;
  bottom: 84px;
  z-index: 950;
  display: flex;
  flex-direction: column;
  width: 388px;
  max-width: calc(100vw - 32px);
  height: 600px;
  max-height: calc(100vh - 110px);
  font-family: var(--font-sans);
  color: var(--ink);
  background: var(--bg);
  border: 1px solid var(--rule);
  border-radius: var(--radius);
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.2);
  overflow: hidden;
}

.aic-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex: 0 0 auto;
  padding: 12px 14px 11px;
  border-bottom: 1px solid var(--rule);
}

.aic-kicker {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.16em;
  color: var(--faint);
}

.aic-title {
  margin: 0;
  font-family: var(--font-serif);
  font-size: 16px;
  font-weight: 400;
  line-height: 1.4;
}

.aic-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
}

.aic-tool {
  appearance: none;
  padding: 2px 4px;
  background: none;
  border: 0;
  font-family: var(--font-sans);
  font-size: 12.5px;
  line-height: 1.4;
  color: var(--muted);
  cursor: pointer;

  &:hover {
    color: var(--ink);
  }
}

.aic-close {
  padding: 0 2px;
  font-size: 20px;
  line-height: 1;
}

.aic-msgs {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
}

.aic-empty {
  margin: auto 0;
  text-align: center;
  font-size: 13.5px;
  line-height: 1.9;
  color: var(--muted);

  p {
    margin: 0 0 6px;
  }
}

.aic-empty-sub {
  font-size: 12px;
  color: var(--faint);
}

.aic-row {
  display: flex;
  flex-direction: column;
  gap: 4px;

  &.user {
    align-items: flex-end;
  }
}

.aic-who {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.14em;
  color: var(--faint);
}

.aic-user {
  max-width: 86%;
  padding: 8px 11px;
  font-family: var(--font-serif);
  font-size: 14.5px;
  line-height: 1.7;
  color: var(--bg);
  background: var(--ink);
  border-radius: var(--radius);
  white-space: pre-wrap;
  word-break: break-word;
}

.aic-ai {
  max-width: 100%;
  padding: 9px 11px;
  font-family: var(--font-serif);
  font-size: 14.5px;
  line-height: 1.75;
  word-break: break-word;
  background: var(--surface);
  border: 1px solid var(--rule-soft);
  border-radius: var(--radius);
}

.aic-typing {
  color: var(--faint);
  letter-spacing: 0.18em;
}

.aic-error {
  margin: 0;
  font-family: var(--font-sans);
  font-size: 12.5px;
  line-height: 1.6;
  text-align: center;
  color: var(--danger);
}

/* ---------- Markdown 渲染（v-html 的内容要用 :deep 穿透） ---------- */

.aic-md {
  :deep(p) {
    margin: 0 0 0.7em;
  }

  :deep(p:last-child) {
    margin-bottom: 0;
  }

  :deep(h1),
  :deep(h2),
  :deep(h3),
  :deep(h4),
  :deep(h5),
  :deep(h6) {
    margin: 0.9em 0 0.45em;
    font-size: 1.02em;
    font-weight: 700;
    line-height: 1.5;
  }

  :deep(h1:first-child),
  :deep(h2:first-child),
  :deep(h3:first-child),
  :deep(h4:first-child) {
    margin-top: 0;
  }

  :deep(ul),
  :deep(ol) {
    margin: 0 0 0.7em;
    padding-left: 1.5em;
  }

  :deep(li) {
    margin: 0.22em 0;
  }

  :deep(a) {
    color: var(--link);
    border-bottom-color: transparent;
  }

  :deep(strong) {
    font-weight: 700;
  }

  :deep(code) {
    padding: 1px 4px;
    font-family: var(--font-mono);
    font-size: 0.86em;
    background: var(--code-bg);
    border-radius: 2px;
  }

  :deep(pre) {
    margin: 0.7em 0;
    padding: 10px 12px;
    overflow-x: auto;
    line-height: 1.6;
    background: var(--code-bg);
    border: 1px solid var(--rule-soft);
    border-radius: var(--radius);
  }

  :deep(pre code) {
    display: block;
    padding: 0;
    font-size: 12.5px;
    white-space: pre;
    background: none;
    border-radius: 0;
  }

  :deep(blockquote) {
    margin: 0.6em 0;
    padding: 2px 0 2px 10px;
    color: var(--muted);
    border-left: 2px solid var(--rule);
  }

  :deep(hr) {
    margin: 1em 0;
    border: 0;
    border-top: 1px solid var(--rule);
  }

  :deep(table) {
    margin: 0.6em 0;
    font-family: var(--font-sans);
    font-size: 13px;
    border-collapse: collapse;
  }

  :deep(th),
  :deep(td) {
    padding: 4px 8px;
    border: 1px solid var(--rule);
  }

  /* highlight.js 的 token 颜色 —— 变量定义在 tokens.scss（深浅两套） */
  :deep(.hljs-keyword),
  :deep(.hljs-selector-tag),
  :deep(.hljs-built_in),
  :deep(.hljs-template-tag),
  :deep(.hljs-doctag) {
    color: var(--hl-keyword);
  }

  :deep(.hljs-string),
  :deep(.hljs-regexp),
  :deep(.hljs-symbol) {
    color: var(--hl-string);
  }

  :deep(.hljs-number),
  :deep(.hljs-literal) {
    color: var(--hl-number);
  }

  :deep(.hljs-comment),
  :deep(.hljs-quote) {
    color: var(--hl-comment);
    font-style: italic;
  }

  :deep(.hljs-title),
  :deep(.hljs-section) {
    color: var(--hl-title);
  }

  :deep(.hljs-attr),
  :deep(.hljs-attribute),
  :deep(.hljs-property),
  :deep(.hljs-variable),
  :deep(.hljs-type),
  :deep(.hljs-params),
  :deep(.hljs-meta) {
    color: var(--hl-attr);
  }

  :deep(.hljs-emphasis) {
    font-style: italic;
  }

  :deep(.hljs-strong) {
    font-weight: 700;
  }
}

/* ---------- 输入框 ---------- */

.aic-form {
  display: flex;
  gap: 8px;
  align-items: stretch;
  flex: 0 0 auto;
  padding: 10px 12px 6px;
  background: var(--bg);
  border-top: 1px solid var(--rule);
}

.aic-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 46px;
  padding: 8px 10px;
  resize: none;
  font-family: var(--font-sans);
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--ink);
  background: var(--surface);
  border: 1px solid var(--rule);
  border-radius: var(--radius);
  outline: none;

  &::placeholder {
    color: var(--faint);
  }

  &:focus {
    border-color: var(--ink);
  }
}

.aic-btn {
  flex: 0 0 auto;
  height: 46px;
  padding: 0 14px;
  font-family: var(--font-sans);
  font-size: 13px;
  color: var(--bg);
  background: var(--ink);
  border: 1px solid var(--ink);
  border-radius: var(--radius);
  cursor: pointer;

  &:disabled {
    opacity: 0.35;
    cursor: default;
  }
}

.aic-stop {
  color: var(--ink);
  background: var(--bg);
}

.aic-foot {
  flex: 0 0 auto;
  margin: 0;
  padding: 0 12px 8px;
  font-family: var(--font-sans);
  font-size: 10.5px;
  line-height: 1.5;
  text-align: center;
  color: var(--faint);
  background: var(--bg);
}

@include md-down {
  .aic-fab {
    right: 16px;
    bottom: 18px;
    width: 44px;
    height: 44px;
  }

  .aic-panel {
    right: 16px;
    bottom: 74px;
    height: 64vh;
  }
}

@include sm-down {
  .aic-fab {
    right: 12px;
    bottom: 16px;
    width: 42px;
    height: 42px;
  }

  .aic-panel {
    top: 0;
    right: 0;
    bottom: 0;
    left: 0;
    width: auto;
    max-width: none;
    height: auto;
    max-height: none;
    border: 0;
    border-radius: 0;
  }

  .aic-foot {
    padding-bottom: max(8px, env(safe-area-inset-bottom));
  }
}
</style>
