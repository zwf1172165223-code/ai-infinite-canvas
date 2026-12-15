/* 直接下载图片/视频工具：通过 fetch -> Blob -> 同源 ObjectURL 绕过跨域 <a download> 跳转新标签页问题 */

function triggerAnchor(href, filename) {
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

const natCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
export const naturalCompare = (a = '', b = '') => natCollator.compare(String(a || ''), String(b || ''));

export function stripExt(name = '') {
  const clean = String(name || '').trim();
  if (!clean) return '';
  return clean.replace(/\.[a-zA-Z0-9]{1,6}$/, '') || clean;
}

export function parseFileName(rawName = '') {
  const fileName = String(rawName || '').trim();
  if (!fileName) return { fileName: '', baseName: '', name: '' };
  const baseName = stripExt(fileName);
  return { fileName, baseName, name: fileName };
}

export function displayFileName(data) {
  return String(data?.fileName || data?.name || data?.baseName || '').trim();
}

export function guessExt(url, fallback = 'png') {
  if (!url) return fallback;
  const dm = /^data:(?:image|video)\/([a-zA-Z0-9.+-]+)/.exec(url);
  if (dm) return dm[1].toLowerCase().replace('jpeg', 'jpg');
  const um = /\.([a-zA-Z0-9]{2,5})(?:[?#]|$)/.exec(url);
  if (um) return um[1].toLowerCase().replace('jpeg', 'jpg');
  return fallback;
}

function normalizeFilename(filename, mime, url) {
  const base = (filename || 'download').replace(/[\\/:*?"<>|]+/g, '_');
  if (/\.[a-zA-Z0-9]{2,5}$/.test(base)) return base;
  const fromMime = mime ? mime.split('/')[1]?.split(';')[0]?.toLowerCase().replace('jpeg', 'jpg') : '';
  const ext = fromMime || guessExt(url, 'png');
  return `${base}.${ext}`;
}

function canvasToBlobFallback(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth || img.width;
        c.height = img.naturalHeight || img.height;
        c.getContext('2d').drawImage(img, 0, 0);
        c.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Canvas 导出失败'))), 'image/png');
      } catch (e) {
        reject(e);
      }
    };
    img.onerror = () => reject(new Error('图片加载失败'));
    img.src = url;
  });
}

export async function downloadImageDirect(url, filename = 'image.png') {
  if (!url) return;
  if (url.startsWith('data:') || url.startsWith('blob:')) {
    triggerAnchor(url, normalizeFilename(filename, '', url));
    return;
  }
  let blob = null;
  try {
    const r = await fetch(url, { mode: 'cors' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    blob = await r.blob();
  } catch {
    try {
      blob = await canvasToBlobFallback(url);
    } catch (err) {
      console.error('[Direct Download Fallback Failed]', err);
      triggerAnchor(url, normalizeFilename(filename, '', url));
      return;
    }
  }
  const objUrl = URL.createObjectURL(blob);
  try {
    triggerAnchor(objUrl, normalizeFilename(filename, blob.type, url));
  } finally {
    setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
  }
}

async function fetchMediaBlob(url) {
  if (!url) return null;
  if (url.startsWith('data:')) {
    const r = await fetch(url);
    return r.blob();
  }
  try {
    const r = await fetch(url, { mode: 'cors' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.blob();
  } catch {
    return canvasToBlobFallback(url);
  }
}

function uniqueZipName(rawName, used) {
  const safe = (rawName || 'result.png').replace(/[\\/:*?"<>|]+/g, '_');
  if (!used.has(safe.toLowerCase())) {
    used.add(safe.toLowerCase());
    return safe;
  }
  const m = /^(.*?)(\.[a-zA-Z0-9]{1,6})$/.exec(safe);
  const base = m ? m[1] : safe;
  const ext = m ? m[2] : '';
  let i = 2;
  while (used.has(`${base}_${i}${ext}`.toLowerCase())) i++;
  const finalName = `${base}_${i}${ext}`;
  used.add(finalName.toLowerCase());
  return finalName;
}

/** 将多张结果图按各自继承的文件名打包为 .zip 压缩包直接下载（重名自动追加序号） */
export async function downloadImagesAsZip(items, zipName = '结果图打包.zip') {
  const list = (items || []).filter((x) => x?.src);
  if (!list.length) return 0;
  const mod = await import('https://esm.sh/jszip@3.10.1');
  const JSZip = mod.default || mod;
  const zip = new JSZip();
  const used = new Set();
  let added = 0;

  for (let idx = 0; idx < list.length; idx++) {
    const item = list[idx];
    try {
      const blob = await fetchMediaBlob(item.src);
      if (!blob) continue;
      const fallback = `result_${idx + 1}.${guessExt(item.src, 'png')}`;
      const raw = normalizeFilename(item.fileName || fallback, blob.type, item.src);
      const name = uniqueZipName(raw, used);
      zip.file(name, blob);
      added++;
    } catch (e) {
      console.warn('[ZIP Pack Skip]', item.fileName || item.id, e);
    }
  }
  if (!added) throw new Error('未能获取到任何可打包的原图文件');
  const zipBlob = await zip.generateAsync({ type: 'blob' });
  const safeZip = zipName.endsWith('.zip') ? zipName : `${zipName}.zip`;
  const objUrl = URL.createObjectURL(zipBlob);
  try {
    triggerAnchor(objUrl, safeZip.replace(/[\\/:*?"<>|]+/g, '_'));
  } finally {
    setTimeout(() => URL.revokeObjectURL(objUrl), 8000);
  }
  return added;
}
