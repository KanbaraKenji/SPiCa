// Sessions and transcripts on the renderer side. Everything comes from the
// backend through `window.spica.agent` and its event stream.
import { useSyncExternalStore } from 'react';
import type { AgentApi, ApprovalMode, CoreEvent, MemoryCardMeta, MemoryEntry, MemoryEntryInput, MemoryItem, MemoryRefusal, MemoryTidyRun, Message, ProjectInfo, ProjectLogEntry, SessionInfo, SetCwdResult } from '@spica/protocol';
import { Store } from './external';
import { applyEvent, cancelCard, EMPTY_TRANSCRIPT, fromHistory, humanError, withJobs, type Transcript } from './transcript';
import { getLocale, N_, t, tx } from '../../../shared/i18n';
import { knownError } from '../../../shared/errors';

export interface AgentView {
  sessions: SessionInfo[];
  loaded: boolean;
  activeId: string | null;
  transcripts: Record<string, Transcript>;
  /** Running total across all sessions, from `cost` events. */
  globalCostUsd: number;
  /** First thing the user said in each session, used to name untitled sessions. */
  firstLines: Record<string, string>;
  projects: ProjectInfo[];
  /** The core's standing top-level agent (it starts projects); null until known. */
  topId: string | null;
  /** Key actions per project, newest first (from getProject, then live project.activity). */
  activity: Record<string, ProjectLogEntry[]>;
  /** User-visible error from the last failed command. */
  notice?: string;
  /** Choices in the empty window, used when its first message starts a conversation. */
  draft: NewChatDraft;
  /** The user's memory with replaced and forgotten items (oldest first); null until loaded or when the core has none. */
  memories: MemoryItem[] | null;
  /** The memory's entries that have an active detail; null until loaded. */
  memoryEntries: MemoryEntry[] | null;
  /** The latest tidies of the memory, newest first (the first may be running); null until loaded or when the core has none. */
  tidies: MemoryTidyRun[] | null;
  /** The latest sentences typed on a memory page (askMemory), newest first; null until loaded or when the core has none. */
  memoryAsks: MemoryTidyRun[] | null;
}

/** What the input box offers before a conversation exists. Empty = the core's defaults. */
export interface NewChatDraft {
  cwd?: string;
  providerId?: string;
  model?: string;
  approvalMode: ApprovalMode;
}

export interface AgentSource {
  agent: AgentApi;
  onAgentEvent(listener: (event: CoreEvent) => void): () => void;
}

/** The backend's title for a conversation nobody named (matched as it is; shown through t). */
export const NEW_CHAT_TITLE = N_('新对话');
/** Titles the backend gives sessions nobody named yet. */
const GENERIC_TITLES = new Set<string | null>([null, NEW_CHAT_TITLE, 'Top-level agent', 'Agent', '']);

/** What the sidebar and title bar call a session. */
export function displayTitle(s: SessionInfo, firstLines: Record<string, string>): string {
  if (s.title && !GENERIC_TITLES.has(s.title)) return s.title;
  const first = firstLines[s.id]?.replace(/\s+/g, ' ').trim();
  return first ? (first.length > 24 ? `${first.slice(0, 24)}…` : first) : t(NEW_CHAT_TITLE);
}

function firstUserText(messages: Message[]): string | undefined {
  const m = messages.find((x) => x.role === 'user' && x.kind === 'user');
  const b = m?.content.find((c) => c.type === 'text');
  return b?.type === 'text' ? b.text : undefined;
}

export function friendlyError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Electron prefixes remote errors with "Error invoking remote method '...': Error: ".
  const msg = raw.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '').trim();
  if (!msg) return t('操作失败，请重试。');
  // Words the shell already wrote: ones the catalog knows (Simplified keys) in the language now, other Chinese as
  // they are. Then a backend error the shell knows the cause of. In English the main process's own sentences have
  // no Chinese in them: shown as they are, not as 出错：… (nor is an unknown English error).
  const said = tx(msg);
  if (said !== msg) return said;
  if (/[一-鿿]/.test(msg)) return msg;
  return knownError(msg) ?? (getLocale() === 'en' ? msg : humanError(msg));
}

