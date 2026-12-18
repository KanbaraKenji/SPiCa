import { describe, expect, it, vi } from 'vitest';
import { FakeBackend } from '../../../main/backend/fake';
import { AgentStore, cwdErrorText, displayTitle, friendlyError, launchSession } from './agent';
import type { SessionInfo } from '@spica/protocol';

describe('friendlyError', () => {
  it('strips the IPC prefix and translates backend English', () => {
    expect(friendlyError(new Error("Error invoking remote method 'spica:agent': Error: unknown provider: "))).toBe('未配置模型，请在 设置 › 模型 中添加。');
    expect(friendlyError(new Error("Error invoking remote method 'x': Error: 地址须以 http:// 或 https:// 开头"))).toBe('地址须以 http:// 或 https:// 开头');
  });
});

describe('conversation names', () => {
  // The core's standing conversation (getTopSession) is named like any other: no special 助理.
  const top = { id: 'ses_top', title: null } as unknown as SessionInfo;
  it('by the first thing said, 新对话 before anything is said', () => {
    expect(displayTitle(top, {})).toBe('新对话');
    expect(displayTitle(top, { ses_top: '帮我看看工作文件夹里有哪些文件' })).toBe('帮我看看工作文件夹里有哪些文件');
  });
});

describe('AgentStore', () => {
  it('a start never opens on the mail sorting thread, though it is top-level and first in the list', async () => {
    const backend = new FakeBackend({ speed: 0, seed: false });
    const real = await backend.listSessions();
    const triage = { ...(real[0] ?? {}), id: 'ses_triage', parentId: null, role: 'top', templateId: 'mail-triage', title: null } as unknown as SessionInfo;
    vi.spyOn(backend, 'listSessions').mockResolvedValue([triage, ...real]);
    const store = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await store.init();
    expect(store.state.get().activeId).not.toBe('ses_triage');
    expect(store.state.get().transcripts.ses_triage).toBeUndefined();
    expect(launchSession([triage])).toBeNull();
    const chat = { id: 'ses_chat', parentId: null, role: 'top' } as unknown as SessionInfo;
    expect(launchSession([triage, chat])).toBe('ses_chat');
  });

  it('a stop at a provider’s 花费上限 keeps its words, its 模型 button and the provider after the conversation is read again; 未计价 reaches the list', async () => {
    const backend = new FakeBackend({ speed: 0, seed: false });
    const store = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await store.init();
    // the first call (about 0.85) goes; the next finds the limit for the period reached
    backend.setSpendLimit('p-1', { usd: 0.5, days: 7, fromMs: Date.now() - 1000 });
    await store.send(null, '花费上限 整理需求');
    const id = store.state.get().activeId!;
    await vi.waitFor(() => expect(store.state.get().transcripts[id]?.errorAction).toBe('models'));
    await new Promise((r) => setTimeout(r, 50)); // the reload after the run ended
    expect(store.state.get().transcripts[id]).toMatchObject({ errorAction: 'models', errorProvider: 'p-1', error: expect.stringMatching(/^已达 7 天花费上限，\d+\/\d+ \d\d:\d\d 恢复$/) });
    await store.send(null, '未计价 公司网关');
    const gw = store.state.get().activeId!;
    await vi.waitFor(() => expect(store.state.get().sessions.find((s) => s.id === gw)?.unpriced).toBe(true));
  });

  it('a question stopped while it waited: the card is cancelled, and answering it anyway sends nothing that shows an error', async () => {
    const backend = new FakeBackend({ speed: 0, seed: false });
    const store = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await store.init();
    await store.send(null, '帮我问问纪要怎么写');
    const id = store.state.get().activeId!;
    const askOf = () => store.state.get().transcripts[id]?.items.flatMap((i) => (i.kind === 'response' ? i.blocks : [])).find((b) => b.type === 'ask') as { callId: string; cancelled?: boolean } | undefined;
    await vi.waitFor(() => expect(askOf()).toBeTruthy());
    const callId = askOf()!.callId;
    await store.stop(id);
    await vi.waitFor(() => expect(askOf()?.cancelled).toBe(true));
    await store.answer(id, callId, '只写结论');
    expect(store.state.get().notice).toBeUndefined();
    expect(askOf()?.cancelled).toBe(true);
  });

  it('a card the core no longer knows (no pending ask): marked cancelled, no notice with the core’s English', async () => {
    const backend = new FakeBackend({ speed: 0, seed: false });
    const store = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await store.init();
    const id = store.state.get().activeId ?? (await backend.createSession({})).id;
    store.state.set((v) => ({ ...v, transcripts: { ...v.transcripts, [id]: { items: [{ kind: 'response', id: 'r', interrupted: false, blocks: [{ type: 'ask', callId: 'gone', question: '？', options: ['A'] }] }] } } }));
    await store.answer(id, 'gone', 'A');
    expect(store.state.get().notice).toBeUndefined();
    expect(store.state.get().transcripts[id]?.items[0]).toMatchObject({ blocks: [{ callId: 'gone', cancelled: true }] });
  });

  it('keeps every file card of a call across the reload after a run (they only arrive as events)', async () => {
    const backend = new FakeBackend({ speed: 0, seed: false });
    // Stored history without the lists (as when the event came but the stored meta has only the first card).
    const getMessages = backend.getMessages.bind(backend);
    backend.getMessages = async (...args: Parameters<typeof getMessages>) =>
      (await getMessages(...args)).map((m) => {
        if (!m.meta?.fileCardLists) return m;
        const { fileCardLists, ...meta } = m.meta;
        void fileCardLists;
        return { ...m, meta };
      });
    const store = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await store.init();
    await store.send(null, '把报价汇总一下');
    const id = store.state.get().activeId!;
    await vi.waitFor(() => {
      const t = store.state.get().transcripts[id];
      expect(t?.lastRun).toBeTruthy();
      expect(Object.values(t?.fileCardLists ?? {}).some((l) => l.length === 8)).toBe(true);
    });
  });

  it('does not create a session until the first message is sent', async () => {
    const backend = new FakeBackend({ speed: 0, seed: false });
    const store = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await store.init();
    // The core makes the assistant's default thread itself; 新对话 adds nothing until you write.
    const top = await backend.getTopSession();
    store.newChat();
    store.newChat();
    expect((await backend.listSessions()).map((x) => x.id)).toEqual([top.id]);
    // First use: the message goes into the assistant's still-empty thread, no extra one.
    await store.send(null, '你好');
    expect((await backend.listSessions()).map((x) => x.id)).toEqual([top.id]);
    expect(store.state.get().activeId).toBe(top.id);
    // After that, 新对话 starts a new conversation.
    store.newChat();
    await store.send(null, '再开一个');
    const sessions = await backend.listSessions();
    expect(sessions).toHaveLength(2);
    expect(store.state.get().activeId).toBe(sessions.find((x) => x.id !== top.id)?.id);
    backend.dispose();
  });

  it('opens on the empty window while nothing was said, and the first message uses 默认模型 as it is now', async () => {
    const backend = new FakeBackend({ speed: 0, seed: false });
    const top = await backend.getTopSession();
    const store = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await store.init();
    expect(store.state.get().activeId).toBeNull();
    // 默认模型 was changed after the thread was made.
    store.setDefaultModel({ providerId: 'p-2', model: 'deepseek-v4-pro' });
    await store.send(null, '你好');
    expect(store.state.get().activeId).toBe(top.id);
    const now = await backend.getSession(top.id);
    expect([now?.providerId, now?.model]).toEqual(['p-2', 'deepseek-v4-pro']);
    backend.dispose();
  });

  it('names untitled conversations by their first line after a restart', async () => {
    const backend = new FakeBackend({ speed: 0, seed: false });
    const first = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await first.init();
    await first.send(null, '你好');
    first.newChat();
    await first.send(null, '帮我看看报价单');
    // A fresh window over the same core (the app was closed and opened again).
    const again = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await again.init();
    await vi.waitFor(() => expect(Object.values(again.state.get().firstLines).sort()).toEqual(['你好', '帮我看看报价单']));
    backend.dispose();
  });

  it('renames and deletes a project; its conversations leave the list, not just the project', async () => {
    const backend = new FakeBackend({ speed: 0 });
    const store = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await store.init();
    await vi.waitFor(() => expect(store.state.get().projects.length).toBe(8));
    expect(await store.renameProject('p-budget', '  ')).toBe('请填写项目名称。');
    expect(await store.renameProject('p-budget', '2027 年度预算')).toBeNull();
    expect(store.state.get().sessions.find((x) => x.id === 's-pm-2')?.title).toBe('2027 年度预算');
    await store.open('s-w-4');
    expect(await store.deleteProject('p-budget')).toBeNull();
    const v = store.state.get();
    expect(v.projects.map((p) => p.id)).toEqual(['p-review', 'p-models', 'p-t1', 'p-l1', 'p-l2', 'p-games', 'p-game']);
    expect(v.sessions.some((x) => x.id === 's-pm-2' || x.id === 's-w-4')).toBe(false);
    // The open conversation was in it: back to the assistant.
    expect(v.activeId).toBe(v.topId);
    backend.dispose();
  });
});

