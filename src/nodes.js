import React, { useEffect, useRef, useState } from 'react';
import htm from 'htm';
import { Handle, Position, NodeResizeControl, NodeToolbar } from '@xyflow/react';
import {
  ImagePlus, MessageSquareText, Sparkles, Wand2, Download, Maximize2, Loader2, Image as ImageIcon, CornerDownRight, ArrowUp, Upload, Copy, CopyPlus, Trash2, Film,
} from 'lucide-react';
import { useStore, imageModelOptions, resolveImageRef, videoModelOptions, resolveVideoRef } from './store.js';
import { fileToDataUrl, supportsImageSize } from './gemini.js';
import { downloadImageDirect, guessExt, parseFileName, displayFileName } from './download.js';

export const html = htm.bind(React.createElement);

const st = () => useStore.getState();

const ROLES = ['产品主体', '风格参考', '场景/背景参考', '构图参考', '模特/人物参考', 'Logo/包装细节'];
const TAGS = ['极简商业棚拍', '自然阳光桌面', '高级感微距细节', '纯白背景电商主图', '高端杂志质感', '节日促销氛围', '生活方式场景'];
const RATIOS = ['1:1', '3:4', '4:3', '9:16', '16:9'];

const Head = ({ icon: Icon, title, color, children }) => html`
  <div className="nhead" style=${{ '--c': color }}>
    <span className="nicon"><${Icon} size=${14} /></span><span className="ntitle">${title}</span>${children}
  </div>`;

/* ---------- 中文输入法（IME）安全输入框：拼写期间不触发全局 store 更新与重渲染 ---------- */
function ImeField({ as = 'textarea', value = '', onCommit, onFocus, ...props }) {
  const elRef = useRef(null);
  const composing = useRef(false);
  const lastSynced = useRef(value ?? '');

  useEffect(() => {
    const ext = value ?? '';
    const el = elRef.current;
    if (!el || composing.current) return;
    if (ext !== lastSynced.current) {
      lastSynced.current = ext;
      if (el.value !== ext) el.value = ext;
    }
  }, [value]);

  const commit = (v) => {
    lastSynced.current = v;
    onCommit?.(v);
  };

  return html`<${as}
    ref=${elRef}
    ...${props}
    defaultValue=${value ?? ''}
    onFocus=${(e) => onFocus?.(e)}
    onCompositionStart=${() => { composing.current = true; }}
    onCompositionEnd=${(e) => {
      composing.current = false;
      commit(e.target.value);
    }}
    onChange=${(e) => {
      if (composing.current || e.nativeEvent?.isComposing) return;
      commit(e.target.value);
    }}
    onBlur=${(e) => {
      composing.current = false;
      const v = e.target.value;
      if (v !== lastSynced.current) commit(v);
    }}
    onKeyDown=${(e) => {
      e.stopPropagation();
    }}
  />`;
}

/* ---------- 可双击编辑的文件名标签 ---------- */
function EditableFileName({ id, data, placeholder = '双击命名' }) {
  const [editing, setEditing] = useState(false);
  const inputRef = useRef(null);
  const current = displayFileName(data);
  const start = (e) => {
    e.stopPropagation();
    setEditing(true);
  };
  const commit = () => {
    const trimmed = (inputRef.current?.value || '').trim();
    setEditing(false);
    if (trimmed !== current) {
      st().updateNodeData(id, parseFileName(trimmed), true);
    }
  };
  if (editing) {
    return html`<input ref=${inputRef} className="fname-input nodrag" autoFocus defaultValue=${current} placeholder="输入文件名"
      onClick=${(e) => e.stopPropagation()}
      onBlur=${commit}
      onKeyDown=${(e) => {
        e.stopPropagation();
        if (e.nativeEvent?.isComposing) return;
        if (e.key === 'Enter') commit();
        else if (e.key === 'Escape') setEditing(false);
      }} />`;
  }
  return html`<span className=${'fname-tag nodrag' + (current ? '' : ' muted')}
    title=${current ? `${current}（双击修改名称）` : '双击手动命名'}
    onDoubleClick=${start}>${current || placeholder}</span>`;
}

