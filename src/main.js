import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ReactFlow, ReactFlowProvider, Background, BackgroundVariant, MiniMap, Controls, useReactFlow, SelectionMode,
} from '@xyflow/react';
import {
  MousePointer2, Hand, ImagePlus, MessageSquareText, Sparkles, LayoutGrid, Undo2, Redo2, Settings, Plus,
  Pencil, Trash2, X, Download, KeyRound, Search, Upload, Film, RefreshCw, Loader2, Cloud, CloudOff, Copy, CopyPlus, ClipboardPaste, Eye, EyeOff, Package,
} from 'lucide-react';
import { useStore, activeProfile, newProfile } from './store.js';
import { html, nodeTypes, promptBatchDuplicate } from './nodes.js';
import { fileToDataUrl, fetchAvailableModels, formatApiError } from './gemini.js';
import { Sidebar, placeAsset } from './sidebar.js';
import { downloadImageDirect, downloadImagesAsZip, guessExt, parseFileName, displayFileName } from './download.js';

const st = () => useStore.getState();
const isTyping = (t) => t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);

const isValidConnection = (c) => {
  const { nodes } = st();
  const src = nodes.find((n) => n.id === c.source);
  const tgt = nodes.find((n) => n.id === c.target);
  return !!src && !!tgt && c.source !== c.target && (tgt.type === 'generator' || tgt.type === 'videogen') && ['image', 'prompt', 'output'].includes(src.type);
};

/* ---------- 顶部栏 ---------- */
function TopBar() {
  const projects = useStore((s) => s.projects);
  const currentId = useStore((s) => s.currentId);
  const hasKey = useStore((s) => !!activeProfile(s.settings)?.apiKey);
  const canUndo = useStore((s) => s.past.length > 0);
  const canRedo = useStore((s) => s.future.length > 0);
  const syncStatus = useStore((s) => s.syncStatus);
  const syncError = useStore((s) => s.syncError);
  const cur = projects.find((p) => p.id === currentId);
  const syncLabel = { off: '云同步', ready: '云同步', syncing: '同步中…', ok: '已同步', error: '同步异常' }[syncStatus] || '云同步';
  return html`
    <div className="topbar">
      <div className="left">
        <div className="logo">◈ 电商AI画布</div>
        <select className="proj" value=${currentId || ''} onChange=${(e) => st().switchProject(e.target.value)}>
          ${projects.map((p) => html`<option key=${p.id} value=${p.id}>${p.name}</option>`)}
        </select>
        <button className="icon-btn" title="新建画布 (New canvas)" onClick=${() => st().createProject()}><${Plus} size=${16} /></button>
        <button className="icon-btn" title="重命名 (Rename)" onClick=${() => { const n = prompt('画布名称', cur?.name); if (n?.trim()) st().renameProject(currentId, n.trim()); }}><${Pencil} size=${15} /></button>
        <button className="icon-btn" title="删除画布 (Delete)" onClick=${() => { if (confirm(`确定删除画布「${cur?.name}」？此操作不可恢复。`)) st().deleteProject(currentId); }}><${Trash2} size=${15} /></button>
      </div>
      <div className="right">
        <button className="icon-btn" disabled=${!canUndo} title="撤销 (Undo) Ctrl+Z" onClick=${() => st().undo()}><${Undo2} size=${16} /></button>
        <button className="icon-btn" disabled=${!canRedo} title="重做 (Redo) Ctrl+Shift+Z" onClick=${() => st().redo()}><${Redo2} size=${16} /></button>
        <button className=${'pill sync-pill ' + syncStatus}
          title=${syncError || '点击打开云同步模式选择（纯本地优先，绝不自动覆盖）'}
          onClick=${() => st().setSyncModalOpen(true)}>
          ${syncStatus === 'syncing' ? html`<${Loader2} size=${14} className="spin" />` : syncStatus === 'off' ? html`<${CloudOff} size=${14} />` : html`<${Cloud} size=${14} />`}
          ${syncLabel}
        </button>
        <button className=${'pill' + (hasKey ? '' : ' warn')} onClick=${() => st().setSettingsOpen(true)}>
          <${Settings} size=${14} /> API 设置 ${!hasKey && html`<i className="dot" />`}
        </button>
      </div>
    </div>`;
}

/* ---------- 底部工具岛 ---------- */
function Dock({ center }) {
  const rf = useReactFlow();
  const tool = useStore((s) => s.tool);
  const add = (type) => {
    const p = center();
    const off = (Math.random() - 0.5) * 60;
    const size = { image: [240, 300], prompt: [300, 280], generator: [280, 280], videogen: [280, 200], videoout: [320, 260], output: [240, 240] }[type];
    st().addNode(type, { x: p.x - size[0] / 2 + off, y: p.y - size[1] / 2 + off });
  };
  const Btn = ({ icon: I, label, on, onClick }) => html`
    <button className=${'dock-btn' + (on ? ' on' : '')} onClick=${onClick}><${I} size=${19} /><span className="tip">${label}</span></button>`;
  return html`
    <div className="dock">
      <${Btn} icon=${MousePointer2} label="选择 / 框选 (Select)" on=${tool === 'select'} onClick=${() => st().setTool('select')} />
      <${Btn} icon=${Hand} label="抓手平移 (Hand)" on=${tool === 'hand'} onClick=${() => st().setTool('hand')} />
      <span className="sep" />
      <${Btn} icon=${ImagePlus} label="添加参考图" onClick=${() => add('image')} />
      <${Btn} icon=${MessageSquareText} label="添加提示词" onClick=${() => add('prompt')} />
      <${Btn} icon=${Sparkles} label="添加 AI 生图器" onClick=${() => add('generator')} />
      <${Btn} icon=${Film} label="添加 AI 生视频器" onClick=${() => add('videogen')} />
      <span className="sep" />
      <${Btn} icon=${LayoutGrid} label="一键自动整理排版" onClick=${() => { st().autoLayout(); setTimeout(() => rf.fitView({ duration: 500, padding: 0.2 }), 60); }} />
    </div>`;
}

/* ---------- 快捷创建菜单（对标 Mona：搜索 + 分组） ---------- */
function pickImages(cb) {
  const i = document.createElement('input');
  i.type = 'file'; i.accept = 'image/*'; i.multiple = true;
  i.onchange = () => cb([...i.files]);
  i.click();
}

