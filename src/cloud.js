/* Supabase 云端自动同步模块（免 SDK，纯 fetch，支持跨设备口令同步 + Storage 媒体托管） */

export const SUPABASE_URL = 'https://jrhfbymnnzzgfhqumwzb.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_Hio5CSukg5S_V01lte-Z7g_VX7YXWLd';
const TABLE = 'ecai_spaces';
const BUCKET = 'ecai-media';
const PASS_STORAGE_KEY = 'ecai-sync-passphrase';

export const getSyncPassphrase = () => (localStorage.getItem(PASS_STORAGE_KEY) || '').trim();
export const setSyncPassphrase = (v) => {
  const t = (v || '').trim();
  if (t) localStorage.setItem(PASS_STORAGE_KEY, t);
  else localStorage.removeItem(PASS_STORAGE_KEY);
  return t;
};

async function sha256Hex(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const buf = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function getSpaceKey(passphrase) {
  const t = (passphrase ?? getSyncPassphrase()).trim();
  if (!t) return '';
  return sha256Hex(`ecai-v1:${t}`);
}

const restHeaders = (extra = {}) => ({
  apikey: SUPABASE_KEY,
  Authorization: `Bearer ${SUPABASE_KEY}`,
  'Content-Type': 'application/json',
  ...extra,
});

async function checkResp(r) {
  if (r.ok) return r;
  const t = await r.text().catch(() => '');
  let msg = t;
  try {
    const j = JSON.parse(t);
    msg = j.message || j.error || j.hint || t;
  } catch { /* ignore */ }
  throw new Error(msg || `HTTP ${r.status}`);
}

/* ---------- Storage 媒体上传（自动去重） ---------- */
const uploadedCache = new Map();

function dataUrlToBytes(url) {
  const m = /^data:([^;]+);base64,(.*)$/.exec(url || '');
  if (!m) return null;
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { mime: m[1], bytes };
}

function extFromMime(mime) {
  if (mime.includes('png')) return 'png';
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('gif')) return 'gif';
  if (mime.includes('mp4')) return 'mp4';
  if (mime.includes('webm')) return 'webm';
  return 'bin';
}

export async function uploadDataUrl(spaceKey, dataUrl) {
  if (!dataUrl || !dataUrl.startsWith('data:')) return dataUrl;
  const parsed = dataUrlToBytes(dataUrl);
  if (!parsed) return dataUrl;
  const hash = (await sha256Hex(parsed.bytes)).slice(0, 24);
  const path = `${spaceKey}/${hash}.${extFromMime(parsed.mime)}`;
  if (uploadedCache.has(path)) return uploadedCache.get(path);

  const publicUrl = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${path}`;
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': parsed.mime,
      'x-upsert': 'true',
    },
    body: new Blob([parsed.bytes], { type: parsed.mime }),
  });
  await checkResp(r);
  uploadedCache.set(path, publicUrl);
  return publicUrl;
}

/* ---------- 生成图自动原件备份（按 YYYY-MM-DD 日期子文件夹归类到 ecai-media） ---------- */
const generatedBackupCache = new Map();

function formatDateFolder(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatTimePrefix(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}${mm}${ss}`;
}

function imageUrlToBlobViaCanvas(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth || img.width;
        c.height = img.naturalHeight || img.height;
        c.getContext('2d').drawImage(img, 0, 0);
        c.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Canvas 导出图片失败'))), 'image/png');
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error('跨域加载图片失败'));
    img.src = url;
  });
}

async function resolveImageToBytes(src) {
  if (!src || typeof src !== 'string') return null;
  if (src.startsWith('data:')) {
    return dataUrlToBytes(src);
  }
  if (/^https?:\/\//i.test(src)) {
    let blob = null;
    try {
      const resp = await fetch(src);
      if (resp.ok) blob = await resp.blob();
    } catch { /* fallback to canvas */ }
    if (!blob) {
      blob = await imageUrlToBlobViaCanvas(src);
    }
    const buf = await blob.arrayBuffer();
    const mime = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/png';
    return { mime, bytes: new Uint8Array(buf) };
  }
  return null;
}

/**
 * 将任意生图结果（Base64 或远程 URL）转为文件自动备份上传到 Supabase ecai-media/YYYY-MM-DD/ 子目录。
 */
