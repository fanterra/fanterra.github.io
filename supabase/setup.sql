-- Fanterra 資料庫設定
-- 在 Supabase 後台 → SQL Editor → New query，整段貼上後按 Run。可以重複執行。

-- 1) 照片資料表 -------------------------------------------------------------
create table if not exists public.photos (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  lat         double precision not null check (lat between -90 and 90),
  lon         double precision not null check (lon between -180 and 180),
  image_path  text not null check (char_length(image_path) < 200),
  caption     text check (char_length(caption) <= 280),
  author      text check (char_length(author) <= 40),
  avatar_url  text check (char_length(avatar_url) <= 500)
);
create index if not exists photos_created_at_idx on public.photos (created_at desc);
create index if not exists photos_user_created_idx on public.photos (user_id, created_at desc);

alter table public.photos enable row level security;

-- 管理員名單：管理員可以刪除任何人的照片。
-- 這張表沒有開放任何讀取權限，網站訪客查不到誰是管理員。
create table if not exists public.admins (
  user_id uuid primary key references auth.users (id) on delete cascade
);
alter table public.admins enable row level security;

-- 只回答「目前登入的人」是不是管理員
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = ''
as $$ select exists (select 1 from public.admins where user_id = auth.uid()) $$;
revoke execute on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

-- 防止有人灌爆：每個人 24 小時內最多 20 張照片（一張照片 = 原圖 + 縮圖兩個檔案）。管理員不受限制。
create or replace function public.recent_photo_count() returns integer
language sql stable security definer set search_path = ''
as $$ select count(*)::int from public.photos
      where user_id = auth.uid() and created_at > now() - interval '24 hours' $$;
create or replace function public.recent_file_count() returns integer
language sql stable security definer set search_path = ''
as $$ select count(*)::int from storage.objects
      where bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text
        and created_at > now() - interval '24 hours' $$;
revoke execute on function public.recent_photo_count() from public, anon;
revoke execute on function public.recent_file_count() from public, anon;
grant execute on function public.recent_photo_count() to authenticated;
grant execute on function public.recent_file_count() to authenticated;

grant select on public.photos to anon, authenticated;
grant insert, delete on public.photos to authenticated;

-- 所有人（包含沒登入的訪客）都能看照片
drop policy if exists "photos are public" on public.photos;
create policy "photos are public" on public.photos
  for select to anon, authenticated using (true);

-- 只有登入的人能新增，而且只能用自己的身分、只能放在自己的資料夾
drop policy if exists "signed-in users add own photos" on public.photos;
create policy "signed-in users add own photos" on public.photos
  for insert to authenticated
  with check (user_id = auth.uid() and image_path like auth.uid()::text || '/%'
              and (public.recent_photo_count() < 20 or public.is_admin()));

-- 只能刪自己的照片（管理員可以刪任何照片）
drop policy if exists "users delete own photos" on public.photos;
create policy "users delete own photos" on public.photos
  for delete to authenticated using (user_id = auth.uid() or public.is_admin());

-- 設定暱稱、頭像時，自己的照片跟著換。只能改「名字」和「頭像」這兩欄
revoke update on public.photos from anon, authenticated;
grant update (author, avatar_url) on public.photos to authenticated;
drop policy if exists "users rename own photos" on public.photos;
create policy "users rename own photos" on public.photos
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- 新照片即時出現在其他人的畫面上
do $$ begin
  alter publication supabase_realtime add table public.photos;
exception when duplicate_object then null; end $$;

-- 2) 照片檔案（Storage）------------------------------------------------------
-- 公開讀取；每張最大 5 MB；只接受圖片
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photos', 'photos', true, 5242880, array['image/jpeg', 'image/webp', 'image/png'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- 登入的人只能上傳到「自己的使用者 ID」資料夾，24 小時內最多 45 個檔案（20 張照片各有原圖和縮圖，再留一點餘裕）
drop policy if exists "upload to own folder" on storage.objects;
create policy "upload to own folder" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text
              and (public.recent_file_count() < 45 or public.is_admin()));

-- 管理員可以幫舊照片補上縮圖（只能新增 .thumb.jpg）
drop policy if exists "admins add thumbnails" on storage.objects;
create policy "admins add thumbnails" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'photos' and public.is_admin() and name like '%.thumb.jpg');

-- 刪除檔案時 Storage API 也需要 select 權限（只開放自己的資料夾；管理員全部）
drop policy if exists "read own files" on storage.objects;
create policy "read own files" on storage.objects
  for select to authenticated
  using (bucket_id = 'photos' and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin()));

-- 只能刪自己的檔案（管理員可以刪任何檔案）
drop policy if exists "delete own files" on storage.objects;
create policy "delete own files" on storage.objects
  for delete to authenticated
  using (bucket_id = 'photos' and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin()));

-- 3) 留言 -------------------------------------------------------------------
create table if not exists public.comments (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  photo_id    uuid not null references public.photos (id) on delete cascade, -- 照片刪掉時留言一起刪
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  body        text not null check (char_length(btrim(body)) between 1 and 300),
  author      text check (char_length(author) <= 40),
  avatar_url  text check (char_length(avatar_url) <= 500)
);
create index if not exists comments_photo_idx on public.comments (photo_id, created_at);
create index if not exists comments_user_created_idx on public.comments (user_id, created_at desc);
alter table public.comments enable row level security;

-- 每個人 24 小時內最多 100 則留言（管理員不受限制）
create or replace function public.recent_comment_count() returns integer
language sql stable security definer set search_path = ''
as $$ select count(*)::int from public.comments
      where user_id = auth.uid() and created_at > now() - interval '24 hours' $$;
revoke execute on function public.recent_comment_count() from public, anon;
grant execute on function public.recent_comment_count() to authenticated;

grant select on public.comments to anon, authenticated;
grant insert, delete on public.comments to authenticated;

drop policy if exists "comments are public" on public.comments;
create policy "comments are public" on public.comments
  for select to anon, authenticated using (true);

drop policy if exists "signed-in users add comments" on public.comments;
create policy "signed-in users add comments" on public.comments
  for insert to authenticated
  with check (user_id = auth.uid() and (public.recent_comment_count() < 100 or public.is_admin()));

-- 留言的人、照片的主人、管理員可以刪留言
drop policy if exists "delete comments" on public.comments;
create policy "delete comments" on public.comments
  for delete to authenticated
  using (user_id = auth.uid() or public.is_admin()
         or exists (select 1 from public.photos p where p.id = photo_id and p.user_id = auth.uid()));

-- 設定暱稱、頭像時，自己的留言也跟著換。只能改「名字」和「頭像」這兩欄
revoke update on public.comments from anon, authenticated;
grant update (author, avatar_url) on public.comments to authenticated;
drop policy if exists "users rename own comments" on public.comments;
create policy "users rename own comments" on public.comments
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- 4) 設定管理員 ---------------------------------------------------------------
-- 先用那個 Google 帳號登入網站一次，再把下面這行的 email 換掉、拿掉開頭的 -- 執行。
-- 注意：這個檔案在公開的 GitHub 上，不要把真的 email 存進這裡。
-- insert into public.admins (user_id) select id from auth.users where lower(email) = lower('你的帳號@gmail.com') on conflict do nothing;
