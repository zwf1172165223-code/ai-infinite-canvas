import { create } from 'zustand';
import { get as idbGet, set as idbSet, del as idbDel } from 'idb-keyval';
import { applyNodeChanges, applyEdgeChanges, addEdge } from '@xyflow/react';
import { expandPrompt, generateImage, generateVideo, formatApiError } from './gemini.js';
import {
  getSyncPassphrase, setSyncPassphrase, getSpaceKey, dehydrateNodes, pullAllDocs, pushDoc, deleteDoc,
} from './cloud.js';

const uid = () => crypto.randomUUID().slice(0, 8);
const HISTORY_MAX = 80;
const DEFAULT_VIDEO_MODELS = ['veo-3.0-generate-preview', 'veo-3.0-fast-generate-preview'];

export const newProfile = (over = {}) => ({
  id: uid(),
  name: '新配置',
  protocol: 'gemini', // gemini | openai
  baseUrl: '',
  apiKey: '',
  imageMode: 'images', // openai: images(/images/generations) | chat(/chat/completions)
  imageModels: [],
  videoModels: [...DEFAULT_VIDEO_MODELS],
  textModels: [],
  textModel: '',
  ...over,
});
const normalizeSettings = (raw) => {
  if (raw?.profiles?.length) {
    const profiles = raw.profiles.map((x) => {
      const next = { ...x };
      if (!next.videoModels) next.videoModels = next.id === 'gemini-official' ? [...DEFAULT_VIDEO_MODELS] : [];
      if (next.protocol === 'gemini') next.videoModels = next.videoModels.filter((m) => m !== 'veo-2.0-generate-001');
      if (next.id === 'gemini-official') {
        next.imageModels = [...(next.imageModels || [])];
        if (!next.imageModels.includes('gemini-3-pro-image-preview')) next.imageModels.push('gemini-3-pro-image-preview');
        next.videoModels = [...next.videoModels];
        DEFAULT_VIDEO_MODELS.forEach((m) => { if (!next.videoModels.includes(m)) next.videoModels.push(m); });
      }
      return next;
    });
    return { ...raw, profiles };
  }
  const p = newProfile({
    id: 'gemini-official', name: 'Google Gemini 官方', apiKey: raw?.apiKey || '',
    imageModels: [...new Set([raw?.imageModel || 'gemini-2.5-flash-image', 'gemini-3-pro-image-preview'])],
    textModels: [raw?.textModel || 'gemini-2.5-flash'],
    textModel: raw?.textModel || 'gemini-2.5-flash',
  });
  return { profiles: [p], activeId: p.id };
};
const loadSettings = () => {
  let raw = {};
  try { raw = JSON.parse(localStorage.getItem('ecai-settings') || '{}'); } catch { /* ignore */ }
  return normalizeSettings(raw);
};
export const activeProfile = (s) => s.profiles.find((p) => p.id === s.activeId) || s.profiles[0];
export const imageModelOptions = (s) =>
  s.profiles.flatMap((p) =>
    p.imageModels.map((m) => ({ ref: `${p.id}|${m}`, label: s.profiles.length > 1 ? `${m} · ${p.name}` : m })),
  );
export const videoModelOptions = (s) =>
  s.profiles.flatMap((p) =>
    (p.videoModels || []).map((m) => ({ ref: `${p.id}|${m}`, label: s.profiles.length > 1 ? `${m} · ${p.name}` : m })),
  );
export const resolveVideoRef = (s, ref) => {
  const opts = videoModelOptions(s);
  const o = opts.find((x) => x.ref === ref) || opts[0];
  if (!o) return null;
  const i = o.ref.indexOf('|');
  return { profile: s.profiles.find((p) => p.id === o.ref.slice(0, i)), model: o.ref.slice(i + 1), ref: o.ref };
};
export const resolveImageRef = (s, ref) => {
  const opts = imageModelOptions(s);
  const o = opts.find((x) => x.ref === ref) || opts[0];
  if (!o) return null;
  const i = o.ref.indexOf('|');
  const profile = s.profiles.find((p) => p.id === o.ref.slice(0, i));
  return { profile, model: o.ref.slice(i + 1), ref: o.ref };
};

const cleanNodes = (nodes) =>
  nodes.map(({ selected, dragging, resizing, ...n }) => n);