export async function backupGeneratedImage(src) {
  if (!src || typeof src !== 'string') return null;
  const bucketPublicPrefix = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/`;
  if (src.startsWith(bucketPublicPrefix) && /^\/?\d{4}-\d{2}-\d{2}\//.test(src.slice(bucketPublicPrefix.length))) {
    return src;
  }
  if (generatedBackupCache.has(src)) return generatedBackupCache.get(src);

  const parsed = await resolveImageToBytes(src);
  if (!parsed || !parsed.bytes?.length) return null;

  const hash = (await sha256Hex(parsed.bytes)).slice(0, 20);
  if (generatedBackupCache.has(hash)) {
    const existingUrl = generatedBackupCache.get(hash);
    generatedBackupCache.set(src, existingUrl);
    return existingUrl;
  }

  const now = new Date();
  const dateFolder = formatDateFolder(now);
  const ext = extFromMime(parsed.mime);
  const fileName = `${formatTimePrefix(now)}-${hash}.${ext}`;
  const path = `${dateFolder}/${fileName}`;
  const publicUrl = `${bucketPublicPrefix}${path}`;
  const file = typeof File !== 'undefined'
    ? new File([parsed.bytes], fileName, { type: parsed.mime })
    : new Blob([parsed.bytes], { type: parsed.mime });

  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': parsed.mime,
      'x-upsert': 'true',
    },
    body: file,
  });
  await checkResp(r);
  generatedBackupCache.set(hash, publicUrl);
  generatedBackupCache.set(src, publicUrl);
  return publicUrl;
}

export async function dehydrateNodes(spaceKey, nodes) {
  let changed = false;
  const next = await Promise.all(
    nodes.map(async (n) => {
      const src = n.data?.src;
      if (typeof src === 'string' && src.startsWith('data:')) {
        const url = await uploadDataUrl(spaceKey, src);
        if (url !== src) {
          changed = true;
          return { ...n, data: { ...n.data, src: url } };
        }
      }
      return n;
    }),
  );
  return { nodes: next, changed };
}

/* ---------- 表文档读写 ---------- */
export async function pullAllDocs(spaceKey) {
  const url = `${SUPABASE_URL}/rest/v1/${TABLE}?space_key=eq.${encodeURIComponent(spaceKey)}&select=doc_id,payload,updated_at`;
  const r = await checkResp(await fetch(url, { headers: restHeaders() }));
  const rows = await r.json();
  const map = {};
  for (const row of rows) map[row.doc_id] = row;
  return map;
}

export async function pushDoc(spaceKey, docId, payload, updatedAt = Date.now()) {
  const url = `${SUPABASE_URL}/rest/v1/${TABLE}?on_conflict=space_key,doc_id`;
  await checkResp(
    await fetch(url, {
      method: 'POST',
      headers: restHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify([{ space_key: spaceKey, doc_id: docId, payload, updated_at: updatedAt }]),
    }),
  );
}

export async function deleteDoc(spaceKey, docId) {
  const url = `${SUPABASE_URL}/rest/v1/${TABLE}?space_key=eq.${encodeURIComponent(spaceKey)}&doc_id=eq.${encodeURIComponent(docId)}`;
  await checkResp(await fetch(url, { method: 'DELETE', headers: restHeaders() }));
}

/* ---------- Storage 存储桶历史图片扫描 ---------- */
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

function isImageObject(item) {
  if (!item || !item.name) return false;
  const mime = item.metadata?.mimetype || '';
  if (mime.startsWith('image/')) return true;
  return IMAGE_EXT_RE.test(item.name);
}

async function listBucketPrefix(prefix = '') {
  const all = [];
  const limit = 100;
  let offset = 0;
  for (let page = 0; page < 20; page++) {
    const r = await checkResp(
      await fetch(`${SUPABASE_URL}/storage/v1/object/list/${BUCKET}`, {
        method: 'POST',
        headers: restHeaders(),
        body: JSON.stringify({
          prefix,
          limit,
          offset,
          sortBy: { column: 'created_at', order: 'desc' },
        }),
      }),
    );
    const items = await r.json();
    if (!Array.isArray(items) || !items.length) break;
    all.push(...items);
    if (items.length < limit) break;
    offset += limit;
  }
  return all;
}

/**
 * 递归列出 ecai-media 存储桶中的所有历史图片文件。
 * 若传入 preferredSpaceKey，会优先将当前空间目录下的图片排在前面，同时也会扫描存储桶内其它子目录，确保不遗漏。
 */
export async function listBucketImages(preferredSpaceKey = '') {
  const results = [];
  const seenUrls = new Set();
  const visitedPrefixes = new Set();

  const walk = async (prefix, depth = 0) => {
    if (depth > 4 || visitedPrefixes.has(prefix)) return;
    visitedPrefixes.add(prefix);
    const items = await listBucketPrefix(prefix);
    const folders = [];
    for (const item of items) {
      if (!item?.name || item.name === '.emptyFolderPlaceholder') continue;
      const isFolder = item.id == null && !item.metadata;
      const fullPath = prefix ? `${prefix}/${item.name}` : item.name;
      if (isFolder) {
        folders.push(fullPath);
        continue;
      }
      if (!isImageObject(item)) continue;
      const encodedPath = fullPath.split('/').map(encodeURIComponent).join('/');
      const url = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${encodedPath}`;
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      const topFolder = fullPath.includes('/') ? fullPath.split('/')[0] : '';
      results.push({
        path: fullPath,
        name: item.name,
        url,
        folder: topFolder,
        inCurrentSpace: !!preferredSpaceKey && topFolder === preferredSpaceKey,
        createdAt: item.created_at ? Date.parse(item.created_at) || 0 : 0,
        updatedAt: item.updated_at ? Date.parse(item.updated_at) || 0 : 0,
        size: Number(item.metadata?.size || 0),
        mimetype: item.metadata?.mimetype || '',
      });
    }
    for (const folder of folders) {
      await walk(folder, depth + 1);
    }
  };

  if (preferredSpaceKey) {
    await walk(preferredSpaceKey, 1);
  }
  await walk('', 0);

  results.sort((a, b) => {
    if (a.inCurrentSpace !== b.inCurrentSpace) return a.inCurrentSpace ? -1 : 1;
    return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
  });
  return results;
}
