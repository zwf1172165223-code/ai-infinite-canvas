/* 多协议 API 层：Gemini 原生格式 / OpenAI 兼容格式（聚合中转站） */

const trimSlash = (s) => (s || '').trim().replace(/\/+$/, '');

function geminiBase(p) {
  let b = trimSlash(p.baseUrl);
  if (!b) return 'https://generativelanguage.googleapis.com/v1beta';
  if (!/\/v1(beta)?$/.test(b)) b += '/v1beta';
  return b;
}
function openaiBase(p) {
  let b = trimSlash(p.baseUrl);
  if (!b) return 'https://api.openai.com/v1';
  try {
    if (new URL(b).pathname === '/') b += '/v1';
  } catch { /* ignore */ }
  return b;
}

async function readJson(r) {
  const t = await r.text();
  let j = {};
  try { j = JSON.parse(t); } catch { /* 非 JSON */ }
  if (!r.ok) {
    console.error('[API Error]', r.status, r.url, t);
    const primary = j.error?.message || j.message || j.detail;
    const rawDetail = t && (!primary || t.length > primary.length + 20) ? `\n完整响应(HTTP ${r.status}): ${t.slice(0, 800)}` : '';
    const err = new Error((primary || `请求失败 HTTP ${r.status}`) + rawDetail);
    err.status = r.status;
    err.raw = t;
    throw err;
  }
  return j;
}

export function formatApiError(err, kind = 'general') {
  const msg = err?.message || String(err || '未知错误');
  const low = msg.toLowerCase();
  const st = err?.status;
  if (/api key not valid|invalid api key|incorrect api key/i.test(msg)) {
    return `API Key 无效，请检查右上角「API 设置」中的 Key（${msg}）`;
  }
  if (st === 403 || /permission_denied|permission denied|billing|not enabled|not available in your|location is not supported|region|tier|whitelist/i.test(low)) {
    return kind === 'video'
      ? `权限不足或当前地区/账户层级暂未开放 Veo 视频生成权限（通常需开通付费计费层级或切换支持地区）。原始报错：${msg}`
      : `权限不足或当前地区/账户层级暂未开放此模型。原始报错：${msg}`;
  }
  if (st === 404 || /is not found|not supported for predictlongrunning|not supported for generatecontent|does not exist/i.test(low)) {
    return kind === 'video'
      ? `模型未开放或不支持视频生成（可能当前 Key 尚未开通该 Veo 模型权限）。请打开右上角「API 设置」点击「检测可用模型」获取可用列表。原始报错：${msg}`
      : `模型不存在或当前 Key 暂未开放此模型，请打开「API 设置」点击「检测可用模型」更新列表。原始报错：${msg}`;
  }
  if (st === 429 || /resource_exhausted|quota|rate limit/i.test(low)) {
    return `API 配额不足或请求过于频繁，请稍后重试或检查账户额度。原始报错：${msg}`;
  }
  return msg;
}

