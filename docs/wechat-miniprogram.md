# 微信小程序接入说明

更新日期：2026-12-20。

本文记录微信小程序端的登录、微信官方头像/昵称填写、评论和 AI 聊天如何复用现有后端，以及上线前还需要做什么。小程序源码在同级工作区的 `blog-miniprogram`，后端和数据库变更在本仓库。**部署状态以文末“验证现状”为准，不把尚未运行的测试写成已通过。**

## 1. 架构与边界

- 小程序是独立前端：uni-app（Vue 3 + TypeScript + Vite），只构建为微信小程序；不新建后端，不把微信 AppSecret 放进前端。界面按 React Native 端的卡片式基准实现，不按 Flutter 端实现。
- 文章列表、详情和 AI 聊天复用现有 HTTP 接口；文章正文由构建脚本从主仓库的 Markdown 预先转换，不把 Web 端的 `v-html` 标签渲染照搬到小程序。
- 登录换来的是**本站 JWT**，不是把微信 `openid` 当登录凭据。前端之后用 `Authorization: Bearer <token>` 访问资料、评论和昵称接口；JWT 有效期仍为 7 天，过期后重新调用 `wx.login` 即可。
- **头像和昵称使用微信当前的官方路径**：头像按钮 `open-type="chooseAvatar"`，昵称输入框 `type="nickname"`。不调用已不再返回用户资料的 `wx.getUserProfile` / `wx.getUserInfo`，不索取手机号，也不读取或保存 `session_key`。
- 「微信头像」由用户在系统提供的选择器里明确选用；昵称键盘可提示微信昵称，由用户确认或手动填写。小程序不能静默读取这两项，也不能在真机上由开发者工具代替用户确认。

## 2. 微信登录与首次资料

1. 小程序调用 `wx.login()` 得到一次性 `code`，请求 `POST /api/auth/wechat/login`，请求体 `{ "code": "..." }`。
2. 后端用 `WECHAT_APPID` / `WECHAT_APP_SECRET` 调微信 `jscode2session`，只取 `openid`；`session_key` 不落库、不返回、不进日志。
3. 后端按 `wechat_openid` 查用户：已有则复用，没有则新建（`login = "微信用户"`，`name` / `avatar_url` 为空）。返回 `{ token, user }`，`user` 含 `id`、`login`、`name`、`avatarUrl`，不含 `openid`。
4. 登录成功后，如果用户还没有昵称或还没有头像，小程序自动打开「个人资料」弹窗。头像按钮触发 `chooseAvatar` 得到本地临时文件；昵称输入框使用 `input type="nickname"`，用户填写或确认。两项都完成前，弹窗不能直接关闭，也不能在小程序内发表评论。
5. 点击「保存」时，小程序先调用 `uni.uploadFile` 向 `POST /api/auth/me/avatar` 上传头像（multipart，字段名 `avatar`，Bearer 登录），用响应里的新 token 更新登录态；再调用 `PUT /api/auth/me` 保存昵称并再次更新 token。头像或昵称任一失败，弹窗保持打开并显示对应错误；评论发表前再次检查两项是否齐全。
6. 后端头像规则：接受真实 JPEG / PNG / WebP，按文件内容签名判断，不信任扩展名；最大 2 MB，只存一份服务端压缩/裁剪后的 256×256 JPEG。文件存 EdgeOne Pages Blob，读时设置 `Cache-Control: no-store, max-age=0`，因此更换或删除后不会长期命中旧缓存。文件名随机，但资源是公开资料，不是访问控制。
7. 评论读取时会实时关联用户表，每条评论带 `authorAvatarUrl`；评论没有保存头像快照。用户换头像或删头像后，旧评论也会显示当前资料，删除后退回默认头像。
8. 若昵称或头像不完整的微信用户直接调用发评论接口，后端现有校验仍以 `name` 为主，缺昵称返回 HTTP 400 `error.code = "NICKNAME_REQUIRED"`；小程序端的「两项都完成才可评论」是额外的界面约束。缺登录态返回 401。

昵称规则：去除首尾空白并做 Unicode NFC 规范化；按 Unicode 码点计数 1–24 个字符（emoji 不会被算成两个）；拒绝 C0/DEL 控制字符和现有的违禁词规则。GitHub 登录的老用户如果没填 `name` 仍显示 `login`，不强制补昵称；Web 端老流程不受这次小程序资料表单影响。

## 3. 接口

所有接口的根地址为 `https://www.nognor.com`。错误统一为 `{ "error": { "code": "...", "message": "..." } }`。

