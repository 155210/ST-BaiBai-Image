import { beforeEach, describe, expect, it } from 'vitest';

import { multiDraftFrom, multiDraftKey, multiDraftPick, readMultiDraft, saveMultiDraft } from './multiDraft';

const memory = new Map<string, string>();
beforeEach(() => {
  memory.clear();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => void memory.set(key, value),
    removeItem: (key: string) => void memory.delete(key),
  };
});

const slots = [
  { seq: 0, tag: '<bbi_image>a</bbi_image>' },
  { seq: 1, tag: '<bbi_image>b</bbi_image>' },
  { seq: 2, tag: '<bbi_image>a</bbi_image>' },
];

describe('一起改这层的图:存下填的要求', () => {
  it('什么都没填不存', () => {
    expect(multiDraftFrom(slots, ['', ' ', ''], '  ', '美铃')).toBeUndefined();
  });

  it('关掉再打开,每张的要求和共同要求都带回来', () => {
    const key = multiDraftKey('chat', 5, 0);
    saveMultiDraft(key, multiDraftFrom(slots, ['', '换成全身', '改成夜晚'], '都加上下雨', '美铃', 1));
    expect(multiDraftPick(readMultiDraft(key), slots)).toEqual({
      hints: ['', '换成全身', '改成夜晚'],
      common: '都加上下雨',
      who: '美铃',
    });
  });

  it('中间加了图序号变了,按提示词找回;提示词变了的那张不带', () => {
    const draft = multiDraftFrom(slots, ['', '换成全身', '改成夜晚'], '', '', 1);
    const now = [
      { seq: 0, tag: '<bbi_image>new</bbi_image>' },
      { seq: 1, tag: '<bbi_image>a</bbi_image>' },
      { seq: 2, tag: '<bbi_image>b</bbi_image>' },
      { seq: 3, tag: '<bbi_image>a</bbi_image>' },
    ];
    // 存的是第 3 张那个 a 的要求:现在有两张 a,给先遇到的那张
    expect(multiDraftPick(draft, now)?.hints).toEqual(['', '改成夜晚', '换成全身', '']);
    const rewritten = [slots[0], { seq: 1, tag: '<bbi_image>b2</bbi_image>' }, slots[2]];
    expect(multiDraftPick(draft, rewritten)?.hints).toEqual(['', '', '改成夜晚']);
    expect(multiDraftPick(draft, [{ seq: 0, tag: '<bbi_image>x</bbi_image>' }])).toBeUndefined();
  });

  it('同样提示词有好几张时,先对同一个序号的', () => {
    const draft = multiDraftFrom(slots, ['', '', '只改第三张'], '', '', 1);
    expect(multiDraftPick(draft, slots)?.hints).toEqual(['', '', '只改第三张']);
  });

  it('清空就是存一份空的', () => {
    const key = multiDraftKey('chat', 5, 0);
    saveMultiDraft(key, multiDraftFrom(slots, ['x', '', ''], '', '', 1));
    saveMultiDraft(key, undefined);
    expect(readMultiDraft(key)).toBeUndefined();
  });

  it('只留最近 30 楼的', () => {
    for (let i = 0; i < 35; i++) saveMultiDraft(multiDraftKey('chat', i, 0), multiDraftFrom(slots, ['x', '', ''], '', '', i));
    expect(readMultiDraft(multiDraftKey('chat', 0, 0))).toBeUndefined();
    expect(readMultiDraft(multiDraftKey('chat', 34, 0))).toBeDefined();
  });
});