export async function fetchAvailableModels(p) {
  if (!p?.apiKey?.trim()) throw new Error('请先填写 API Key');
  const imageModels = new Set();
  const videoModels = new Set();
  let total = 0;

  if (p.protocol === 'openai') {
    const r = await fetch(`${openaiBase(p)}/models`, {
      headers: { Authorization: `Bearer ${p.apiKey.trim()}` },
    });
    const j = await readJson(r);
    const list = j.data || j.models || [];
    total = list.length;
    for (const m of list) {
      const id = (m.id || m.name || '').replace(/^models\//, '');
      if (!id) continue;
      if (/(veo|sora|kling|runway|luma|pika|hailuo|vidu|wan.*video|video)/i.test(id)) {
        videoModels.add(id);
      } else if (/(image|imagen|flux|dall-e|gpt-image|midjourney|jimeng|seedream|ideogram|recraft|sdxl|stable-diffusion|banana)/i.test(id)) {
        imageModels.add(id);
      }
    }
    return { imageModels: [...imageModels], videoModels: [...videoModels], total };
  }

  let pageToken = '';
  const headers = trimSlash(p.baseUrl) ? { Authorization: `Bearer ${p.apiKey.trim()}` } : {};
  for (let i = 0; i < 5; i++) {
    const qs = new URLSearchParams({ key: p.apiKey.trim(), pageSize: '100' });
    if (pageToken) qs.set('pageToken', pageToken);
    const r = await fetch(`${geminiBase(p)}/models?${qs.toString()}`, { headers });
    const j = await readJson(r);
    const list = j.models || [];
    total += list.length;
    for (const m of list) {
      const id = (m.name || '').replace(/^models\//, '');
      if (!id) continue;
      const methods = m.supportedGenerationMethods || [];
      const isVideo = methods.includes('predictLongRunning') || /(^|-)veo/i.test(id);
      const isImage = !isVideo && /(image|imagen)/i.test(id) && !/embedding/i.test(id);
      if (isVideo) videoModels.add(id);
      else if (isImage) imageModels.add(id);
    }
    if (!j.nextPageToken) break;
    pageToken = j.nextPageToken;
  }
  return { imageModels: [...imageModels], videoModels: [...videoModels], total };
}

/* ---------- Gemini 原生 ---------- */
async function geminiCall(p, model, body) {
  const headers = { 'Content-Type': 'application/json', 'x-goog-api-key': p.apiKey };
  if (trimSlash(p.baseUrl)) headers.Authorization = `Bearer ${p.apiKey}`;
  const r = await fetch(`${geminiBase(p)}/models/${model}:generateContent`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  return readJson(r);
}

/* ---------- OpenAI 兼容 ---------- */
async function oaPost(p, path, body, isForm) {
  const headers = { Authorization: `Bearer ${p.apiKey}` };
  if (!isForm) headers['Content-Type'] = 'application/json';
  const r = await fetch(`${openaiBase(p)}${path}`, { method: 'POST', headers, body: isForm ? body : JSON.stringify(body) });
  return readJson(r);
}

export const splitDataUrl = (url) => {
  const m = /^data:([^;]+);base64,(.*)$/.exec(url || '');
  return m ? { mimeType: m[1], data: m[2] } : null;
};

const dataUrlToBlob = (url) => {
  const { mimeType, data } = splitDataUrl(url);
  const bin = atob(data);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mimeType });
};

async function urlToDataUrl(url) {
  if (url.startsWith('data:')) return url;
  try {
    const b = await (await fetch(url)).blob();
    return await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = rej;
      fr.readAsDataURL(b);
    });
  } catch {
    return url; // 跨域失败时直接使用远程地址
  }
}

const sizeFor = (ratio) => {
  const [w, h] = ratio.split(':').map(Number);
  return w === h ? '1024x1024' : w > h ? '1536x1024' : '1024x1536';
};

function extractImageFromMessage(msg) {
  const imgs = msg?.images?.[0]?.image_url?.url || msg?.images?.[0]?.url;
  if (imgs) return imgs;
  const content = Array.isArray(msg?.content)
    ? msg.content.map((c) => c.text || c.image_url?.url || '').join('\n')
    : msg?.content || '';
  const d = /data:image\/[a-zA-Z+.-]+;base64,[A-Za-z0-9+/=]+/.exec(content);
  if (d) return d[0];
  const md = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/.exec(content) || /(https?:\/\/[^\s)"']+)/.exec(content);
  if (md) return md[1];
  throw new Error(content.trim().slice(0, 200) || '接口未返回图片');
}

/* ---------- 对外接口 ---------- */
export async function expandPrompt({ profile: p, model, text }) {
  const sys =
    '你是资深电商视觉设计师与 AI 生图提示词专家。将用户的简短描述扩写为一段专业、具体的生图提示词：' +
    '包含主体、材质质感、场景与背景、构图与镜头、光线、色调氛围、画质关键词；保持产品主体不被篡改；' +
    '使用与用户相同的语言（中文输入则输出中文）；只输出提示词本身，不要解释、不要标题、不要引号。';
  let out = '';
  if (p.protocol === 'openai') {
    const j = await oaPost(p, '/chat/completions', {
      model, messages: [{ role: 'system', content: sys }, { role: 'user', content: text }],
    });
    out = (j.choices?.[0]?.message?.content || '').trim();
  } else {
    const j = await geminiCall(p, model, {
      systemInstruction: { parts: [{ text: sys }] },
      contents: [{ role: 'user', parts: [{ text }] }],
    });
    out = (j.candidates?.[0]?.content?.parts || []).map((x) => x.text || '').join('').trim();
  }
  if (!out) throw new Error('模型没有返回内容');
  return out;
}

/** refs: [{role, dataUrl}] */
export const supportsImageSize = (p, model) => p.protocol === 'gemini' && /gemini-3-pro-image/.test(model);

export async function generateImage({ profile: p, model, refs, text, ratio, size }) {
  if (p.protocol === 'openai') {
    const prompt = `${text}\n画面比例：${ratio}`;
    if (p.imageMode === 'chat') {
      const content = [{ type: 'text', text: prompt }];
      refs.forEach((r) => content.push({ type: 'image_url', image_url: { url: r.dataUrl } }));
      const j = await oaPost(p, '/chat/completions', { model, messages: [{ role: 'user', content }] });
      return urlToDataUrl(extractImageFromMessage(j.choices?.[0]?.message));
    }
    const body = { model, prompt, n: 1, size: sizeFor(ratio), aspect_ratio: ratio };
    if (refs.length) {
      const urls = refs.map((r) => r.dataUrl);
      body.image = urls.length === 1 ? urls[0] : urls;
      body.images = urls;
    }
    const j = await oaPost(p, '/images/generations', body);
    const d = j.data?.[0];
    if (d?.b64_json) return d.b64_json.startsWith('data:') ? d.b64_json : `data:image/png;base64,${d.b64_json}`;
    if (d?.url) return urlToDataUrl(d.url);
    throw new Error('接口未返回图片');
  }
  const parts = [];
  for (let i = 0; i < refs.length; i++) {
    const r = refs[i];
    const dataUrl = r.dataUrl?.startsWith('data:') ? r.dataUrl : await urlToDataUrl(r.dataUrl);
    const d = splitDataUrl(dataUrl);
    if (!d) continue;
    parts.push({ text: `参考图${i + 1}（用途：${r.role}）：` });
    parts.push({ inlineData: d });
  }
  parts.push({ text });
  const j = await geminiCall(p, model, {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: ['IMAGE'],
      imageConfig: { aspectRatio: ratio, ...(supportsImageSize(p, model) ? { imageSize: size || '1K' } : {}) },
    },
  });
  const cand = j.candidates?.[0];
  for (const x of cand?.content?.parts || []) {
    const d = x.inlineData || x.inline_data;
    if (d?.data) return `data:${d.mimeType || d.mime_type || 'image/png'};base64,${d.data}`;
  }
  const txt = (cand?.content?.parts || []).map((x) => x.text || '').join('').trim();
  throw new Error(txt || j.promptFeedback?.blockReason || cand?.finishReason || '未返回图片');
}

