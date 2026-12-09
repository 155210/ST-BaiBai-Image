import { describe, expect, it, vi } from 'vitest';

vi.mock('@/st/context', () => ({ getContext: () => null }));
vi.mock('@/state/settings', () => ({ settings: { excludes: { customStripTags: [] } }, getTagGenChannel: () => null }));

const { parsePositions, permuteMemo, permuteStore, reorderTags } = await import('./reposition');

const tag = (n: string) => `<bbi_image>${n}</bbi_image>`;

describe('按画面放回原位', () => {
  it('乱了的图挪回各自那段后面,序号跟着变', () => {
    // 图 A 画第 3 段、图 B 画第 1 段,现在都堆在最后
    const text = ['第一段', '第二段', '第三段', tag('A'), tag('B')].join('\n');
    const out = reorderTags(text, new Map([[0, 'P3'], [1, 'P1']]), []);
    expect(out?.text).toBe(['第一段', tag('B'), '第二段', '第三段', tag('A')].join('\n'));
    expect(out?.perm).toEqual([1, 0]);
  });

  it('同一段后面几张按原来先后;没给位置的(书内插图)不动', () => {
    const text = ['甲', tag('BOOK'), '乙', tag('X'), '丙', tag('Y')].join('\n');
    const out = reorderTags(text, new Map([[1, 'P1'], [2, 'P1']]), []);
    expect(out?.text).toBe(['甲', tag('X'), tag('Y'), tag('BOOK'), '乙', '丙'].join('\n'));
    expect(out?.perm).toEqual([2, 0, 1]);
  });

  it('位置本来就对:正文不变', () => {
    const text = ['甲', tag('A'), '乙', tag('B')].join('\n');
    const out = reorderTags(text, new Map([[0, 'P1'], [1, 'P2']]), []);
    expect(out?.text).toBe(text);
    expect(out?.perm).toEqual([0, 1]);
  });

  it('段落编号对不上就不挪', () => {
    expect(reorderTags(['甲', tag('A')].join('\n'), new Map([[0, 'P9']]), [])).toBeNull();
  });

  it('解析 AI 的回答,张数或编号不对就报错', () => {
    expect(parsePositions('好的\n{"positions":["P2","⟦P1⟧", 3]}', 3, ['P1', 'P2', 'P3'])).toEqual(['P2', 'P1', 'P3']);
    expect(parsePositions('{"positions":[{"image":1,"after":"P2"}]}', 1, ['P2'])).toEqual(['P2']);
    expect(() => parsePositions('{"positions":["P2"]}', 2, ['P2'])).toThrow();
    expect(() => parsePositions('{"positions":["P8"]}', 1, ['P2'])).toThrow();
    expect(() => parsePositions('没有', 1, ['P2'])).toThrow();
  });

  it('图片记录和提示词历史跟着新序号走,别的 swipe 不动', () => {
    const store = { '0': { h1: [{ slotSeq: 0, path: 'a' }], h2: [{ slotSeq: 1, path: 'b' }] }, '1': { h3: [{ slotSeq: 0, path: 'c' }] } } as never;
    const next = permuteStore(store, 0, [1, 0]) as unknown as Record<string, Record<string, Array<{ slotSeq: number }>>>;
    expect(next['0'].h1[0].slotSeq).toBe(1);
    expect(next['0'].h2[0].slotSeq).toBe(0);
    expect(next['1'].h3[0].slotSeq).toBe(0);
    expect(permuteMemo({ '0': { '0': ['x'], '1': ['y'] } }, 0, [1, 0])).toEqual({ '0': { '1': ['x'], '0': ['y'] } });
  });
});
