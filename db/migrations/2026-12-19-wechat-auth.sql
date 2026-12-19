-- 微信小程序登录：给现有 public.users 增加 openid 身份。
-- 在 Supabase 控制台 SQL Editor 执行一次即可；本文件可重复执行。
-- 不新建表、不改现有 GitHub 用户；只放开 github_id 的 NOT NULL 并加 wechat_openid。

alter table public.users alter column github_id drop not null;
alter table public.users add column if not exists wechat_openid text;

create unique index if not exists users_wechat_openid_key
  on public.users (wechat_openid) where wechat_openid is not null;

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
