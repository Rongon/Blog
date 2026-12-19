# 站内 AI 聊天助手 · 接入与防护

> 2026-12-19 上线。纯通用聊天 demo：浏览器右下角「AI」→ 弹窗 → `POST /api/ai/chat` → EdgeOne Makers Models → SSE 流式返回 → Markdown + 代码高亮渲染。

## 它做了什么

- **全站**右下角悬浮按钮「AI」，点开聊天面板（桌面右侧卡片，手机全屏），跟随站点深浅主题。
- **流式输出**：模型边生成边显示；可「停止生成」、可「清空对话」；Enter 发送、Shift+Enter 换行。
- **Markdown + 代码高亮**：`markdown-it` 渲染、`highlight.js` 上色，代码颜色用 CSS 变量（`--hl-*`）跟随深浅主题。
- **多轮上下文**：前端内存里保留最近 10 条（约 5 轮）发给服务端；刷新/关闭即清空，**不存数据库**。
- **优化前 /naive/ 版本同样有它**：两版同一份源码、同一套交互，唯一变量仍是性能（`pnpm check:parity` 22/22 通过）。

## 架构与数据流

```
浏览器 AiChatWidget.vue
  └─ POST /api/ai/chat   body: { messages: [{ role: 'user'|'assistant', content }] }
       └─ EdgeOne Node Functions · cloud-functions/api/[[default]].js（第 533 行）
            ├─ checkAiRateLimit(ip)        L2 限流（EdgeOne Blob，强一致）
            ├─ parseAiMessages(messages)   L1 校验（形状 / 长度 / 条数）
            ├─ 服务端拼 system、固定 model · temperature · max_tokens
            └─ POST https://ai-gateway.edgeone.link/v1/chat/completions（stream: true）
                  Authorization: Bearer $MAKERS_MODELS_KEY
       ← text/event-stream 原样透传
  └─ fetch + response.body.getReader() + TextDecoder 解析 SSE
       ← data: {"choices":[{"delta":{"content":"…"}}]} … data: [DONE]
```

模型默认 `@makers/deepseek-flash`（EdgeOne Makers 内置模型）；`AI_BASE_URL`、`AI_MODEL` 可用环境变量覆盖。

## 防护（L1 + L2）

### L1：请求校验（`cloud-functions/api/lib/ai.js → parseAiMessages`）

| 规则 | 值 | 失败返回 |
| --- | --- | --- |
| messages 必须是数组 | — | 400 `INVALID` |
| 不能为空 | — | 400 `EMPTY` |
| 消息条数 | ≤ 10 | 400 `TOO_MANY` |
| 角色只允许 `user` / `assistant`（前端传 `system` 会被拒，system 只由服务端加） | — | 400 `INVALID` |
| 单条非空、trim 后 ≤ 2000 字 | — | 400 `EMPTY` / `TOO_LONG` |
| 总长度 | ≤ 8000 字 | 400 `TOO_LONG` |

服务端写死：`model`、`temperature: 0.7`、`max_tokens: 800`、system 提示「你是一个乐于助人的 AI 助手，用中文简洁回答。」；请求体里传别的参数一律不看。
超时：30 秒没收到上游任何分片就中止（每收到一片重新计时）；浏览器关闭/点停止时 `res.on('close')` abort 上游。

### L2：同 IP 限流（`checkAiRateLimit`）

- 规则：**每分钟 ≤ 10 次、每 24 小时 ≤ 200 次**；超限返回 `429 RATE_LIMITED`「问得有点快，歇一会儿再问吧。」
- 存储：**EdgeOne Blob 存储**（`@edgeone/pages-blob`，首次调用自动建命名空间）：
  `getStore({ name: 'ai-rate-limit', consistency: 'strong' })`，
  key = `ip-<sha256(ip)>.json`，value = `{ stamps: [时间戳…] }`（只保留最近 24h）。
- **为什么不用内存 Map**：EdgeOne Cloud Functions 是请求级的，每次请求新实例、用完回收，请求之间不保留内存 → 内存计数线上必然失效（实测 25 次连续请求无一 429；本地同进程第 11 次就 429）。
- 兜底：本地开发（无 Blob 凭证）或线上 Blob 故障时自动退化为进程内 Map（只 warn 一次），L1 始终生效。
- 局限：Blob 读-改-写**非原子**，并发下可能少计几次；对「劝退脚本刷接口」够用。

### 密钥与边界

- `MAKERS_MODELS_KEY` **只配在 EdgeOne 控制台的服务端环境变量**；不进前端代码、不打包。前端只请求同源 `/api/ai/chat`。
- 没配 key 时返回 `500 NOT_CONFIGURED`「AI 服务还没配置好。」；上游错误返回 `502 UPSTREAM`。
- 没做：登录、验证码、数据库计数、内容审核。

## 实测记录（2026-12-19）

- SSE：`200 text/event-stream`；首片约 2.0s 到达，12 片共 3035 字节。
- L1：空 → 400 `INVALID`；role=system → 400「消息角色不对」；2001 字 → 400「单条最多 2000 个字」；11 条 → 400「一次最多带 10 条」。
- L2（线上）：连续 12 次 POST → 10×400，接着 2×429（Blob 限流生效）。
- 本地：`checkAiRateLimit` 连续 11 次 → true×10、false（无 Blob 凭证走内存兜底）。
- 两版一致性：`pnpm check:parity` → 22/22 通过；GitHub Actions `verify` job 成功（`f3e2b92`）。

## 相关文件

- 后端路由：`cloud-functions/api/[[default]].js`（`POST /ai/chat`，第 533 行起）
- 后端逻辑：`cloud-functions/api/lib/ai.js`
- 前端：`src/components/AiChatWidget.vue`、`src/services/aiChat.ts`（SSE 解析 / AbortController）、`src/services/aiMarkdown.ts`、`src/services/aiHighlight.ts`
- 挂载：`src/layouts/DefaultLayout.vue`（第 7 行 import、第 197 行 `<AiChatWidget />`）
- 主题变量：`src/styles/tokens.scss`（`--hl-keyword` 等，深浅两套）
- 依赖：`@edgeone/pages-blob ^0.0.21`、`highlight.js ^11.13.0`
- 提交：`5bd87ce`（功能）、`6aff14b`（Blob 限流）、`f3e2b92`（优化前版本同样挂组件，恢复一致性检查）

## 已知限制

- 免费额度是 EdgeOne Makers Models 工作空间每月免费 Token（内置模型共享）；用超后上游报错，前端显示「AI 暂时不可用」。
- 不存会话历史；刷新即清空。
- L2 非原子（见上）。
- 只在打开面板时才加载 `markdown-it` / `highlight.js`，不影响首页首屏。
