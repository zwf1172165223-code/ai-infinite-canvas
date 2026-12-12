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
