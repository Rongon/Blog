-- =============================================================================
-- Blog · 用户表与评论表（PostgreSQL）
--
-- 用法：把整个文件贴到 Supabase 控制台 → SQL Editor 里执行（Run）。
-- 本地装了 PostgreSQL 的话也可以直接执行一遍，用来练 SQL 和看表结构。
-- 幂等：可以重复执行。
--
-- 【和上一版（supabase/schema.sql）的区别】
-- 上一版靠 RLS（行级安全）在数据库层挡越权：读公开、写要登录、只删自己的。
-- 现在后端是我们自己的 Express，用服务端密钥走 Data API —— RLS 会被绕过，
-- 所以那三条规则改写在 Express 里（见 api/）。
-- 数据库层只留「不依赖用户身份」的约束：字段长度、唯一约束、索引、30 秒限流触发器。
-- =============================================================================


-- -----------------------------------------------------------------------------
-- 1. 用户表
--    GitHub 用户：github_id 是 GitHub 给的用户数字 id（唯一、不会变）。
--    微信小程序用户：wechat_openid 是小程序 openid（唯一、不会变），github_id 为 null。
--    login / name / avatar_url 是快照；GitHub 登录时覆盖，微信用户的 name 由本人设置。
-- -----------------------------------------------------------------------------
create table if not exists public.users (
  id          uuid primary key default gen_random_uuid(),
  github_id   bigint unique,
  login       text not null,
  name        text,
  avatar_url  text,
  wechat_openid text,
  created_at  timestamptz not null default now()
);

-- 已有 GitHub 库的增量迁移（重复执行安全）：放开 github_id 必填，并加入小程序身份列。
alter table public.users alter column github_id drop not null;
alter table public.users add column if not exists wechat_openid text;

-- 一个微信 openid 只能对应一行；partial 保证历史 GitHub 用户的 null 不参与唯一性。
create unique index if not exists users_wechat_openid_key
  on public.users (wechat_openid) where wechat_openid is not null;

-- 每个用户至少有一种可验证身份，不能出现两边都为空的孤儿行。
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'users_identity_present'
      and conrelid = 'public.users'::regclass
  ) then
    alter table public.users
      add constraint users_identity_present check (github_id is not null or wechat_openid is not null);
  end if;
end
$$;


-- -----------------------------------------------------------------------------
-- 2. 评论表
--    评论挂在哪篇文章下用 post_slug（文章是构建期静态文件，没有数据库主键）。
--    user_id 指向 users.id：用户删了，评论一起删。
--    client_id 是客户端生成的幂等键：同一个人同一条评论重试时带同一个 client_id，
--    由唯一约束 (user_id, client_id) 挡掉第二次插入。
-- -----------------------------------------------------------------------------
create table if not exists public.comments (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  post_slug   text not null,
  user_id     uuid not null references public.users (id) on delete cascade,
  content     text not null,
  client_id   text,
  constraint comments_content_length check (char_length(content) between 1 and 1000),
  constraint comments_client_id_unique unique (user_id, client_id)
);

-- 列表查询是「按文章 + 时间倒序」，索引正好对上这个顺序
create index if not exists comments_post_slug_created_at_idx
  on public.comments (post_slug, created_at desc);


-- -----------------------------------------------------------------------------
-- 3. 频率限制：同一个人 30 秒内只能发一条
--    放数据库层，Express 层也再加一道（两边语义一致，互为兜底）。
-- -----------------------------------------------------------------------------
create or replace function public.comments_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (
    select 1
    from public.comments
    where user_id = new.user_id
      and created_at > now() - interval '30 seconds'
  ) then
    raise exception 'RATE_LIMITED';
  end if;
  return new;
end;
$$;

drop trigger if exists comments_rate_limit_before_insert on public.comments;
create trigger comments_rate_limit_before_insert
  before insert on public.comments
  for each row
  execute function public.comments_rate_limit();


-- -----------------------------------------------------------------------------
-- 4. App 一次性登录码
--    App 的登录流程：系统浏览器完成 GitHub OAuth → 回调发一张 5 分钟有效的一次性 code
--    → App 用 POST /api/auth/token 换 7 天 Bearer token。
--    表里只存 sha256(code)，不存原文；用过的码留 used_at，不能再用。
-- -----------------------------------------------------------------------------
create table if not exists public.login_codes (
  code_hash   text primary key,
  user_id     uuid not null references public.users (id) on delete cascade,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);

create index if not exists login_codes_expires_at_idx
  on public.login_codes (expires_at);


-- -----------------------------------------------------------------------------
-- 5. 行级安全（Supabase）
--    服务端用密钥访问（service_role / secret key 会绕过 RLS），所以这里只打开
--    RLS、不建任何匿名策略：别人就算拿到 anon key 也读写不了这些表。
--    权限判断（谁能评论、只能删自己的）在 cloud-functions/api 的 Express 里做。
-- -----------------------------------------------------------------------------
alter table public.users enable row level security;
alter table public.comments enable row level security;
alter table public.login_codes enable row level security;

-- 如果这个库是之前 Supabase 版本的那个项目，清掉旧版留下的匿名策略
drop policy if exists "comments_select_all" on public.comments;
drop policy if exists "comments_insert_own" on public.comments;
drop policy if exists "comments_delete_own" on public.comments;


-- -----------------------------------------------------------------------------
-- 6. 服务端角色权限（Supabase）
--    Data API 用服务端密钥访问时，角色是 service_role。它本来能绕过 RLS，
--    但表和函数的基本 GRANT 还是要显式给（这个项目新建的表默认没带）。
--    只给 service_role，不给 anon / authenticated：匿名仍然摸不到这些表。
-- -----------------------------------------------------------------------------
grant usage on schema public to service_role;
grant select, insert, update, delete on public.users, public.comments, public.login_codes
  to service_role;
grant execute on function public.comments_rate_limit() to service_role;