const sanitizeLoaded = (nodes) =>
  nodes.map((n) =>
    n.type === 'generator' || n.type === 'videogen' ? { ...n, data: { ...n.data, status: 'idle', error: '' } } : n,
  );

const DEFAULTS = {
  image: { width: 240, height: 300, data: { src: null, role: '产品主体' } },
  prompt: { width: 300, data: { text: '' } },
  generator: { width: 280, data: { ratio: '1:1', count: 1, status: 'idle', error: '', model: '', prompt: '', size: '1K' } },
  output: { width: 240, data: { src: null, ratio: '1:1' } },
  videogen: { width: 280, data: { ratio: '16:9', duration: 5, status: 'idle', error: '', model: '', prompt: '', statusText: '' } },
  videoout: { width: 320, data: { src: null, ratio: '16:9' } },
};

let saveTimer = null;
let cloudTimer = null;
let cloudPending = { projectIds: new Set(), meta: false, settings: false };
let suppressCloud = false;

export const useStore = create((set, get) => ({
  ready: false,
  projects: [],
  currentId: null,
  nodes: [],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
  past: [],
  future: [],
  clipboard: null,
  tool: 'select',
  preview: null,
  settingsOpen: false,
  settings: loadSettings(),
  syncKey: getSyncPassphrase(),
  syncStatus: getSyncPassphrase() ? 'syncing' : 'off',
  syncError: '',
  lastSyncAt: 0,
  sidebarOpen: localStorage.getItem('ecai-sidebar') !== '0',
  setSidebarOpen(v) {
    localStorage.setItem('ecai-sidebar', v ? '1' : '0');
    set({ sidebarOpen: v });
  },
  scheduleCloud({ projectId, meta, settings } = {}, delay = 1400) {
    if (suppressCloud || !get().syncKey) return;
    if (projectId) cloudPending.projectIds.add(projectId);
    if (meta) cloudPending.meta = true;
    if (settings) cloudPending.settings = true;
    clearTimeout(cloudTimer);
    cloudTimer = setTimeout(() => get().flushCloud(), delay);
  },
  async flushCloud() {
    clearTimeout(cloudTimer);
    const key = get().syncKey;
    if (!key) return;
    const todo = {
      projectIds: [...cloudPending.projectIds],
      meta: cloudPending.meta,
      settings: cloudPending.settings,
    };
    cloudPending = { projectIds: new Set(), meta: false, settings: false };
    if (!todo.projectIds.length && !todo.meta && !todo.settings) return;
    set({ syncStatus: 'syncing', syncError: '' });
    try {
      const spaceKey = await getSpaceKey(key);
      for (const pid of todo.projectIds) {
        const local = await idbGet('p:' + pid);
        if (!local) continue;
        const { nodes, changed } = await dehydrateNodes(spaceKey, local.nodes || []);
        const payload = { ...local, nodes };
        if (changed) {
          await idbSet('p:' + pid, payload);
          if (get().currentId === pid) {
            const urlMap = Object.fromEntries(nodes.map((n) => [n.id, n.data?.src]));
            suppressCloud = true;
            set({
              nodes: get().nodes.map((n) => (urlMap[n.id] && n.data?.src?.startsWith('data:') ? { ...n, data: { ...n.data, src: urlMap[n.id] } } : n)),
            });
            suppressCloud = false;
          }
        }
        const metaItem = get().projects.find((p) => p.id === pid);
        await pushDoc(spaceKey, 'p:' + pid, payload, metaItem?.updatedAt || Date.now());
      }
      if (todo.meta) {
        await pushDoc(spaceKey, 'meta', { projects: get().projects, currentId: get().currentId }, Date.now());
      }
      if (todo.settings) {
        const ts = Number(localStorage.getItem('ecai-settings-ts') || Date.now());
        await pushDoc(spaceKey, 'settings', get().settings, ts);
      }
      set({ syncStatus: 'ok', syncError: '', lastSyncAt: Date.now() });
    } catch (e) {
      console.error('[Cloud Sync Push Error]', e);
      set({ syncStatus: 'error', syncError: e.message || '云同步上传失败' });
    }
  },
  async syncFromCloud() {
    const key = get().syncKey;
    if (!key) {
      set({ syncStatus: 'off', syncError: '' });
      return;
    }
    set({ syncStatus: 'syncing', syncError: '' });
    try {
      const spaceKey = await getSpaceKey(key);
      const docs = await pullAllDocs(spaceKey);
      const hasCloud = Object.keys(docs).length > 0;

      if (!hasCloud) {
        await get().saveNow();
        const s = get();
        for (const p of s.projects) cloudPending.projectIds.add(p.id);
        cloudPending.meta = true;
        cloudPending.settings = true;
        await get().flushCloud();
        return;
      }

      const localTs = Number(localStorage.getItem('ecai-settings-ts') || 0);
      const localHasKey = get().settings.profiles.some((x) => !!x.apiKey);
      if (docs.settings?.payload?.profiles?.length) {
        const cloudTs = Number(docs.settings.updated_at || 0);
        if (cloudTs >= localTs || !localHasKey) {
          const mergedSettings = normalizeSettings(docs.settings.payload);
          localStorage.setItem('ecai-settings', JSON.stringify(mergedSettings));
          localStorage.setItem('ecai-settings-ts', String(cloudTs || Date.now()));
          set({ settings: mergedSettings });
        } else if (localHasKey) {
          cloudPending.settings = true;
        }
      } else if (localHasKey) {
        cloudPending.settings = true;
      }

      const cloudProjects = docs.meta?.payload?.projects || [];
      const localProjects = get().projects;
      const isFreshLocal =
        localProjects.length === 1 &&
        localProjects[0].name === '未命名画布 1' &&
        get().nodes.length === 0 &&
        cloudProjects.length > 0;

      const byId = new Map();
      if (!isFreshLocal) {
        for (const p of localProjects) byId.set(p.id, p);
      }
      for (const cp of cloudProjects) {
        const lp = byId.get(cp.id);
        if (!lp || (cp.updatedAt || 0) >= (lp.updatedAt || 0)) byId.set(cp.id, cp);
      }
      const mergedProjects = [...byId.values()];
      if (!mergedProjects.length) {
        mergedProjects.push({ id: uid(), name: '未命名画布 1', updatedAt: Date.now() });
      }

      let reloadCurrent = false;
      const targetId = isFreshLocal
        ? (docs.meta?.payload?.currentId && byId.has(docs.meta.payload.currentId) ? docs.meta.payload.currentId : mergedProjects[0].id)
        : (byId.has(get().currentId) ? get().currentId : mergedProjects[0].id);

      for (const p of mergedProjects) {
        const cdoc = docs['p:' + p.id];
        const lmeta = localProjects.find((x) => x.id === p.id);
        const cloudNewer = cdoc && (!lmeta || Number(cdoc.updated_at || 0) >= Number(lmeta.updatedAt || 0) || isFreshLocal);
        if (cloudNewer) {
          await idbSet('p:' + p.id, cdoc.payload);
          if (p.id === targetId) reloadCurrent = true;
        } else if (lmeta) {
          cloudPending.projectIds.add(p.id);
        }
      }

      if (mergedProjects.length !== cloudProjects.length || cloudPending.projectIds.size > 0) {
        cloudPending.meta = true;
      }

      await idbSet('meta', { projects: mergedProjects, currentId: targetId });
      suppressCloud = true;
      set({ projects: mergedProjects });
      if (reloadCurrent || targetId !== get().currentId) {
        set({ ready: false });
        await get().loadProject(targetId);
      }
      suppressCloud = false;

      if (cloudPending.projectIds.size || cloudPending.meta || cloudPending.settings) {
        await get().flushCloud();
      } else {
        set({ syncStatus: 'ok', syncError: '', lastSyncAt: Date.now() });
      }
    } catch (e) {
      suppressCloud = false;
      console.error('[Cloud Sync Pull Error]', e);
      set({ syncStatus: 'error', syncError: e.message || '云同步拉取失败' });
    }
  },
  async setSyncKey(pass) {
    const clean = setSyncPassphrase(pass);
    set({ syncKey: clean, syncStatus: clean ? 'syncing' : 'off', syncError: '' });
    if (clean) await get().syncFromCloud();
  },
  async setProjectGroup(id, group) {
    const projects = get().projects.map((p) => (p.id === id ? { ...p, group, updatedAt: Date.now() } : p));
    set({ projects });
    await idbSet('meta', { projects, currentId: get().currentId });
    get().scheduleCloud({ meta: true }, 400);
  },
  async exportProject() {
    await get().saveNow();
    const s = get();
    const cur = s.projects.find((p) => p.id === s.currentId);
    const blob = new Blob([JSON.stringify({ app: 'ecai-canvas', version: 1, name: cur?.name, nodes: cleanNodes(s.nodes), edges: s.edges, viewport: s.viewport })], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${cur?.name || 'canvas'}.ecai.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  },
  async importProject(file) {
    const j = JSON.parse(await file.text());
    if (!Array.isArray(j.nodes)) throw new Error('不是有效的画布备份文件');
    await get().saveNow();
    const p = { id: uid(), name: (j.name || file.name.replace(/\.ecai\.json$|\.json$/g, '')) + '（导入）', updatedAt: Date.now() };
    await idbSet('p:' + p.id, { nodes: j.nodes, edges: j.edges || [], viewport: j.viewport || { x: 0, y: 0, zoom: 1 } });
    const projects = [...get().projects, p];
    set({ projects, ready: false });
    await idbSet('meta', { projects, currentId: p.id });
    await get().loadProject(p.id);
    get().scheduleCloud({ projectId: p.id, meta: true }, 400);
  },

  /* ---------- 初始化与持久化 ---------- */
  async init() {
    let meta = await idbGet('meta');
    if (!meta || !meta.projects?.length) {
      const p = { id: uid(), name: '未命名画布 1', updatedAt: Date.now() };
      meta = { projects: [p], currentId: p.id };
      await idbSet('meta', meta);
    }
    set({ projects: meta.projects });
    await get().loadProject(meta.currentId || meta.projects[0].id);
    useStore.subscribe((s, prev) => {
      if (!s.ready) return;
      if (s.nodes !== prev.nodes || s.edges !== prev.edges || s.viewport !== prev.viewport) {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => get().saveNow(), 500);
      }
    });
    window.addEventListener('beforeunload', () => get().saveNow());
    if (get().syncKey) get().syncFromCloud();
  },
  async saveNow() {
    clearTimeout(saveTimer);
    const s = get();
    if (!s.ready || !s.currentId) return;
    await idbSet('p:' + s.currentId, {
      nodes: cleanNodes(s.nodes),
      edges: s.edges.map(({ selected, ...e }) => e),
      viewport: s.viewport,
    });
    const projects = s.projects.map((p) => (p.id === s.currentId ? { ...p, updatedAt: Date.now() } : p));
    set({ projects });
    await idbSet('meta', { projects, currentId: s.currentId });
    get().scheduleCloud({ projectId: s.currentId, meta: true });
  },
  async loadProject(id) {
    const data = (await idbGet('p:' + id)) || { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    set({
      currentId: id,
      nodes: sanitizeLoaded(data.nodes || []),
      edges: data.edges || [],
      viewport: data.viewport || { x: 0, y: 0, zoom: 1 },
      past: [],
      future: [],
      ready: true,
    });
    await idbSet('meta', { projects: get().projects, currentId: id });
  },
  async switchProject(id) {
    if (id === get().currentId) return;
    await get().saveNow();
    set({ ready: false });
    await get().loadProject(id);
  },
  async createProject(name) {
    await get().saveNow();
    const p = { id: uid(), name: name || `未命名画布 ${get().projects.length + 1}`, updatedAt: Date.now() };
    const projects = [...get().projects, p];
    set({ projects, ready: false });
    await idbSet('meta', { projects, currentId: p.id });
    await get().loadProject(p.id);
    get().scheduleCloud({ projectId: p.id, meta: true }, 500);
  },
  async renameProject(id, name) {
    const projects = get().projects.map((p) => (p.id === id ? { ...p, name, updatedAt: Date.now() } : p));
    set({ projects });
    await idbSet('meta', { projects, currentId: get().currentId });
    get().scheduleCloud({ meta: true }, 400);
  },
  async deleteProject(id) {
    await idbDel('p:' + id);
    let projects = get().projects.filter((p) => p.id !== id);
    if (!projects.length) projects = [{ id: uid(), name: '未命名画布 1', updatedAt: Date.now() }];
    set({ projects, ready: false });
    if (id === get().currentId || !projects.find((p) => p.id === get().currentId)) {
      await idbSet('meta', { projects, currentId: projects[0].id });
      await get().loadProject(projects[0].id);
    } else {
      await idbSet('meta', { projects, currentId: get().currentId });
      set({ ready: true });
    }
    if (get().syncKey) {
      getSpaceKey(get().syncKey).then((sk) => deleteDoc(sk, 'p:' + id)).catch(() => {});
      get().scheduleCloud({ meta: true }, 400);
    }
  },

  /* ---------- 历史栈 ---------- */
  snapshot() {
    const { nodes, edges, past } = get();
    set({ past: [...past.slice(-HISTORY_MAX + 1), { nodes, edges }], future: [] });
  },
  undo() {
    const { past, future, nodes, edges } = get();
    if (!past.length) return;
    const prev = past[past.length - 1];
    set({ past: past.slice(0, -1), future: [...future, { nodes, edges }], nodes: prev.nodes, edges: prev.edges });
  },
  redo() {
    const { past, future, nodes, edges } = get();
    if (!future.length) return;
    const next = future[future.length - 1];
    set({ future: future.slice(0, -1), past: [...past, { nodes, edges }], nodes: next.nodes, edges: next.edges });
  },

  /* ---------- 画布事件 ---------- */
  onNodesChange(changes) {
    const removed = changes.filter((c) => c.type === 'remove').map((c) => c.id);
    if (removed.length) {
      get().snapshot();
      set({ edges: get().edges.filter((e) => !removed.includes(e.source) && !removed.includes(e.target)) });
    }
    set({ nodes: applyNodeChanges(changes, get().nodes) });
  },
  onEdgesChange(changes) {
    if (changes.some((c) => c.type === 'remove')) get().snapshot();
    set({ edges: applyEdgeChanges(changes, get().edges) });
  },
  onConnect(conn) {
    get().snapshot();
    set({ edges: addEdge({ ...conn, animated: true }, get().edges) });
  },
  setViewport(viewport) {
    set({ viewport });
  },
  setTool: (tool) => set({ tool }),
  setPreview: (preview) => set({ preview }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  saveSettings(patch) {
    const settings = { ...get().settings, ...patch };
    localStorage.setItem('ecai-settings', JSON.stringify(settings));
    localStorage.setItem('ecai-settings-ts', String(Date.now()));
    set({ settings });
    get().scheduleCloud({ settings: true }, 300);
  },

  /* ---------- 节点操作 ---------- */
  addNode(type, position, data = {}, opts = {}) {
    const d = DEFAULTS[type];
    const id = uid();
    const node = {
      id,
      type,
      position,
      width: opts.width ?? d.width,
      ...(opts.height ?? d.height ? { height: opts.height ?? d.height } : {}),
      data: { ...d.data, ...data },
    };
    if (!opts.noSnapshot) get().snapshot();
    set({ nodes: [...get().nodes.map((n) => (n.selected ? { ...n, selected: false } : n)), { ...node, selected: !opts.noSelect }] });
    return id;
  },
  addNodeConnected(type, position, fromId) {
    const id = get().addNode(type, position);
    if (fromId) {
      set({ edges: addEdge({ source: fromId, sourceHandle: null, target: id, targetHandle: null, animated: true }, get().edges) });
    }
    return id;
  },
  updateNodeData(id, patch, snap = false) {
    if (snap) get().snapshot();
    set({ nodes: get().nodes.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...patch } } : n)) });
  },
  autoLayout() {
    const { nodes, edges } = get();
    if (!nodes.length) return;
    get().snapshot();
    const layer = Object.fromEntries(nodes.map((n) => [n.id, 0]));
    for (let i = 0; i < nodes.length; i++) {
      let changed = false;
      for (const e of edges) {
        if (layer[e.source] === undefined || layer[e.target] === undefined) continue;
        if (layer[e.target] < layer[e.source] + 1 && layer[e.source] + 1 <= nodes.length) {
          layer[e.target] = layer[e.source] + 1;
          changed = true;
        }
      }
      if (!changed) break;
    }
    const w = (n) => n.measured?.width ?? n.width ?? 260;
    const h = (n) => n.measured?.height ?? n.height ?? 200;
    const cols = {};
    nodes.forEach((n) => (cols[layer[n.id]] ||= []).push(n));
    const pos = {};
    let x = 0;
    const GAP_X = 140, GAP_Y = 48;
    const colKeys = Object.keys(cols).map(Number).sort((a, b) => a - b);
    const heights = colKeys.map((k) => cols[k].reduce((s, n) => s + h(n) + GAP_Y, -GAP_Y));
    const maxH = Math.max(...heights);
    colKeys.forEach((k, i) => {
      let y = (maxH - heights[i]) / 2;
      cols[k].sort((a, b) => a.position.y - b.position.y);
      for (const n of cols[k]) {
        pos[n.id] = { x, y };
        y += h(n) + GAP_Y;
      }
      x += Math.max(...cols[k].map(w)) + GAP_X;
    });
    set({ nodes: nodes.map((n) => ({ ...n, position: pos[n.id] })) });
  },

  /* ---------- AI ---------- */
  async expandPromptNode(id, field = 'text') {
    const s = get();
    const node = s.nodes.find((n) => n.id === id);
    const text = node?.data[field]?.trim();
    if (!text) return s.updateNodeData(id, { error: '请先输入一些内容' });
    const p = activeProfile(s.settings);
    const model = p?.textModel || p?.textModels?.[0];
    if (!p?.apiKey || !model) {
      s.updateNodeData(id, { error: '请先在右上角「API 设置」中配置 API Key 与文本模型' });
      return set({ settingsOpen: true });
    }
    s.updateNodeData(id, { busy: true, error: '' });
    try {
      const out = await expandPrompt({ profile: p, model, text });
      get().snapshot();
      get().updateNodeData(id, { [field]: out, busy: false });
    } catch (e) {
      get().updateNodeData(id, { busy: false, error: e.message });
    }
  },
  copySelected(fallbackId = null) {
    const { nodes, edges } = get();
    let picked = nodes.filter((n) => n.selected);
    if (!picked.length && fallbackId) picked = nodes.filter((n) => n.id === fallbackId);
    if (!picked.length) return 0;
    const idSet = new Set(picked.map((n) => n.id));
    const innerEdges = edges.filter((e) => idSet.has(e.source) && idSet.has(e.target));
    set({
      clipboard: {
        nodes: picked.map(({ measured, dragging, resizing, ...n }) => ({
          ...n,
          position: { ...n.position },
          data: { ...n.data },
          ...(measured ? { _h: measured.height, _w: measured.width } : {}),
        })),
        edges: innerEdges.map(({ selected, ...e }) => ({ ...e })),
        pasteCount: 0,
      },
    });
    return picked.length;
  },
  pasteClipboard() {
    const { clipboard, nodes, edges } = get();
    if (!clipboard?.nodes?.length) return false;
    get().snapshot();
    const step = (clipboard.pasteCount + 1) * 40;
    const idMap = new Map();
    const newNodes = clipboard.nodes.map(({ _h, _w, ...n }) => {
      const nid = uid();
      idMap.set(n.id, nid);
      return {
        ...n,
        id: nid,
        position: { x: n.position.x + step, y: n.position.y + step },
        selected: true,
        data: { ...n.data, status: 'idle', error: '', busy: false, statusText: '' },
      };
    });
    const newEdges = clipboard.edges.map((e) => ({
      ...e,
      id: `e-${idMap.get(e.source)}-${idMap.get(e.target)}-${uid()}`,
      source: idMap.get(e.source),
      target: idMap.get(e.target),
      selected: false,
    }));
    set({
      nodes: [...nodes.map((x) => (x.selected ? { ...x, selected: false } : x)), ...newNodes],
      edges: [...edges, ...newEdges],
      clipboard: { ...clipboard, pasteCount: clipboard.pasteCount + 1 },
    });
    return true;
  },
  duplicateSelection(count = 1, mode = 'offset', fallbackId = null) {
    const nCount = Math.min(20, Math.max(1, parseInt(count, 10) || 1));
    const { nodes, edges } = get();
    const sel = nodes.filter((n) => n.selected);
    let picked = sel;
    if (fallbackId && !sel.some((n) => n.id === fallbackId)) {
      picked = nodes.filter((n) => n.id === fallbackId);
    } else if (!picked.length && fallbackId) {
      picked = nodes.filter((n) => n.id === fallbackId);
    }
    if (!picked.length) return 0;

    const idSet = new Set(picked.map((n) => n.id));
    const innerEdges = edges.filter((e) => idSet.has(e.source) && idSet.has(e.target));
    const minY = Math.min(...picked.map((n) => n.position.y));
    const maxBottom = Math.max(...picked.map((n) => n.position.y + (n.measured?.height ?? n.height ?? 260)));
    const groupH = Math.max(180, maxBottom - minY);
    const GAP_Y = 60;

    get().snapshot();
    const allNewNodes = [];
    const allNewEdges = [];
    for (let k = 1; k <= nCount; k++) {
      const dx = mode === 'stack' ? 0 : k * 40;
      const dy = mode === 'stack' ? k * (groupH + GAP_Y) : k * 40;
      const idMap = new Map();
      for (const n of picked) {
        const { measured, dragging, resizing, ...rest } = n;
        const nid = uid();
        idMap.set(n.id, nid);
        allNewNodes.push({
          ...rest,
          id: nid,
          position: { x: n.position.x + dx, y: n.position.y + dy },
          selected: true,
          data: { ...n.data, status: 'idle', error: '', busy: false, statusText: '' },
        });
      }
      for (const e of innerEdges) {
        const { selected, ...erest } = e;
        allNewEdges.push({
          ...erest,
          id: `e-${idMap.get(e.source)}-${idMap.get(e.target)}-${uid()}`,
          source: idMap.get(e.source),
          target: idMap.get(e.target),
          selected: false,
        });
      }
    }
    set({
      nodes: [...nodes.map((x) => (x.selected ? { ...x, selected: false } : x)), ...allNewNodes],
      edges: [...edges, ...allNewEdges],
    });
    return allNewNodes.length;
  },
  deleteSelection(fallbackId = null) {
    const { nodes } = get();
    const sel = nodes.filter((n) => n.selected);
    const targets = fallbackId && !sel.some((n) => n.id === fallbackId)
      ? [fallbackId]
      : (sel.length ? sel.map((n) => n.id) : (fallbackId ? [fallbackId] : []));
    if (!targets.length) return;
    get().onNodesChange(targets.map((id) => ({ type: 'remove', id })));
  },
  duplicateNode(id) {
    get().duplicateSelection(1, 'offset', id);
  },
  /** 在生图节点左侧新增一个参考图节点并连线 */
  addRefTo(genId, src, name) {
    const gen = get().nodes.find((n) => n.id === genId);
    if (!gen) return;
    const existing = get().edges.filter((e) => e.target === genId).length;
    const id = get().addNode('image', { x: gen.position.x - 300, y: gen.position.y + existing * 40 }, { src, name }, { noSelect: true });
    set({ edges: addEdge({ source: id, target: genId, sourceHandle: null, targetHandle: null, animated: true }, get().edges) });
  },
  async generateVideoNode(id) {
    const s = get();
    const pid = s.currentId;
    const gen = s.nodes.find((n) => n.id === id);
    if (!gen) return;
    const r = resolveVideoRef(s.settings, gen.data.model);
    if (!r || !r.profile.apiKey) {
      s.updateNodeData(id, { error: '请先在右上角「API 设置」中配置 API Key 与视频模型' });
      return set({ settingsOpen: true });
    }
    const inc = s.edges.filter((e) => e.target === id).map((e) => s.nodes.find((n) => n.id === e.source)).filter(Boolean);
    const frame = inc.find((n) => (n.type === 'image' || n.type === 'output') && n.data.src);
    const prompts = inc.filter((n) => n.type === 'prompt' && n.data.text?.trim()).map((n) => n.data.text.trim());
    if (gen.data.prompt?.trim()) prompts.push(gen.data.prompt.trim());
    if (!prompts.length && !frame) return s.updateNodeData(id, { error: '请输入动作 / 镜头描述，或连接参考图（作为首帧）' });
    const { ratio, duration } = gen.data;
    s.updateNodeData(id, { status: 'loading', error: '', statusText: '提交任务…' });
    try {
      const src = await generateVideo({
        profile: r.profile, model: r.model, prompt: prompts.join('\n') || '让画面自然动起来', firstFrame: frame?.data.src, ratio, duration,
        onStatus: (t) => get().currentId === pid && get().updateNodeData(id, { statusText: t }),
      });
      if (get().currentId !== pid) return;
      const cur = get().nodes.find((n) => n.id === id);
      if (!cur) return;
      get().snapshot();
      const nid = uid();
      const gw = cur.measured?.width ?? cur.width ?? 280;
      set({
        nodes: [...get().nodes, { id: nid, type: 'videoout', position: { x: cur.position.x + gw + 140, y: cur.position.y }, width: 320, data: { src, ratio, model: r.model } }],
        edges: [...get().edges, { id: `e-${id}-${nid}`, source: id, target: nid, animated: true }],
      });
      get().updateNodeData(id, { status: 'idle', statusText: '', lastCount: 1 });
    } catch (e) {
      if (get().currentId === pid) get().updateNodeData(id, { status: 'idle', statusText: '', error: formatApiError(e, 'video') });
    }
  },
  async generate(id) {
    const s = get();
    const pid = s.currentId;
    const gen = s.nodes.find((n) => n.id === id);
    if (!gen) return;
    const r = resolveImageRef(s.settings, gen.data.model);
    if (!r || !r.profile.apiKey) {
      s.updateNodeData(id, { error: '请先在右上角「API 设置」中配置 API Key 与图像模型' });
      return set({ settingsOpen: true });
    }
    const inc = s.edges
      .filter((e) => e.target === id)
      .map((e) => s.nodes.find((n) => n.id === e.source))
      .filter(Boolean);
    const imgs = inc.filter((n) => (n.type === 'image' || n.type === 'output') && n.data.src);
    const prompts = inc.filter((n) => n.type === 'prompt' && n.data.text?.trim()).map((n) => n.data.text.trim());
    if (gen.data.prompt?.trim()) prompts.push(gen.data.prompt.trim());
    if (!imgs.length && !prompts.length) {
      return s.updateNodeData(id, { error: '请输入提示词，或连接提示词 / 参考图节点' });
    }
    const refs = imgs.map((n) => ({
      role: n.type === 'output' ? '上一轮生成结果' : n.data.role || '参考图',
      dataUrl: n.data.src,
    }));
    let text = prompts.join('\n') || '请基于参考图生成一张高质量的电商商品图。';
    if (refs.length) text = `请作为电商视觉设计师，严格保留“产品主体”的外观、结构与品牌细节，按各参考图的用途完成创作。\n${text}`;

    const { ratio, count, size } = gen.data;
    s.updateNodeData(id, { status: 'loading', error: '' });
    const results = await Promise.allSettled(
      Array.from({ length: count }, () => generateImage({ profile: r.profile, model: r.model, refs, text, ratio, size })),
    );
    if (get().currentId !== pid) return;
    const ok = results.filter((x) => x.status === 'fulfilled').map((x) => x.value);
    const fail = results.filter((x) => x.status === 'rejected');
    const cur = get().nodes.find((n) => n.id === id);
    if (!cur) return;
    if (ok.length) {
      get().snapshot();
      const gw = cur.measured?.width ?? cur.width ?? 320;
      const [rw, rh] = ratio.split(':').map(Number);
      const oh = Math.round((240 * rh) / rw) + 70;
      let y = cur.position.y;
      const newNodes = [];
      const newEdges = [];
      ok.forEach((src) => {
        const nid = uid();
        newNodes.push({
          id: nid, type: 'output', position: { x: cur.position.x + gw + 140, y }, width: 240,
          data: { src, ratio, prompt: text, model: r.model },
        });
        newEdges.push({ id: `e-${id}-${nid}`, source: id, target: nid, animated: true });
        y += oh + 30;
      });
      set({ nodes: [...get().nodes, ...newNodes], edges: [...get().edges, ...newEdges] });
    }
    get().updateNodeData(id, {
      status: 'idle',
      lastCount: ok.length || cur.data.lastCount || 0,
      error: fail.length ? `${fail.length} 张失败：${formatApiError(fail[0].reason, 'image')}` : '',
    });
  },
}));
