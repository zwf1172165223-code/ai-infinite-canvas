import { create } from 'zustand';
import { get as idbGet, set as idbSet, del as idbDel, keys as idbKeys } from 'idb-keyval';
import { applyNodeChanges, applyEdgeChanges, addEdge } from '@xyflow/react';
import { expandPrompt, generateImage, generateVideo, formatApiError } from './gemini.js';
import { parseFileName, stripExt, guessExt, naturalCompare } from './download.js';
import {
  getSyncPassphrase, setSyncPassphrase, getSpaceKey, dehydrateNodes, pullAllDocs, pushDoc, deleteDoc, listBucketImages, backupGeneratedImage,
} from './cloud.js';

const uid = () => crypto.randomUUID().slice(0, 8);
const HISTORY_MAX = 80;
const DEFAULT_VIDEO_MODELS = ['veo-3.0-generate-preview', 'veo-3.0-fast-generate-preview'];
const SYNC_BACKUP_LS_KEY = 'ecai-sync-local-backups';
const SYNC_BACKUP_IDB_KEY = '__ecai_sync_local_backups__';
const SYNC_BACKUP_MAX = 5;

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
  nodes.map(({ selected, dragging, resizing, measured, ...n }) => n);

const cleanEdges = (edges) =>
  (edges || []).map(({ selected, ...e }) => e);

const contentSignature = (nodes, edges) =>
  JSON.stringify({
    nodes: cleanNodes(nodes || []).map((n) => ({
      id: n.id,
      type: n.type,
      position: n.position,
      width: n.width,
      height: n.height,
      data: n.data,
    })),
    edges: cleanEdges(edges || []).map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle ?? null,
      targetHandle: e.targetHandle ?? null,
    })),
  });

const sanitizeLoaded = (nodes) =>
  (nodes || []).map((n) => {
    const pos =
      n?.position && Number.isFinite(Number(n.position.x)) && Number.isFinite(Number(n.position.y))
        ? { x: Number(n.position.x), y: Number(n.position.y) }
        : { x: 0, y: 0 };
    const base = { ...n, position: pos };
    return base.type === 'generator' || base.type === 'videogen'
      ? { ...base, data: { ...base.data, status: 'idle', error: '' } }
      : base;
  });