| 方法 | 路径 | 鉴权 | 请求 | 成功响应 |
| --- | --- | --- | --- | --- |
| POST | `/api/auth/wechat/login` | 无 | `{ code }` | 200 `{ token, user }` |
| PUT（小程序）/ PATCH（别名） | `/api/auth/me` | Bearer | `{ name }` | 200 `{ token, user }`；新 token |
| POST | `/api/auth/me/avatar` | Bearer | multipart：`avatar` 文件 | 200 `{ token, user }`；新 token 与 `avatarUrl` |
| DELETE | `/api/auth/me/avatar` | Bearer | 无 | 200 `{ user }`；清空头像并删站内文件；用于资料移除、联调清理 |
| GET | `/api/auth/me` | Bearer 或 Web Cookie | 无 | 200 `{ user }` |
| GET | `/api/avatars/:file` | 无 | 文件名为 32 位小写十六进制 + 扩展名 | 200 图片字节；缺失 404 |
| GET | `/api/comments?post=<slug>` | 无 | 查询参数 `post` | 200 `{ comments }`，每项含 `id`、`postSlug`、`authorId`、`authorName`、`authorAvatarUrl`（无头像为 `null`）、`body`、`createdAt`、`clientId` |
| POST | `/api/comments` | Bearer 或 Web Cookie | `{ postSlug, body, clientId }` | 201（新建）/ 200（幂等重放）；返回 `{ comment }` |
| DELETE | `/api/comments/:id` | 同上 | 无 | 204；仅作者本人 |
| POST | `/api/ai/chat` | 无 | `{ messages }` | SSE 流；沿用原有校验、限流和上游错误码 |

微信登录新增错误：

| HTTP | `error.code` | 触发与前端处理 |
| --- | --- | --- |
| 400 | `INVALID` / `EMPTY` / `TOO_LONG` / `BANNED` | 昵称不合规；显示返回的提示，不替用户改正文 |
| 400 | `NICKNAME_REQUIRED` | 先弹昵称设置，再重试发表 |
| 400 | `INVALID_UPLOAD` | 没收到头像文件；重新选择 |
| 413 | `AVATAR_TOO_LARGE` | 头像超过 2 MB；换一张 |
| 415 | `UNSUPPORTED_AVATAR` | 文件内容不是支持的 JPEG / PNG / WebP |
| 401 | `UNAUTHORIZED` | 本站 token 缺失、过期或用户已不存在；重新 `wx.login`，不要循环重放评论 |
| 401 | `INVALID`（来自 `/auth/wechat/login`） | 微信 code 无效、已用或过期；重新取 code 后再试 |
| 429 | `RATE_LIMITED` | 评论 30 秒限流、AI 原有频控或微信换取接口限流；显示提示 |
| 500 | `NOT_CONFIGURED` | 服务端缺 AppID/AppSecret/JWT；不把配置细节显示给普通用户 |
| 502 | `UPSTREAM` | 微信换取失败或上游 AI 失败；提示稍后再试 |
| 503 | `STORAGE_UNAVAILABLE` | 头像存储暂不可用或删除失败；提示稍后重试，不显示内部异常 |

微信换取失败只记录错误分类与微信 `errcode`；不记录 `code`、`session_key`、AppSecret 或带 secret 的请求 URL。

## 4. 配置与发布状态

2026-12-20 晚的状态：项目所有者已配置 `WECHAT_APPID`、`WECHAT_APP_SECRET` 及现有数据库/模型变量，`users.avatar_url` 等数据库结构已具备，无需新迁移；EdgeOne 使用 `@edgeone/pages-blob` 自动命名空间，本次没有新增环境变量。下列平台项仍需所有者在发布前核对：

1. **微信公众平台后台（`mp.weixin.qq.com`）**：确认 AppID `wx58a6562315d85284`。把 `https://www.nognor.com` 加到 **request**、**uploadFile** 和 **downloadFile** 合法域名：`wx.request` 用于登录/昵称/评论，`uni.uploadFile` 用于头像上传，`<image>` 加载头像属于下载。真机与正式版要求 HTTPS 和合法域名；开发者工具里勾「不校验合法域名」不能作为上线验收。
2. **隐私保护指引**：在公众平台如实声明会收集用户主动选择的头像、填写的昵称，用途是展示个人资料与评论，并说明文件存入 EdgeOne Pages Blob / 公开展示；按后台当下的隐私保护指引和审核提示完成配置。不要填「项目不收集头像」。截至本日期管理员尚未确认提交审核或通过审核。
3. **Pages Blob 与部署**：上传、读取、删除必须走同一命名空间。`126cd5c` 加头像上传与删除文件的基础实现，`6719bc8` 加移除头像，`bcdf3d9` 修正头像缓存头；三者均已推送并由 EdgeOne 自动部署，线上新行为已实测。后续只改文档不会改变已部署功能。
4. **小程序体验版 / 正式发布**由所有者在微信开发者工具上传并设置；本项目未代提交审核或发布。上线前还需在手机微信真实点一次头像/昵称控件、登录、评论与 AI，不能只凭 DevTools 截图。
5. 本地开发若需要真实换取 code，可把上述变量写进已被忽略的 `.env.local`（模板 `.env.example` 已列变量名），然后由本地后端加载；不在仓库里保存真值。聊天里不要发送 AppSecret、数据库密钥或管理员凭据。

## 5. 本地构建与检查

后端（仓库根目录，PowerShell 5.1 用 `;` 串联）：

```powershell
Set-Location 'D:\FrontEnd\Program\Program2026'; pnpm test:api; pnpm typecheck
```

