import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ReactFlow, ReactFlowProvider, Background, BackgroundVariant, MiniMap, Controls, useReactFlow, SelectionMode,
} from '@xyflow/react';
import {
  MousePointer2, Hand, ImagePlus, MessageSquareText, Sparkles, LayoutGrid, Undo2, Redo2, Settings, Plus,
  Pencil, Trash2, X, Download, KeyRound, Search, Upload, Film, RefreshCw, Loader2, Cloud, CloudOff, Copy, CopyPlus, ClipboardPaste, Eye, EyeOff,
} from 'lucide-react';
import { useStore, activeProfile, newProfile } from './store.js';
import { html, nodeTypes, promptBatchDuplicate } from './nodes.js';
import { fileToDataUrl, fetchAvailableModels, formatApiError } from './gemini.js';
import { Sidebar, placeAsset } from './sidebar.js';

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
  const syncLabel = { off: '云同步', syncing: '同步中…', ok: '已同步', error: '同步异常' }[syncStatus] || '云同步';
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
          title=${syncError || (syncStatus === 'off' ? '点击设置云同步空间口令' : '点击立即与云端同步')}
          onClick=${() => (syncStatus === 'off' ? st().setSettingsOpen(true) : st().syncFromCloud())}>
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

/* ---------- 多选悬浮操作栏 ---------- */
function SelectionBar() {
  const selCount = useStore((s) => s.nodes.filter((n) => n.selected).length);
  if (selCount < 2) return null;
  return html`
    <div className="sel-bar">
      <span className="sel-cnt">已选 ${selCount} 个节点</span>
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
  const closeMenu = useCallback(() => setMenu(null), []);
  const closeCtx = useCallback(() => setCtx(null), []);
  const openMenu = (cx, cy, fromId) => {
    const p = rf.screenToFlowPosition({ x: cx, y: cy });
    setMenu({ x: cx, y: cy, fx: p.x, fy: p.y, fromId });
  };

  const center = useCallback(() => rf.screenToFlowPosition({ x: innerWidth / 2, y: innerHeight / 2 - 40 }), [rf]);

  const addImages = useCallback(async (files, pos) => {
    let i = 0;
    for (const f of files) {
      const { src, w, h } = await fileToDataUrl(f);
      const width = 240;
      const height = w && h ? Math.min(520, Math.max(200, Math.round((width * h) / w) + 90)) : 300;
      st().addNode('image', { x: pos.x + i * 30, y: pos.y + i * 30 }, { src, name: f.name }, { width, height });
      i++;
    }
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
          const a = st().nodes.find((n) => n.id === assetId);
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
      <${SelectionBar} />
      <${QuickMenu} menu=${menu} onClose=${closeMenu} addImages=${addImages} />
      <${ContextMenu} ctx=${ctx} onClose=${closeCtx} />
    </div>`;
}

/* ---------- 弹窗 ---------- */
function Lightbox() {
  const src = useStore((s) => s.preview);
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
        <a className="pill" href=${src} download="result.png"><${Download} size=${14} /> 下载原图</a>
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

function SettingsModal() {
  const open = useStore((s) => s.settingsOpen);
  const settings = useStore((s) => s.settings);
  const syncKey = useStore((s) => s.syncKey);
  const syncStatus = useStore((s) => s.syncStatus);
  const syncError = useStore((s) => s.syncError);
  const [f, setF] = useState(settings);
  const [sel, setSel] = useState(settings.activeId);
  const [pass, setPass] = useState(syncKey);
  const [showPass, setShowPass] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkMsg, setCheckMsg] = useState(null);
  useEffect(() => { if (open) { setF(settings); setSel(settings.activeId); setPass(syncKey); setShowPass(false); setCheckMsg(null); } }, [open]);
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
  const isOpenAI = p.protocol === 'openai';
  return html`
    <div className="modal-bg" onClick=${close}>
      <div className="modal wide" onClick=${(e) => e.stopPropagation()}>
        <h3><${KeyRound} size=${16} /> API 配置中心</h3>
        <div className="sync-box">
          <div className="field">
            <span><${Cloud} size=${13} style=${{ verticalAlign: '-2px', marginRight: 4 }} />云同步空间口令（多台电脑填同一个口令，自动双向同步画布、图片与 API 密钥）</span>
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
                onClick=${async () => { await st().setSyncKey(pass); }}>
                ${syncStatus === 'syncing' ? html`<${Loader2} size=${14} className="spin" /> 同步中…` : html`<${Cloud} size=${14} /> 立即同步`}
              </button>
            </div>
            ${syncStatus === 'ok' && html`<div className="ok-msg">云同步已开启：画布记录、图片/视频资产与 API 密钥将自动双向同步至 Supabase。</div>`}
            ${syncStatus === 'error' && html`<div className="err">云同步异常：${syncError}</div>`}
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
        <p className="muted">本地数据保存在浏览器 IndexedDB / localStorage（离线可用）；填写「云同步空间口令」后将自动加密隔离并同步至你的 Supabase 项目。</p>
        <div className="row">
          <button className="btn" onClick=${close}>取消</button>
          <button className="btn primary" onClick=${async () => {
            st().saveSettings(f);
            if (pass.trim() !== syncKey) await st().setSyncKey(pass);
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
    <${Lightbox} /><${SettingsModal} /><${Sidebar} />`;
}

createRoot(document.getElementById('root')).render(html`<${App} />`);
