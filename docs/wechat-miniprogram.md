# 微信小程序接入说明

更新日期：2026-12-19。

本文记录微信小程序端的登录、昵称、评论和 AI 聊天如何复用现有后端，以及上线前还需要做什么。小程序源码在同级工作区的 `blog-miniprogram`，后端和数据库变更在本仓库。**部署状态以文末“验证现状”为准，不把尚未运行的测试写成已通过。**

## 1. 架构与边界

- 小程序是独立前端：uni-app（Vue 3 + TypeScript + Vite），只构建为微信小程序；不新建后端，不把微信 AppSecret 放进前端。
- 文章列表、详情和 AI 聊天复用现有 HTTP 接口；文章正文由构建脚本从主仓库的 Markdown 预先转换，不把 Web 端的 `v-html` 标签渲染照搬到小程序。
- 登录换来的是**本站 JWT**，不是把微信 `openid` 当登录凭据。前端之后用 `Authorization: Bearer <token>` 访问评论和昵称接口；JWT 有效期仍为 7 天，过期后重新调用 `wx.login` 即可。
- **不做自定义头像上传**。用户拍板先不做头像；不调用 `chooseAvatar`，不新增对象存储。昵称由用户主动填写，微信昵称的自动获取也不再作为默认路径。

## 2. 微信登录与首次昵称

1. 小程序调用 `wx.login()` 得到一次性 `code`，请求 `POST /api/auth/wechat/login`，请求体 `{ "code": "..." }`。
2. 后端用 `WECHAT_APPID` / `WECHAT_APP_SECRET` 调微信 `jscode2session`，只取 `openid`；`session_key` 不落库、不返回、不进日志。
3. 后端按 `wechat_openid` 查用户：已有则复用，没有则新建（`login = "微信用户"`，`name` / `avatar_url` 为空）。返回 `{ token, user }`，`user` 含 `id`、`login`、`name`、`avatarUrl`，不含 `openid`。
4. 若该微信用户还没有设置昵称，发评论时后端返回 HTTP 400、`error.code = "NICKNAME_REQUIRED"`。小程序提示输入昵称，调用 `PUT /api/auth/me`，请求头带 Bearer，请求体 `{ "name": "..." }`；成功后用返回的新 `token` 替换旧 token（JWT 里的 `name` 也同步更新）。微信 `wx.request` 的合法 `method` 不含 `PATCH`，所以小程序用 `PUT`；Express 同时保留 `PATCH /api/auth/me` 给 Web/Flutter，两者走同一处理器。
5. 评论以数据库里用户当前昵称展示。即使评论请求还带着改名前的 token，也不会显示旧名字。

昵称规则：去除首尾空白并做 Unicode NFC 规范化；按 Unicode 码点计数 1–24 个字符（emoji 不会被算成两个）；拒绝 C0/DEL 控制字符和现有的违禁词规则。GitHub 登录的老用户如果没填 `name` 仍显示 `login`，不强制补昵称。

## 3. 接口

所有接口的根地址为 `https://www.nognor.com`。错误统一为 `{ "error": { "code": "...", "message": "..." } }`。

| 方法 | 路径 | 鉴权 | 请求 | 成功响应 |
| --- | --- | --- | --- | --- |
| POST | `/api/auth/wechat/login` | 无 | `{ code }` | 200 `{ token, user }` |
| PUT（小程序）/ PATCH（别名） | `/api/auth/me` | Bearer | `{ name }` | 200 `{ token, user }`；新 token |
| GET | `/api/auth/me` | Bearer 或 Web Cookie | 无 | 200 `{ user }` |
| GET | `/api/comments?post=<slug>` | 无 | 查询参数 `post` | 200 `{ comments }`，每项含 `id`、`postSlug`、`authorId`、`authorName`、`body`、`createdAt`、`clientId` |
| POST | `/api/comments` | Bearer 或 Web Cookie | `{ postSlug, body, clientId }` | 201（新建）/ 200（幂等重放）；返回 `{ comment }` |
| DELETE | `/api/comments/:id` | 同上 | 无 | 204；仅作者本人 |
| POST | `/api/ai/chat` | 无 | `{ messages }` | SSE 流；沿用原有校验、限流和上游错误码 |

微信登录新增错误：

| HTTP | `error.code` | 触发与前端处理 |
| --- | --- | --- |
| 400 | `INVALID` / `EMPTY` / `TOO_LONG` / `BANNED` | 昵称不合规；显示返回的提示，不替用户改正文 |
| 400 | `NICKNAME_REQUIRED` | 先弹昵称设置，再重试发表 |
| 401 | `UNAUTHORIZED` | 本站 token 缺失、过期或用户已不存在；重新 `wx.login`，不要循环重放评论 |
| 401 | `INVALID`（来自 `/auth/wechat/login`） | 微信 code 无效、已用或过期；重新取 code 后再试 |
| 429 | `RATE_LIMITED` | 评论 30 秒限流、AI 原有频控或微信换取接口限流；显示提示 |
| 500 | `NOT_CONFIGURED` | 服务端缺 AppID/AppSecret/JWT；不把配置细节显示给普通用户 |
| 502 | `UPSTREAM` | 微信换取失败或上游 AI 失败；提示稍后再试 |

微信换取失败只记录错误分类与微信 `errcode`；不记录 `code`、`session_key`、AppSecret 或带 secret 的请求 URL。

