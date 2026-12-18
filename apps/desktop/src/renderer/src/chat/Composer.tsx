// Multi-line input. Enter sends, Shift+Enter adds a line (in a list item, the next item). While an IME is
// composing (Chinese pinyin etc.), Enter confirms the candidate and never sends.
// In the box: the text, attachments, send. Under the box: the working folder
// (new conversation) on the left; model, approval and how full the context is
// on the right.
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import type { ApprovalMode } from '@spica/protocol';
import { ContextMenu, type MenuItem } from '../ui/ContextMenu';
import { Icon } from '../ui/Icon';
import { FileGlyph } from '../ui/FileIcon';
import { ImageViewer } from '../ui/ImageViewer';
import { ImageMark } from '../ui/ImageMark';
import { APP_NAME } from '../../../shared/app-identity';
import { N_, t } from '../../../shared/i18n';
import { SpicaStatusIcon } from '@spica/brand/react';
import type { ContextBreakdown } from '@spica/protocol';
import { tokenText } from './tokens';
import { ContextCard } from './ContextCard';
import { useEscape } from '../ui/escape';
import { continueList } from './list-continue';

export { tokenText };

export interface ComposerTools {
  /** Windows' file picker; absent: no attachments. */
  pickFiles?: () => Promise<string[]>;
  /** Path of a file dropped on the box ('' when none). */
  pathForFile?: (file: File) => string;
  /** The working folder while it can still be chosen (before the first message, or once later): the one picked, or
   *  none yet. Absent once chosen (nothing is shown; 详情 has it). `busy`: running, so it cannot be chosen right now. */
  folder?: { name: string; path: string; onPick: () => void; busy?: boolean };
  approval?: { mode: ApprovalMode; onChange(mode: ApprovalMode): void };
  /** The model this conversation uses; options to switch (a menu only when there is a choice). */
  /** Options by connection (`group`); `marks`: 默认 / 强模型. */
  /** `label`: the model's name; `note` is shown beside it in the secondary colour, `provider` only on hover. */
  /** `images`: whether that model takes pictures (null: not known). `hasPictures`: the conversation already has some. */
  model?: { label: string; provider?: string; note?: string; hasPictures?: boolean; options: { label: string; group?: string; groupKey?: string; marks?: string; current: boolean; images?: boolean | null; onPick(): void }[] };
  /** Tokens the context takes now and the model's window (only when the window is known). */
  /** `detail`: what the context is made of, for the card the ring opens. */
  context?: { tokens: number; window: number; detail?: () => Promise<ContextBreakdown | null> };
  /** Pictures: pasted (Ctrl+V), dropped or picked; absent: pictures are attached as plain files. */
  images?: {
    fromPaste(data: ArrayBuffer): Promise<{ path: string; url: string } | null>;
    prepare(path: string): Promise<{ path: string; url: string } | null>;
    /** false: the model in use cannot take pictures (sending waits until another is picked). */
    accepted: boolean | null;
  };
}

export interface ComposerProps {
  running: boolean;
  onSend(text: string, attachments: string[]): void;
  onStop(): void;
  /** Changes when the session changes, so each session keeps its own draft. */
  sessionKey: string;
  tools?: ComposerTools;
}

const drafts = new Map<string, string>();
const attached = new Map<string, string[]>();
/** Picture attachments: path -> URL to show it (kept with the drafts). */
const thumbs = new Map<string, string>();

/** True while an input method is composing; keyCode 229 covers Chromium's IME keydown. */
export function isComposing(e: KeyboardEvent): boolean {
  return e.nativeEvent.isComposing || e.keyCode === 229;
}

const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** 「28.2k / 160k 18%」: what the ring shows on hover. */
export function contextText(tokens: number, window: number): string {
  return `${tokenText(tokens)} / ${tokenText(window)} ${Math.min(100, Math.round((tokens / window) * 100))}%`;
}

/** The ring alone; the numbers show while the pointer is on it (or it has the focus).
 *  With `detail`, a click opens the card of what the context is made of (ContextCard). */