/* ---------- 同步前本地完整数据快照备份（localStorage 最多保留 5 份，超配额时自动 IDB 无损兜底） ---------- */
function readLsBackups() {
  try {
    const raw = JSON.parse(localStorage.getItem(SYNC_BACKUP_LS_KEY) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function backupMetaList(list) {
  return (list || []).map((b) => {
    const projectNames =
      b.summary?.projectNames ||
      (b.meta?.projects || []).map((p) => p.name || '未命名画布');
    return {
      id: b.id,
      createdAt: b.createdAt,
      reason: b.reason || '云同步前自动备份',
      storedInIdb: !!b.storedInIdb,
      hasSettings: !!b.settings?.profiles?.length,
      summary: {
        projectCount: b.summary?.projectCount ?? (b.meta?.projects?.length || 0),
        totalNodes:
          b.summary?.totalNodes ??
          Object.values(b.projectsData || {}).reduce((sum, d) => sum + (d?.nodes?.length || 0), 0),
        currentName:
          b.summary?.currentName ??
          (b.meta?.projects?.find((p) => p.id === b.meta?.currentId)?.name || ''),
        projectNames,
      },
    };
  });
}

async function loadAllBackupSnapshots() {
  const lsList = readLsBackups();
  let idbList = [];
  try {
    const raw = await idbGet(SYNC_BACKUP_IDB_KEY);
    if (Array.isArray(raw)) idbList = raw;
  } catch { /* ignore */ }
  const map = new Map();
  for (const b of lsList) {
    if (b?.id) map.set(b.id, b);
  }
  for (const b of idbList) {
    if (!b?.id) continue;
    const prev = map.get(b.id);
    // 若 IDB 里有完整未裁剪版，优先使用完整版
    if (!prev || prev.storedInIdb) map.set(b.id, { ...b, storedInIdb: false });
  }
  return [...map.values()]
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, SYNC_BACKUP_MAX);
}

async function collectLocalFullState(state) {
  const idbMeta = await idbGet('meta');
  const projects = state.projects?.length ? state.projects : (idbMeta?.projects || []);
  const currentId = state.currentId || idbMeta?.currentId || projects[0]?.id || null;
  const meta = { projects, currentId };

  const projectsData = {};
  const allKeys = await idbKeys().catch(() => []);
  const pKeys = new Set(allKeys.filter((k) => typeof k === 'string' && k.startsWith('p:')));
  for (const p of projects) pKeys.add('p:' + p.id);

  for (const key of pKeys) {
    const val = await idbGet(key).catch(() => null);
    if (val) projectsData[key] = val;
  }

  // 合并当前内存中可能尚未落盘的最新画布内容
  if (state.ready && state.currentId) {
    projectsData['p:' + state.currentId] = {
      nodes: cleanNodes(state.nodes),
      edges: cleanEdges(state.edges),
      viewport: state.viewport,
    };
  }

  let totalNodes = 0;
  for (const p of projects) {
    totalNodes += (projectsData['p:' + p.id]?.nodes || []).length;
  }
  const currentName = projects.find((p) => p.id === currentId)?.name || '';
  const projectNames = projects.map((p) => p.name || '未命名画布');
  const settings = state.settings?.profiles?.length ? state.settings : loadSettings();
  const settingsTs = Number(localStorage.getItem('ecai-settings-ts') || 0);
  return {
    meta,
    settings,
    settingsTs,
    projectsData,
    summary: { projectCount: projects.length, totalNodes, currentName, projectNames },
  };
}

async function persistLocalBackup(state, reason = '云同步拉取写入前自动备份') {
  const full = await collectLocalFullState(state);
  const snapshot = {
    id: uid(),
    createdAt: Date.now(),
    reason,
    meta: full.meta,
    settings: full.settings,
    settingsTs: full.settingsTs,
    projectsData: full.projectsData,
    summary: full.summary,
  };

  const existing = await loadAllBackupSnapshots();
  const fullList = [snapshot, ...existing.filter((x) => x.id !== snapshot.id)].slice(0, SYNC_BACKUP_MAX);

  // 优先完整写入 localStorage（保留最多 5 份；如遇配额限制逐步缩减旧份数，极端大图再走 IDB 兜底）
  let lsSaved = false;
  for (let keep = fullList.length; keep >= 1; keep--) {
    try {
      localStorage.setItem(SYNC_BACKUP_LS_KEY, JSON.stringify(fullList.slice(0, keep)));
      lsSaved = true;
      break;
    } catch {
      // 超出 localStorage 配额，减少份数重试
    }
  }

  if (!lsSaved) {
    // 单份快照过大（含大量未上传 base64），完整快照写入 IDB 兜底，localStorage 写入轻量索引
    try {
      await idbSet(SYNC_BACKUP_IDB_KEY, fullList);
    } catch (e) {
      console.error('[Local Backup IDB Fallback Error]', e);
    }
    const liteList = fullList.map((b) => ({
      id: b.id,
      createdAt: b.createdAt,
      reason: b.reason,
      summary: b.summary,
      meta: b.meta,
      settings: b.settings,
      settingsTs: b.settingsTs,
      storedInIdb: true,
    }));
    try {
      localStorage.setItem(SYNC_BACKUP_LS_KEY, JSON.stringify(liteList));
    } catch { /* ignore */ }
  } else {
    // localStorage 已完整保存，若之前有 IDB 溢出备份也同步更新保持一致
    try {
      const hasIdb = await idbGet(SYNC_BACKUP_IDB_KEY);
      if (hasIdb) await idbSet(SYNC_BACKUP_IDB_KEY, fullList);
    } catch { /* ignore */ }
  }

  return backupMetaList(fullList);
}

const DEFAULTS = {
  image: { width: 240, height: 300, data: { src: null, role: '产品主体' } },
  prompt: { width: 300, data: { text: '' } },
  generator: { width: 280, data: { ratio: '1:1', count: 1, status: 'idle', error: '', model: '', prompt: '', size: '1K' } },
  output: { width: 240, data: { src: null, ratio: '1:1' } },
  videogen: { width: 280, data: { ratio: '16:9', duration: 5, status: 'idle', error: '', model: '', prompt: '', statusText: '' } },
  videoout: { width: 320, data: { src: null, ratio: '16:9' } },
};

let saveTimer = null;
let lastSavedSig = '';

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
  syncModalOpen: false,
  settings: loadSettings(),
  syncKey: getSyncPassphrase(),
  syncStatus: getSyncPassphrase() ? 'ready' : 'off',
  syncError: '',
  lastSyncAt: 0,
  syncResult: null,
  cloudPreview: null,
  localBackups: backupMetaList(readLsBackups()),
  cloudAssets: [],
  scanningBucket: false,
  bucketScanInfo: null,
  sidebarOpen: localStorage.getItem('ecai-sidebar') !== '0',
  setSidebarOpen(v) {
    localStorage.setItem('ecai-sidebar', v ? '1' : '0');
    set({ sidebarOpen: v });
  },
  setSyncModalOpen(v) {
    set({ syncModalOpen: v, ...(v ? { syncResult: null, syncError: '' } : {}) });
    if (v && get().syncKey) {
      get().peekCloudSummary().catch(() => {});
    }
  },
  async refreshLocalBackups() {
    const list = await loadAllBackupSnapshots();
    const metas = backupMetaList(list);
    set({ localBackups: metas });
    return metas;
  },
  async backupLocalBeforeSync(reason = '云同步写入前自动备份') {
    const metas = await persistLocalBackup(get(), reason);
    set({ localBackups: metas });
    return metas;
  },
  async restoreLocalBackup(backupId) {
    const all = await loadAllBackupSnapshots();
    const target = backupId ? all.find((b) => b.id === backupId) : all[0];
    if (!target || !target.meta || !target.projectsData) {
      throw new Error('未找到可恢复的本地备份快照，或快照数据不完整');
    }
    clearTimeout(saveTimer);

    // 恢复前也自动拍一份当前状态快照，防止误操作
    await persistLocalBackup(get(), '恢复历史备份前自动保护');

    const existingKeys = await idbKeys().catch(() => []);
    for (const k of existingKeys) {
      if (typeof k === 'string' && k.startsWith('p:') && !(k in target.projectsData)) {
        await idbDel(k).catch(() => {});
      }
    }
    for (const [k, v] of Object.entries(target.projectsData)) {
      if (k.startsWith('p:')) await idbSet(k, v);
    }
    const restoredAt = Date.now();
    const nextProjects = (target.meta.projects?.length
      ? target.meta.projects
      : [{ id: uid(), name: '未命名画布 1', updatedAt: restoredAt }]
    ).map((p) => ({ ...p, updatedAt: restoredAt }));
    const nextCurrentId = nextProjects.some((p) => p.id === target.meta.currentId)
      ? target.meta.currentId
      : nextProjects[0].id;
    await idbSet('meta', { projects: nextProjects, currentId: nextCurrentId });

    // 若快照中包含 settings，一并完整还原
    let nextSettings = get().settings;
    if (target.settings?.profiles?.length) {
      nextSettings = normalizeSettings(target.settings);
      localStorage.setItem('ecai-settings', JSON.stringify(nextSettings));
      localStorage.setItem('ecai-settings-ts', String(restoredAt));
    }

    set({
      projects: nextProjects,
      settings: nextSettings,
      ready: false,
      syncStatus: get().syncKey ? 'ready' : 'off',
      syncError: '',
    });
    await get().loadProject(nextCurrentId);
    const metas = await get().refreshLocalBackups();
    return { restored: target, backups: metas };
  },
  /** 读取本地所有画布的统计信息（名称、节点数、更新时间），用于勾选同步面板 */
  async getLocalProjectStats() {
    await get().saveNow();
    const s = get();
    const list = await Promise.all(
      (s.projects || []).map(async (p) => {
        const data = p.id === s.currentId ? { nodes: s.nodes } : (await idbGet('p:' + p.id));
        return {
          id: p.id,
          name: p.name || '未命名画布',
          group: p.group || '',
          nodeCount: (data?.nodes || []).length,
          updatedAt: Number(p.updatedAt || 0),
          isCurrent: p.id === s.currentId,
        };
      }),
    );
    return list;
  },
  /** 只读预览云端画布概况（绝不修改任何本地或云端数据） */
  async peekCloudSummary(overridePass) {
    const key = (overridePass ?? get().syncKey).trim();
    if (!key) {
      set({ cloudPreview: null });
      return null;
    }
    set({ cloudPreview: { loading: true } });
    try {
      const spaceKey = await getSpaceKey(key);
      const docs = await pullAllDocs(spaceKey);
      const cloudProjects = docs.meta?.payload?.projects || [];
      let totalNodes = 0;
      let latestUpdatedAt = 0;
      const items = cloudProjects.map((cp) => {
        const cdoc = docs['p:' + cp.id];
        const nodeCount = (cdoc?.payload?.nodes || []).length;
        totalNodes += nodeCount;
        const ts = Math.max(Number(cdoc?.updated_at || 0), Number(cp?.updatedAt || 0));
        if (ts > latestUpdatedAt) latestUpdatedAt = ts;
        return {
          id: cp.id,
          name: cp.name || '未命名画布',
          group: cp.group || '',
          nodeCount,
          updatedAt: ts,
        };
      });
      const info = {
        loading: false,
        projectCount: cloudProjects.length,
        totalNodes,
        latestUpdatedAt,
        projectNames: items.map((p) => p.name),
        projects: items,
        error: '',
      };
      set({ cloudPreview: info });
      return info;
    } catch (e) {
      const info = { loading: false, projectCount: 0, totalNodes: 0, latestUpdatedAt: 0, projectNames: [], projects: [], error: e.message || '读取云端概况失败' };
      set({ cloudPreview: info });
      return info;
    }
  },
  /** 批量删除云端不需要的旧废画布（同步更新云端 meta，绝不影响本地） */
  async deleteCloudProjects(overridePass, ids = []) {
    const clean = overridePass !== undefined ? setSyncPassphrase(overridePass) : get().syncKey;
    if (!clean) throw new Error('请先填写云同步空间口令');
    const idSet = new Set((ids || []).filter(Boolean));
    if (!idSet.size) return 0;

    set({ syncStatus: 'syncing', syncError: '', syncResult: null });
    try {
      const spaceKey = await getSpaceKey(clean);
      const docs = await pullAllDocs(spaceKey);
      const cloudProjects = docs.meta?.payload?.projects || [];
      for (const id of idSet) {
        await deleteDoc(spaceKey, 'p:' + id);
      }
      const nextCloudProjects = cloudProjects.filter((p) => !idSet.has(p.id));
      const nextCurrentId =
        docs.meta?.payload?.currentId && nextCloudProjects.some((p) => p.id === docs.meta.payload.currentId)
          ? docs.meta.payload.currentId
          : (nextCloudProjects[0]?.id || null);
      await pushDoc(spaceKey, 'meta', { projects: nextCloudProjects, currentId: nextCurrentId }, Date.now());
      const res = {
        mode: 'delete-cloud',
        deletedCount: idSet.size,
        text: `已从云端空间清理 ${idSet.size} 个画布，云端剩余 ${nextCloudProjects.length} 个画布（本地画布未受影响）。`,
      };
      set({ syncStatus: 'ok', syncError: '', syncResult: res, lastSyncAt: Date.now() });
      await get().peekCloudSummary(clean).catch(() => {});
      return idSet.size;
    } catch (e) {
      console.error('[Delete Cloud Projects Error]', e);
      set({ syncStatus: 'error', syncError: e.message || '删除云端画布失败' });
      throw e;
    }
  },
  /**
   * 选项一：【云端拉取为独立新画布（不覆盖本地）】
   * 支持按 selectedCloudIds 精选拉取；未传则拉取全部。
   */
  async syncPullAsIndependent(overridePass, selectedCloudIds = null) {
    const clean = overridePass !== undefined ? setSyncPassphrase(overridePass) : get().syncKey;
    if (!clean) throw new Error('请先填写云同步空间口令');
    if (clean !== get().syncKey) set({ syncKey: clean });

    set({ syncStatus: 'syncing', syncError: '', syncResult: null });
    try {
      await get().saveNow();
      const spaceKey = await getSpaceKey(clean);
      const docs = await pullAllDocs(spaceKey);
      const allCloudProjects = docs.meta?.payload?.projects || [];
      const pickSet = Array.isArray(selectedCloudIds) ? new Set(selectedCloudIds) : null;
      const cloudProjects = pickSet ? allCloudProjects.filter((p) => pickSet.has(p.id)) : allCloudProjects;

      if (!cloudProjects.length) {
        const res = { mode: 'independent', importedCount: 0, text: pickSet ? '请先在右侧勾选至少一个要拉取的云端画布。' : '云端当前空间暂无画布数据，本地保持原封不动。' };
        set({ syncStatus: 'ok', syncResult: res, lastSyncAt: Date.now() });
        return res;
      }

      // 写入本地 IndexedDB 前，强制先拍完整本地快照（meta、settings 与所有 p:*）
      await get().backupLocalBeforeSync('云端独立拉取前自动备份');

      const existingIds = new Set(get().projects.map((p) => p.id));
      const newUid = () => {
        let id = uid();
        while (existingIds.has(id)) id = uid();
        existingIds.add(id);
        return id;
      };

      const importedProjects = [];
      const now = Date.now();
      for (const cp of cloudProjects) {
        const newId = newUid();
        const rawName = cp.name || '未命名画布';
        const prefixedName = rawName.startsWith('[云端] ') ? rawName : `[云端] ${rawName}`;
        const cdoc = docs['p:' + cp.id];
        const payload = cdoc?.payload
          ? {
              nodes: Array.isArray(cdoc.payload.nodes) ? cdoc.payload.nodes : [],
              edges: Array.isArray(cdoc.payload.edges) ? cdoc.payload.edges : [],
              viewport: cdoc.payload.viewport || { x: 0, y: 0, zoom: 1 },
            }
          : { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
        await idbSet('p:' + newId, payload);
        importedProjects.push({
          ...cp,
          id: newId,
          name: prefixedName,
          updatedAt: now,
        });
      }

      const nextProjects = [...get().projects, ...importedProjects];
      await idbSet('meta', { projects: nextProjects, currentId: get().currentId });
      set({
        projects: nextProjects,
        syncStatus: 'ok',
        syncError: '',
        lastSyncAt: Date.now(),
        syncResult: {
          mode: 'independent',
          importedCount: importedProjects.length,
          text: `已将云端 ${importedProjects.length} 个画布以「[云端] 」独立副本形式追加到本地项目列表，当前本地画布 100% 未改动。`,
        },
      });
      await get().peekCloudSummary(clean).catch(() => {});
      return get().syncResult;
    } catch (e) {
      console.error('[Sync Pull Independent Error]', e);
      set({ syncStatus: 'error', syncError: e.message || '拉取云端独立画布失败' });
      throw e;
    }
  },
  /**
   * 选项二：【与本地画布合并为一个列表（双向合成）】
   * 支持按 { localIds, cloudIds } 精选合并：未勾选的本地画布不上传、未勾选的云端画布不拉取且保留在云端。
   */
  async syncMergeBidirectional(overridePass, { localIds = null, cloudIds = null } = {}) {
    const clean = overridePass !== undefined ? setSyncPassphrase(overridePass) : get().syncKey;
    if (!clean) throw new Error('请先填写云同步空间口令');
    if (clean !== get().syncKey) set({ syncKey: clean });

    set({ syncStatus: 'syncing', syncError: '', syncResult: null });
    try {
      await get().saveNow();
      const spaceKey = await getSpaceKey(clean);
      const docs = await pullAllDocs(spaceKey);
      const localFull = await collectLocalFullState(get());
      const allLocalProjects = localFull.meta.projects || [];
      const allCloudProjects = docs.meta?.payload?.projects || [];
      const localPickSet = Array.isArray(localIds) ? new Set(localIds) : null;
      const cloudPickSet = Array.isArray(cloudIds) ? new Set(cloudIds) : null;

      const selectedLocal = localPickSet ? allLocalProjects.filter((p) => localPickSet.has(p.id)) : allLocalProjects;
      const selectedCloud = cloudPickSet ? allCloudProjects.filter((p) => cloudPickSet.has(p.id)) : allCloudProjects;
      const unselectedLocal = localPickSet ? allLocalProjects.filter((p) => !localPickSet.has(p.id)) : [];
      const unselectedCloud = cloudPickSet ? allCloudProjects.filter((p) => !cloudPickSet.has(p.id)) : [];

      if (!selectedLocal.length && !selectedCloud.length) {
        const res = { mode: 'merge', text: '请至少勾选一个本地画布或云端画布再执行合并。' };
        set({ syncStatus: 'ok', syncResult: res, lastSyncAt: Date.now() });
        return res;
      }

      // 写入本地 IndexedDB 前，强制先拍完整本地快照
      await get().backupLocalBeforeSync('双向合并同步前自动备份');

      const localById = new Map(selectedLocal.map((p) => [p.id, p]));
      const cloudById = new Map(selectedCloud.map((p) => [p.id, p]));
      const allIds = [...new Set([...localById.keys(), ...cloudById.keys()])];
      const usedIds = new Set([...allLocalProjects.map((p) => p.id), ...allCloudProjects.map((p) => p.id)]);
      const nextUid = () => {
        let id = uid();
        while (usedIds.has(id)) id = uid();
        usedIds.add(id);
        return id;
      };

      const mergedSelected = [];
      const toUpload = []; // [{ project, payload }]
      let localOnlyCount = 0;
      let cloudOnlyCount = 0;
      let backupCopyCount = 0;
      let reloadCurrent = false;
      const now = Date.now();
      const currentId = get().currentId;

      for (const id of allIds) {
        const lp = localById.get(id);
        const cp = cloudById.get(id);
        const ldata = localFull.projectsData['p:' + id] || { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
        const cdoc = docs['p:' + id];
        const cdata = cdoc?.payload
          ? {
              nodes: Array.isArray(cdoc.payload.nodes) ? cdoc.payload.nodes : [],
              edges: Array.isArray(cdoc.payload.edges) ? cdoc.payload.edges : [],
              viewport: cdoc.payload.viewport || { x: 0, y: 0, zoom: 1 },
            }
          : { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };

        if (lp && !cp && !cdoc) {
          localOnlyCount++;
          await idbSet('p:' + lp.id, ldata);
          mergedSelected.push(lp);
          toUpload.push({ project: lp, payload: ldata });
          continue;
        }

        if (!lp && (cp || cdoc)) {
          cloudOnlyCount++;
          const nextProj = cp || { id, name: '未命名画布', updatedAt: Number(cdoc?.updated_at || now) };
          await idbSet('p:' + nextProj.id, cdata);
          mergedSelected.push(nextProj);
          continue;
        }

        const lNodes = (ldata.nodes || []).length;
        const cNodes = (cdata.nodes || []).length;
        const lTime = Number(lp?.updatedAt || 0);
        const cTime = Math.max(Number(cdoc?.updated_at || 0), Number(cp?.updatedAt || 0));
        const sameContent = contentSignature(ldata.nodes, ldata.edges) === contentSignature(cdata.nodes, cdata.edges);
        const sameMeta = (lp?.name || '') === (cp?.name || '') && (lp?.group || '') === (cp?.group || '');

        if (sameContent && sameMeta) {
          const keepProj = lTime >= cTime ? lp : cp;
          mergedSelected.push(keepProj);
          continue;
        }

        const localWins = lNodes !== cNodes ? lNodes > cNodes : lTime >= cTime;
        const winnerMeta = {
          ...(localWins ? lp : cp),
          id,
          updatedAt: Math.max(lTime, cTime, now),
        };
        const winnerData = localWins ? ldata : cdata;
        const loserMeta = localWins ? cp : lp;
        const loserData = localWins ? cdata : ldata;

        await idbSet('p:' + id, winnerData);
        mergedSelected.push(winnerMeta);
        toUpload.push({ project: winnerMeta, payload: winnerData });
        if (id === currentId && !localWins) reloadCurrent = true;

        const copyId = nextUid();
        const loserBaseName = (loserMeta?.name || winnerMeta.name || '未命名画布').replace(/\s*\[备份副本\]$/, '');
        const copyMeta = {
          ...(loserMeta || {}),
          id: copyId,
          name: `${loserBaseName} [备份副本]`,
          updatedAt: now,
        };
        await idbSet('p:' + copyId, loserData);
        mergedSelected.push(copyMeta);
        toUpload.push({ project: copyMeta, payload: loserData });
        backupCopyCount++;
      }

      // 本地最终列表 = 合并后的选中项 + 未勾选的本地画布（去重）
      const localFinalMap = new Map();
      for (const p of unselectedLocal) localFinalMap.set(p.id, p);
      for (const p of mergedSelected) localFinalMap.set(p.id, p);
      const mergedProjects = [...localFinalMap.values()];
      if (!mergedProjects.length) {
        const fallback = { id: uid(), name: '未命名画布 1', updatedAt: now };
        mergedProjects.push(fallback);
        await idbSet('p:' + fallback.id, { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
      }

      // 云端最终列表 = 未勾选的云端画布 + 合并后的选中项（绝不丢弃云端未勾选画布，也不上传未勾选本地画布）
      const cloudFinalMap = new Map();
      for (const p of unselectedCloud) cloudFinalMap.set(p.id, p);
      for (const p of mergedSelected) cloudFinalMap.set(p.id, p);
      const nextCloudProjects = [...cloudFinalMap.values()];

      const targetCurrentId = mergedProjects.some((p) => p.id === currentId) ? currentId : mergedProjects[0].id;
      const nextMeta = { projects: mergedProjects, currentId: targetCurrentId };
      await idbSet('meta', nextMeta);

      for (const item of toUpload) {
        const { nodes, changed } = await dehydrateNodes(spaceKey, item.payload.nodes || []);
        const nextPayload = { ...item.payload, nodes };
        if (changed) {
          await idbSet('p:' + item.project.id, nextPayload);
          if (item.project.id === targetCurrentId) reloadCurrent = true;
        }
        await pushDoc(spaceKey, 'p:' + item.project.id, nextPayload, item.project.updatedAt || now);
      }
      await pushDoc(spaceKey, 'meta', { projects: nextCloudProjects, currentId: docs.meta?.payload?.currentId || targetCurrentId }, Date.now());

      // 合并 API 配置（仅当本地无 Key 时采用云端，或本地有 Key 且较新时备份上传）
      const localTs = Number(localStorage.getItem('ecai-settings-ts') || 0);
      const localHasKey = get().settings.profiles.some((x) => !!x.apiKey);
      if (docs.settings?.payload?.profiles?.length) {
        const cloudTs = Number(docs.settings.updated_at || 0);
        if (!localHasKey || cloudTs > localTs) {
          const mergedSettings = normalizeSettings(docs.settings.payload);
          localStorage.setItem('ecai-settings', JSON.stringify(mergedSettings));
          localStorage.setItem('ecai-settings-ts', String(cloudTs || Date.now()));
          set({ settings: mergedSettings });
        } else if (localHasKey && localTs >= cloudTs) {
          await pushDoc(spaceKey, 'settings', get().settings, localTs || Date.now());
        }
      } else if (localHasKey) {
        await pushDoc(spaceKey, 'settings', get().settings, localTs || Date.now());
      }

      set({ projects: mergedProjects });
      if (reloadCurrent || targetCurrentId !== get().currentId) {
        set({ ready: false });
        await get().loadProject(targetCurrentId);
      }

      const parts = [];
      if (cloudOnlyCount) parts.push(`拉取云端独有 ${cloudOnlyCount} 个`);
      if (localOnlyCount) parts.push(`保留并上传本地独有 ${localOnlyCount} 个`);
      if (backupCopyCount) parts.push(`同 ID 差异已另存 ${backupCopyCount} 个 [备份副本]`);
      const summaryText = parts.length
        ? `双向合并完成（共 ${mergedProjects.length} 个画布）：${parts.join('，')}。`
        : `双向合并完成：本地与云端 ${mergedProjects.length} 个画布已完全一致。`;

      const res = {
        mode: 'merge',
        localOnlyCount,
        cloudOnlyCount,
        backupCopyCount,
        totalProjects: mergedProjects.length,
        text: summaryText,
      };
      set({ syncStatus: 'ok', syncError: '', syncResult: res, lastSyncAt: Date.now() });
      await get().peekCloudSummary(clean).catch(() => {});
      return res;
    } catch (e) {
      console.error('[Sync Merge Error]', e);
      set({ syncStatus: 'error', syncError: e.message || '双向合并同步失败' });
      throw e;
    }
  },
  /**
   * 选项三：【仅将勾选的本地画布增量上传（Upsert）到云端】
   * 仅更新/新增勾选的画布，保留云端已有其他画布不被清空；
   * 若云端同 ID 画布节点数明显多于本地版本，上传前弹窗二次确认防误覆盖。
   */
  async syncUploadLocalToCloud(overridePass, selectedLocalIds = null) {
    const clean = overridePass !== undefined ? setSyncPassphrase(overridePass) : get().syncKey;
    if (!clean) throw new Error('请先填写云同步空间口令');
    if (clean !== get().syncKey) set({ syncKey: clean });

    set({ syncStatus: 'syncing', syncError: '', syncResult: null });
    try {
      await get().saveNow();
      const spaceKey = await getSpaceKey(clean);
      const localFull = await collectLocalFullState(get());
      const allLocalProjects = localFull.meta.projects || [];
      const pickSet = Array.isArray(selectedLocalIds) ? new Set(selectedLocalIds) : null;
      const targetProjects = pickSet ? allLocalProjects.filter((p) => pickSet.has(p.id)) : allLocalProjects;

      if (!targetProjects.length) {
        const res = { mode: 'upload', projectCount: 0, totalNodes: 0, text: '请先在左侧勾选至少一个要上传的本地画布。' };
        set({ syncStatus: 'ok', syncResult: res, lastSyncAt: Date.now() });
        return res;
      }

      // 先读取云端现有画布列表，做到增量 Upsert 保留云端其他画布，并做节点数防误覆盖检查
      const docs = await pullAllDocs(spaceKey);
      const existingCloudProjects = docs.meta?.payload?.projects || [];
      const warnList = [];
      for (const p of targetProjects) {
        const localNodes = (localFull.projectsData['p:' + p.id]?.nodes || []).length;
        const cloudNodes = (docs['p:' + p.id]?.payload?.nodes || []).length;
        if (cloudNodes > localNodes && (cloudNodes - localNodes >= 2 || localNodes === 0)) {
          warnList.push(`「${p.name}」（云端 ${cloudNodes} 个节点 > 本地 ${localNodes} 个节点）`);
        }
      }
      if (warnList.length) {
        const ok = confirm(
          `防误覆盖提醒：以下画布在云端的节点数明显多于当前本地版本：\n\n${warnList.join('\n')}\n\n继续上传将用本地版本覆盖这些云端画布，是否确认继续？`,
        );
        if (!ok) {
          set({ syncStatus: 'ready', syncError: '', syncResult: { mode: 'upload', text: '已取消上传，云端与本地数据均未改动。' } });
          return null;
        }
      }

      let uploadedNodes = 0;
      for (const p of targetProjects) {
        const local = localFull.projectsData['p:' + p.id] || { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
        const { nodes, changed } = await dehydrateNodes(spaceKey, local.nodes || []);
        const payload = { ...local, nodes };
        uploadedNodes += nodes.length;
        if (changed) {
          await idbSet('p:' + p.id, payload);
          if (get().currentId === p.id) {
            const urlMap = Object.fromEntries(nodes.map((n) => [n.id, n.data?.src]));
            const updatedNodes = get().nodes.map((n) => (urlMap[n.id] && n.data?.src?.startsWith('data:') ? { ...n, data: { ...n.data, src: urlMap[n.id] } } : n));
            set({ nodes: updatedNodes });
            lastSavedSig = contentSignature(updatedNodes, get().edges);
          }
        }
        await pushDoc(spaceKey, 'p:' + p.id, payload, p.updatedAt || Date.now());
      }

      // 增量合并云端 meta：保留云端未勾选的其他画布，只更新/新增本次勾选的画布
      const cloudMap = new Map(existingCloudProjects.map((cp) => [cp.id, cp]));
      for (const p of targetProjects) cloudMap.set(p.id, p);
      const nextCloudProjects = [...cloudMap.values()];
      const nextCloudCurrentId =
        docs.meta?.payload?.currentId && cloudMap.has(docs.meta.payload.currentId)
          ? docs.meta.payload.currentId
          : (targetProjects[0]?.id || nextCloudProjects[0]?.id || null);
      await pushDoc(spaceKey, 'meta', { projects: nextCloudProjects, currentId: nextCloudCurrentId }, Date.now());

      const localHasKey = get().settings.profiles.some((x) => !!x.apiKey);
      if (localHasKey) {
        const ts = Number(localStorage.getItem('ecai-settings-ts') || Date.now());
        await pushDoc(spaceKey, 'settings', get().settings, ts);
      }

      const res = {
        mode: 'upload',
        projectCount: targetProjects.length,
        totalNodes: uploadedNodes,
        text: `已将勾选的 ${targetProjects.length} 个本地画布（共 ${uploadedNodes} 个节点）增量上传至云端，云端当前共保留 ${nextCloudProjects.length} 个画布。`,
      };
      set({ syncStatus: 'ok', syncError: '', syncResult: res, lastSyncAt: Date.now() });
      await get().peekCloudSummary(clean).catch(() => {});
      return res;
    } catch (e) {
      console.error('[Sync Upload Local Error]', e);
      set({ syncStatus: 'error', syncError: e.message || '上传本地备份到云端失败' });
      throw e;
    }
  },
  /* ---------- 恢复云端存储桶未引用图片急救功能 ---------- */
  async scanCloudBucketImages() {
    set({ scanningBucket: true, bucketScanInfo: null });
    try {
      const spaceKey = get().syncKey ? await getSpaceKey(get().syncKey) : '';
      const rawItems = await listBucketImages(spaceKey);

      // 汇总本地所有画布已引用的图片 URL，准确标记未引用图片
      const localFull = await collectLocalFullState(get());
      const allReferenced = new Set();
      for (const data of Object.values(localFull.projectsData || {})) {
        for (const n of data?.nodes || []) {
          if (typeof n?.data?.src === 'string' && n.data.src) allReferenced.add(n.data.src);
        }
      }
      const curCanvasSrcs = new Set();
      for (const n of get().nodes || []) {
        if (typeof n?.data?.src === 'string' && n.data.src) curCanvasSrcs.add(n.data.src);
      }

      const items = rawItems.map((it) => ({
        id: 'cloud:' + it.path,
        type: 'output',
        cloudRecovered: true,
        unreferenced: !allReferenced.has(it.url),
        inCurrentCanvas: curCanvasSrcs.has(it.url),
        inCurrentSpace: it.inCurrentSpace,
        createdAt: it.updatedAt || it.createdAt || 0,
        path: it.path,
        data: { src: it.url, ratio: '1:1', name: it.name },
      }));

      // 未引用图片优先置顶，其次按当前空间和时间倒序
      items.sort((a, b) => {
        if (a.unreferenced !== b.unreferenced) return a.unreferenced ? -1 : 1;
        if (a.inCurrentSpace !== b.inCurrentSpace) return a.inCurrentSpace ? -1 : 1;
        return (b.createdAt || 0) - (a.createdAt || 0);
      });

      const unreferencedCount = items.filter((x) => x.unreferenced).length;
      const notInCurrentCount = items.filter((x) => !x.inCurrentCanvas).length;
      const info = {
        total: items.length,
        unreferencedCount,
        notInCurrentCount,
        scannedAt: Date.now(),
        error: '',
      };
      set({ cloudAssets: items, scanningBucket: false, bucketScanInfo: info });
      return { ...info, items };
    } catch (e) {
      console.error('[Scan Bucket Images Error]', e);
      const info = { total: 0, unreferencedCount: 0, notInCurrentCount: 0, scannedAt: Date.now(), error: e.message || '扫描云端存储桶失败' };
      set({ scanningBucket: false, bucketScanInfo: info });
      throw e;
    }
  },
  importCloudAssetsToCanvas(onlyUnreferenced = true) {
    const s = get();
    const curSrcs = new Set((s.nodes || []).map((n) => n?.data?.src).filter(Boolean));
    const list = (s.cloudAssets || []).filter((a) => {
      if (!a?.data?.src || curSrcs.has(a.data.src)) return false;
      return onlyUnreferenced ? a.unreferenced : true;
    });
    if (!list.length) return 0;

    get().snapshot();
    // 放置在现有节点下方空白区域，4 列整齐排布
    let startX = 0;
    let startY = 0;
    if (s.nodes.length) {
      startX = Math.min(...s.nodes.map((n) => n.position?.x || 0));
      const maxBottom = Math.max(...s.nodes.map((n) => (n.position?.y || 0) + (n.measured?.height ?? n.height ?? 320)));
      startY = maxBottom + 80;
    } else {
      const v = s.viewport || { x: 0, y: 0, zoom: 1 };
      startX = Math.round((innerWidth / 2 - v.x) / v.zoom - 520);
      startY = Math.round((innerHeight / 2 - v.y) / v.zoom - 200);
    }

    const COLS = 4;
    const GAP_X = 280;
    const GAP_Y = 340;
    const addedSrcs = new Set();
    const newNodes = list.map((a, idx) => {
      addedSrcs.add(a.data.src);
      const col = idx % COLS;
      const row = Math.floor(idx / COLS);
      return {
        id: uid(),
        type: 'output',
        position: { x: startX + col * GAP_X, y: startY + row * GAP_Y },
        width: 240,
        data: { src: a.data.src, ratio: '1:1', name: a.data.name || '云端恢复图片', recoveredFromCloud: true },
      };
    });

    set({
      nodes: [...s.nodes, ...newNodes],
      cloudAssets: s.cloudAssets.map((a) => (addedSrcs.has(a.data.src) ? { ...a, inCurrentCanvas: true, unreferenced: false } : a)),
    });
    return newNodes.length;
  },
  setSyncKey(pass) {
    const clean = setSyncPassphrase(pass);
    set({ syncKey: clean, syncStatus: clean ? 'ready' : 'off', syncError: '', cloudPreview: null });
    return clean;
  },
  async setProjectGroup(id, group) {
    const projects = get().projects.map((p) => (p.id === id ? { ...p, group, updatedAt: Date.now() } : p));
    set({ projects });
    await idbSet('meta', { projects, currentId: get().currentId });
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
  },

  /* ---------- 初始化与持久化（纯本地优先：绝不自动拉取云端覆盖本地） ---------- */
  async init() {
    let meta = await idbGet('meta');
    if (!meta || !meta.projects?.length) {
      const p = { id: uid(), name: '未命名画布 1', updatedAt: Date.now() };
      meta = { projects: [p], currentId: p.id };
      await idbSet('meta', meta);
    }
    set({ projects: meta.projects });
    await get().loadProject(meta.currentId || meta.projects[0].id);
    await get().refreshLocalBackups();
    useStore.subscribe((s, prev) => {
      if (!s.ready) return;
      if (s.nodes !== prev.nodes || s.edges !== prev.edges || s.viewport !== prev.viewport) {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => get().saveNow(), 500);
      }
    });
    window.addEventListener('beforeunload', () => get().saveNow());
  },
  async saveNow({ force = false } = {}) {
    clearTimeout(saveTimer);
    const s = get();
    if (!s.ready || !s.currentId) return;
    const cleanedNodes = cleanNodes(s.nodes);
    const cleanedEdges = cleanEdges(s.edges);
    const nextSig = contentSignature(cleanedNodes, cleanedEdges);
    const contentChanged = force || nextSig !== lastSavedSig;

    await idbSet('p:' + s.currentId, {
      nodes: cleanedNodes,
      edges: cleanedEdges,
      viewport: s.viewport,
    });

    // 仅当画布节点/连线发生实质性变更时更新本地 updatedAt（纯本地保存，绝不自动云端覆写）
    if (contentChanged) {
      lastSavedSig = nextSig;
      const projects = s.projects.map((p) => (p.id === s.currentId ? { ...p, updatedAt: Date.now() } : p));
      set({ projects });
      await idbSet('meta', { projects, currentId: s.currentId });
    }
  },
  async loadProject(id) {
    const data = (await idbGet('p:' + id)) || { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    const loadedNodes = sanitizeLoaded(data.nodes || []);
    const loadedEdges = data.edges || [];
    lastSavedSig = contentSignature(loadedNodes, loadedEdges);
    set({
      currentId: id,
      nodes: loadedNodes,
      edges: loadedEdges,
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
    await idbSet('p:' + p.id, { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
    await idbSet('meta', { projects, currentId: p.id });
    await get().loadProject(p.id);
  },
  async renameProject(id, name) {
    const projects = get().projects.map((p) => (p.id === id ? { ...p, name, updatedAt: Date.now() } : p));
    set({ projects });
    await idbSet('meta', { projects, currentId: get().currentId });
  },
  async deleteProjectsBatch(ids = []) {
    const idSet = new Set((ids || []).filter(Boolean));
    if (!idSet.size) return 0;
    for (const id of idSet) {
      await idbDel('p:' + id);
    }
    let projects = get().projects.filter((p) => !idSet.has(p.id));
    if (!projects.length) {
      const fresh = { id: uid(), name: '未命名画布 1', updatedAt: Date.now() };
      projects = [fresh];
      await idbSet('p:' + fresh.id, { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
    }
    set({ projects, ready: false });
    if (idSet.has(get().currentId) || !projects.find((p) => p.id === get().currentId)) {
      await idbSet('meta', { projects, currentId: projects[0].id });
      await get().loadProject(projects[0].id);
    } else {
      await idbSet('meta', { projects, currentId: get().currentId });
      set({ ready: true });
    }
    return idSet.size;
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

    const w = (n) => n.measured?.width ?? n.width ?? 260;
    const h = (n) => n.measured?.height ?? n.height ?? 220;
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const validEdges = edges.filter((e) => nodeMap.has(e.source) && nodeMap.has(e.target));

    // 1. 按无向连线划分连通分支（每组是一条完整的工作流）
    const adj = new Map(nodes.map((n) => [n.id, []]));
    for (const e of validEdges) {
      adj.get(e.source).push(e.target);
      adj.get(e.target).push(e.source);
    }
    const visited = new Set();
    const groups = [];
    const singles = [];
    for (const n of nodes) {
      if (visited.has(n.id)) continue;
      const comp = [];
      const q = [n.id];
      visited.add(n.id);
      while (q.length) {
        const cur = q.shift();
        comp.push(nodeMap.get(cur));
        for (const nxt of adj.get(cur) || []) {
          if (!visited.has(nxt)) {
            visited.add(nxt);
            q.push(nxt);
          }
        }
      }
      if (comp.length > 1) groups.push(comp);
      else singles.push(comp[0]);
    }

    // 2. 计算每个连通工作流组的组内紧凑相对坐标（左 -> 右分层）
    const INNER_GAP_X = 90;
    const INNER_GAP_Y = 32;
    const groupBlocks = groups.map((comp) => {
      const compIds = new Set(comp.map((n) => n.id));
      const compEdges = validEdges.filter((e) => compIds.has(e.source) && compIds.has(e.target));
      const layer = Object.fromEntries(comp.map((n) => [n.id, 0]));
      for (let i = 0; i < comp.length; i++) {
        let changed = false;
        for (const e of compEdges) {
          if (layer[e.target] < layer[e.source] + 1 && layer[e.source] + 1 <= comp.length) {
            layer[e.target] = layer[e.source] + 1;
            changed = true;
          }
        }
        if (!changed) break;
      }
      const cols = {};
      comp.forEach((n) => (cols[layer[n.id]] ||= []).push(n));
      const colKeys = Object.keys(cols).map(Number).sort((a, b) => a - b);
      const colHeights = colKeys.map((k) => cols[k].reduce((s, n) => s + h(n) + INNER_GAP_Y, -INNER_GAP_Y));
      const maxH = Math.max(...colHeights, 0);
      const rel = {};
      let cx = 0;
      colKeys.forEach((k, idx) => {
        let cy = (maxH - colHeights[idx]) / 2;
        cols[k].sort((a, b) => a.position.y - b.position.y);
        for (const n of cols[k]) {
          rel[n.id] = { x: cx, y: cy };
          cy += h(n) + INNER_GAP_Y;
        }
        cx += Math.max(...cols[k].map(w)) + INNER_GAP_X;
      });
      const blockW = Math.max(0, cx - INNER_GAP_X);
      const minOrigY = Math.min(...comp.map((n) => n.position.y));
      const minOrigX = Math.min(...comp.map((n) => n.position.x));
      return { comp, rel, w: blockW, h: maxH, sortKey: minOrigY * 10000 + minOrigX };
    });

    groupBlocks.sort((a, b) => a.sortKey - b.sortKey);

    // 3. 将工作流组按紧凑横向网格排布（而非竖向单列长条）
    const pos = {};
    const GROUP_GAP_X = 110;
    const GROUP_GAP_Y = 72;
    const targetRowW = Math.max(1600, Math.ceil(Math.sqrt(Math.max(1, groupBlocks.length))) * 760);
    let gx = 0;
    let gy = 0;
    let rowH = 0;
    for (const blk of groupBlocks) {
      if (gx > 0 && gx + blk.w > targetRowW) {
        gx = 0;
        gy += rowH + GROUP_GAP_Y;
        rowH = 0;
      }
      for (const n of blk.comp) {
        pos[n.id] = { x: Math.round(gx + blk.rel[n.id].x), y: Math.round(gy + blk.rel[n.id].y) };
      }
      gx += blk.w + GROUP_GAP_X;
      rowH = Math.max(rowH, blk.h);
    }

    // 4. 将未连线的孤立节点按横向 4 列紧凑网格排布
    if (singles.length) {
      singles.sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
      const SINGLE_COLS = Math.min(5, Math.max(3, Math.ceil(Math.sqrt(singles.length))));
      const SINGLE_GAP_X = 36;
      const SINGLE_GAP_Y = 36;
      let sx = 0;
      let sy = groupBlocks.length ? gy + rowH + GROUP_GAP_Y : 0;
      let sRowH = 0;
      singles.forEach((n, idx) => {
        if (idx > 0 && idx % SINGLE_COLS === 0) {
          sx = 0;
          sy += sRowH + SINGLE_GAP_Y;
          sRowH = 0;
        }
        pos[n.id] = { x: Math.round(sx), y: Math.round(sy) };
        sx += w(n) + SINGLE_GAP_X;
        sRowH = Math.max(sRowH, h(n));
      });
    }

    set({ nodes: nodes.map((n) => ({ ...n, position: pos[n.id] || n.position })) });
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
    const cleanDataForClone = (n) => {
      if (n.type === 'generator') {
        return {
          prompt: n.data?.prompt || '',
          model: n.data?.model || '',
          ratio: n.data?.ratio || '1:1',
          size: n.data?.size || '1K',
          count: n.data?.count || 1,
          status: 'idle',
          error: '',
          busy: false,
          lastCount: 0,
        };
      }
      if (n.type === 'videogen') {
        return {
          prompt: n.data?.prompt || '',
          model: n.data?.model || '',
          ratio: n.data?.ratio || '16:9',
          duration: n.data?.duration || 5,
          status: 'idle',
          error: '',
          busy: false,
          statusText: '',
          lastCount: 0,
        };
      }
      return { ...n.data, status: 'idle', error: '', busy: false, statusText: '' };
    };
    const newNodes = clipboard.nodes.map(({ _h, _w, measured, dragging, resizing, ...n }) => {
      const nid = uid();
      idMap.set(n.id, nid);
      return {
        ...n,
        id: nid,
        position: { x: n.position.x + step, y: n.position.y + step },
        selected: true,
        data: cleanDataForClone(n),
      };
    });
    const newEdges = (clipboard.edges || [])
      .filter((e) => idMap.has(e.source) && idMap.has(e.target))
      .map((e) => {
        const newSrc = idMap.get(e.source);
        const newTgt = idMap.get(e.target);
        return {
          id: `e-${newSrc}-${newTgt}-${uid()}`,
          source: newSrc,
          target: newTgt,
          sourceHandle: e.sourceHandle ?? null,
          targetHandle: e.targetHandle ?? null,
          animated: true,
          selected: false,
        };
      });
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

    const cleanDataForClone = (n) => {
      if (n.type === 'generator') {
        return {
          prompt: n.data?.prompt || '',
          model: n.data?.model || '',
          ratio: n.data?.ratio || '1:1',
          size: n.data?.size || '1K',
          count: n.data?.count || 1,
          status: 'idle',
          error: '',
          busy: false,
          lastCount: 0,
        };
      }
      if (n.type === 'videogen') {
        return {
          prompt: n.data?.prompt || '',
          model: n.data?.model || '',
          ratio: n.data?.ratio || '16:9',
          duration: n.data?.duration || 5,
          status: 'idle',
          error: '',
          busy: false,
          statusText: '',
          lastCount: 0,
        };
      }
      return { ...n.data, status: 'idle', error: '', busy: false, statusText: '' };
    };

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
          data: cleanDataForClone(n),
        });
      }
      for (const e of innerEdges) {
        if (!idMap.has(e.source) || !idMap.has(e.target)) continue;
        const newSrc = idMap.get(e.source);
        const newTgt = idMap.get(e.target);
        allNewEdges.push({
          id: `e-${newSrc}-${newTgt}-${uid()}`,
          source: newSrc,
          target: newTgt,
          sourceHandle: e.sourceHandle ?? null,
          targetHandle: e.targetHandle ?? null,
          animated: true,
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
  /** 批量导入参考图并按自然顺序以紧凑网格排布 */
  addImageNodesGrid(items, originPos = null) {
    if (!items?.length) return [];
    const sorted = [...items].sort((a, b) => naturalCompare(a.name || a.fileName || '', b.name || b.fileName || ''));
    const s = get();
    let startX = 0;
    let startY = 0;
    if (originPos && Number.isFinite(originPos.x) && Number.isFinite(originPos.y)) {
      startX = Math.round(originPos.x);
      startY = Math.round(originPos.y);
    } else if (s.nodes.length) {
      startX = Math.round(Math.min(...s.nodes.map((n) => n.position?.x || 0)));
      const maxBottom = Math.max(...s.nodes.map((n) => (n.position?.y || 0) + (n.measured?.height ?? n.height ?? 320)));
      startY = Math.round(maxBottom + 80);
    } else {
      const v = s.viewport || { x: 0, y: 0, zoom: 1 };
      startX = Math.round((innerWidth / 2 - v.x) / v.zoom - 420);
      startY = Math.round((innerHeight / 2 - v.y) / v.zoom - 220);
    }

    const COLS = sorted.length <= 2 ? sorted.length : Math.min(4, Math.max(3, Math.ceil(Math.sqrt(sorted.length))));
    const GAP_X = 280;
    const GAP_Y = 340;
    get().snapshot();
    const newNodes = sorted.map((item, idx) => {
      const col = idx % COLS;
      const row = Math.floor(idx / COLS);
      const w = 240;
      const h = item.w && item.h ? Math.min(340, Math.max(220, Math.round((w * item.h) / item.w) + 90)) : 300;
      return {
        id: uid(),
        type: 'image',
        position: { x: startX + col * GAP_X, y: startY + row * GAP_Y },
        width: w,
        height: h,
        selected: true,
        data: {
          src: item.src,
          role: item.role || '产品主体',
          ...parseFileName(item.fileName || item.name || ''),
        },
      };
    });
    set({
      nodes: [...s.nodes.map((n) => (n.selected ? { ...n, selected: false } : n)), ...newNodes],
    });
    return newNodes.map((n) => n.id);
  },
  /** 为选中的参考图批量在右侧配对全新的 AI 生图器并自动连线（可选复用模板生图器参数） */
  batchPairGenerators(templateGenId = null, targetImageIds = null) {
    const s = get();
    const selImages = targetImageIds
      ? s.nodes.filter((n) => targetImageIds.includes(n.id) && n.type === 'image')
      : s.nodes.filter((n) => n.selected && n.type === 'image');
    if (!selImages.length) return 0;

    // 按当前坐标从上到下、从左到右排序，若带文件名也可保持整齐视觉顺序
    const ordered = [...selImages].sort((a, b) => (a.position.y - b.position.y) || (a.position.x - b.position.x));
    const tpl = templateGenId ? s.nodes.find((n) => n.id === templateGenId && n.type === 'generator') : null;
    const tplData = tpl
      ? {
          prompt: tpl.data?.prompt || '',
          model: tpl.data?.model || '',
          ratio: tpl.data?.ratio || '1:1',
          size: tpl.data?.size || '1K',
          count: tpl.data?.count || 1,
        }
      : { prompt: '', model: '', ratio: '1:1', size: '1K', count: 1 };

    // 检测参考图之间是否横向间距太窄（放不下右侧 280px 的生图器），如果太窄则自动展开为不重叠的成对网格
    const PAIR_GAP_X = 100;
    const GEN_W = 280;
    const NEED_X = 240 + PAIR_GAP_X + GEN_W + 70; // 一对（参考图 + 间距 + 生图器 + 列间距）所需宽度
    let hasTightHorizontal = false;
    for (let i = 0; i < ordered.length && !hasTightHorizontal; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        const dx = Math.abs(ordered[i].position.x - ordered[j].position.x);
        const dy = Math.abs(ordered[i].position.y - ordered[j].position.y);
        if (dx > 10 && dx < NEED_X && dy < 320) {
          hasTightHorizontal = true;
          break;
        }
      }
    }

    get().snapshot();
    const repositionMap = new Map();
    if (hasTightHorizontal) {
      const originX = Math.round(Math.min(...ordered.map((n) => n.position.x)));
      const originY = Math.round(Math.min(...ordered.map((n) => n.position.y)));
      const PAIR_COLS = ordered.length >= 4 ? 2 : 1;
      const PAIR_ROW_H = 380;
      ordered.forEach((img, idx) => {
        const col = idx % PAIR_COLS;
        const row = Math.floor(idx / PAIR_COLS);
        repositionMap.set(img.id, { x: originX + col * (NEED_X + 40), y: originY + row * PAIR_ROW_H });
      });
    }

    const newGens = [];
    const newEdges = [];
    ordered.forEach((img) => {
      const imgPos = repositionMap.get(img.id) || img.position;
      const imgW = img.measured?.width ?? img.width ?? 240;
      const gid = uid();
      newGens.push({
        id: gid,
        type: 'generator',
        position: { x: Math.round(imgPos.x + imgW + PAIR_GAP_X), y: Math.round(imgPos.y) },
        width: GEN_W,
        selected: true,
        data: {
          ...tplData,
          status: 'idle',
          error: '',
          busy: false,
          lastCount: 0,
        },
      });
      newEdges.push({
        id: `e-${img.id}-${gid}-${uid()}`,
        source: img.id,
        target: gid,
        animated: true,
      });
    });

    set({
      nodes: [
        ...s.nodes.map((n) => {
          const moved = repositionMap.get(n.id);
          if (moved) return { ...n, position: moved, selected: false };
          return n.selected ? { ...n, selected: false } : n;
        }),
        ...newGens,
      ],
      edges: [...s.edges, ...newEdges],
    });
    return newGens.length;
  },
  /** 在生图节点左侧新增一个参考图节点并连线 */
  addRefTo(genId, src, name) {
    const gen = get().nodes.find((n) => n.id === genId);
    if (!gen) return;
    const existing = get().edges.filter((e) => e.target === genId).length;
    const id = get().addNode('image', { x: gen.position.x - 300, y: gen.position.y + existing * 40 }, { src, ...parseFileName(name) }, { noSelect: true });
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
      const rawBase = stripExt(frame?.data?.baseName || frame?.data?.fileName || frame?.data?.name || '').replace(/_结果\d+$/, '');
      const vMeta = rawBase ? parseFileName(`${rawBase}_视频.mp4`) : {};
      set({
        nodes: [...get().nodes, { id: nid, type: 'videoout', position: { x: cur.position.x + gw + 140, y: cur.position.y }, width: 320, data: { src, ratio, model: r.model, ...vMeta } }],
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
    const ok = results.filter((x) => x.status === 'fulfilled').map((x) => x.value);
    const fail = results.filter((x) => x.status === 'rejected');

    // 无论使用哪种生图接口、无论期间是否切换了画布，所有生成成功的图片立即后台备份原件到 ecai-media/YYYY-MM-DD/
    if (ok.length) {
      ok.forEach((src) => {
        backupGeneratedImage(src).catch((err) => {
          console.warn('[Auto Backup Generated Image Failed]', err?.message || err);
        });
      });
    }

    if (get().currentId !== pid) return;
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
      const namedRefs = imgs.filter((n) => stripExt(n.data?.baseName || n.data?.fileName || n.data?.name || ''));
      const primaryRef = namedRefs.find((n) => n.type === 'image' && n.data?.role === '产品主体') || namedRefs[0];
      const inheritedBase = primaryRef
        ? stripExt(primaryRef.data.baseName || primaryRef.data.fileName || primaryRef.data.name).replace(/_结果\d+$/, '')
        : '';
      ok.forEach((src, idx) => {
        const nid = uid();
        const ext = guessExt(src, 'png');
        const outMeta = inheritedBase ? parseFileName(`${inheritedBase}_结果${idx + 1}.${ext}`) : {};
        newNodes.push({
          id: nid, type: 'output', position: { x: cur.position.x + gw + 140, y }, width: 240,
          data: { src, ratio, prompt: text, model: r.model, ...outMeta },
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