describe('deleting a conversation and choosing its working folder', () => {
  it('deletes the open conversation: it leaves the list and the window goes to a new conversation', async () => {
    const backend = new FakeBackend({ speed: 0, seed: false });
    const store = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await store.init();
    await store.send(null, '你好');
    const id = store.state.get().activeId!;
    expect(await store.deleteSession(id)).toBeNull();
    await vi.waitFor(() => expect(store.state.get().sessions.some((x) => x.id === id)).toBe(false));
    expect(store.state.get().activeId).toBeNull();
  });

  it('a project manager is not deleted on its own: what went wrong is said', async () => {
    const backend = new FakeBackend({ speed: 0, seed: false });
    const store = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await store.init();
    const p = await backend.createProject!({ name: '样机评审' });
    expect(await store.deleteSession(p.managerSessionId)).not.toBeNull();
  });

  it('chooses the folder once; a refusal is said in the window’s words', async () => {
    const backend = new FakeBackend({ speed: 0, seed: false });
    const store = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await store.init();
    await store.send(null, '你好');
    const id = store.state.get().activeId!;
    // Not while it runs.
    await vi.waitFor(async () => expect((await backend.getSession(id))?.status).toBe('idle'));
    expect(store.state.get().sessions.find((x) => x.id === id)?.canChooseCwd).toBe(true);
    expect(await store.chooseCwd(id, 'D:/资料/报价')).toBeNull();
    const after = store.state.get().sessions.find((x) => x.id === id);
    expect([after?.cwd, after?.canChooseCwd]).toEqual(['D:/资料/报价', false]);
    expect(await store.chooseCwd(id, 'D:/别处')).toBe('工作文件夹已选定，不能更改。');
    expect(store.state.get().notice).toBe('工作文件夹已选定，不能更改。');
  });

  it('says each refusal in standard words; a failed move names the file and what could not be put back', () => {
    const r = (code: 'cwd.not_changeable' | 'cwd.busy' | 'cwd.bad_folder' | 'cwd.move_failed', more = {}) => cwdErrorText({ ok: false, code, message: 'x', ...more });
    expect(r('cwd.busy')).toBe('对话进行中，结束后再选择文件夹。');
    expect(r('cwd.bad_folder')).toBe('无法使用该文件夹，请选择其他文件夹。');
    expect(r('cwd.move_failed', { file: 'C:/data/ses_1/报价.xlsx' })).toBe('移动「报价.xlsx」失败，已放回原处，工作文件夹未更改。');
    expect(r('cwd.move_failed', { file: 'C:\\data\\a.txt', notRestored: ['C:\\data\\b.txt'] })).toBe('移动「a.txt」失败，已放回原处，工作文件夹未更改；1 个文件未能放回：b.txt。');
  });
});

