-- 电商 AI 无限画布 - Supabase 云同步初始化脚本
-- 在 Supabase 控制台左侧点击「SQL Editor」->「New query」，粘贴全部内容后点击「Run」即可

-- 1. 创建云同步数据表（存放画布列表、节点连线 JSON 与 API 配置）
create table if not exists public.ecai_spaces (
  space_key text not null,
  doc_id text not null,
  payload jsonb not null default '{}'::jsonb,
  updated_at bigint not null default (extract(epoch from now()) * 1000)::bigint,
  primary key (space_key, doc_id)
);

create index if not exists idx_ecai_spaces_key on public.ecai_spaces (space_key);

-- 开启 RLS 并放行匿名读写（通过自定义空间口令的 SHA-256 哈希隔离不同空间）
alter table public.ecai_spaces enable row level security;

drop policy if exists "ecai_spaces_all" on public.ecai_spaces;
create policy "ecai_spaces_all"
  on public.ecai_spaces
  for all
  to anon, authenticated
  using (true)
  with check (true);

-- 2. 创建公开媒体存储桶（存放上传的参考图、生成的图片与视频文件）
insert into storage.buckets (id, name, public)
values ('ecai-media', 'ecai-media', true)
on conflict (id) do update set public = true;

-- 放行 ecai-media 存储桶的匿名读写与更新
drop policy if exists "ecai_media_select" on storage.objects;
create policy "ecai_media_select"
  on storage.objects for select
  to anon, authenticated
  using (bucket_id = 'ecai-media');

drop policy if exists "ecai_media_insert" on storage.objects;
create policy "ecai_media_insert"
  on storage.objects for insert
  to anon, authenticated
  with check (bucket_id = 'ecai-media');

drop policy if exists "ecai_media_update" on storage.objects;
create policy "ecai_media_update"
  on storage.objects for update
  to anon, authenticated
  using (bucket_id = 'ecai-media')
  with check (bucket_id = 'ecai-media');

drop policy if exists "ecai_media_delete" on storage.objects;
create policy "ecai_media_delete"
  on storage.objects for delete
  to anon, authenticated
  using (bucket_id = 'ecai-media');