/** What a refused 选择文件夹 means, in the window's words. */
export function cwdErrorText(r: Extract<SetCwdResult, { ok: false }>): string {
  const base = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
  switch (r.code) {
    case 'cwd.not_changeable':
      return t('工作文件夹已选定，不能更改。');
    case 'cwd.busy':
      return t('对话进行中，结束后再选择文件夹。');
    case 'cwd.bad_folder':
      return t('无法使用该文件夹，请选择其他文件夹。');
    case 'cwd.move_failed': {
      const left = r.notRestored?.length ? t('；{n} 个文件未能放回：{files}', { n: r.notRestored.length, files: r.notRestored.map(base).join(t('、')) }) : '';
      return r.file ? t('移动「{file}」失败，已放回原处，工作文件夹未更改{left}。', { file: base(r.file), left }) : t('移动文件失败，已放回原处，工作文件夹未更改{left}。', { left });
    }
    default:
      return t('无法选择文件夹。');
  }
}

/** Role template of the core's mail sorting thread: a top-level conversation that lives in the inbox, never in the sidebar. */
export const MAIL_TRIAGE_TEMPLATE = 'mail-triage';

/**
 * The conversation a start opens on when none is asked for: the core's standing one, else the first in the list.
 * Never the mail sorting thread (it is top-level too, and not a conversation the sidebar shows).
 */
export function launchSession(sessions: SessionInfo[]): string | null {
  const shown = sessions.filter((s) => s.templateId !== MAIL_TRIAGE_TEMPLATE);
  return shown.find((s) => s.role === 'top')?.id ?? shown[0]?.id ?? null;
}

export class AgentStore {
  readonly state = new Store<AgentView>({ sessions: [], loaded: false, activeId: null, transcripts: {}, globalCostUsd: 0, firstLines: {}, projects: [], activity: {}, topId: null, draft: { approvalMode: 'manual' }, memories: null, memoryEntries: null, tidies: null, memoryAsks: null });
  readonly #api: AgentApi;
  #loading = new Set<string>();

