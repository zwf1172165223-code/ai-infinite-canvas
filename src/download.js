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