function QuickMenu({ menu, onClose, addImages }) {
  const [q, setQ] = useState('');
  useEffect(() => { setQ(''); }, [menu]);
  useEffect(() => {
    if (!menu) return;
    const down = (e) => { if (!e.target.closest?.('.qmenu')) onClose(); };
    const key = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('pointerdown', down, true); window.removeEventListener('keydown', key); };
  }, [menu]);
  if (!menu) return null;
  const connected = !!menu.fromId;
  const groups = [
    ['添加节点', [
      { id: 'prompt', label: '提示词（文本）', icon: MessageSquareText, kw: 'prompt 文本 提示词 text', ok: false },
      { id: 'image', label: '参考图（空白）', icon: ImagePlus, kw: 'image 图片 参考图', ok: false },
      { id: 'generator', label: 'AI 生图器', icon: Sparkles, kw: 'generator 生图 ai 图片', ok: true },
      { id: 'videogen', label: 'AI 生视频器', icon: Film, kw: 'video 视频 生视频 veo sora kling', ok: true },
    ]],
    ['添加资源', [
      { id: 'upload', label: '上传图片', icon: Upload, kw: 'upload 上传 图片 素材', ok: false },
    ]],
  ];
  const run = (it) => {
    if (connected && !it.ok) return;
    const pos = { x: menu.fx, y: menu.fy - (connected ? 40 : 0) };
    if (it.id === 'upload') pickImages((files) => addImages(files, pos));
    else st().addNodeConnected(it.id, pos, menu.fromId);
    onClose();
  };
  const filtered = groups
    .map(([g, items]) => [g, items.filter((i) => !q.trim() || (i.label + i.kw).toLowerCase().includes(q.trim().toLowerCase()))])
    .filter(([, items]) => items.length);
  const x = Math.min(menu.x, innerWidth - 270);
  const y = Math.min(menu.y, innerHeight - 280);
  return html`
    <div className="qmenu" style=${{ left: x, top: y }} onContextMenu=${(e) => e.preventDefault()}>
      <div className="qsearch"><${Search} size=${14} />
        <input autoFocus value=${q} placeholder="搜索节点或素材…" onChange=${(e) => setQ(e.target.value)}
          onKeyDown=${(e) => {
            if (e.key !== 'Enter') return;
            const first = filtered.flatMap(([, i]) => i).find((i) => !connected || i.ok);
            if (first) run(first);
          }} />
      </div>
      <div className="qlist">
        ${filtered.map(([g, items]) => html`<div key=${g}>
          <div className="qgroup">${g}</div>
          ${items.map((it) => html`<button key=${it.id} disabled=${connected && !it.ok}
            title=${connected && !it.ok ? '连线只能接入 AI 生图器' : ''} onClick=${() => run(it)}>
            <${it.icon} size=${15} /> ${it.label}</button>`)}
        </div>`)}
        ${!filtered.length && html`<div className="qgroup">无匹配项</div>`}
      </div>
    </div>`;
}

/* ---------- 节点/选区右键菜单 ---------- */
function ContextMenu({ ctx, onClose }) {
  const hasClip = useStore((s) => !!s.clipboard?.nodes?.length);
  useEffect(() => {
    if (!ctx) return;
    const down = (e) => { if (!e.target.closest?.('.ctx-menu')) onClose(); };
    const key = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('pointerdown', down, true); window.removeEventListener('keydown', key); };
  }, [ctx]);
  if (!ctx) return null;
  const x = Math.min(ctx.x, innerWidth - 200);
  const y = Math.min(ctx.y, innerHeight - 220);
  return html`
    <div className="ctx-menu" style=${{ left: x, top: y }} onContextMenu=${(e) => e.preventDefault()}>
      <button onClick=${() => { st().copySelected(ctx.nodeId); onClose(); }}><${Copy} size=${14} /> 复制 <em>Ctrl+C</em></button>
      <button disabled=${!hasClip} onClick=${() => { st().pasteClipboard(); onClose(); }}><${ClipboardPaste} size=${14} /> 粘贴 <em>Ctrl+V</em></button>
      <button onClick=${() => { st().duplicateSelection(1, 'offset', ctx.nodeId); onClose(); }}><${Copy} size=${14} /> 快速副本 <em>Ctrl+D</em></button>
      <button onClick=${() => { onClose(); promptBatchDuplicate(ctx.nodeId); }}><${CopyPlus} size=${14} /> 批量复制 N 份…</button>
      <span className="ctx-sep" />
      <button className="danger" onClick=${() => { st().deleteSelection(ctx.nodeId); onClose(); }}><${Trash2} size=${14} /> 删除</button>
    </div>`;
}