function ContextRing({ tokens, window, detail }: { tokens: number; window: number; detail?: () => Promise<ContextBreakdown | null> }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<ContextBreakdown | null>(null);
  useEscape(open, () => setOpen(false));
  const wrap = useRef<HTMLSpanElement>(null);
  const load = useRef(detail);
  useEffect(() => {
    load.current = detail;
  });
  // Asked again while open whenever the count moves (a step finished).
  useEffect(() => {
    if (!open || !load.current) return;
    let live = true;
    void load
      .current()
      .then((d) => live && setData(d))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [open, tokens, window]);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', down);
    return () => document.removeEventListener('mousedown', down);
  }, [open]);
  const text = contextText(tokens, window);
  const share = Math.min(1, tokens / window);
  const r = 7;
  const c = 2 * Math.PI * r;
  const cls = ['composer-context', share >= 0.8 ? 'is-full' : '', open ? 'is-open' : ''].filter(Boolean).join(' ');
  const ring = (
    <>
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden>
        <circle cx="9" cy="9" r={r} className="ring-track" />
        <circle cx="9" cy="9" r={r} className="ring-fill" strokeDasharray={`${c * share} ${c}`} transform="rotate(-90 9 9)" />
      </svg>
    </>
  );
  if (!detail) {
    return (
      <span className={cls} role="img" aria-label={t('上下文占用 {text}', { text })} data-tip={text} tabIndex={0}>
        {ring}
      </span>
    );
  }
  return (
    <span className="composer-context-wrap" ref={wrap}>
      <button type="button" className={cls} aria-label={t('上下文占用 {text}', { text })} aria-expanded={open} {...(open ? {} : { 'data-tip': text })} onClick={() => setOpen(!open)}>
        {ring}
      </button>
      {open && data ? (
        <span className="composer-context-card">
          <ContextCard data={data} />
        </span>
      ) : null}
    </span>
  );
}

const APPROVAL_TEXT: Record<ApprovalMode, string> = { manual: 'Manual', auto: 'Auto' };
// The same sentences on hover and under each item in the menu.
const APPROVAL_DETAIL: Record<ApprovalMode, string> = { manual: N_('不可逆操作先确认'), auto: N_('不可逆操作直接执行；处理外部内容后的操作仍需确认') };
/** The hover over the approval chip: both modes and what they do, in the current language. */
const approvalHint = (): string => [t('Manual：{text}', { text: t(APPROVAL_DETAIL.manual) }), t('Auto：{text}', { text: t(APPROVAL_DETAIL.auto) })].join('\n');

type ModelTool = NonNullable<ComposerTools['model']>;

/** The model under the box: its name alone (the provider is on hover and in the menu's groups).
 *  On a narrow box only the model icon (the full name on hover). A button only when there is a choice. */
function ModelChip({ model, pictures, buttonRef, onOpen }: { model: ModelTool; pictures: boolean; buttonRef: RefObject<HTMLButtonElement | null>; onOpen(el: HTMLElement, items: MenuItem[]): void }) {
  const full = [model.provider, model.label].filter(Boolean).join(' · ') + (model.note ?? '');
  const body = (
    <>
      <span className="composer-model-icon" aria-hidden>
        <Icon name="model" size={15} />
      </span>
      <span className="composer-chip-text composer-model-text">
        <span className="composer-model-name">{model.label}</span>
        {model.note ? <span className="composer-aside composer-model-sep">{model.note}</span> : null}
      </span>
    </>
  );
  if (model.options.length <= 1) {
    return (
      <span className="composer-label composer-model" title={full}>
        {body}
      </span>
    );
  }
  return (
    <button
      ref={buttonRef}
      type="button"
      className="composer-chip composer-model"
      aria-haspopup="menu"
      aria-label={full}
      title={t('{model}（切换模型，下一步生效）', { model: full })}
      onClick={(e) =>
        onOpen(
          e.currentTarget,
          model.options.map((o) => {
            // An eye after the models that take pictures. With pictures waiting or already in the conversation, one
            // the core says cannot take them is shown but not offered; hovering it says why.
            const noImages = (pictures || model.hasPictures) && o.images === false && !o.current;
            // The one in use has the tick; the words after it are only 默认 / 强模型.
            const hint = o.marks ?? '';
            return {
              label: o.label,
              checked: o.current,
              ...(o.group ? { group: o.group } : {}),
              ...(o.groupKey ? { groupKey: o.groupKey } : {}),
              ...(hint ? { hint } : {}),
              ...(o.images === true ? { after: <ImageMark /> } : {}),
              ...(noImages ? { disabled: true, title: t('不支持图片') } : {}),
              onSelect: o.onPick,
            };
          }),
        )
      }
    >
      {body}
    </button>
  );
}

