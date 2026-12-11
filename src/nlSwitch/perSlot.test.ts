import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nlForSlot, setSlotNoNl, slotNoNl } from './perSlot';

const at = { chatId: 'c', messageId: 3, swipeId: 0, seq: 1 };
const job = { ...at, nl: 'A girl.', characters: [{ name: 'A', tag: 'girl', nl: 'Waving.' }], prompt: '1girl' };

describe('单张图出图不发自然语言', () => {
  beforeEach(() => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    });
  });

  it('没勾照常发', () => {
    expect(slotNoNl(at)).toBe(false);
    expect(nlForSlot(job)).toBe(job);
  });

  it('勾了只清这一张的 nl，取消又照常发', () => {
    setSlotNoNl(at, true);
    expect(nlForSlot(job)).toMatchObject({ nl: '', characters: [{ name: 'A', tag: 'girl', nl: '' }], prompt: '1girl' });
    expect(nlForSlot({ ...job, seq: 0 }).nl).toBe('A girl.');
    setSlotNoNl(at, false);
    expect(nlForSlot(job).nl).toBe('A girl.');
  });

  it('浏览器存不了也不报错', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } });
    expect(() => setSlotNoNl(at, true)).not.toThrow();
    expect(slotNoNl(at)).toBe(false);
  });
});

describe('勾选跟着楼层走(存在消息 extra 里)', () => {
  beforeEach(() => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    });
  });

  it('当前聊天的楼:记进 extra,旧的浏览器记录搬过来;前面删了一楼也不错位', async () => {
    const { remapSlotNoNl } = await import('./perSlot');
    setSlotNoNl({ ...at, seq: 0 }, true); // 还没有上下文:落在浏览器里(旧记录)
    const message: { extra?: Record<string, unknown> } = {};
    const chat = [{}, {}, {}, message];
    vi.stubGlobal('window', {
      SillyTavern: { getContext: () => ({ chat, getCurrentChatId: () => 'c', saveChat: async () => undefined }) },
    });
    expect(slotNoNl({ ...at, seq: 0 })).toBe(true);

    setSlotNoNl(at, true);
    expect(message.extra?.bbiNoNl).toEqual({ '0': [0, 1] });

    chat.shift(); // 前面删了一楼,这条消息变成第 2 楼
    expect(slotNoNl({ ...at, messageId: 2 })).toBe(true);
    expect(slotNoNl({ ...at, messageId: 2, seq: 2 })).toBe(false);

    remapSlotNoNl({ chatId: 'c', messageId: 2, swipeId: 0 }, [2, 0, 1]);
    expect(message.extra?.bbiNoNl).toEqual({ '0': [0, 2] });
    vi.unstubAllGlobals();
  });
});