describe('starting with no model set up', () => {
  it('does not ask the core for its top conversation (it could not make one and would log an error); with a model it does', async () => {
    const backend = new FakeBackend({ speed: 0, seed: false });
    const getTopSession = vi.spyOn(backend, 'getTopSession');
    await new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) }).init(undefined, { hasModel: false });
    expect(getTopSession).not.toHaveBeenCalled();
    await new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) }).init();
    expect(getTopSession).toHaveBeenCalledTimes(1);
  });

  it('a sentence typed on a memory page goes to memoryAsks, not to 整理; refusals come back in words', async () => {
    const backend = new FakeBackend({ speed: 0, seed: false });
    const store = new AgentStore({ agent: backend, onAgentEvent: (l) => backend.onEvent(l) });
    await store.init();
    await store.addMemory('周报每周五交', { name: '周报', summary: '每周五交周报' });
    await store.refreshMemories();
    const entryId = store.state.get().memoryEntries![0]!.id;
    expect(await store.askMemory({ entry: entryId }, '摘要改成周五下午交')).toBeNull();
    await vi.waitFor(() => expect(store.state.get().memoryAsks?.[0]).toMatchObject({ by: 'ask', status: 'done', ask: { entry: entryId, text: '摘要改成周五下午交' } }));
    expect((store.state.get().tidies ?? []).some((t) => t.by === 'ask')).toBe(false);
    backend.setMemoryEnabled(false);
    expect(await store.askMemory({ entry: entryId }, '删掉')).toBe('记忆已关闭');
  });
});