export function Composer({ running, onSend, onStop, sessionKey, tools }: ComposerProps) {
  const [text, setText] = useState(() => drafts.get(sessionKey) ?? '');
  const [files, setFiles] = useState<string[]>(() => attached.get(sessionKey) ?? []);
  const [prevKey, setPrevKey] = useState(sessionKey);
  const [menu, setMenu] = useState<{ items: MenuItem[]; anchor: HTMLElement } | null>(null);
  // A picture opened full size: the box's pictures are one group, this one first.
  const [viewing, setViewing] = useState<number | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const modelBtn = useRef<HTMLButtonElement>(null);

  if (prevKey !== sessionKey) {
    setPrevKey(sessionKey);
    setText(drafts.get(sessionKey) ?? '');
    setFiles(attached.get(sessionKey) ?? []);
  }

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  useLayoutEffect(() => {
    ref.current?.focus();
  }, [sessionKey]);

  const update = (value: string) => {
    setText(value);
    drafts.set(sessionKey, value);
  };
  const setAttached = (list: string[]) => {
    const unique = [...new Set(list)].slice(0, 20);
    setFiles(unique);
    attached.set(sessionKey, unique);
  };
  // Pictures are saved before they are added: add to the list as it is then, not as it was.
  const addAttached = (more: string[]) =>
    setFiles((prev) => {
      const unique = [...new Set([...prev, ...more])].slice(0, 20);
      attached.set(sessionKey, unique);
      return unique;
    });
  // Removed from the list as it is now (several quick clicks each take one off).
  const removeAttached = (path: string) =>
    setFiles((prev) => {
      const next = prev.filter((x) => x !== path);
      attached.set(sessionKey, next);
      return next;
    });

  const kit = tools ?? {};
  const pictures = files.filter((p) => thumbs.has(p));
  const shownPictures = pictures.map((p) => ({ url: thumbs.get(p)!, name: baseName(p) }));
  const blocked = pictures.length > 0 && kit.images?.accepted === false;
  const send = () => {
    const value = text.trim();
    if ((!value && !files.length) || blocked) return;
    onSend(value, files);
    update('');
    setAttached([]);
  };

  /** Adds files: pictures are made to fit and get a thumbnail, others are attached as they are. */
  const addPaths = async (paths: string[]) => {
    const out: string[] = [];
    for (const p of paths) {
      const r = kit.images ? await kit.images.prepare(p).catch(() => null) : null;
      if (r) thumbs.set(r.path, r.url);
      out.push(r?.path ?? p);
    }
    if (out.length) addAttached(out);
  };

  // Ctrl+V with a picture (and no text) on the clipboard: it is attached. Only at the paste.
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const img = kit.images;
    if (!img) return;
    const items = [...e.clipboardData.items];
    const pics = items.filter((i) => i.kind === 'file' && i.type.startsWith('image/'));
    if (!pics.length || e.clipboardData.types.includes('text/plain')) return;
    e.preventDefault();
    void (async () => {
      const out: string[] = [];
      for (const it of pics) {
        const f = it.getAsFile();
        if (!f) continue;
        const r = await img.fromPaste(await f.arrayBuffer()).catch(() => null);
        if (r) {
          thumbs.set(r.path, r.url);
          out.push(r.path);
        }
      }
      if (out.length) addAttached(out);
    })();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Esc in the box stops the run, whatever is typed (the button there is 发送 once there is something to send);
    // an open menu, card or panel takes the Esc first (ui/escape.ts), so it reaches the box only with none open.
    if (e.key === 'Escape' && running && !isComposing(e)) {
      e.preventDefault();
      onStop();
      return;
    }
    if (e.key !== 'Enter' || isComposing(e)) return;
    if (e.shiftKey) {
      // A new line inside a list item starts the next item; anywhere else the box breaks the line itself.
      const el = e.currentTarget;
      const edit = continueList(el.value, el.selectionStart, el.selectionEnd);
      if (!edit) return;
      e.preventDefault();
      el.setSelectionRange(edit.from, edit.to);
      // As typed text, so Ctrl+Z takes it back; where that is not offered, written straight into the box.
      const typed = edit.insert ? document.execCommand?.('insertText', false, edit.insert) : document.execCommand?.('delete');
      if (!typed) {
        el.setRangeText(edit.insert, edit.from, edit.to, 'end');
        update(el.value);
      }
      el.setSelectionRange(edit.caret, edit.caret);
      return;
    }
    e.preventDefault();
    send();
  };

  // Over the button that opens it, placed by the menu from its own size; the same button again closes it.
  const openMenu = (el: HTMLElement, items: MenuItem[]) => setMenu((now) => (now?.anchor === el ? null : { items, anchor: el }));

  const hasDraft = text.trim().length > 0 || files.length > 0;
  const canSend = hasDraft && !blocked;
  const left: ReactNode[] = [];
  if (kit.pickFiles) {
    const pick = kit.pickFiles;
    left.push(
      <button key="attach" type="button" className="icon-btn" aria-label={t('添加附件')} title={t('添加附件')} onClick={() => void pick().then((p) => p.length && void addPaths(p))}>
        <Icon name="plus" size={16} />
      </button>,
    );
  }
  const below: ReactNode[] = [];
  if (kit.folder) {
    const f = kit.folder;
    below.push(
      // Picked but still open to change (before the first message): its name to click.
      // None picked: 选择文件夹 (greyed while the conversation runs).
      f.path ? (
        <button key="folder" type="button" className="composer-chip" title={t('工作文件夹：{path}', { path: f.path })} onClick={f.onPick}>
          <Icon name="folder" size={14} />
          <span className="composer-chip-text">{f.name}</span>
        </button>
      ) : (
        <button
          key="folder"
          type="button"
          className="composer-chip"
          aria-disabled={f.busy || undefined}
          title={f.busy ? t('对话进行中，结束后可选择') : t('选择文件夹')}
          onClick={() => !f.busy && f.onPick()}
        >
          <Icon name="folder" size={14} />
          <span className="composer-chip-text">{t('选择文件夹')}</span>
        </button>
      ),
    );
  }
  return (
    <div className="composer-wrap">
      {/* Notices about the message being written sit in one strip just above the box, as wide as it.
          Laid over the conversation's lower edge, so the box never moves when one comes or goes. */}
      <div className="composer-stack">
      {blocked ? (
        <p className="composer-strip" role="status">
          <span className="status-with-icon">
            <SpicaStatusIcon name="warning" size={15} />
            {t('当前模型不支持图片')}
          </span>
          {kit.model && kit.model.options.length > 1 ? (
            <button type="button" className="text-btn" onClick={() => modelBtn.current?.click()}>
              {t('切换模型')}
            </button>
          ) : null}
        </p>
      ) : null}
      <div
        className="composer"
        onDragOver={(e) => {
          if (kit.pathForFile && e.dataTransfer.types.includes('Files')) e.preventDefault();
        }}
        onDrop={(e) => {
          if (!kit.pathForFile) return;
          const paths = [...e.dataTransfer.files].map((f) => kit.pathForFile!(f)).filter(Boolean);
          if (!paths.length) return;
          e.preventDefault();
          void addPaths(paths);
        }}
      >
        {pictures.length ? (
          <div className="composer-thumbs">
            {pictures.map((p) => (
              <span key={p} className="composer-thumb">
                <button type="button" className="composer-thumb-open" onClick={() => setViewing(shownPictures.findIndex((x) => x.url === thumbs.get(p)))} aria-label={t('查看 {name}', { name: baseName(p) })} title={baseName(p)}>
                  <img src={thumbs.get(p)} alt="" />
                </button>
                <button type="button" className="composer-thumb-remove" aria-label={t('移除 {name}', { name: baseName(p) })} title={t('移除')} onClick={() => removeAttached(p)}>
                  <Icon name="close" size={12} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        {files.length > pictures.length ? (
          <div className="composer-files">
            {files.filter((p) => !thumbs.has(p)).map((p) => (
              <span key={p} className="composer-file" title={p}>
                <FileGlyph name={p} />
                <span className="composer-chip-text">{baseName(p)}</span>
                <button type="button" className="composer-file-remove" aria-label={t('移除 {name}', { name: baseName(p) })} title={t('移除')} onClick={() => removeAttached(p)}>
                  <Icon name="close" size={12} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <div className="composer-row">
          <div className="composer-left">{left}</div>
          <textarea
            ref={ref}
            className="composer-input"
            rows={1}
            value={text}
            placeholder={running ? t('补充说明（下一步生效）') : t('给 {app} 发消息', { app: APP_NAME })}
            aria-label={t('消息')}
            onChange={(e) => update(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
          <div className="composer-right">
            {/* One button, as in the Claude app: while a run goes on and nothing is typed, 停止 stands where 发送 is;
                typing something (补充说明) brings 发送 back, and Esc still stops. */}
            {running && !hasDraft ? (
              <button type="button" className="icon-btn composer-stop" onClick={onStop} aria-label={t('停止')} title={t('停止（Esc）')}>
                <Icon name="stop" size={14} />
              </button>
            ) : (
              <button type="button" className="icon-btn composer-send" onClick={send} disabled={!canSend} aria-label={t('发送')} title={t('发送（Enter）')}>
                <Icon name="send" size={16} />
              </button>
            )}
          </div>
        </div>
      </div>
      {below.length || kit.model || kit.approval || kit.context ? (
        <div className="composer-below">
          <div className="composer-below-left">{below}</div>
          <div className="composer-below-right">
            {kit.model ? <ModelChip model={kit.model} pictures={pictures.length > 0} buttonRef={modelBtn} onOpen={openMenu} /> : null}
            {kit.approval ? (
              <button
                type="button"
                className="composer-chip"
                aria-haspopup="menu"
                title={approvalHint()}
                onClick={(e) => {
                  const a = kit.approval!;
                  openMenu(e.currentTarget, [
                    { label: APPROVAL_TEXT.manual, detail: t(APPROVAL_DETAIL.manual), checked: a.mode === 'manual', onSelect: () => a.onChange('manual') },
                    { label: APPROVAL_TEXT.auto, detail: t(APPROVAL_DETAIL.auto), checked: a.mode === 'auto', onSelect: () => a.onChange('auto') },
                  ]);
                }}
              >
                <span className="composer-chip-text">{APPROVAL_TEXT[kit.approval.mode]}</span>
              </button>
            ) : null}
            {kit.context ? <ContextRing key={sessionKey} tokens={kit.context.tokens} window={kit.context.window} {...(kit.context.detail ? { detail: kit.context.detail } : {})} /> : null}
          </div>
        </div>
      ) : null}
      </div>
      {menu ? <ContextMenu x={0} y={0} items={menu.items} anchor={menu.anchor} side="above" onClose={() => setMenu(null)} /> : null}
      {viewing !== null && shownPictures.length ? <ImageViewer pictures={shownPictures} start={viewing} onClose={() => setViewing(null)} /> : null}
    </div>
  );
}