export async function fileToDataUrl(file, maxDim = 2048) {
  const raw = await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 3 * 1024 * 1024) return { src: raw, w: bmp.width, h: bmp.height };
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const type = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
    return { src: c.toDataURL(type, 0.92), w: c.width, h: c.height };
  } catch {
    return { src: raw, w: 0, h: 0 };
  }
}

/* ---------- 视频生成 ---------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const blobToDataUrl = (b) =>
  new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(b); });
const gHeaders = (p) => {
  const h = { 'x-goog-api-key': p.apiKey };
  if (trimSlash(p.baseUrl)) h.Authorization = `Bearer ${p.apiKey}`;
  return h;
};

export async function generateVideo({ profile: p, model, prompt, firstFrame, ratio, duration, onStatus }) {
  const t0 = Date.now();
  const check = () => { if (Date.now() - t0 > 15 * 60 * 1000) throw new Error('视频生成超时（15 分钟）'); };

  if (p.protocol === 'openai') {
    // OpenAI 兼容 / 聚合中转站视频生成：精简 application/json 请求体
    const isAgnes = /agnes-ai/i.test(p.baseUrl || '') || /^agnes-/i.test(model || '');
    const frame = firstFrame ? (firstFrame.startsWith('data:') ? firstFrame : await urlToDataUrl(firstFrame)) : '';

    let j;
    if (isAgnes) {
      const body = frame
        ? { model, prompt, mode: 'keyframe', first_frame: frame, seconds: String(duration), size: '720P' }
        : { model, prompt, mode: 'text', seconds: String(duration), aspect_ratio: ratio, size: '720P' };
      j = await oaPost(p, '/videos', body);
    } else {
      const baseBody = {
        model,
        prompt,
        seconds: String(duration),
        size: ratio === '9:16' ? '720x1280' : '1280x720',
      };
      const modeCandidates = frame ? ['image_to_video', 'Image To Video', 'i2v', 'ti2vid'] : ['text_to_video', 'Text To Video', 't2v', 'ti2vid'];
      const imgFields = frame ? ['image', 'images', 'input_reference'] : [null];
      let mi = 0;
      let ii = 0;
      let lastErr;
      for (let attempt = 0; attempt < 10; attempt++) {
        const body = { ...baseBody, mode: modeCandidates[mi] };
        const imgKey = imgFields[ii];
        if (imgKey === 'images') body.images = [frame];
        else if (imgKey) body[imgKey] = frame;
        try {
          j = await oaPost(p, '/videos', body);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const msg = err.message || '';
          if (/mode/i.test(msg) && /无效|invalid|不支持|not supported|not allowed|must be/i.test(msg) && mi + 1 < modeCandidates.length) {
            mi++;
            continue;
          }
          if (imgKey && /image|input_reference|不是允许|unknown|unexpected|unrecognized|not allowed|extra/i.test(msg) && ii + 1 < imgFields.length) {
            ii++;
            continue;
          }
          throw err;
        }
      }
      if (lastErr) throw lastErr;
    }

    const pickUrl = (x) =>
      x?.video_url || x?.url || x?.data?.video_url || x?.data?.url || x?.output?.video_url || x?.output?.[0]?.url || x?.data?.output?.[0]?.url || x?.videos?.[0]?.url || x?.result?.video_url || x?.result?.url;
    const statusOf = (x) => String(x?.status || x?.state || x?.data?.status || x?.data?.state || '').toLowerCase();
    const id = j.video_id || j.id || j.task_id || j.data?.video_id || j.data?.id || j.data?.task_id;
    const base = openaiBase(p);
    const rootOrigin = base.replace(/\/v1\/?$/i, '');

    if (!pickUrl(j)) {
      if (!id) throw new Error(j.error?.message || j.message || '未返回视频任务 ID');
      while (!['completed', 'succeeded', 'success', 'done', 'finished'].includes(statusOf(j)) && !pickUrl(j)) {
        if (['failed', 'cancelled', 'canceled', 'error'].includes(statusOf(j))) {
          throw new Error(j.error?.message || j.data?.error?.message || j.message || '视频生成失败');
        }
        check();
        const prog = j.progress ?? j.data?.progress;
        onStatus?.(`生成中… ${prog != null ? prog + '%' : ''}`);
        await sleep(5000);
        const pollUrl = isAgnes
          ? `${rootOrigin}/agnesapi?video_id=${encodeURIComponent(id)}&model_name=${encodeURIComponent(model)}`
          : `${base}/videos/${encodeURIComponent(id)}`;
        const r = await fetch(pollUrl, { headers: { Authorization: `Bearer ${p.apiKey}` } });
        j = await readJson(r);
      }
    }
    const direct = pickUrl(j);
    if (direct) return urlToDataUrl(direct);
    if (isAgnes) throw new Error('视频任务已完成但未返回视频链接');
    const r = await fetch(`${base}/videos/${encodeURIComponent(id)}/content`, { headers: { Authorization: `Bearer ${p.apiKey}` } });
    if (!r.ok) throw new Error(`下载视频失败 HTTP ${r.status}`);
    return blobToDataUrl(await r.blob());
  }

  // Gemini 官方 Veo：predictLongRunning -> 轮询 operation -> 下载 uri
  const instance = { prompt };
  if (firstFrame) {
    const dataUrl = firstFrame.startsWith('data:') ? firstFrame : await urlToDataUrl(firstFrame);
    const d = splitDataUrl(dataUrl);
    if (d) instance.image = { bytesBase64Encoded: d.data, mimeType: d.mimeType };
  }
  const r0 = await fetch(`${geminiBase(p)}/models/${model}:predictLongRunning`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...gHeaders(p) },
    body: JSON.stringify({ instances: [instance], parameters: { aspectRatio: ratio, durationSeconds: duration } }),
  });
  let op = await readJson(r0);
  while (!op.done) {
    check();
    onStatus?.('生成中… 通常需要 1~3 分钟');
    await sleep(8000);
    op = await readJson(await fetch(`${geminiBase(p)}/${op.name}`, { headers: gHeaders(p) }));
  }
  if (op.error) throw new Error(op.error.message || '视频生成失败');
  const resp = op.response || {};
  const samples = resp.generateVideoResponse?.generatedSamples || resp.generatedVideos || resp.videos || [];
  const uri = samples[0]?.video?.uri || samples[0]?.uri;
  if (!uri) {
    const why = resp.generateVideoResponse?.raiMediaFilteredReasons?.join('；');
    throw new Error(why || '接口未返回视频（可能被安全策略过滤）');
  }
  const r = await fetch(uri, { headers: gHeaders(p) });
  if (!r.ok) throw new Error(`下载视频失败 HTTP ${r.status}`);
  return blobToDataUrl(await r.blob());
}
