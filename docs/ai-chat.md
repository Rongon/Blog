# 站内 AI 聊天助手（Web + Flutter）· 接入与防护

> 2026-12-19 上线。纯通用聊天 demo：Web 端浏览器右下角「AI」→ 弹窗；Flutter Android 端同日接入，主 Tab 外壳、文章详情、项目详情右下角「AI」→ 全屏对话页。两端都走 `POST /api/ai/chat` → EdgeOne Makers Models → SSE 流式返回 → Markdown 渲染。

## 它做了什么

- **全站**右下角悬浮按钮「AI」，点开聊天面板（桌面右侧卡片，手机全屏），跟随站点深浅主题。
- **流式输出**：模型边生成边显示；可「停止生成」、可「清空对话」；Enter 发送、Shift+Enter 换行。
- **Markdown + 代码高亮**：`markdown-it` 渲染、`highlight.js` 上色，代码颜色用 CSS 变量（`--hl-*`）跟随深浅主题。
- **多轮上下文**：前端内存里保留最近 10 条（约 5 轮）发给服务端；刷新/关闭即清空，**不存数据库**。
- **优化前 /naive/ 版本同样有它**：两版同一份源码、同一套交互，唯一变量仍是性能（`pnpm check:parity` 22/22 通过）。
- **Flutter Android 端（2026-12-19 同日接入）**：三处悬浮「AI」入口（主 Tab 外壳、文章详情、项目详情）→ 全屏 `AiChatPage`；免登录、流式输出、Markdown（`gpt_markdown`）、停止/清空、最近 10 条、仅内存、错误处理均与 Web 对齐。会话在 Riverpod 内存，不写本地存储；实现见 `flutter/app/lib/`（`data/ai_chat_service.dart`、`data/sse_parser.dart`、`state/ai_chat_controller.dart`、`ui/pages/ai_chat_page.dart`）。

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

Flutter 端的链路是：`AiChatPage → AiChatController → DioAiChatService`（Dio `ResponseType.stream`）→ `utf8.decoder.bind(body.stream).transform(LineSplitter())` → 自写 `SseParser` → `GptMarkdown`；同一个 `POST /api/ai/chat`，没有新增后端接口。停止/清空会取消 Dio 请求并用 generation 计数丢弃迟到事件。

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
超时：30 秒没收到上游任何分片就中止（每收到一片重新计时）；Web 关闭面板 / Flutter 点停止（Dio `CancelToken` 取消请求）时 `res.on('close')` abort 上游。Flutter 客户端的 `sendTimeout=10s`、`receiveTimeout=40s`，服务端 30 秒无上游分片先中止。

### L2：同 IP 限流（`checkAiRateLimit`）

- 规则：**每分钟 ≤ 10 次、每 24 小时 ≤ 200 次**；超限返回 `429 RATE_LIMITED`「问得有点快，歇一会儿再问吧。」
- 存储：**EdgeOne Blob 存储**（`@edgeone/pages-blob`，首次调用自动建命名空间）：
  `getStore({ name: 'ai-rate-limit', consistency: 'strong' })`，
  key = `ip-<sha256(ip)>.json`，value = `{ stamps: [时间戳…] }`（只保留最近 24h）。
- **为什么不用内存 Map**：EdgeOne Cloud Functions 是请求级的，每次请求新实例、用完回收，请求之间不保留内存 → 内存计数线上必然失效（实测 25 次连续请求无一 429；本地同进程第 11 次就 429）。
- 兜底：本地开发（无 Blob 凭证）或线上 Blob 故障时自动退化为进程内 Map（只 warn 一次），L1 始终生效。
- 局限：Blob 读-改-写**非原子**，并发下可能少计几次；对「劝退脚本刷接口」够用。

### 密钥与边界

- `MAKERS_MODELS_KEY` **只配在 EdgeOne 控制台的服务端环境变量**；不进前端代码、不打包。Web 走同源 `/api/ai/chat`；Flutter 走 `https://www.nognor.com/api/ai/chat`，同样只发消息、不带 key。
- 没配 key 时返回 `500 NOT_CONFIGURED`「AI 服务还没配置好。」；上游错误返回 `502 UPSTREAM`。
- 没做：登录、验证码、数据库计数、内容审核。

## 实测记录（2026-12-19）