## 4. 配置与发布状态

以下涉及线上账号和密钥，必须由项目所有者操作；聊天里不要发送 AppSecret 或数据库服务密钥。2026-12-19 晚项目所有者已在 EdgeOne 配好 `WECHAT_APPID`、`WECHAT_APP_SECRET` 及现有数据库/模型变量，数据库迁移已生效，后端已自动部署；真机预览与正式发布前的平台项仍需所有者完成。

1. **先迁移数据库，再发布读取新列的后端。** 在线上所用的 PostgreSQL 执行 `db/migrations/2026-12-19-wechat-auth.sql`（Supabase 的 SQL Editor 或 EdgeOne PostgreSQL 控制台均按其实际入口操作）。它只做：允许 `users.github_id` 为空、增加 `users.wechat_openid`、为它建唯一索引、加“至少有一种身份”的检查约束。全部可重复执行，不改现有数据。执行后的验证 SQL 可查 `information_schema.columns` / `pg_indexes` / `pg_constraint`。
2. **在 EdgeOne Makers 的环境变量里增加** `WECHAT_APPID=wx58a6562315d85284`、`WECHAT_APP_SECRET=<公众平台后台的 AppSecret>`；保留现有数据库、JWT、GitHub 等变量。AppSecret 只在服务端。若只配置 EdgeOne 内置 PostgreSQL，则设置 `MY_PG_URL` / `MY_PG_SECRET_KEY`；若配置 Supabase，则设置 `SUPABASE_URL` / `SUPABASE_SECRET_KEY`（两者均有时当前实现优先 Supabase）。
3. **微信公众平台后台**（`mp.weixin.qq.com`，小程序以管理员/开发者登录）：在开发设置里确认 AppID 为 `wx58a6562315d85284`，把 `https://www.nognor.com` 加入 `request` 合法域名。真机预览/发布要求 HTTPS、备案和合法域名；DevTools 里临时勾“不校验合法域名”只能用于开发，不能作为上线验收。
4. **后端已完成联调。** `d83f04c`、`e9b8a7a` 已推 `main`，EdgeOne 自动部署；小程序端真实 `wx.login`、昵称、评论读写和 AI 请求已通过工具实测。发布小程序仍由所有者决定。
5. 线上首次发版还要按微信规则填写小程序名称、隐私保护指引等；本项目没做头像上传，只收集用户主动填写的昵称。实际审核要求以后台提示为准。

本地开发若需要真实换取 code，可把上述变量写进已被忽略的 `.env.local`（模板 `.env.example` 已列变量名），然后由本地后端加载；不在仓库里保存真值。

## 5. 本地构建与检查

后端（仓库根目录，PowerShell 5.1 用 `;` 串联）：

```powershell
Set-Location 'D:\FrontEnd\Program\Program2026'; pnpm test:api; pnpm typecheck
```

`pnpm test:api` 不访问真实数据库和微信服务，使用本地假 PostgREST、假 `jscode2session` 和真实 Express 路由。小程序具体构建/导入命令以 `blog-miniprogram` 内的脚本和实测记录为准；微信开发者工具产物目录是 `D:\FrontEnd\Program\blog-miniprogram\dist\build\mp-weixin`。

## 6. 验证现状（2026-12-19）

| 项目 | 现状 | 证据 |
| --- | --- | --- |
| 微信 code 登录、JWT、昵称、评论的 mock 后端测试 | 通过 | `pnpm test:api`：9 项通过、0 失败（假服务；不等同于真微信） |
| 后端类型检查 | 通过 | `pnpm typecheck` 退出码 0 |
| 数据库迁移已应用到线上 | **已生效** | 推送 `d83f04c`、`e9b8a7a` 后，线上 `POST /api/auth/wechat/login` 用无效 code 已返回 401（说明新路由已读取微信配置）；真登录已成功写入并复用用户 |
| EdgeOne 已配置微信环境变量、后端已部署 | **已部署** | `origin/main` = `e9b8a7a`；线上真实 `wx.login` code 换取本站 token 成功，昵称 PUT 后 `GET /api/auth/me` 返回新昵称 |
| 微信开发者工具真实登录、昵称、发评论、删评论 | **已验证（工具，不是真机）** | 开发者工具 2.02.2612010 实测：登录成功；25 字昵称被拦、合法昵称保存成功；真实发表后公开 API 可见，重进页面仍显示“我”；确认后真实 DELETE 成功，公开 API 回到仅有原来的 `Rongon:123`。确认弹窗展示已截图；自动化无法点原生弹窗，确认分支通过 mock `showModal` 返回 `confirm:true` 后走真实删除接口。 |
| 小程序 AI 在线请求 | **工具已验证，分块流待真机** | 真实请求线上 `/api/ai/chat` 并展示完整回复；工具中没有确认逐字增量；单测覆盖 SSE 解码/兜底 |
| 小程序真机、体验版、上传审核 | **未验证** | 未做真机预览；合法域名、隐私指引、体验版与正式发布仍需所有者在微信公众平台和手机侧确认 |
| 微信开发者工具编译/预览 | **已验证** | 根目录 `project.config.json` 导入，`pnpm dev:mp-weixin` 编译成功；9 篇文章、1 个项目及 8 个页面在工具运行态已打开截图 |
