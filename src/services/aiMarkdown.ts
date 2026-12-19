/**
 * 把 AI 回复里的 Markdown 渲染成 HTML，并给代码块上色（highlight.js）。
 *
 * 【为什么是动态 import】
 * markdown-it + highlight.js 是几十 KB 级别的库。首页的性能数字是优化过的
 * （LCP 1.05s / CLS 0），不能让新加的功能把入口包重新拖大。
 * 所以它们只在「第一次打开聊天面板」时才加载 —— 和 AuthMenu 那一招一样。
 *
 * 【安全】markdown-it 关掉 html（html: false），模型输出里的 <script> 之类
 * 会被当成文本转义，不会被执行。
 */

type Renderer = (text: string) => string

let rendererPromise: Promise<Renderer> | null = null

export function loadMarkdownRenderer(): Promise<Renderer> {
  if (!rendererPromise) rendererPromise = createRenderer()
  return rendererPromise
}

async function createRenderer(): Promise<Renderer> {
  const [{ default: MarkdownIt }, { highlightCode }] = await Promise.all([
    import('markdown-it'),
    import('./aiHighlight'),
  ])

  const md = new MarkdownIt({
    html: false,
    linkify: true,
    breaks: true,
    highlight: highlightCode,
  })

  // 外面的链接一律新窗口打开（加 rel 防钓鱼）
  const defaultLinkOpen =
    md.renderer.rules.link_open ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options))

  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx]
    if (token) {
      token.attrSet('target', '_blank')
      token.attrSet('rel', 'noopener noreferrer')
    }
    return defaultLinkOpen(tokens, idx, options, env, self)
  }

  return (text: string) => md.render(text)
}
