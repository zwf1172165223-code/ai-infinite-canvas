import React, { useRef, useState } from 'react';
import {
  PanelLeftClose, PanelLeftOpen, Plus, Upload, Download, Pencil, Trash2, FolderTree, Images, FileDown, Film, Layers, Cloud, Loader2, CheckSquare, Package,
} from 'lucide-react';
import { useStore } from './store.js';
import { html } from './nodes.js';
import { fileToDataUrl } from './gemini.js';
import { downloadImageDirect, downloadImagesAsZip, guessExt, parseFileName, displayFileName } from './download.js';

const st = () => useStore.getState();

export function placeAsset(a, pos) {
  const fmeta = parseFileName(displayFileName(a.data));
  if (a.type === 'videoout') st().addNode('videoout', pos, { src: a.data.src, ratio: a.data.ratio, ...fmeta });
  else if (a.cloudRecovered) st().addNode('output', pos, { src: a.data.src, ratio: a.data.ratio || '1:1', ...fmeta, recoveredFromCloud: true });
  else st().addNode('image', pos, { src: a.data.src, role: '产品主体', ...fmeta }, { height: 300 });
}
const viewCenter = () => {
  const v = st().viewport;
  return { x: (innerWidth / 2 - v.x) / v.zoom, y: (innerHeight / 2 - v.y) / v.zoom };
};
const extOf = (a) => (a.type === 'videoout' ? guessExt(a.data?.src, 'mp4') : guessExt(a.data?.src, 'png'));
const downloadAsset = (a) => {
  const src = a.data?.src;
  if (!src) return;
  const fname = displayFileName(a.data);
  const safeId = String(a.id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24);
  return downloadImageDirect(src, fname || `${a.type === 'videoout' ? 'video' : 'image'}-${safeId}.${extOf(a)}`);
};