`pnpm test:api` 不访问真实数据库和微信服务，使用本地假 PostgREST、假 `jscode2session` 和真实 Express 路由。小程序在 `blog-miniprogram` 根目录用 `pnpm type-check; pnpm test; pnpm build:mp-weixin`；`dev` 与 `build` 的唯一输出目录都是 `D:\FrontEnd\Program\blog-miniprogram\dist\dev\mp-weixin`，根目录 `project.config.json` 已指向它。

## 6. 验证现状（2026-12-20）

| 项目 | 现状 | 证据 |
| --- | --- | --- |
| 微信 code 登录、JWT、昵称、评论、头像上传/移除的 mock 后端测试 | 通过 | `pnpm test:api`：14 项通过、0 失败（假服务；不等同于真微信） |
| 后端类型检查 | 通过 | `pnpm typecheck` 退出码 0 |
| 小程序逻辑/静态测试 | 通过 | `pnpm test`：69 项通过，含 `test-profile` 6 项（官方控件与上传契约、首次资料完整性、先头像后昵称及失败留层、评论展示与回退、旧评论兼容）；`pnpm type-check` 与 `pnpm build:mp-weixin` 通过 |
| 数据库迁移已应用到线上 | **已生效** | 线上真实 `wx.login` 已写入并复用用户；本轮直接读取到用户 `name=Rongon的小程序读者`、`avatarUrl=null` |
| EdgeOne 真实头像上传 | **已验证：工具触发文件选择，非真人系统选择器** | 开发者工具实际页面触发官方 `chooseavatar` 事件并传入本地临时 PNG；点击保存后经真实 `uni.uploadFile` 上传到生产，接口返回随机 `/api/avatars/<32hex>.png`，公开 GET 200 `image/png` 3789 字节，与本地测试图一致；重载页面后头像仍显示 |
| 昵称 + 头像同一表单真实保存 | **已验证** | 生产 UI 输入临时昵称 `Rongon的资料测试`，字数提示 11/24，保存后弹窗关闭；页面显示新昵称/头像，重新 `wx.login` 查询 API 返回同一组两项；随后通过 API 还原为 `Rongon的小程序读者`、无头像 |
| 评论显示实时头像 | **已验证** | 生产 `POST /api/comments` 返回 `authorAvatarUrl`，列表同一链接，公开 GET 200；真实页面评论列表显示该头像；测试评论 DELETE 204 后从列表消失 |
| 头像删除与缓存 | **已修复并验证** | 首次联调发现旧 `immutable` 缓存会让已删头像继续被 CDN 返回；`bcdf3d9` 改为 `no-store, max-age=0` 并部署。之后同时保存头像+昵称的新链接响应带该头；`DELETE /api/auth/me/avatar` 清空数据库字段并删站内 Blob，原链接重新请求 404；测试账号最终已恢复默认字母头像 |
| 微信开发者工具登录、昵称编辑、评论、删评论 | **已验证（工具，不是真机）** | 早期工具版本实测真实登录、25 字被拦、昵称保存、发表后 API 可见、重进仍显示“我”、确认真实删除成功。2026-12-19 另通过注入 `showModal confirm` 覆盖确认分支；自动化不能代替用户点真的系统模态框 |
| 小程序 AI 在线请求 | **工具已验证，分块流待真机** | 真实请求线上 `/api/ai/chat` 并展示回复；工具中没有确认逐字增量；单测覆盖 SSE 解码/兜底 |
| 小程序 RN-card 界面 | **工具已验证，真机未验** | 2026-12-20 按 RN 端色板/阴影/文字层级改版：首页仍是首屏专题卡 + 文章卡列表；文章、项目、关于为纸质卡片；文章详情/项目详情用卡片分区。亮/暗截图人工核对，FAB 为 RN 的 96rpx 纸感圆按钮 |
| 小程序真机、体验版、上传审核 | **未验证 / 未做** | 没有在手机微信上点击真实头像选择器、核对 uploadFile/downloadFile 域名、查看真机主题或提审；这些需所有者完成 |
| 微信开发者工具编译/预览 | **已验证** | `pnpm build:mp-weixin` 成功；工具运行态打开首页、文章、详情、项目、项目详情、关于、我的、AI 页面并实际调生产接口 |

### 本轮联调发现的问题与现状

- **旧头像缓存不消失**：现象是删除头像后旧图片链接仍被 CDN 代理返回；处理是把响应改成 `no-store, max-age=0` 并加测试；当前状态是已部署并实测新上传链接删除后即时 404。修复前用临时合成渐变图做测试产生的旧 CDN 缓存不保证立即清空，但数据库已无引用、文件名随机，不再展示给任何页面。
- **临时测试资料不能留在真实账号**：处理是给后端加可鉴权删除头像，并用 API 把昵称恢复为 `Rongon的小程序读者`；当前状态是头像为空、昵称恢复，测试评论已删。测试图是脚本生成的几何色块，不是所有者微信头像。
- **本页结论的边界**：上述生产验证证明了官方控件事件接到真实上传、存储、展示与删除链路；未证明手机上系统选择器呈现、用户拒选、弱网重试或平台审核结果。只有完成第 4 节平台与真机步骤，才能说「上线可用」。
