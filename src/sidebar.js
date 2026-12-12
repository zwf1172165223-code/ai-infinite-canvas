import React, { useRef, useState } from 'react';
import {
  PanelLeftClose, PanelLeftOpen, Plus, Upload, Download, Pencil, Trash2, FolderTree, Images, FileDown, Film, Layers,
} from 'lucide-react';
import { useStore } from './store.js';
import { html } from './nodes.js';

const st = () => useStore.getState();

export function placeAsset(a, pos) {
  if (a.type === 'videoout') st().addNode('videoout', pos, { src: a.data.src, ratio: a.data.ratio });
  else st().addNode('image', pos, { src: a.data.src, role: '产品主体' }, { height: 300 });
}
const viewCenter = () => {
  const v = st().viewport;
  return { x: (innerWidth / 2 - v.x) / v.zoom, y: (innerHeight / 2 - v.y) / v.zoom };
};
const extOf = (a) => (a.type === 'videoout' ? 'mp4' : ((/^data:image\/(\w+)/.exec(a.data.src) || [])[1] || 'png').replace('jpeg', 'jpg'));
const downloadAsset = (a) => {
  const el = document.createElement('a');
  el.href = a.data.src;
  el.download = `${a.type === 'videoout' ? 'video' : 'image'}-${a.id}.${extOf(a)}`;
  el.click();
};

export function Sidebar() {
  const open = useStore((s) => s.sidebarOpen);
  const projects = useStore((s) => s.projects);
  const currentId = useStore((s) => s.currentId);
  const nodes = useStore((s) => s.nodes);
  const [tab, setTab] = useState('projects');
  const [picked, setPicked] = useState({});
  const importRef = useRef();
  const cur = projects.find((p) => p.id === currentId);

  if (!open) {
    return html`<button className="sb-open" title="展开侧边栏 (Expand)" onClick=${() => st().setSidebarOpen(true)}><${PanelLeftOpen} size=${18} /></button>`;
  }

  const assets = nodes.filter((n) => (n.type === 'output' || n.type === 'videoout') && n.data.src);
  const pickedList = assets.filter((a) => picked[a.id]);
  const batch = (list) => list.forEach((a, i) => setTimeout(() => downloadAsset(a), i * 350));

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
      <div className="sb-tabs">
        <button className=${tab === 'projects' ? 'on' : ''} onClick=${() => setTab('projects')}><${FolderTree} size=${14} /> 最近项目</button>
        <button className=${tab === 'assets' ? 'on' : ''} onClick=${() => setTab('assets')}><${Images} size=${14} /> 资产库 ${assets.length ? html`<i>${assets.length}</i>` : ''}</button>
      </div>
      ${tab === 'projects'
        ? html`<div className="sb-body">
            ${groupKeys.map((g) => html`<div key=${g}>
              <div className="sb-group">${g || '未分组'}</div>
              ${groups[g].map((p) => html`<div key=${p.id} className=${'sb-proj' + (p.id === currentId ? ' on' : '')} onClick=${() => st().switchProject(p.id)}>
                <span className="nm">${p.name}</span>
                <span className="acts" onClick=${(e) => e.stopPropagation()}>
                  <button title="重命名" onClick=${() => { const n = prompt('画布名称', p.name); if (n?.trim()) st().renameProject(p.id, n.trim()); }}><${Pencil} size=${13} /></button>
                  <button title="分组归类" onClick=${() => { const n = prompt('分组名称（留空 = 未分组）', p.group || ''); if (n !== null) st().setProjectGroup(p.id, n.trim()); }}><${FolderTree} size=${13} /></button>
                  <button title="删除" onClick=${() => { if (confirm(`确定删除画布「${p.name}」？此操作不可恢复。`)) st().deleteProject(p.id); }}><${Trash2} size=${13} /></button>
                </span>
              </div>`)}
            </div>`)}
          </div>`
        : html`<div className="sb-body">
            ${!assets.length && html`<div className="sb-empty">暂无素材<br/>生成的图片与视频会自动汇总在这里</div>`}
            <div className="asset-grid">
              ${assets.map((a) => html`<div key=${a.id} className=${'asset' + (picked[a.id] ? ' picked' : '')} draggable=${true}
                title="点击放入画布；也可拖拽到画布"
                onDragStart=${(e) => { e.dataTransfer.setData('application/x-ecai-asset', a.id); e.dataTransfer.effectAllowed = 'copy'; }}
                onClick=${() => { const c = viewCenter(); placeAsset(a, { x: c.x - 120 + Math.random() * 40, y: c.y - 120 + Math.random() * 40 }); }}>
                ${a.type === 'videoout'
                  ? html`<video src=${a.data.src} muted preload="metadata" /><span className="badge"><${Film} size=${11} /></span>`
                  : html`<img src=${a.data.src} draggable=${false} />`}
                <input type="checkbox" checked=${!!picked[a.id]} onClick=${(e) => e.stopPropagation()}
                  onChange=${(e) => setPicked({ ...picked, [a.id]: e.target.checked })} />
              </div>`)}
            </div>
            ${assets.length > 0 && html`<div className="sb-actions sticky">
              <button disabled=${!pickedList.length} onClick=${() => batch(pickedList)}><${Download} size=${14} /> 下载选中 (${pickedList.length})</button>
              <button onClick=${() => batch(assets)}><${Download} size=${14} /> 全部下载</button>
            </div>`}
          </div>`}
    </aside>`;
}