export function Sidebar() {
  const open = useStore((s) => s.sidebarOpen);
  const projects = useStore((s) => s.projects);
  const currentId = useStore((s) => s.currentId);
  const nodes = useStore((s) => s.nodes);
  const cloudAssets = useStore((s) => s.cloudAssets);
  const scanningBucket = useStore((s) => s.scanningBucket);
  const bucketScanInfo = useStore((s) => s.bucketScanInfo);
  const [tab, setTab] = useState('projects');
  const [picked, setPicked] = useState({});
  const [manageMode, setManageMode] = useState(false);
  const [pickedProjs, setPickedProjs] = useState({});
  const [renamingId, setRenamingId] = useState('');
  const [zipping, setZipping] = useState(false);
  const renameInputRef = useRef(null);
  const importRef = useRef();
  const batchUploadRef = useRef();
  const cur = projects.find((p) => p.id === currentId);

  if (!open) {
    return html`<button className="sb-open" title="展开侧边栏 (Expand)" onClick=${() => st().setSidebarOpen(true)}><${PanelLeftOpen} size=${18} /></button>`;
  }

  const canvasAssets = nodes.filter((n) => (n.type === 'output' || n.type === 'videoout' || n.type === 'image') && n.data?.src);
  const canvasSrcSet = new Set(canvasAssets.map((a) => a.data.src));
  const extraCloudAssets = (cloudAssets || []).filter((a) => a.data?.src && !canvasSrcSet.has(a.data.src));
  const assets = [...extraCloudAssets, ...canvasAssets];
  const unrefCloudCount = extraCloudAssets.filter((a) => a.unreferenced).length;
  const pickedList = assets.filter((a) => picked[a.id]);
  const batch = (list) => list.forEach((a, i) => setTimeout(() => downloadAsset(a), i * 350));
  const batchImportPicked = () => {
    if (!pickedList.length) return;
    const items = pickedList.map((a) => ({
      src: a.data.src,
      name: displayFileName(a.data),
      role: '产品主体',
    }));
    st().addImageNodesGrid(items);
    setPicked({});
  };
  const handleBatchUploadFiles = async (fileList) => {
    const files = [...(fileList || [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    const items = await Promise.all(
      files.map(async (f) => {
        const { src, w, h } = await fileToDataUrl(f);
        return { src, w, h, name: f.name, role: '产品主体' };
      }),
    );
    st().addImageNodesGrid(items);
  };

  const handleScanBucket = async () => {
    try {
      const res = await st().scanCloudBucketImages();
      if (!res.total) {
        alert('扫描完成：云端 ecai-media 存储桶中暂未发现历史图片文件。');
        return;
      }
      const importableUnref = res.items.filter((x) => x.unreferenced && !x.inCurrentCanvas).length;
      const importableAny = res.items.filter((x) => !x.inCurrentCanvas).length;
      if (importableUnref > 0) {
        const ok = confirm(
          `扫描完成：共找到 ${res.total} 张云端历史图片，其中 ${importableUnref} 张未被任何本地画布引用，已全部导入左侧「资产库」列表。\n\n是否立即将这 ${importableUnref} 张未引用图片批量导入到当前画布？`,
        );
        if (ok) st().importCloudAssetsToCanvas(true);
      } else if (importableAny > 0) {
        const ok = confirm(
          `扫描完成：共找到 ${res.total} 张云端历史图片（均已在其它画布引用），其中 ${importableAny} 张未在当前画布中，已全部导入左侧「资产库」列表。\n\n是否将这 ${importableAny} 张图片导入到当前画布？`,
        );
        if (ok) st().importCloudAssetsToCanvas(false);
      }
    } catch (err) {
      alert('扫描云端存储桶图片失败：' + (err.message || err));
    }
  };

  const outputNodes = nodes.filter((n) => n.type === 'output' && n.data?.src);
  const handleZipAllOutputs = async () => {
    if (!outputNodes.length || zipping) return;
    setZipping(true);
    try {
      const items = outputNodes.map((n) => ({
        id: n.id,
        src: n.data.src,
        fileName: displayFileName(n.data),
      }));
      await downloadImagesAsZip(items, `${cur?.name || '画布'}_全部结果图.zip`);
    } catch (e) {
      alert('打包下载失败：' + (e.message || e));
    } finally {
      setZipping(false);
    }
  };
  const pickedProjIds = projects.filter((p) => pickedProjs[p.id]).map((p) => p.id);
  const handleBatchDeleteProjects = async () => {
    if (!pickedProjIds.length) return;
    const names = projects.filter((p) => pickedProjs[p.id]).map((p) => p.name).slice(0, 6).join('、');
    const ok = confirm(`确定批量删除选中的 ${pickedProjIds.length} 个本地画布？\n\n${names}${pickedProjIds.length > 6 ? ' 等' : ''}\n\n此操作不可恢复。`);
    if (!ok) return;
    await st().deleteProjectsBatch(pickedProjIds);
    setPickedProjs({});
    setManageMode(false);
  };
  const commitInlineRename = (id, oldName) => {
    const val = (renameInputRef.current?.value || '').trim();
    setRenamingId('');
    if (val && val !== oldName) st().renameProject(id, val);
  };

  const groups = {};
  [...projects].sort((a, b) => b.updatedAt - a.updatedAt).forEach((p) => (groups[p.group || ''] ||= []).push(p));
  const groupKeys = Object.keys(groups).sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));

  return html`
    <aside className="sidebar">
      <div className="sb-head">
        <b>项目</b>
        <button className="icon-btn" title="收起侧边栏 (Collapse)" onClick=${() => st().setSidebarOpen(false)}><${PanelLeftClose} size=${16} /></button>
      </div>
      <div className="sb-cur" title="当前画布 (Current canvas)"><${Layers} size=${14} /> <span>${cur?.name || ''}</span>
        <button className="mini" title="重命名" onClick=${() => { const n = prompt('画布名称', cur?.name); if (n?.trim()) st().renameProject(currentId, n.trim()); }}><${Pencil} size=${13} /></button>
      </div>
      <div className="sb-actions">
        <button onClick=${() => st().createProject()}><${Plus} size=${14} /> 新建画布</button>
        <button onClick=${() => importRef.current.click()}><${Upload} size=${14} /> 导入</button>
        <button onClick=${() => st().exportProject()}><${FileDown} size=${14} /> 导出</button>
        <input ref=${importRef} type="file" accept=".json,application/json" hidden
          onChange=${async (e) => {
            const f = e.target.files[0];
            e.target.value = '';
            if (!f) return;
            try { await st().importProject(f); } catch (err) { alert('导入失败：' + err.message); }
          }} />
      </div>
      <div className="sb-actions">
        <button className="sb-batch-btn" onClick=${() => batchUploadRef.current.click()} title="一次多选多张本地图片，按文件名自然排序以网格导入画布">
          <${Upload} size=${14} /> 批量上传参考图
        </button>
        <input ref=${batchUploadRef} type="file" accept="image/*" multiple hidden
          onChange=${async (e) => {
            const files = [...e.target.files];
            e.target.value = '';
            await handleBatchUploadFiles(files);
          }} />
      </div>
      ${outputNodes.length > 0 && html`<div className="sb-actions">
        <button disabled=${zipping} onClick=${handleZipAllOutputs} title="将当前画布全部结果图按原文件名打包为 ZIP 下载">
          ${zipping ? html`<${Loader2} size=${14} className="spin" /> 打包中…` : html`<${Package} size=${14} /> 打包下载全部结果图 (${outputNodes.length})`}
        </button>
      </div>`}
      <div className="sb-tabs">
        <button className=${tab === 'projects' ? 'on' : ''} onClick=${() => setTab('projects')}><${FolderTree} size=${14} /> 最近项目</button>
        <button className=${tab === 'assets' ? 'on' : ''} onClick=${() => setTab('assets')}><${Images} size=${14} /> 资产库 ${assets.length ? html`<i>${assets.length}</i>` : ''}</button>
      </div>
      ${tab === 'projects'
        ? html`<div className="sb-body">
            <div className="sb-proj-tools">
              ${!manageMode
                ? html`<span className="muted" style=${{ fontSize: 11 }}>双击名称可重命名</span>
                    <button className="mini-pill" onClick=${() => { setManageMode(true); setPickedProjs({}); }}>
                      <${CheckSquare} size=${12} /> 批量清理
                    </button>`
                : html`<div className="sb-clean-bar">
                    <button className="mini-pill" onClick=${() => {
                      const allOn = pickedProjIds.length === projects.length;
                      setPickedProjs(allOn ? {} : Object.fromEntries(projects.map((p) => [p.id, true])));
                    }}>${pickedProjIds.length === projects.length ? '取消全选' : '全选'}</button>
                    <button className="mini-pill" title="一键勾选包含「未命名」或「备份副本」的画布" onClick=${() => {
                      const next = {};
                      projects.forEach((p) => { if (/未命名|备份副本/.test(p.name || '')) next[p.id] = true; });
                      setPickedProjs(next);
                    }}>选未命名</button>
                    <button className="mini-pill danger" disabled=${!pickedProjIds.length} onClick=${handleBatchDeleteProjects}>
                      删除 (${pickedProjIds.length})
                    </button>
                    <button className="mini-pill" onClick=${() => { setManageMode(false); setPickedProjs({}); }}>完成</button>
                  </div>`}
            </div>
            ${groupKeys.map((g) => html`<div key=${g}>
              <div className="sb-group">${g || '未分组'}</div>
              ${groups[g].map((p) => html`<div key=${p.id} className=${'sb-proj' + (p.id === currentId ? ' on' : '')}
                onClick=${() => {
                  if (manageMode) setPickedProjs({ ...pickedProjs, [p.id]: !pickedProjs[p.id] });
                  else if (renamingId !== p.id) st().switchProject(p.id);
                }}>
                ${manageMode && html`<input type="checkbox" className="sb-chk" checked=${!!pickedProjs[p.id]}
                  onClick=${(e) => e.stopPropagation()}
                  onChange=${(e) => setPickedProjs({ ...pickedProjs, [p.id]: e.target.checked })} />`}
                ${renamingId === p.id
                  ? html`<input ref=${renameInputRef} className="sb-rename-input" autoFocus defaultValue=${p.name}
                      onClick=${(e) => e.stopPropagation()}
                      onBlur=${() => commitInlineRename(p.id, p.name)}
                      onKeyDown=${(e) => {
                        e.stopPropagation();
                        if (e.nativeEvent?.isComposing) return;
                        if (e.key === 'Enter') commitInlineRename(p.id, p.name);
                        else if (e.key === 'Escape') setRenamingId('');
                      }} />`
                  : html`<span className="nm" title=${`${p.name}（双击快速重命名）`}
                      onDoubleClick=${(e) => { if (!manageMode) { e.stopPropagation(); setRenamingId(p.id); } }}>${p.name}</span>`}
                ${!manageMode && renamingId !== p.id && html`<span className="acts" onClick=${(e) => e.stopPropagation()}>
                  <button title="重命名" onClick=${() => setRenamingId(p.id)}><${Pencil} size=${13} /></button>
                  <button title="分组归类" onClick=${() => { const n = prompt('分组名称（留空 = 未分组）', p.group || ''); if (n !== null) st().setProjectGroup(p.id, n.trim()); }}><${FolderTree} size=${13} /></button>
                  <button title="删除" onClick=${() => { if (confirm(`确定删除画布「${p.name}」？此操作不可恢复。`)) st().deleteProject(p.id); }}><${Trash2} size=${13} /></button>
                </span>`}
              </div>`)}
            </div>`)}
          </div>`
        : html`<div className="sb-body sb-assets-wrap">
            ${bucketScanInfo?.error && html`<div className="err" style=${{ marginBottom: 8 }}>扫描失败：${bucketScanInfo.error}</div>`}
            ${bucketScanInfo && !bucketScanInfo.error && html`
              <div className="sb-scan-bar">
                <div className="sb-scan-txt">云端共 ${bucketScanInfo.total} 张图${unrefCloudCount ? ` · ${unrefCloudCount} 张未引用` : ''}</div>
                ${extraCloudAssets.length > 0 && html`
                  <div className="sb-scan-btns">
                    ${unrefCloudCount > 0 && html`<button onClick=${() => { const n = st().importCloudAssetsToCanvas(true); if (n) alert(`已将 ${n} 张云端未引用图片导入当前画布`); }}>导入未引用 (${unrefCloudCount})</button>`}
                    <button onClick=${() => { const n = st().importCloudAssetsToCanvas(false); if (n) alert(`已将 ${n} 张云端图片导入当前画布`); }}>全部入画布 (${extraCloudAssets.length})</button>
                  </div>`}
              </div>`}
            <div className="sb-assets-scroll">
              ${!assets.length && html`<div className="sb-empty">暂无素材<br/>生成的图片与视频会自动汇总在这里<br/>也可点击下方按钮扫描找回云端历史图片</div>`}
              <div className="asset-grid">
                ${assets.map((a) => {
                  const fname = displayFileName(a.data);
                  const tip = (fname ? `${fname}\n` : '') + (a.cloudRecovered ? `云端历史图片（${a.unreferenced ? '未引用' : '已引用'}）· 点击或拖拽放入画布` : '点击放入画布；也可拖拽到画布');
                  return html`<div key=${a.id} className=${'asset' + (picked[a.id] ? ' picked' : '') + (a.cloudRecovered ? ' cloud-item' : '')} draggable=${true}
                    title=${tip}
                    onDragStart=${(e) => { e.dataTransfer.setData('application/x-ecai-asset', a.id); e.dataTransfer.effectAllowed = 'copy'; }}
                    onClick=${() => { const c = viewCenter(); placeAsset(a, { x: c.x - 120 + Math.random() * 40, y: c.y - 120 + Math.random() * 40 }); }}>
                    ${a.type === 'videoout'
                      ? html`<video src=${a.data.src} muted preload="metadata" /><span className="badge"><${Film} size=${11} /></span>`
                      : html`<img src=${a.data.src} loading="lazy" draggable=${false} />`}
                    ${a.cloudRecovered && html`<span className=${'cloud-tag' + (a.unreferenced ? ' unref' : '')}>${a.unreferenced ? '未引用' : '云端'}</span>`}
                    ${fname && html`<div className="asset-name" title=${fname}>${fname}</div>`}
                    <input type="checkbox" checked=${!!picked[a.id]} onClick=${(e) => e.stopPropagation()}
                      onChange=${(e) => setPicked({ ...picked, [a.id]: e.target.checked })} />
                  </div>`;
                })}
              </div>
            </div>
            <div className="sb-footer">
              ${pickedList.length > 0 && html`<div className="sb-actions">
                <button className="sb-batch-btn" onClick=${batchImportPicked}><${Plus} size=${14} /> 批量导入画布 (${pickedList.length})</button>
              </div>`}
              ${assets.length > 0 && html`<div className="sb-actions">
                <button disabled=${!pickedList.length} onClick=${() => batch(pickedList)}><${Download} size=${14} /> 下载选中 (${pickedList.length})</button>
                <button onClick=${() => batch(assets)}><${Download} size=${14} /> 全部下载</button>
              </div>`}
              <button className="sb-scan-btn" disabled=${scanningBucket} onClick=${handleScanBucket}
                title="列出 Supabase ecai-media 存储桶中的所有历史图片，找回被覆盖画布里的图片">
                ${scanningBucket
                  ? html`<${Loader2} size=${14} className="spin" /> 正在扫描云端存储桶…`
                  : html`<${Cloud} size=${14} /> 扫描云端存储桶图片`}
              </button>
            </div>
          </div>`}
    </aside>`;
}