/* ---------- 参考图节点 ---------- */
export function ImageNode({ id, data, selected }) {
  const ref = useRef();
  const down = useRef([0, 0]);
  const [over, setOver] = useState(false);
  const load = async (file) => {
    if (!file || !file.type.startsWith('image/')) return;
    const { src } = await fileToDataUrl(file);
    st().updateNodeData(id, { src, ...parseFileName(file.name) }, true);
  };
  return html`
    <div className=${'node image-node' + (selected ? ' sel' : '') + (over ? ' over' : '')}
      onDragOver=${(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.stopPropagation(); setOver(true); } }}
      onDragLeave=${() => setOver(false)}
      onDrop=${(e) => { e.preventDefault(); e.stopPropagation(); setOver(false); load(e.dataTransfer.files[0]); }}>
      ${selected && html`<${NodeResizeControl} position="bottom-right" minWidth=${160} minHeight=${180} className="resize-ctl"
        onResizeStart=${() => st().snapshot()}><span className="resize-grip" /><//>`}
      <${Head} icon=${ImagePlus} title="参考图" color="#38bdf8">
        ${(data.src || displayFileName(data)) && html`<${EditableFileName} id=${id} data=${data} />`}
      <//>
      <div className="img-area"
        onPointerDown=${(e) => { down.current = [e.clientX, e.clientY]; }}
        onClick=${(e) => { const [x, y] = down.current; if (Math.hypot(e.clientX - x, e.clientY - y) < 5) ref.current.click(); }}>
        ${data.src
          ? html`<img src=${data.src} draggable=${false} />`
          : html`<div className="placeholder"><${ImageIcon} size=${28} /><span>拖拽 / 粘贴 / 点击上传</span></div>`}
        <input ref=${ref} type="file" accept="image/*" hidden onChange=${(e) => { load(e.target.files[0]); e.target.value = ''; }} />
      </div>
      <div className="foot nodrag">
        <span>用途</span>
        <${ImeField} as="input" list="roles" value=${data.role || ''} placeholder="标注用途"
          onFocus=${() => st().snapshot()}
          onCommit=${(role) => st().updateNodeData(id, { role })} />
        <datalist id="roles">${ROLES.map((r) => html`<option key=${r} value=${r} />`)}</datalist>
      </div>
      <${Handle} type="source" position=${Position.Right} />
    </div>`;
}

/* ---------- 提示词节点 ---------- */
export function PromptNode({ id, data, selected }) {
  return html`
    <div className=${'node prompt-node' + (selected ? ' sel' : '')}>
      <${Head} icon=${MessageSquareText} title="提示词" color="#a78bfa" />
      <div className="body nodrag nowheel">
        <${ImeField} as="textarea" rows=${5} value=${data.text || ''} placeholder="输入中文或英文描述，例如：一瓶精华液放在大理石台面上…"
          onFocus=${() => st().snapshot()}
          onCommit=${(text) => st().updateNodeData(id, { text, error: '' })} />
        <div className="tags">
          ${TAGS.map((t) => html`<button key=${t} className="tag"
            onClick=${() => st().updateNodeData(id, { text: (data.text ? data.text.replace(/[，,\s]*$/, '') + '，' : '') + t }, true)}>${t}</button>`)}
        </div>
        <button className="btn accent" disabled=${data.busy} onClick=${() => st().expandPromptNode(id)}>
          ${data.busy ? html`<${Loader2} size=${14} className="spin" /> 扩写中…` : html`<${Wand2} size=${14} /> AI 扩写为专业生图提示词`}
        </button>
        ${data.error && html`<div className="err">${data.error}</div>`}
      </div>
      <${Handle} type="source" position=${Position.Right} />
    </div>`;
}

/* ---------- AI 生图节点（对标 Mona：卡片 + 下方悬浮参数面板） ---------- */
const COUNTS = [1, 2, 3, 4];
export function GeneratorNode({ id, data, selected }) {
  const settings = useStore((s) => s.settings);
  const nIn = useStore((s) => s.edges.filter((e) => e.target === id).length);
  const fileRef = useRef();
  const opts = imageModelOptions(settings);
  const cur = resolveImageRef(settings, data.model);
  const loading = data.status === 'loading';
  const [w, h] = data.ratio.split(':').map(Number);
  const send = (e) => { e.stopPropagation(); st().generate(id); };
  return html`
    <div className=${'gen2' + (selected ? ' sel' : '') + (loading ? ' busy' : '')}>
      <div className="gen-label"><${Sparkles} size=${13} /> AI 生图器</div>
      <${Handle} type="target" position=${Position.Left} className="h-in" />
      <div className="gen-card" style=${{ aspectRatio: `${w} / ${h}` }}>
        ${loading
          ? html`<div className="gen-state"><${Loader2} size=${22} className="spin" /><span>生成中…</span></div>`
          : html`<div className="gen-state"><${Sparkles} size=${22} /><span>${data.lastCount ? `已生成 ${data.lastCount} 张 · 见右侧结果图` : '等待生成'}</span></div>`}
      </div>
      <${Handle} type="source" position=${Position.Right} className="h-out" />
      ${selected && html`
        <div className="gen-panel nodrag nowheel nopan" onDoubleClick=${(e) => e.stopPropagation()}>
          <div className="gp-top">
            <button className="upload-box" title="上传素材并自动连线到本节点" onClick=${() => fileRef.current.click()}>
              <${Upload} size=${15} /><b>${nIn}</b><span>输入素材</span>
            </button>
            <input ref=${fileRef} type="file" accept="image/*" multiple hidden
              onChange=${async (e) => {
                for (const f of e.target.files) { const { src } = await fileToDataUrl(f); st().addRefTo(id, src, f.name); }
                e.target.value = '';
              }} />
            <${ImeField} key=${id} as="textarea" rows=${3} value=${data.prompt || ''} placeholder="描述想生成的画面，或连接提示词 / 参考图节点后生成。"
              onFocus=${() => st().snapshot()}
              onCommit=${(prompt) => st().updateNodeData(id, { prompt, error: '' })} />
          </div>
          ${data.error && html`<div className="err">${data.error}</div>`}
          <div className="gp-bar">
            <select className="chip-sel model" value=${cur?.ref || ''} onChange=${(e) => st().updateNodeData(id, { model: e.target.value }, true)}>
              ${opts.length ? opts.map((o) => html`<option key=${o.ref} value=${o.ref}>${o.label}</option>`) : html`<option value="">未配置模型</option>`}
            </select>
            <select className="chip-sel" value=${data.ratio} onChange=${(e) => st().updateNodeData(id, { ratio: e.target.value }, true)}>
              ${RATIOS.map((r) => html`<option key=${r} value=${r}>${r}</option>`)}
            </select>
            <select className="chip-sel" value=${data.size || '1K'} disabled=${!(cur && supportsImageSize(cur.profile, cur.model))}
              title="画质/分辨率（仅 gemini-3-pro-image-preview 官方接口支持）"
              onChange=${(e) => st().updateNodeData(id, { size: e.target.value }, true)}>
              ${['1K', '2K', '4K'].map((z) => html`<option key=${z} value=${z}>${z}</option>`)}
            </select>
            <select className="chip-sel" value=${data.count} onChange=${(e) => st().updateNodeData(id, { count: +e.target.value }, true)}>
              ${COUNTS.map((c) => html`<option key=${c} value=${c}>${c} 张</option>`)}
            </select>
            <button className="chip-btn" disabled=${data.busy} onClick=${() => st().expandPromptNode(id, 'prompt')}>
              ${data.busy ? html`<${Loader2} size=${13} className="spin" />` : html`<${Wand2} size=${13} />`} 优化
            </button>
            <span className="grow" />
            <button className="send" disabled=${loading} onClick=${send} title="生成 (Generate)">
              ${loading ? html`<${Loader2} size=${16} className="spin" />` : html`<${ArrowUp} size=${17} />`}
            </button>
          </div>
        </div>`}
    </div>`;
}

/* ---------- 结果图节点 ---------- */
export function OutputNode({ id, data, selected }) {
  const [w, h] = (data.ratio || '1:1').split(':').map(Number);
  const fname = displayFileName(data);
  const download = (e) => {
    e.stopPropagation();
    downloadImageDirect(data.src, fname || `result-${id}.${guessExt(data.src, 'png')}`);
  };
  const openPreview = () => st().setPreview({ src: data.src, fileName: fname });
  return html`
    <div className=${'node out-node' + (selected ? ' sel' : '')}>
      <${Handle} type="target" position=${Position.Left} isConnectable=${false} />
      <${Head} icon=${CornerDownRight} title=${fname ? '' : ('结果图 · ' + (data.ratio || ''))} color="#34d399">
        ${fname
          ? html`<${EditableFileName} id=${id} data=${data} />`
          : html`<${EditableFileName} id=${id} data=${data} placeholder="" />`}
      <//>
      <div className="out-img" style=${{ aspectRatio: `${w} / ${h}` }} onClick=${openPreview} title="点击查看高清大图">
        <img src=${data.src} draggable=${false} />
      </div>
      <div className="foot nodrag">
        <button className="btn small" onClick=${(e) => { e.stopPropagation(); openPreview(); }}><${Maximize2} size=${13} /> 预览</button>
        <button className="btn small" onClick=${download}><${Download} size=${13} /> 下载原图</button>
      </div>
      <${Handle} type="source" position=${Position.Right} />
    </div>`;
}

/* ---------- AI 生视频器 ---------- */
const VIDEO_RATIOS = ['16:9', '9:16'];
export function VideoGenNode({ id, data, selected }) {
  const settings = useStore((s) => s.settings);
  const nIn = useStore((s) => s.edges.filter((e) => e.target === id).length);
  const fileRef = useRef();
  const opts = videoModelOptions(settings);
  const cur = resolveVideoRef(settings, data.model);
  const loading = data.status === 'loading';
  const [w, h] = data.ratio.split(':').map(Number);
  return html`
    <div className=${'gen2 vgen' + (selected ? ' sel' : '') + (loading ? ' busy' : '')}>
      <div className="gen-label" style=${{ color: '#fdba74' }}><${Film} size=${13} /> AI 生视频器</div>
      <${Handle} type="target" position=${Position.Left} className="h-in" />
      <div className="gen-card" style=${{ aspectRatio: `${w} / ${h}`, maxHeight: 420 }}>
        ${loading
          ? html`<div className="gen-state"><${Loader2} size=${22} className="spin" /><span>${data.statusText || '生成中…'}</span></div>`
          : html`<div className="gen-state"><${Film} size=${22} /><span>${data.lastCount ? '已生成视频 · 见右侧结果' : '等待提交'}</span></div>`}
      </div>
      <${Handle} type="source" position=${Position.Right} className="h-out" />
      ${selected && html`
        <div className="gen-panel nodrag nowheel nopan" onDoubleClick=${(e) => e.stopPropagation()}>
          <div className="gp-top">
            <button className="upload-box" title="上传首帧图片并自动连线" onClick=${() => fileRef.current.click()}>
              <${Upload} size=${15} /><b>${nIn}</b><span>首帧 / 素材</span>
            </button>
            <input ref=${fileRef} type="file" accept="image/*" hidden
              onChange=${async (e) => {
                const f = e.target.files[0];
                if (f) { const { src } = await fileToDataUrl(f); st().addRefTo(id, src, f.name); }
                e.target.value = '';
              }} />
            <${ImeField} key=${id} as="textarea" rows=${3} value=${data.prompt || ''} placeholder="描述主体动作、镜头运动、节奏与氛围；连接的参考图将作为首帧。"
              onFocus=${() => st().snapshot()}
              onCommit=${(prompt) => st().updateNodeData(id, { prompt, error: '' })} />
          </div>
          ${data.error && html`<div className="err">${data.error}</div>`}
          <div className="gp-bar">
            <select className="chip-sel model" value=${cur?.ref || ''} onChange=${(e) => st().updateNodeData(id, { model: e.target.value }, true)}>
              ${opts.length ? opts.map((o) => html`<option key=${o.ref} value=${o.ref}>${o.label}</option>`) : html`<option value="">未配置视频模型</option>`}
            </select>
            <select className="chip-sel" value=${data.ratio} onChange=${(e) => st().updateNodeData(id, { ratio: e.target.value }, true)}>
              ${VIDEO_RATIOS.map((r) => html`<option key=${r} value=${r}>${r}</option>`)}
            </select>
            <select className="chip-sel" value=${data.duration} onChange=${(e) => st().updateNodeData(id, { duration: +e.target.value }, true)}>
              ${[5, 8].map((d) => html`<option key=${d} value=${d}>${d}s</option>`)}
            </select>
            <button className="chip-btn" disabled=${data.busy} onClick=${() => st().expandPromptNode(id, 'prompt')}>
              ${data.busy ? html`<${Loader2} size=${13} className="spin" />` : html`<${Wand2} size=${13} />`} 优化
            </button>
            <span className="grow" />
            <button className="send" disabled=${loading} onClick=${(e) => { e.stopPropagation(); st().generateVideoNode(id); }} title="生成视频 (Generate)">
              ${loading ? html`<${Loader2} size=${16} className="spin" />` : html`<${ArrowUp} size=${17} />`}
            </button>
          </div>
        </div>`}
    </div>`;
}

/* ---------- 视频结果节点 ---------- */
export function VideoOutNode({ id, data, selected }) {
  const [w, h] = (data.ratio || '16:9').split(':').map(Number);
  return html`
    <div className=${'node out-node' + (selected ? ' sel' : '')}>
      <${Handle} type="target" position=${Position.Left} isConnectable=${false} />
      <${Head} icon=${Film} title=${'视频结果 · ' + (data.ratio || '')} color="#fb923c" />
      <div className="out-img nodrag" style=${{ aspectRatio: `${w} / ${h}`, cursor: 'default' }}>
        <video src=${data.src} controls loop playsInline style=${{ width: '100%', height: '100%', objectFit: 'contain', background: '#000' }} />
      </div>
      <div className="foot nodrag">
        <button className="btn small" onClick=${(e) => { e.stopPropagation(); downloadImageDirect(data.src, displayFileName(data) || `video-${id}.${guessExt(data.src, 'mp4')}`); }}><${Download} size=${13} /> 下载 MP4</button>
      </div>
    </div>`;
}

export const promptBatchDuplicate = (fallbackId = null) => {
  const raw = prompt('请输入要向下批量复制的份数（1~20）', '3');
  if (raw === null) return;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return;
  st().duplicateSelection(Math.min(20, n), 'stack', fallbackId);
};

const Toolbar = ({ id }) => html`
  <${NodeToolbar} position=${Position.Top} offset=${12}>
    <div className="ntb nodrag">
      <button onClick=${() => st().duplicateSelection(1, 'offset', id)} title="复制 (Ctrl+D)"><${Copy} size=${14} /> 复制</button>
      <button onClick=${() => promptBatchDuplicate(id)} title="向下整齐排列批量复制多份"><${CopyPlus} size=${14} /> 批量复制</button>
      <button className="danger" onClick=${() => st().deleteSelection(id)}><${Trash2} size=${14} /> 删除</button>
    </div>
  <//>`;
const withToolbar = (C) => (props) => html`<${React.Fragment}><${Toolbar} id=${props.id} /><${C} ...${props} /><//>`;

export const nodeTypes = {
  image: withToolbar(ImageNode),
  prompt: withToolbar(PromptNode),
  generator: withToolbar(GeneratorNode),
  output: withToolbar(OutputNode),
  videogen: withToolbar(VideoGenNode),
  videoout: withToolbar(VideoOutNode),
};
