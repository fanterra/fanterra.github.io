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

alter table public.photos enable row level security;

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
  with check (user_id = auth.uid() and image_path like auth.uid()::text || '/%');

-- 只能刪自己的照片
drop policy if exists "users delete own photos" on public.photos;
create policy "users delete own photos" on public.photos
  for delete to authenticated using (user_id = auth.uid());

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

-- 登入的人只能上傳到「自己的使用者 ID」資料夾
drop policy if exists "upload to own folder" on storage.objects;
create policy "upload to own folder" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text);

-- 刪除檔案時 Storage API 也需要 select 權限（只開放自己的資料夾）
drop policy if exists "read own files" on storage.objects;
create policy "read own files" on storage.objects
  for select to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text);

-- 只能刪自己的檔案
drop policy if exists "delete own files" on storage.objects;
create policy "delete own files" on storage.objects
  for delete to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text);