  constructor(source: AgentSource) {
    this.#api = source.agent;
    source.onAgentEvent((e) => this.#onEvent(e));
  }

  /** 默认模型 now (设置 › 模型): what a conversation not yet given a model by hand starts with. */
  #defaultModel: { providerId: string; model: string } | null = null;

  setDefaultModel(ref: { providerId: string; model: string } | null): void {
    this.#defaultModel = ref;
  }

  /**
   * `hasModel: false`: no model is set up (no provider with a model in use). The core's top conversation is then not
   * asked for: it would be made with no model and refused (logged as an error at every start); it is asked for again
   * when a first message needs it (#emptyTop).
   */
  async init(preferredId?: string, opts: { hasModel?: boolean } = {}): Promise<void> {
    void this.#refreshProjects();
    void this.refreshMemories();
    void this.#refreshTidies();
    if (this.#api.getTopSession && opts.hasModel !== false) {
      // Projects hang under the core's top-level agent; knowing it lets the sidebar name it.
      void this.#api
        .getTopSession()
        .then((top) => this.state.set((v) => ({ ...v, topId: top.id, sessions: v.sessions.some((s) => s.id === top.id) ? v.sessions : [top, ...v.sessions] })))
        .catch(() => {});
    }
    try {
      const sessions = await this.#api.listSessions();
      const first = preferredId ?? launchSession(sessions);
      this.state.set((v) => ({ ...v, sessions, loaded: true, activeId: v.activeId ?? first }));
      void this.#nameUntitled(sessions);
      if (first) await this.load(first);
      // Nothing said in it yet: start on the empty window instead (it shows and uses 默认模型 as it is now;
      // the first message still goes into this conversation).
      const opened = sessions.find((s) => s.id === first);
      if (first && !preferredId && opened?.role === 'top' && !this.state.get().transcripts[first]?.items.length) {
        this.state.set((v) => ({ ...v, activeId: v.activeId === first ? null : v.activeId }));
      }
    } catch (err) {
      this.state.set((v) => ({ ...v, loaded: true, notice: friendlyError(err) }));
    }
  }

  transcript(id: string | null): Transcript {
    return (id && this.state.get().transcripts[id]) || EMPTY_TRANSCRIPT;
  }

  async open(id: string): Promise<void> {
    this.state.set((v) => ({ ...v, activeId: id }));
    await this.load(id);
  }

  async load(id: string): Promise<void> {
    if (this.#loading.has(id) || this.state.get().transcripts[id]) return;
    this.#loading.add(id);
    try {
      const [messages, pending, info, jobs] = await Promise.all([
        this.#api.getMessages(id, { superseded: true }),
        this.#api.getPending(id),
        this.#api.getSession(id),
        this.#api.listCommandJobs ? this.#api.listCommandJobs(id).catch(() => []) : Promise.resolve([]),
      ]);
      const t = withJobs(fromHistory(messages, pending), jobs);
      if (info && isLive(info.status)) t.run = { startedAt: Date.parse(info.updatedAt) || Date.now(), status: info.status };
      const first = firstUserText(messages);
      this.state.set((v) => ({
        ...v,
        transcripts: { ...v.transcripts, [id]: t },
        firstLines: first && !v.firstLines[id] ? { ...v.firstLines, [id]: first } : v.firstLines,
      }));
    } catch (err) {
      this.state.set((v) => ({ ...v, notice: friendlyError(err) }));
    } finally {
      this.#loading.delete(id);
    }
  }

  /** Shows an empty conversation; the session is created when the first message is sent. */
  newChat(): void {
    this.state.set((v) => ({ ...v, activeId: null }));
  }

  /** `suggested`: a suggested action the model wrote, picked by the user (MessageMeta.suggested). */
  async send(id: string | null, text: string, attachments: string[] = [], suggested = false): Promise<void> {
    await this.#guard(async () => {
      let target = id;
      if (!target) {
        // Typing into the empty window: the assistant's own thread while it is still
        // empty (first use, and no other folder was chosen), otherwise a new conversation.
        const draft = this.state.get().draft;
        const top = draft.cwd ? null : await this.#emptyTop();
        // The model picked in the empty window, else 默认模型 as it is now (not what it was when the thread was made).
        const model = draft.providerId && draft.model ? { providerId: draft.providerId, model: draft.model } : this.#defaultModel;
        if (top) {
          target = top.id;
          if (model && (model.providerId !== top.providerId || model.model !== top.model) && this.#api.setSessionModel) await this.#api.setSessionModel(top.id, model.providerId, model.model);
          if (draft.approvalMode !== top.approvalMode && this.#api.setApprovalMode) await this.#api.setApprovalMode(top.id, draft.approvalMode);
          this.state.set((v) => ({ ...v, activeId: top.id, transcripts: { ...v.transcripts, [top.id]: v.transcripts[top.id] ?? { items: [] } } }));
        } else {
          const s = await this.#api.createSession({
            role: 'top',
            ...(draft.cwd ? { cwd: draft.cwd } : {}),
            ...(model ? { providerId: model.providerId, model: model.model } : {}),
            approvalMode: draft.approvalMode,
          });
          target = s.id;
          this.state.set((v) => ({ ...v, sessions: [s, ...v.sessions], activeId: s.id, transcripts: { ...v.transcripts, [s.id]: { items: [] } } }));
        }
        this.state.set((v) => ({ ...v, draft: { approvalMode: v.draft.approvalMode } }));
      }
      const opts = { ...(attachments.length ? { attachments: attachments.map((path) => ({ path })) } : {}), ...(suggested ? { suggested: true } : {}) };
      const result = await this.#api.send(target, text, Object.keys(opts).length ? opts : undefined);
      if (!result.started) {
        // Queued into a running session: keep it visible until the agent takes it in.
        const sid = target;
        this.state.set((v) => {
          const t = v.transcripts[sid];
          if (!t || t.items.some((i) => i.id === result.messageId)) return v;
          const queued = [...(t.queued ?? []), { id: result.messageId, text }];
          return { ...v, transcripts: { ...v.transcripts, [sid]: { ...t, queued } } };
        });
      }
    });
  }