/* ---------- 批量配对生图器弹窗（可选复用模板生图器参数） ---------- */
function PairModal({ open, onClose }) {
  const nodes = useStore((s) => s.nodes);
  const selImages = nodes.filter((n) => n.selected && n.type === 'image');
  const allGens = nodes.filter((n) => n.type === 'generator');
  const selGen = allGens.find((n) => n.selected);
  const [tplId, setTplId] = useState('');

  useEffect(() => {
    if (!open) return;
    if (selGen) setTplId(selGen.id);
    else {
      const withPrompt = [...allGens].reverse().find((g) => g.data?.prompt?.trim());
      setTplId(withPrompt?.id || '');
    }
  }, [open]);

  if (!open) return null;
  const tpl = allGens.find((g) => g.id === tplId);
  return html`
    <div className="modal-bg" onClick=${onClose}>
      <div className="modal" onClick=${(e) => e.stopPropagation()}>
        <h3><${Sparkles} size=${16} /> 批量配对生图器（${selImages.length} 张参考图）</h3>
        <div className="field">
          <span>参数模板来源（自动同步提示词、模型、比例与分辨率）</span>
          <select value=${tplId} onChange=${(e) => setTplId(e.target.value)}>
            <option value="">新建空白生图器（不复制参数）</option>
            ${allGens.map((g, i) => {
              const snippet = (g.data?.prompt || '').trim().slice(0, 24);
              const tag = g.selected ? '【已选中模板】' : '';
              return html`<option key=${g.id} value=${g.id}>${tag}生图器 #${i + 1} · ${g.data?.ratio || '1:1'} ${g.data?.size || '1K'}${snippet ? ' · ' + snippet : ''}</option>`;
            })}
          </select>
        </div>
        ${tpl && html`<div className="tpl-preview">
          <div><b>比例 / 分辨率 / 数量：</b>${tpl.data?.ratio || '1:1'} · ${tpl.data?.size || '1K'} · ${tpl.data?.count || 1} 张</div>
          <div><b>提示词：</b>${tpl.data?.prompt?.trim() || '（空）'}</div>
        </div>`}
        <p className="muted">将为每张选中的参考图在右侧创建一个全新、独立的 AI 生图器并自动连线，且不会携带任何旧缓存。</p>
        <div className="row">
          <button className="btn" onClick=${onClose}>取消</button>
          <button className="btn primary" onClick=${() => { st().batchPairGenerators(tplId || null); onClose(); }}>
            立即配对 (${selImages.length} 个)
          </button>
        </div>
      </div>
    </div>`;
}

/* ---------- 多选悬浮操作栏 ---------- */
function SelectionBar({ onOpenPair }) {
  const nodes = useStore((s) => s.nodes);
  const projects = useStore((s) => s.projects);
  const currentId = useStore((s) => s.currentId);
  const [zipping, setZipping] = useState(false);
  const sel = nodes.filter((n) => n.selected);
  const selImages = sel.filter((n) => n.type === 'image');
  const selOutputs = sel.filter((n) => n.type === 'output' && n.data?.src);
  const allGens = nodes.filter((n) => n.type === 'generator');
  if (sel.length < 2) return null;
  const curName = projects.find((p) => p.id === currentId)?.name || '画布';
  const handlePair = () => {
    if (!allGens.length) st().batchPairGenerators(null);
    else onOpenPair();
  };
  const handleZipSelected = async () => {
    if (!selOutputs.length || zipping) return;
    setZipping(true);
    try {
      const items = selOutputs.map((n) => ({
        id: n.id,
        src: n.data.src,
        fileName: displayFileName(n.data),
      }));
      await downloadImagesAsZip(items, `${curName}_选中结果图(${items.length}张).zip`);
    } catch (e) {
      alert('打包下载失败：' + (e.message || e));
    } finally {
      setZipping(false);
    }
  };
  return html`
    <div className="sel-bar">
      <span className="sel-cnt">已选 ${sel.length} 个节点</span>
      ${selImages.length > 0 && html`<button className="accent-btn" onClick=${handlePair} title="为每张选中的参考图在右侧生成全新生图器并连线">
        <${Sparkles} size=${14} /> 批量配对生图器 (${selImages.length})
      </button>`}
      ${selOutputs.length > 0 && html`<button className="accent-btn" disabled=${zipping} onClick=${handleZipSelected} title="将选中的结果图按各自文件名打包为 ZIP 原图下载">
        ${zipping ? html`<${Loader2} size=${14} className="spin" /> 打包中…` : html`<${Package} size=${14} /> 打包下载选中原图 (${selOutputs.length} 张)`}
      </button>`}
      <button onClick=${() => st().copySelected()} title="复制整组 (Ctrl+C)"><${Copy} size=${14} /> 复制</button>
      <button onClick=${() => st().duplicateSelection(1, 'offset')} title="快速副本 (Ctrl+D)"><${Copy} size=${14} /> 副本</button>
      <button onClick=${() => promptBatchDuplicate()} title="向下整齐排列批量复制多份"><${CopyPlus} size=${14} /> 批量复制</button>
      <button className="danger" onClick=${() => st().deleteSelection()}><${Trash2} size=${14} /> 删除</button>
    </div>`;
}

/* ---------- 画布 ---------- */
function Canvas() {
  const rf = useReactFlow();
  const nodes = useStore((s) => s.nodes);
  const edges = useStore((s) => s.edges);
  const tool = useStore((s) => s.tool);
  const viewport = React.useRef(st().viewport).current;
  const [menu, setMenu] = useState(null);
  const [ctx, setCtx] = useState(null);
  const [pairOpen, setPairOpen] = useState(false);
  const closeMenu = useCallback(() => setMenu(null), []);
  const closeCtx = useCallback(() => setCtx(null), []);
  const openMenu = (cx, cy, fromId) => {
    const p = rf.screenToFlowPosition({ x: cx, y: cy });
    setMenu({ x: cx, y: cy, fx: p.x, fy: p.y, fromId });
  };

  const center = useCallback(() => rf.screenToFlowPosition({ x: innerWidth / 2, y: innerHeight / 2 - 40 }), [rf]);

  const addImages = useCallback(async (files, pos) => {
    const imgs = [...(files || [])].filter((f) => f.type?.startsWith('image/'));
    if (!imgs.length) return;
    const items = await Promise.all(
      imgs.map(async (f) => {
        const { src, w, h } = await fileToDataUrl(f);
        return { src, w, h, name: f.name, role: '产品主体' };
      }),
    );
    st().addImageNodesGrid(items, pos);
  }, []);

  useEffect(() => {
    const onPaste = (e) => {
      if (isTyping(e.target)) return;
      const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
      if (files.length) {
        e.preventDefault();
        const c = center();
        addImages(files, { x: c.x - 120, y: c.y - 150 });
        return;
      }
      if (st().clipboard?.nodes?.length) {
        e.preventDefault();
        st().pasteClipboard();
      }
    };
    const onKey = (e) => {
      if (isTyping(e.target)) return;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? st().redo() : st().undo(); }
      else if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); st().redo(); }
      else if ((e.ctrlKey || e.metaKey) && k === 'a') { e.preventDefault(); st().onNodesChange(st().nodes.map((n) => ({ id: n.id, type: 'select', selected: true }))); }
      else if ((e.ctrlKey || e.metaKey) && k === 'c') {
        if (window.getSelection?.()?.toString()) return;
        if (st().copySelected() > 0) e.preventDefault();
      } else if ((e.ctrlKey || e.metaKey) && k === 'd') {
        e.preventDefault();
        st().duplicateSelection(1, 'offset');
      }
    };
    window.addEventListener('paste', onPaste);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('paste', onPaste); window.removeEventListener('keydown', onKey); };
  }, [center, addImages]);

  return html`
    <div className="canvas-wrap"
      onDoubleClick=${(e) => {
        if (!e.target.classList?.contains('react-flow__pane')) return;
        openMenu(e.clientX, e.clientY, null);
      }}
      onDragOver=${(e) => { if (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes('application/x-ecai-asset')) e.preventDefault(); }}
      onDrop=${(e) => {
        const assetId = e.dataTransfer.getData('application/x-ecai-asset');
        if (assetId) {
          e.preventDefault();
          const a = st().nodes.find((n) => n.id === assetId) || (st().cloudAssets || []).find((n) => n.id === assetId);
          const p = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
          if (a) placeAsset(a, { x: p.x - 120, y: p.y - 120 });
          return;
        }
        const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'));
        if (!files.length) return;
        e.preventDefault();
        addImages(files, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
      }}>
      <${ReactFlow}
        nodes=${nodes} edges=${edges} nodeTypes=${nodeTypes}
        onNodesChange=${st().onNodesChange} onEdgesChange=${st().onEdgesChange} onConnect=${st().onConnect}
        isValidConnection=${isValidConnection}
        onNodeDragStart=${() => st().snapshot()}
        onNodeContextMenu=${(e, node) => {
          e.preventDefault();
          setMenu(null);
          setCtx({ x: e.clientX, y: e.clientY, nodeId: node.id });
        }}
        onSelectionContextMenu=${(e) => {
          e.preventDefault();
          setMenu(null);
          setCtx({ x: e.clientX, y: e.clientY, nodeId: null });
        }}
        onConnectEnd=${(ev, cs) => {
          if (cs.isValid || cs.toNode || !cs.fromNode || cs.fromHandle?.type !== 'source') return;
          if (cs.fromNode.type === 'generator' || cs.fromNode.type === 'videogen') return;
          const pt = 'changedTouches' in ev ? ev.changedTouches[0] : ev;
          openMenu(pt.clientX, pt.clientY, cs.fromNode.id);
        }}
        onMoveEnd=${(_, vp) => st().setViewport(vp)}
        defaultViewport=${viewport}
        minZoom=${0.1} maxZoom=${3}
        snapToGrid snapGrid=${[20, 20]}
        panActivationKeyCode="Space"
        selectionOnDrag=${tool === 'select'}
        panOnDrag=${tool === 'hand' ? true : [1, 2]}
        selectionMode=${SelectionMode.Partial}
        multiSelectionKeyCode=${['Shift', 'Control', 'Meta']}
        deleteKeyCode=${['Backspace', 'Delete']}
        colorMode="dark"
        defaultEdgeOptions=${{ animated: true }}
        elevateEdgesOnSelect
        connectionRadius=${30}
        zoomOnDoubleClick=${false}
      >
        <${Background} variant=${BackgroundVariant.Dots} gap=${20} size=${1.4} color="#3a3f4b" />
        <${MiniMap} pannable zoomable maskColor="rgba(10,11,15,0.7)" nodeStrokeWidth=${3}
          nodeColor=${(n) => ({ image: '#38bdf8', prompt: '#a78bfa', generator: '#f472b6', output: '#34d399', videogen: '#fb923c', videoout: '#fb923c' }[n.type] || '#888')} />
        <${Controls} showInteractive=${false} position="bottom-left" />
      <//>
      ${!nodes.length && html`<div className="empty"><h2>开始你的电商创作</h2><p>点击下方工具岛添加节点，或直接拖拽 / 粘贴(Ctrl+V)图片到画布<br/>双击空白处也可以快速创建节点</p>
        <div className="quick-entries">
          <button onClick=${() => { const c = center(); st().addNode('generator', { x: c.x - 140, y: c.y - 140 }); }}><${Sparkles} size=${15} /> AI 生图</button>
          <button onClick=${() => { const c = center(); st().addNode('prompt', { x: c.x - 150, y: c.y - 140 }); }}><${MessageSquareText} size=${15} /> 提示词</button>
          <button onClick=${() => pickImages((files) => { const c = center(); addImages(files, { x: c.x - 120, y: c.y - 150 }); })}><${Upload} size=${15} /> 上传图片</button>
        </div></div>`}
      <${Dock} center=${center} />
      <${SelectionBar} onOpenPair=${() => setPairOpen(true)} />
      <${PairModal} open=${pairOpen} onClose=${() => setPairOpen(false)} />
      <${QuickMenu} menu=${menu} onClose=${closeMenu} addImages=${addImages} />
      <${ContextMenu} ctx=${ctx} onClose=${closeCtx} />
    </div>`;
}

/* ---------- 弹窗 ---------- */
function Lightbox() {
  const preview = useStore((s) => s.preview);
  const src = typeof preview === 'string' ? preview : preview?.src;
  const fname = typeof preview === 'object' ? preview?.fileName : '';
  useEffect(() => {
    const h = (e) => e.key === 'Escape' && st().setPreview(null);
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);
  if (!src) return null;
  return html`
    <div className="modal-bg lightbox" onClick=${() => st().setPreview(null)}>
      <img src=${src} onClick=${(e) => e.stopPropagation()} />
      <div className="lb-actions" onClick=${(e) => e.stopPropagation()}>
        <button className="pill" onClick=${() => downloadImageDirect(src, fname || `result.${guessExt(src, 'png')}`)}><${Download} size=${14} /> 下载原图</button>
        <button className="pill" onClick=${() => st().setPreview(null)}><${X} size=${14} /> 关闭 (Esc)</button>
      </div>
    </div>`;
}

function ChipList({ label, items, onChange, placeholder }) {
  const [v, setV] = useState('');
  const add = () => {
    const t = v.trim();
    if (t && !items.includes(t)) onChange([...items, t]);
    setV('');
  };
  return html`
    <div className="field"><span>${label}</span>
      <div className="chips">
        ${items.map((m) => html`<span className="chip" key=${m}>${m}<button onClick=${() => onChange(items.filter((x) => x !== m))}>×</button></span>`)}
        <input value=${v} placeholder=${placeholder} onChange=${(e) => setV(e.target.value)}
          onKeyDown=${(e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); } }} onBlur=${add} />
      </div>
    </div>`;
}

const fmtTime = (ts) => {
  if (!ts) return '无记录';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

function SyncModeModal() {
  const open = useStore((s) => s.syncModalOpen);
  const syncKey = useStore((s) => s.syncKey);
  const syncStatus = useStore((s) => s.syncStatus);
  const syncError = useStore((s) => s.syncError);
  const syncResult = useStore((s) => s.syncResult);
  const cloudPreview = useStore((s) => s.cloudPreview);
  const projects = useStore((s) => s.projects);
  const currentId = useStore((s) => s.currentId);
  const [pass, setPass] = useState(syncKey);
  const [showPass, setShowPass] = useState(false);
  const [activeAction, setActiveAction] = useState('');
  const [localStats, setLocalStats] = useState([]);
  const [selLocal, setSelLocal] = useState({});
  const [selCloud, setSelCloud] = useState({});

  const refreshLocalStats = useCallback(async (initSelect = false) => {
    const list = await st().getLocalProjectStats();
    setLocalStats(list);
    if (initSelect) {
      const cur = list.find((x) => x.isCurrent) || list[0];
      setSelLocal(cur ? { [cur.id]: true } : {});
    }
  }, []);

  useEffect(() => {
    if (open) {
      setPass(syncKey);
      setShowPass(false);
      setActiveAction('');
      refreshLocalStats(true);
    }
  }, [open, syncKey, refreshLocalStats]);

  useEffect(() => {
    if (open) refreshLocalStats(false);
  }, [projects, open, refreshLocalStats]);

  useEffect(() => {
    const cList = cloudPreview?.projects || [];
    if (!cList.length) {
      setSelCloud({});
      return;
    }
    setSelCloud((prev) => {
      const next = {};
      const hasPrev = Object.keys(prev).some((k) => prev[k] && cList.some((c) => c.id === k));
      cList.forEach((c) => { next[c.id] = hasPrev ? !!prev[c.id] : true; });
      return next;
    });
  }, [cloudPreview?.projects]);

  if (!open) return null;
  const busy = syncStatus === 'syncing';
  const close = () => !busy && st().setSyncModalOpen(false);
  const cleanPass = pass.trim();

  const localIds = localStats.filter((p) => selLocal[p.id]).map((p) => p.id);
  const cloudList = cloudPreview?.projects || [];
  const cloudIds = cloudList.filter((p) => selCloud[p.id]).map((p) => p.id);

  const runAction = async (mode, fn) => {
    if (!cleanPass) {
      alert('请先填写云同步空间口令');
      return;
    }
    setActiveAction(mode);
    try {
      await fn(cleanPass);
      await refreshLocalStats(false);
    } catch {
      // 错误信息已写入 store.syncError
    } finally {
      setActiveAction('');
    }
  };

  const handleDeleteCloud = async (ids, label) => {
    if (!ids.length) return;
    const ok = confirm(`确定从云端 Supabase 空间删除 ${label}？\n\n（仅删除云端副本，当前电脑本地画布不受任何影响）`);
    if (!ok) return;
    await runAction('delete-cloud', (k) => st().deleteCloudProjects(k, ids));
  };

  return html`
    <div className="modal-bg conflict-bg" onClick=${close}>
      <div className="modal sync-mode-modal wide-sync" onClick=${(e) => e.stopPropagation()}>
        <div className="sm-head">
          <h3><${Cloud} size=${18} style=${{ color: '#7dd3fc' }} /> 云同步中心（按画布精选同步 · 纯本地优先）</h3>
          <button className="icon-btn" disabled=${busy} title="关闭" onClick=${close}><${X} size=${15} /></button>
        </div>

        <div className="field">
          <span>云同步空间口令（多台电脑填同一口令）</span>
          <div className="key-row">
            <div className="pass-wrap">
              <input type=${showPass ? 'text' : 'password'} value=${pass}
                placeholder="输入空间口令（如 my-studio-2026）"
                onChange=${(e) => setPass(e.target.value)} />
              <button type="button" className="pass-eye"
                title=${showPass ? '隐藏口令' : '显示口令'}
                onClick=${() => setShowPass((v) => !v)}>
                ${showPass ? html`<${EyeOff} size=${15} />` : html`<${Eye} size=${15} />`}
              </button>
            </div>
            <button className="btn" disabled=${busy || !cleanPass}
              onClick=${() => { st().setSyncKey(cleanPass); st().peekCloudSummary(cleanPass); }}>
              <${RefreshCw} size=${13} /> 读取云端列表
            </button>
          </div>
        </div>

        <div className="conflict-cards sync-pick-grid">
          <div className="conflict-card local">
            <div className="cc-head">
              <div className="cc-title">当前本地画布（已选 ${localIds.length}/${localStats.length}）</div>
              <div className="cc-quick">
                <button className="mini-pill" onClick=${() => setSelLocal(Object.fromEntries(localStats.map((p) => [p.id, true])))}>全选</button>
                <button className="mini-pill" onClick=${() => setSelLocal({})}>取消全选</button>
                <button className="mini-pill" onClick=${() => setSelLocal(currentId ? { [currentId]: true } : {})}>仅选当前</button>
              </div>
            </div>
            <div className="sync-proj-list">
              ${localStats.map((p) => html`<label key=${p.id} className=${'sync-proj-row' + (selLocal[p.id] ? ' on' : '')}>
                <input type="checkbox" checked=${!!selLocal[p.id]}
                  onChange=${(e) => setSelLocal({ ...selLocal, [p.id]: e.target.checked })} />
                <span className="sp-main">
                  <span className="sp-name" title=${p.name}>${p.name}${p.isCurrent ? html`<em className="sp-cur">当前</em>` : ''}</span>
                  <span className="sp-meta">${p.nodeCount} 节点 · ${fmtTime(p.updatedAt)}</span>
                </span>
              </label>`)}
            </div>
          </div>

          <div className="conflict-card cloud">
            <div className="cc-head">
              <div className="cc-title">云端 Supabase 空间${cloudList.length ? `（已选 ${cloudIds.length}/${cloudList.length}）` : ''}</div>
              ${cloudList.length > 0 && html`<div className="cc-quick">
                <button className="mini-pill" onClick=${() => setSelCloud(Object.fromEntries(cloudList.map((p) => [p.id, true])))}>全选</button>
                <button className="mini-pill" onClick=${() => setSelCloud({})}>取消全选</button>
                <button className="mini-pill danger" disabled=${busy || !cloudIds.length}
                  onClick=${() => handleDeleteCloud(cloudIds, `选中的 ${cloudIds.length} 个云端画布`)}>删除选中 (${cloudIds.length})</button>
              </div>`}
            </div>
            ${!cleanPass
              ? html`<div className="cc-time">填写口令并点击「读取云端列表」查看云端画布</div>`
              : cloudPreview?.loading
                ? html`<div className="cc-time"><${Loader2} size=${12} className="spin" style=${{ verticalAlign: '-2px', marginRight: 4 }} />正在读取云端画布列表…</div>`
                : cloudPreview?.error
                  ? html`<div className="cc-time" style=${{ color: '#fca5a5' }}>读取失败：${cloudPreview.error}</div>`
                  : cloudList.length > 0
                    ? html`<div className="sync-proj-list">
                        ${cloudList.map((p) => html`<div key=${p.id} className=${'sync-proj-row' + (selCloud[p.id] ? ' on' : '')}
                          onClick=${() => setSelCloud({ ...selCloud, [p.id]: !selCloud[p.id] })}>
                          <input type="checkbox" checked=${!!selCloud[p.id]} onClick=${(e) => e.stopPropagation()}
                            onChange=${(e) => setSelCloud({ ...selCloud, [p.id]: e.target.checked })} />
                          <span className="sp-main">
                            <span className="sp-name" title=${p.name}>${p.name}</span>
                            <span className="sp-meta">${p.nodeCount} 节点 · ${fmtTime(p.updatedAt)}</span>
                          </span>
                          <button className="sp-del" disabled=${busy} title="仅从云端删除此画布"
                            onClick=${(e) => { e.stopPropagation(); handleDeleteCloud([p.id], `云端画布「${p.name}」`); }}>
                            <${Trash2} size=${13} />
                          </button>
                        </div>`)}
                      </div>`
                    : cloudPreview
                      ? html`<div className="cc-time">云端空间暂无画布，可在左侧勾选本地画布点击上传</div>`
                      : html`<div className="cc-time">点击「读取云端列表」查看并管理云端画布</div>`}
          </div>
        </div>

        <div className="sm-upload-bar">
          <div className="sm-upload-txt">
            <b>精选增量上传（Upsert）：</b>仅上传左侧勾选的画布，保留云端已有其他画布不被清空；若云端同 ID 节点更多将先弹窗提醒。
          </div>
          <button className="btn primary" disabled=${busy || !cleanPass || !localIds.length}
            onClick=${() => runAction('upload', (k) => st().syncUploadLocalToCloud(k, localIds))}>
            ${activeAction === 'upload' ? html`<${Loader2} size=${14} className="spin" /> 上传中…` : html`<${Upload} size=${14} /> 仅将勾选的本地画布上传到云端 (${localIds.length} 个)`}
          </button>
        </div>

        <div className="sm-options">
          <div className="sm-opt">
            <div className="sm-opt-body">
              <div className="sm-opt-title">拉取勾选云端画布为独立新画布（不覆盖本地）</div>
              <div className="sm-opt-desc">
                仅将右侧勾选的云端画布生成新 ID 并加 <code>[云端] </code> 前缀追加到本地列表，本地原有画布 100% 不改动。
              </div>
            </div>
            <button className="btn accent sm-opt-btn" disabled=${busy || !cleanPass || (cloudList.length > 0 && !cloudIds.length)}
              onClick=${() => runAction('independent', (k) => st().syncPullAsIndependent(k, cloudList.length ? cloudIds : null))}>
              ${activeAction === 'independent' ? html`<${Loader2} size=${14} className="spin" /> 拉取中…` : `拉取勾选为独立画布${cloudList.length ? ` (${cloudIds.length})` : ''}`}
            </button>
          </div>

          <div className="sm-opt">
            <div className="sm-opt-body">
              <div className="sm-opt-title">双向合并勾选画布（零丢失）</div>
              <div className="sm-opt-desc">
                仅合并左右两侧勾选的画布；未勾选的废画布不会上传也不会被拉取，同 ID 差异自动另存 <code>[备份副本]</code>。
              </div>
            </div>
            <button className="btn sm-opt-btn" disabled=${busy || !cleanPass || (!localIds.length && !cloudIds.length)}
              onClick=${() => runAction('merge', (k) => st().syncMergeBidirectional(k, { localIds, cloudIds: cloudList.length ? cloudIds : null }))}>
              ${activeAction === 'merge' ? html`<${Loader2} size=${14} className="spin" /> 合并中…` : '双向合并勾选画布'}
            </button>
          </div>
        </div>

        ${syncResult?.text && html`<div className="ok-msg">${syncResult.text}</div>`}
        ${syncError && html`<div className="err">同步提示：${syncError}</div>`}

        <div className="row" style=${{ alignItems: 'center' }}>
          <span className="muted" style=${{ fontSize: 11.5 }}>写入本地前自动备份快照（最近 5 份），随时可在「API 设置」一键还原。</span>
          <span className="grow" />
          <button className="btn" disabled=${busy} onClick=${close}>关闭</button>
        </div>
      </div>
    </div>`;
}

function SettingsModal() {
  const open = useStore((s) => s.settingsOpen);
  const settings = useStore((s) => s.settings);
  const syncKey = useStore((s) => s.syncKey);
  const syncStatus = useStore((s) => s.syncStatus);
  const syncError = useStore((s) => s.syncError);
  const localBackups = useStore((s) => s.localBackups);
  const [f, setF] = useState(settings);
  const [sel, setSel] = useState(settings.activeId);
  const [pass, setPass] = useState(syncKey);
  const [showPass, setShowPass] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkMsg, setCheckMsg] = useState(null);
  const [backupOpen, setBackupOpen] = useState(false);
  const [restoringId, setRestoringId] = useState('');
  const [backupMsg, setBackupMsg] = useState(null);
  useEffect(() => {
    if (open) {
      setF(settings);
      setSel(settings.activeId);
      setPass(syncKey);
      setShowPass(false);
      setCheckMsg(null);
      setBackupOpen(false);
      setRestoringId('');
      setBackupMsg(null);
      st().refreshLocalBackups().catch(() => {});
    }
  }, [open]);
  useEffect(() => { if (open) setF(settings); }, [settings]);
  if (!open) return null;
  const close = () => st().setSettingsOpen(false);
  const p = f.profiles.find((x) => x.id === sel) || f.profiles[0];
  const patch = (o) => setF({ ...f, profiles: f.profiles.map((x) => (x.id === p.id ? { ...x, ...o } : x)) });
  const setTextModels = (textModels) =>
    patch({ textModels, textModel: textModels.includes(p.textModel) ? p.textModel : textModels[0] || '' });
  const addProfile = () => {
    const np = newProfile({ name: `配置 ${f.profiles.length + 1}`, protocol: 'openai', videoModels: [] });
    setF({ ...f, profiles: [...f.profiles, np] });
    setSel(np.id);
    setCheckMsg(null);
  };
  const delProfile = () => {
    if (f.profiles.length < 2) return alert('至少保留一个配置');
    const profiles = f.profiles.filter((x) => x.id !== p.id);
    setF({ ...f, profiles, activeId: f.activeId === p.id ? profiles[0].id : f.activeId });
    setSel(profiles[0].id);
    setCheckMsg(null);
  };
  const detectModels = async () => {
    setChecking(true);
    setCheckMsg(null);
    try {
      const { imageModels, videoModels, total } = await fetchAvailableModels(p);
      const nextImg = [...new Set([...(p.imageModels || []), ...imageModels])];
      const nextVid = [...new Set([...(p.videoModels || []).filter((m) => m !== 'veo-2.0-generate-001'), ...videoModels])];
      patch({ imageModels: nextImg, videoModels: nextVid });
      const hint = videoModels.length === 0 ? '（未检测到可用视频模型，当前 Key/地区可能暂未开放 Veo 权限）' : '';
      setCheckMsg({ ok: true, text: `共扫描 ${total} 个模型：新增/匹配 ${imageModels.length} 个图像模型、${videoModels.length} 个视频模型${hint}` });
    } catch (e) {
      setCheckMsg({ ok: false, text: formatApiError(e, 'general') });
    } finally {
      setChecking(false);
    }
  };
  const handleRestoreBackup = async (target) => {
    if (!target) return;
    const names = (target.summary?.projectNames || []).join('、') || target.summary?.currentName || '未命名画布';
    const ok = confirm(
      `确定一键还原以下同步前本地快照？\n\n备份时间：${fmtTime(target.createdAt)}\n画布项目：${names}\n统计信息：${target.summary?.projectCount || 0} 个画布，共 ${target.summary?.totalNodes || 0} 个节点${target.hasSettings ? '（含 API 配置）' : ''}\n备份说明：${target.reason}\n\n（还原前系统也会自动备份当前的本地状态，防止误操作）`,
    );
    if (!ok) return;
    setRestoringId(target.id);
    setBackupMsg(null);
    try {
      await st().restoreLocalBackup(target.id);
      setBackupMsg({
        ok: true,
        text: `已还原 ${fmtTime(target.createdAt)} 的本地备份（${target.summary?.projectCount || 0} 个画布、${target.summary?.totalNodes || 0} 个节点）。当前为纯本地优先模式，绝不会被云端自动覆盖。`,
      });
    } catch (e) {
      setBackupMsg({ ok: false, text: '还原失败：' + (e.message || e) });
    } finally {
      setRestoringId('');
    }
  };
  const isOpenAI = p.protocol === 'openai';
  return html`
    <div className="modal-bg" onClick=${close}>
      <div className="modal wide" onClick=${(e) => e.stopPropagation()}>
        <h3><${KeyRound} size=${16} /> API 配置中心</h3>
        <div className="sync-box">
          <div className="field">
            <span><${Cloud} size=${13} style=${{ verticalAlign: '-2px', marginRight: 4 }} />云同步空间口令（纯本地优先：绝不自动拉取覆盖，点击顶部「云同步」手动选择同步模式）</span>
            <div className="key-row">
              <div className="pass-wrap">
                <input type=${showPass ? 'text' : 'password'} value=${pass} placeholder="自定义口令（如 my-studio-2026，留空则仅本地保存）"
                  onChange=${(e) => setPass(e.target.value)} />
                <button type="button" className="pass-eye"
                  title=${showPass ? '隐藏口令' : '显示口令'}
                  aria-label=${showPass ? '隐藏口令' : '显示口令'}
                  aria-pressed=${showPass}
                  onClick=${() => setShowPass((v) => !v)}>
                  ${showPass ? html`<${EyeOff} size=${15} />` : html`<${Eye} size=${15} />`}
                </button>
              </div>
              <button className="btn accent" disabled=${syncStatus === 'syncing'}
                onClick=${() => { st().setSyncKey(pass); close(); st().setSyncModalOpen(true); }}>
                <${Cloud} size=${14} /> 打开同步选项
              </button>
            </div>
            ${(syncStatus === 'ready' || syncStatus === 'ok') && html`<div className="ok-msg">已配置云同步口令（纯本地优先模式）：刷新页面与平时编辑仅保存本地，点击顶部「云同步」可手动二选一同步或单向备份上传。</div>`}
            ${syncStatus === 'error' && html`<div className="err">云同步提示：${syncError}</div>`}
          </div>
          <div className="field backup-row">
            <div className="backup-head">
              <span>同步前本地快照保护（每次云端拉取写入前自动备份 meta、settings 与全部 p:* 至 localStorage，最多保留最近 5 份）</span>
              <button className="btn" onClick=${async () => {
                if (!backupOpen) await st().refreshLocalBackups().catch(() => {});
                setBackupOpen((v) => !v);
              }}>
                <${Undo2} size=${14} /> 恢复同步前本地备份 ${localBackups?.length ? `(${localBackups.length}/5)` : ''}
              </button>
            </div>
            ${backupOpen && html`
              <div className="backup-list">
                ${!localBackups?.length
                  ? html`<div className="backup-empty">暂无同步前本地备份快照（下次从云端拉取写入本地前将自动生成）</div>`
                  : localBackups.map((b, idx) => html`
                      <div key=${b.id} className="backup-item">
                        <div className="bi-info">
                          <div className="bi-top">
                            <b>${fmtTime(b.createdAt)}</b>
                            ${idx === 0 && html`<span className="bi-badge">最新</span>`}
                            <span className="bi-stat">${b.summary?.projectCount || 0} 画布 · ${b.summary?.totalNodes || 0} 节点</span>
                          </div>
                          <div className="bi-names" title=${(b.summary?.projectNames || []).join('、')}>
                            项目：${(b.summary?.projectNames || []).join('、') || b.summary?.currentName || '未命名画布'}
                          </div>
                          <div className="bi-reason">${b.reason}${b.hasSettings ? ' · 含 API 配置' : ''}</div>
                        </div>
                        <button className="btn accent" disabled=${!!restoringId} onClick=${() => handleRestoreBackup(b)}>
                          ${restoringId === b.id ? html`<${Loader2} size=${13} className="spin" /> 还原中…` : '一键还原'}
                        </button>
                      </div>
                    `)}
              </div>`}
            ${backupMsg && html`<div className=${backupMsg.ok ? 'ok-msg' : 'err'}>${backupMsg.text}</div>`}
          </div>
        </div>
        <div className="cfg">
          <div className="cfg-list">
            ${f.profiles.map((x) => html`<button key=${x.id} className=${x.id === p.id ? 'on' : ''} onClick=${() => { setSel(x.id); setCheckMsg(null); }}>
              ${x.name}${x.id === f.activeId ? html`<i title="提示词扩写使用此配置">★</i>` : ''}</button>`)}
            <button className="add" onClick=${addProfile}>+ 新增配置</button>
          </div>
          <div className="cfg-form">
            <div className="field"><span>配置名称</span><input value=${p.name} onChange=${(e) => patch({ name: e.target.value })} /></div>
            <div className="field"><span>服务商 / 接口类型</span>
              <select value=${p.protocol} onChange=${(e) => patch({ protocol: e.target.value })}>
                <option value="gemini">Google Gemini 官方原生格式</option>
                <option value="openai">OpenAI 兼容格式（API 聚合 / 中转站）</option>
              </select></div>
            <div className="field"><span>接口地址 Base URL（留空 = 官方地址）</span>
              <input value=${p.baseUrl} placeholder=${isOpenAI ? '默认 https://api.openai.com/v1；中转站如 https://xxx.com/v1' : '默认 https://generativelanguage.googleapis.com'}
                onChange=${(e) => patch({ baseUrl: e.target.value })} /></div>
            <div className="field"><span>API Key</span>
              <div className="key-row">
                <input type="password" value=${p.apiKey} placeholder="sk-... / AIza..." onChange=${(e) => patch({ apiKey: e.target.value.trim() })} />
                <button className="btn accent" disabled=${checking} onClick=${detectModels}>
                  ${checking ? html`<${Loader2} size=${14} className="spin" /> 检测中…` : html`<${RefreshCw} size=${14} /> 检测可用模型`}
                </button>
              </div>
              ${checkMsg && html`<div className=${checkMsg.ok ? 'ok-msg' : 'err'}>${checkMsg.text}</div>`}
            </div>
            ${isOpenAI && html`<div className="field"><span>图像接口模式</span>
              <select value=${p.imageMode} onChange=${(e) => patch({ imageMode: e.target.value })}>
                <option value="images">图像接口 /images/generations（文生图与参考图均走此接口）</option>
                <option value="chat">对话接口 /chat/completions（返回图片，如 nano-banana 类中转）</option>
              </select></div>`}
            <${ChipList} label="图像模型名称（回车添加，可在生图节点下拉切换）" items=${p.imageModels}
              onChange=${(imageModels) => patch({ imageModels })} placeholder="如 gemini-2.5-flash-image、flux-pro、jimeng" />
            <${ChipList} label="视频模型名称（AI 生视频器使用，如 veo-3.0-generate-preview、veo-3.0-fast-generate-preview、sora-2）" items=${p.videoModels || []}
              onChange=${(videoModels) => patch({ videoModels })} placeholder="输入后回车添加" />
            <${ChipList} label="文本模型名称（用于提示词扩写 / 优化）" items=${p.textModels}
              onChange=${setTextModels} placeholder="如 gemini-2.5-flash、gpt-4o-mini" />
            ${p.textModels.length > 1 && html`<div className="field"><span>默认文本模型</span>
              <select value=${p.textModel} onChange=${(e) => patch({ textModel: e.target.value })}>
                ${p.textModels.map((m) => html`<option key=${m}>${m}</option>`)}</select></div>`}
            <div className="row left">
              <label className="inline"><input type="radio" checked=${f.activeId === p.id} onChange=${() => setF({ ...f, activeId: p.id })} /> 提示词扩写使用此配置</label>
              <span className="grow" /><button className="btn" onClick=${delProfile}>删除此配置</button>
            </div>
          </div>
        </div>
        <p className="muted">本地数据保存在浏览器 IndexedDB / localStorage（纯本地优先、离线可用）；填写「云同步空间口令」后点击顶部「云同步」按钮可按需手动同步至 Supabase。</p>
        <div className="row">
          <button className="btn" onClick=${close}>取消</button>
          <button className="btn primary" onClick=${() => {
            st().saveSettings(f);
            if (pass.trim() !== syncKey) st().setSyncKey(pass);
            close();
          }}>保存</button>
        </div>
      </div>
    </div>`;
}

function App() {
  const ready = useStore((s) => s.ready);
  const currentId = useStore((s) => s.currentId);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  useEffect(() => { document.body.classList.toggle('has-sidebar', sidebarOpen); }, [sidebarOpen]);
  useEffect(() => { st().init(); }, []);
  return html`
    <${TopBar} />
    ${ready
      ? html`<${ReactFlowProvider} key=${currentId}><${Canvas} /><//>`
      : html`<div className="boot">加载中…</div>`}
    <${Lightbox} /><${SettingsModal} /><${SyncModeModal} /><${Sidebar} />`;
}

createRoot(document.getElementById('root')).render(html`<${App} />`);
