import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMsg } from '@/api/client';
import { heavySlotEntry, type HeavyPresetSettings } from '@/autoTag/heavyPreset';

// 按画面放回原位问 AI 时也认「重型提示词」:直接用 / 解析失败后改用,请求出错不换。
const tag = (n: string) => `<bbi_image>${n}</bbi_image>`;
const chat = [{ is_user: false, mes: ['第一段', '第二段', tag('A')].join('\n'), name: 'A', swipe_id: 0, extra: {} }];
const settingsMock = {
  excludes: { customStripTags: [] as string[] },
  autoTag: { retryCount: 2, heavyPreset: null as unknown as HeavyPresetSettings },
};

vi.mock('@/api/client', () => ({ requestCompletion: vi.fn(), requestViaMainApi: vi.fn() }));
vi.mock('@/st/context', () => ({
  getContext: () => ({ chat, getCurrentChatId: () => 'c', substituteParams: (t: string) => t.replaceAll('{{char}}', '小雪') }),
}));
vi.mock('@/state/settings', () => ({ settings: settingsMock, getTagGenChannel: () => null }));
vi.mock('./sources', () => ({ recordedPassageIds: () => new Map() }));
vi.mock('./seqStates', () => ({ applySeqPerm: vi.fn(async () => {}), permuteMemo: vi.fn() }));
vi.mock('@/st/messageEdit', () => ({
  applyMessageText: vi.fn(async (_f: number, build: (s: string) => string | null) => (build(chat[0].mes) ? 'saved' : 'build-failed')),
}));

const { requestViaMainApi } = await import('@/api/client');
const { repositionFloor } = await import('./reposition');

type Call = { messages: ChatMsg[]; source: string };
const calls: Call[] = [];
function script(outcomes: Array<'bad' | 'net' | 'ok'>): void {
  vi.mocked(requestViaMainApi).mockImplementation(async (messages, opts = {}) => {
    calls.push({ messages, source: opts.source ?? '' });
    const outcome = outcomes[calls.length - 1] ?? 'bad';
    if (outcome === 'net') throw new Error('network down');
    const raw = outcome === 'ok' ? '{"positions":["P1"]}' : '抱歉我不能输出 JSON';
    opts.validate?.(raw);
    return raw;
  });
}

function preset(over: Partial<HeavyPresetSettings> = {}): HeavyPresetSettings {
  return {
    enabled: true,
    alwaysUse: false,
    name: 'p',
    entries: [
      { id: 'main', name: 'Main', role: 'system', content: '写给{{char}}', enabled: true, position: 'relative', depth: 4, order: 100 },
      heavySlotEntry(),
    ],
    squash: false,
    extras: [],
    ...over,
  };
}
const isHeavy = (c: Call) => c.messages[0]?.content === '写给小雪';

beforeEach(() => {
  calls.length = 0;
  settingsMock.autoTag.retryCount = 2;
  settingsMock.autoTag.heavyPreset = preset();
});

describe('按画面放回原位 · 重型预设', () => {
  it('解析失败后剩下的重试改用重型预设,成功就挪', async () => {
    script(['bad', 'ok']);
    const out = await repositionFloor(0);
    expect(out.kind).toBe('done');
    expect(calls).toHaveLength(2);
    expect(isHeavy(calls[0])).toBe(false);
    expect(isHeavy(calls[1])).toBe(true);
    expect(calls[1].source).toContain('重型预设');
    expect(calls[1].messages.slice(1)).toEqual(calls[0].messages);
  });

  it('开了「直接用」第一次就用重型预设', async () => {
    settingsMock.autoTag.heavyPreset = preset({ alwaysUse: true });
    script(['ok']);
    expect((await repositionFloor(0)).kind).toBe('done');
    expect(isHeavy(calls[0])).toBe(true);
  });

  it('请求本身出错不换重型', async () => {
    script(['net', 'net', 'net']);
    expect((await repositionFloor(0)).kind).toBe('failed');
    expect(calls.every(c => !isHeavy(c))).toBe(true);
  });

  it('重型开关关着就一直用默认', async () => {
    settingsMock.autoTag.heavyPreset = preset({ enabled: false, alwaysUse: true });
    script(['bad', 'bad', 'bad']);
    expect((await repositionFloor(0)).kind).toBe('failed');
    expect(calls).toHaveLength(3);
    expect(calls.every(c => !isHeavy(c))).toBe(true);
  });
});