- SSE：`200 text/event-stream`；首片约 2.0s 到达，12 片共 3035 字节。
- L1：空 → 400 `INVALID`；role=system → 400「消息角色不对」；2001 字 → 400「单条最多 2000 个字」；11 条 → 400「一次最多带 10 条」。
- L2（线上）：连续 12 次 POST → 10×400，接着 2×429（Blob 限流生效）。
- 本地：`checkAiRateLimit` 连续 11 次 → true×10、false（无 Blob 凭证走内存兜底）。
- 两版一致性：`pnpm check:parity` → 22/22 通过；GitHub Actions `verify` job 成功（`f3e2b92`）。
- Flutter（2026-12-19 晚实测）：`flutter analyze --no-pub` → `No issues found!`；`flutter test --no-pub --reporter expanded` → `+89: All tests passed!`；release APK 构建成功，82,217,791 字节（SHA-256 `CA673AC4C2F9234A25AE2E10EA6A8D8EFE4BEBF4253D3E13B311C62C29354339`）；用户当晚确认真机验收通过。Flutter 自动化测试用 `FakeAiChatService` / `FakeBlogApi` 不访问线上，真实网络与限流以用户手机验收为准。
- Flutter 端测试：`ai_chat_service_test.dart`（SseParser 多行 data/注释/空行/finish；POST `/api/ai/chat` 契约；UTF-8 跨块；429、流内 error、网络错误映射）、`ai_chat_controller_test.dart`（发送/trim/2000 字/最近 10 条、停止保留半截、迟到增量忽略、清空后可重发、错误与空完成）、`ai_chat_page_test.dart`（空态、发送并渲染 Markdown、草稿保留、停止/清空/错误/键盘发送）、`ai_entry_points_test.dart`（文章详情、项目详情 FAB 进入聊天页）。

## 相关文件

- 后端路由：`cloud-functions/api/[[default]].js`（`POST /ai/chat`，第 533 行起）
- 后端逻辑：`cloud-functions/api/lib/ai.js`
- 前端：`src/components/AiChatWidget.vue`、`src/services/aiChat.ts`（SSE 解析 / AbortController）、`src/services/aiMarkdown.ts`、`src/services/aiHighlight.ts`
- 挂载：`src/layouts/DefaultLayout.vue`（第 7 行 import、第 197 行 `<AiChatWidget />`）
- 主题变量：`src/styles/tokens.scss`（`--hl-keyword` 等，深浅两套）
- 依赖：`@edgeone/pages-blob ^0.0.21`、`highlight.js ^11.13.0`
- Flutter 客户端（工作区同级仓库）：`flutter/app/lib/models/ai_chat.dart`、`data/sse_parser.dart`、`data/ai_chat_service.dart`、`state/ai_chat_controller.dart`、`ui/pages/ai_chat_page.dart`、`ui/widgets/ai_assistant_button.dart`；入口在 `ui/shell.dart`、`ui/pages/detail_page.dart`、`ui/pages/project_detail_page.dart`；测试在 `flutter/app/test/ai_chat_*`、`ai_entry_points_test.dart`；接口契约在 `flutter/docs/接口契约.md`。
- Flutter 依赖：`gpt_markdown ^1.4.2`（`flutter_markdown` 已 discontinued）；传递依赖含 `val_latex_flutter` / `val_highlight_flutter`，APK 从上一版 62,211,847 字节增至 82,217,791 字节（约 +20 MB）。当前包内 `lib/abi` 约 70.58 MB 是最大宗，另含 `val_latex_flutter` 资产；没有保留旧包清单，不能精确归因到单项。
- 提交：`5bd87ce`（功能）、`6aff14b`（Blob 限流）、`f3e2b92`（优化前版本同样挂组件，恢复一致性检查）

## 已知限制

- 免费额度是 EdgeOne Makers Models 工作空间每月免费 Token（内置模型共享）；用超后上游报错，前端显示「AI 暂时不可用」。
- 不存会话历史；刷新即清空。
- L2 非原子（见上）。
- Web 端只在打开面板时才加载 `markdown-it` / `highlight.js`，不影响首页首屏；Flutter 端 `gpt_markdown` 随 APK 编译打包，不是懒加载，体积成本见上。
- Flutter 自动化测试不访问真实线上接口；真机验收由用户完成（2026-12-19 确认通过）。