  /** The assistant's default thread when nothing was said in it yet (asks the core again if it failed at start, e.g. before a model was set). */
  async #emptyTop(): Promise<SessionInfo | null> {
    if (!this.#api.getTopSession) return null;
    try {
      const top = await this.#api.getTopSession();
      this.state.set((v) => ({ ...v, topId: top.id, sessions: v.sessions.some((x) => x.id === top.id) ? v.sessions : [top, ...v.sessions] }));
      const known = this.state.get().transcripts[top.id];
      const count = known ? known.items.length : (await this.#api.getMessages(top.id)).length;
      return count === 0 ? top : null;
    } catch {
      return null;
    }
  }

  /** Untitled conversations are named by their first line; after a restart that line comes from history. */
  async #nameUntitled(sessions: SessionInfo[]): Promise<void> {
    const known = this.state.get().firstLines;
    const todo = sessions.filter((x) => x.role === 'top' && GENERIC_TITLES.has(x.title) && !known[x.id]).slice(0, 100);
    const found = await Promise.all(
      todo.map(async (x) => {
        try {
          return [x.id, firstUserText(await this.#api.getMessages(x.id))] as const;
        } catch {
          return [x.id, undefined] as const;
        }
      }),
    );
    const add = Object.fromEntries(found.filter((f): f is readonly [string, string] => Boolean(f[1])));
    if (Object.keys(add).length) this.state.set((v) => ({ ...v, firstLines: { ...add, ...v.firstLines } }));
  }

  /** Choices for the next new conversation (folder, model, approval). */
  setDraft(patch: Partial<NewChatDraft>): void {
    this.state.set((v) => ({ ...v, draft: { ...v.draft, ...patch } }));
  }

  /** Model for this conversation from its next step on (the core notes the change). */
  async setModel(id: string, providerId: string, model: string): Promise<void> {
    const api = this.#api;
    if (!api.setSessionModel) return;
    await this.#guard(async () => this.#replace(await api.setSessionModel!(id, providerId, model)));
  }

  /** manual: every irreversible step asks; auto: they run and are recorded (the guard's still ask). */
  async setApproval(id: string, mode: ApprovalMode): Promise<void> {
    const api = this.#api;
    if (!api.setApprovalMode) return;
    await this.#guard(async () => this.#replace(await api.setApprovalMode!(id, mode)));
  }

  #replace(info: SessionInfo): void {
    this.state.set((v) => ({ ...v, sessions: v.sessions.map((s) => (s.id === info.id ? { ...s, ...info, title: s.title ?? info.title } : s)) }));
  }

  /** Names a session; null goes back to the automatic name. */
  async rename(id: string, title: string | null): Promise<void> {
    await this.#guard(async () => {
      const s = await this.#api.renameSession(id, title);
      this.state.set((v) => ({ ...v, sessions: v.sessions.map((x) => (x.id === id ? { ...x, title: s.title } : x)) }));
    });
  }

  async resume(id: string): Promise<void> {
    await this.#guard(() => this.#api.resume(id));
  }

  /** 重新生成: the last answer is replaced by a new one (the old one is kept to look at). Refused: its reason as a notice. */
  async regenerate(id: string, messageId?: string): Promise<void> {
    try {
      if (!this.#api.regenerate) return;
      const r = await this.#api.regenerate(id, messageId);
      if (!r.ok) this.state.set((v) => ({ ...v, notice: r.hint }));
    } catch (err) {
      this.state.set((v) => ({ ...v, notice: friendlyError(err) }));
    }
  }

  async stop(id: string): Promise<void> {
    await this.#guard(() => this.#api.abort(id));
  }

  /** Stop a command running in the background (its state comes back as command.job). */
  async stopJob(jobId: string): Promise<void> {
    const stop = this.#api.stopCommandJob;
    if (stop) await this.#guard(() => stop(jobId));
  }

  async answer(id: string, callId: string, answer: string): Promise<void> {
    await this.#card(id, callId, () => this.#api.answer(id, callId, answer));
  }

  /** `always`: 始终允许, what the card keeps (a folder written outside the conversation's folders, a service's tool, 操作电脑's programs). */
  async confirm(id: string, callId: string, approved: boolean, always = false): Promise<void> {
    await this.#card(id, callId, () => (always ? this.#api.confirm(id, callId, approved, { always: true }) : this.#api.confirm(id, callId, approved)));
  }

  /** Answering a card the core no longer waits on (no pending ask / confirm): the card is marked cancelled, no notice. */
  async #card(id: string, callId: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (/no pending (ask|confirm) with id/.test(raw)) {
        this.state.set((v) => (v.transcripts[id] ? { ...v, transcripts: { ...v.transcripts, [id]: cancelCard(v.transcripts[id]!, callId) } } : v));
        return;
      }
      this.state.set((v) => ({ ...v, notice: friendlyError(err) }));
    }
  }

  /** Creates a project (the core attaches its manager) and opens the manager's conversation. Resolves to a problem in words, or null. */
  async createProject(input: { name: string; folder?: string; brief?: string; parentId?: string }, after?: (p: ProjectInfo) => Promise<void>): Promise<string | null> {
    if (!this.#api.createProject) return t('当前版本不支持创建项目。');
    try {
      const p = await this.#api.createProject(input);
      this.state.set((v) => ({ ...v, projects: [p, ...v.projects.filter((x) => x.id !== p.id)] }));
      if (after) await after(p);
      await this.#refreshSessions();
      if (p.managerSessionId) await this.open(p.managerSessionId);
      return null;
    } catch (err) {
      return friendlyError(err);
    }
  }

  /** 子任务的操作先由模型审查 on or off for a project (详情 of its own conversation). */
  async setProjectReview(projectId: string, on: boolean): Promise<void> {
    if (!this.#api.setProjectReview) return;
    // the switch moves at once; the core's answer settles it
    this.state.set((v) => ({ ...v, projects: v.projects.map((x) => (x.id === projectId ? { ...x, ...(on ? { reviewSteps: true } : { reviewSteps: false }) } : x)) }));
    try {
      const p = await this.#api.setProjectReview(projectId, { on });
      this.state.set((v) => ({ ...v, projects: v.projects.map((x) => (x.id === p.id ? p : x)) }));
    } catch (err) {
      const msg = friendlyError(err);
      this.state.set((v) => ({ ...v, notice: msg, projects: v.projects.map((x) => (x.id === projectId ? { ...x, reviewSteps: !on } : x)) }));
    }
  }

  /** Renames a project (its manager's conversation takes the name). Resolves to a problem in words, or null. */
  async renameProject(projectId: string, name: string): Promise<string | null> {
    if (!this.#api.renameProject) return t('当前版本不支持重命名项目。');
    try {
      const p = await this.#api.renameProject(projectId, name);
      this.state.set((v) => ({
        ...v,
        projects: v.projects.map((x) => (x.id === p.id ? p : x)),
        sessions: v.sessions.map((s) => (s.id === p.managerSessionId ? { ...s, title: p.name } : s)),
      }));
      return null;
    } catch (err) {
      const msg = friendlyError(err);
      this.state.set((v) => ({ ...v, notice: msg }));
      return msg;
    }
  }

  /** Deletes a project from Spica (its conversations; never its folder). The core's events take it off the list. */
  async deleteProject(projectId: string): Promise<string | null> {
    if (!this.#api.deleteProject) return t('当前版本不支持删除项目。');
    try {
      await this.#api.deleteProject(projectId);
      await this.#refreshProjects();
      await this.#refreshSessions();
      return null;
    } catch (err) {
      const msg = friendlyError(err);
      this.state.set((v) => ({ ...v, notice: msg }));
      return msg;
    }
  }

  /** Deletes a conversation (and its sub-agents) from Spica; the files it made stay. null when done, else what went wrong. */
  async deleteSession(sessionId: string): Promise<string | null> {
    if (!this.#api.deleteSession) return t('当前版本不支持删除对话。');
    try {
      await this.#api.deleteSession(sessionId);
      return null;
    } catch (err) {
      const msg = friendlyError(err);
      this.state.set((v) => ({ ...v, notice: msg }));
      return msg;
    }
  }

  /** Chooses the working folder of a conversation that has none yet (once); what it made moves there. Says what went wrong, else null. */
  async chooseCwd(sessionId: string, folder: string): Promise<string | null> {
    if (!this.#api.setSessionCwd) return t('当前版本不支持更改工作文件夹。');
    try {
      const r = await this.#api.setSessionCwd(sessionId, folder);
      if (r.ok) {
        this.#replace(r.info);
        return null;
      }
      const msg = cwdErrorText(r);
      this.state.set((v) => ({ ...v, notice: msg }));
      return msg;
    } catch (err) {
      const msg = friendlyError(err);
      this.state.set((v) => ({ ...v, notice: msg }));
      return msg;
    }
  }

  /** Loads a project's recent activity once (live entries keep coming as events). */
  async loadProject(projectId: string): Promise<void> {
    if (!this.#api.getProject || this.state.get().activity[projectId]) return;
    try {
      const d = await this.#api.getProject(projectId);
      if (d) this.state.set((v) => ({ ...v, activity: { ...v.activity, [projectId]: v.activity[projectId] ?? d.recentLog } }));
    } catch {
      // Activity is extra information; the conversation works without it.
    }
  }

  async #refreshProjects(): Promise<void> {
    if (!this.#api.listProjects) return;
    try {
      const projects = await this.#api.listProjects();
      this.state.set((v) => ({ ...v, projects }));
    } catch {
      // Keep the current list.
    }
  }

  /** The core restarted after a crash: everything comes back from its database. */
  async reloadAll(): Promise<void> {
    const active = this.state.get().activeId;
    this.state.set((v) => ({ ...v, transcripts: {}, activity: {} }));
    void this.#refreshProjects();
    try {
      const sessions = await this.#api.listSessions();
      this.state.set((v) => ({ ...v, sessions }));
      void this.#nameUntitled(sessions);
      if (active) await this.load(active);
    } catch (err) {
      this.state.set((v) => ({ ...v, notice: friendlyError(err) }));
    }
  }

  dismissNotice(): void {
    this.state.set((v) => ({ ...v, notice: undefined }));
  }

  async #guard(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.state.set((v) => ({ ...v, notice: friendlyError(err) }));
    }
  }

  #onEvent(e: CoreEvent): void {
    this.state.set((v) => {
      let { sessions, globalCostUsd } = v;
      if (e.type === 'status' || e.type === 'cost' || e.type === 'session.renamed') {
        sessions = sessions.map((s) => {
          if (s.id !== e.sessionId) return s;
          if (e.type === 'status') return { ...s, status: e.status, updatedAt: e.at };
          if (e.type === 'session.renamed') return { ...s, title: e.title };
          return e.scope === 'session' ? { ...s, costUsd: e.spentUsd, ...(e.unpriced ? { unpriced: true as const } : {}) } : s;
        });
        if (e.type === 'cost' && e.scope === 'global') globalCostUsd = e.spentUsd;
      }
      const current = v.transcripts[e.sessionId];
      const transcripts = current ? { ...v.transcripts, [e.sessionId]: applyEvent(current, e) } : v.transcripts;
      return { ...v, sessions, globalCostUsd, transcripts };
    });
    if (e.type === 'session.updated') this.#replace(e.info);
    if (e.type === 'session.deleted') {
      const gone = e.sessionId;
      this.state.set((v) => {
        const transcripts = { ...v.transcripts };
        delete transcripts[gone];
        return {
          ...v,
          sessions: v.sessions.filter((s) => s.id !== gone),
          transcripts,
          // The one open was deleted: the assistant's standing conversation, or the empty window when that was it
          // (deleting a conversation by hand, the window then opens the one above it).
          activeId: v.activeId === gone ? (v.topId && v.topId !== gone ? v.topId : null) : v.activeId,
        };
      });
    }
    if (e.type === 'project.deleted') {
      const pid = e.projectId;
      this.state.set((v) => ({ ...v, projects: v.projects.filter((p) => p.id !== pid) }));
    }
    if (e.type === 'project.created' || e.type === 'project.updated') {
      const p = e.project;
      this.state.set((v) => ({ ...v, projects: [p, ...v.projects.filter((x) => x.id !== p.id)] }));
      void this.#refreshSessions();
    }
    if (e.type === 'project.activity') {
      const entry = e.entry;
      this.state.set((v) => {
        const list = v.activity[entry.projectId] ?? [];
        if (list.some((x) => x.id === entry.id)) return v;
        return { ...v, activity: { ...v.activity, [entry.projectId]: [entry, ...list].slice(0, 50) } };
      });
    }
    if (e.type === 'message' && e.message.role === 'user' && e.message.kind === 'user' && !this.state.get().firstLines[e.sessionId]) {
      const first = firstUserText([e.message]);
      if (first) this.state.set((v) => ({ ...v, firstLines: { ...v.firstLines, [e.sessionId]: first } }));
    }
    // New sessions (a sub-agent was spawned): refresh the tree (cheap; the list is small).
    if (e.type === 'child.spawned' || (e.type === 'status' && !this.state.get().sessions.some((s) => s.id === e.sessionId))) void this.#refreshSessions();
    if (e.type === 'run.end') void this.#reload(e.sessionId);
    if (e.type === 'memory.changed') void this.refreshMemories();
    if (e.type === 'memory.tidy') {
      const run = e.run;
      // A sentence typed on a memory page goes with its page, not with 整理.
      const key = run.by === 'ask' ? 'memoryAsks' : 'tidies';
      this.state.set((v) => ({ ...v, [key]: [run, ...(v[key] ?? []).filter((t) => t.id !== run.id)].sort((a, b) => b.id - a.id) }));
    }
  }

  /** 设置 › 记忆 and the 已记住 lines read the memory from here; every memory.changed reloads it. */
  async refreshMemories(): Promise<void> {
    if (!this.#api.listMemories) return;
    try {
      const [memories, memoryEntries] = await Promise.all([this.#api.listMemories({ all: true }), this.#api.listMemoryEntries?.() ?? Promise.resolve([])]);
      this.state.set((v) => ({ ...v, memories, memoryEntries }));
    } catch {
      // Keep the list shown.
    }
  }

  /** A change to the memory (settings, 撤销): its result, or a problem in words in the notice. */
  async #memory<T>(run: ((api: AgentApi) => Promise<T>) | undefined): Promise<T | undefined> {
    if (!run) return undefined;
    try {
      const r = await run(this.#api);
      await this.refreshMemories();
      return r;
    } catch (err) {
      this.state.set((v) => ({ ...v, notice: friendlyError(err) }));
      return undefined;
    }
  }

  addMemory(text: string, entry?: number | MemoryEntryInput): Promise<MemoryCardMeta | MemoryRefusal | undefined> {
    return this.#memory(this.#api.addMemory && ((api) => api.addMemory!(text, entry)));
  }

  editMemory(id: number, text: string): Promise<MemoryCardMeta | MemoryRefusal | undefined> {
    return this.#memory(this.#api.editMemory && ((api) => api.editMemory!(id, text)));
  }

  editMemoryEntry(id: number, entry: MemoryEntryInput): Promise<MemoryCardMeta | MemoryRefusal | undefined> {
    return this.#memory(this.#api.editMemoryEntry && ((api) => api.editMemoryEntry!(id, entry)));
  }

  deleteMemoryEntry(id: number): Promise<MemoryCardMeta | undefined> {
    return this.#memory(this.#api.deleteMemoryEntry && ((api) => api.deleteMemoryEntry!(id)));
  }

  forgetMemory(id: number): Promise<MemoryCardMeta | undefined> {
    return this.#memory(this.#api.forgetMemory && ((api) => api.forgetMemory!(id)));
  }

  clearMemories(): Promise<number | undefined> {
    return this.#memory(this.#api.clearMemories && ((api) => api.clearMemories!()));
  }

  undoMemory(id: number): Promise<MemoryCardMeta | undefined> {
    return this.#memory(this.#api.undoMemory && ((api) => api.undoMemory!(id)));
  }

  async #refreshTidies(): Promise<void> {
    if (!this.#api.listMemoryTidies) return;
    try {
      const [tidies, memoryAsks] = await Promise.all([this.#api.listMemoryTidies(5), this.#api.listMemoryAsks?.(20) ?? Promise.resolve(null)]);
      this.state.set((v) => ({ ...v, tidies, memoryAsks }));
    } catch {
      // Keep what is shown.
    }
  }

  /** 立即整理: the run's events update `tidies`; a refusal (one running, memory off, no model) comes back in words. */
  async tidyMemories(): Promise<string | null> {
    if (!this.#api.tidyMemories) return null;
    try {
      const r = await this.#api.tidyMemories();
      if (r.started) return null;
      return r.reason === 'no_model' ? t('还没有配置模型') : r.reason === 'off' ? t('记忆已关闭') : null;
    } catch (err) {
      return friendlyError(err);
    }
  }

  /**
   * A sentence typed on an entry's (or a note's) page, for the model to change it: the run's events update
   * `memoryAsks`; a refusal (one running, memory off, no model) comes back in words.
   */
  async askMemory(target: { entry: number } | { item: number }, text: string): Promise<string | null> {
    if (!this.#api.askMemory) return null;
    try {
      const r = await this.#api.askMemory(target, text);
      if (r.started) return null;
      return r.reason === 'no_model' ? t('还没有配置模型') : r.reason === 'off' ? t('记忆已关闭') : r.reason === 'running' ? t('记忆正在整理') : null;
    } catch (err) {
      return friendlyError(err);
    }
  }

  /** Stops a tidy or a sentence's run (nothing of it is applied). */
  async stopMemoryTidy(id: number): Promise<void> {
    try {
      await this.#api.stopMemoryTidy?.(id);
    } catch {
      // It ends by itself; its event says how.
    }
  }

  /** Whether the core changes the memory from a sentence typed on its page. */
  get hasMemoryAsk(): boolean {
    return !!this.#api.askMemory;
  }

  /** 撤销 a tidy (`change` absent) or one of its changes. */
  undoMemoryTidy(id: number, change?: number): Promise<MemoryTidyRun | undefined> {
    return this.#memory(this.#api.undoMemoryTidy && ((api) => api.undoMemoryTidy!(id, change)));
  }

  /** Whether the core tidies the memory. */
  get hasTidy(): boolean {
    return !!this.#api.tidyMemories;
  }

  /** Whether the core keeps a memory the window can show and change. */
  get hasMemory(): boolean {
    return !!this.#api.listMemories;
  }

  async #refreshSessions(): Promise<void> {
    try {
      const sessions = await this.#api.listSessions();
      this.state.set((v) => ({ ...v, sessions }));
    } catch {
      // Keep the current list.
    }
  }

  /** After a run, the stored history is the truth; rebuild from it, keeping the finished-run info. */
  async #reload(id: string): Promise<void> {
    try {
      const [messages, pending] = await Promise.all([this.#api.getMessages(id, { superseded: true }), this.#api.getPending(id)]);
      this.state.set((v) => {
        const prev = v.transcripts[id];
        const next = fromHistory(messages, pending);
        if (prev?.lastRun) next.lastRun = prev.lastRun;
        if (prev?.error) next.error = prev.error;
        if (prev?.errorAction) next.errorAction = prev.errorAction;
        if (prev?.errorProvider) next.errorProvider = prev.errorProvider;
        if (prev?.installFailure) next.installFailure = prev.installFailure;
        if (prev?.budget) next.budget = prev.budget;
        if (prev?.stopped) next.stopped = prev.stopped;
        if (prev?.repeatCount) next.repeatCount = prev.repeatCount;
        if (prev?.agentLimit) next.agentLimit = true;
        if (prev?.run) next.run = prev.run;
        // file.card details only arrive as events; keep them across the reload.
        if (prev?.fileCards) next.fileCards = { ...prev.fileCards, ...(next.fileCards ?? {}) };
        if (prev?.fileCardLists) next.fileCardLists = { ...prev.fileCardLists, ...(next.fileCardLists ?? {}) };
        if (prev?.sourceCards) next.sourceCards = { ...prev.sourceCards, ...(next.sourceCards ?? {}) };
        if (prev?.jobs) next.jobs = prev.jobs;
        return { ...v, transcripts: { ...v.transcripts, [id]: next } };
      });
    } catch {
      // Keep the live view.
    }
  }
}

function isLive(status: SessionInfo['status']): boolean {
  return status === 'queued' || status === 'thinking' || status === 'tool' || status === 'awaiting_answer' || status === 'awaiting_confirm';
}

export function useAgent(store: AgentStore): AgentView {
  return useSyncExternalStore(store.state.subscribe, store.state.get);
}
