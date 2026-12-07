import { describe, expect, it } from 'vitest';

import { slotHasName, slotNameChips, splitNames, toggleName } from './slotFilter';

const items = [
  { seq: 0, names: ['陈曦', '张艺'], context: { passages: ['陈曦走进来'] } },
  { seq: 1, names: ['张艺'], context: { passages: ['张艺坐下'] } },
  { seq: 2, names: [], context: { passages: ['只有 tag 的图，正文里提到陈曦'] } },
  { seq: 3, names: [], context: null },
];

describe('按人物筛图', () => {
  it('快捷人名按出现张数排', () => {
    expect(slotNameChips(items)).toEqual(['张艺', '陈曦']);
  });

  it('角色块或图前正文里有这个名字就算', () => {
    expect(items.filter(i => slotHasName(i, '陈曦')).map(i => i.seq)).toEqual([0, 2]);
    expect(items.filter(i => slotHasName(i, ' 张艺 ')).map(i => i.seq)).toEqual([0, 1]);
  });

  it('没填名字:全都算', () => {
    expect(items.filter(i => slotHasName(i, '')).length).toBe(4);
  });

  it('可以选好几个人:有其中任何一个就列出来', () => {
    expect(items.filter(i => slotHasName(i, '陈曦、张艺')).map(i => i.seq)).toEqual([0, 1, 2]);
    expect(items.filter(i => slotHasName(i, '陈曦, 张艺')).map(i => i.seq)).toEqual([0, 1, 2]);
  });

  it('点名字按钮:点一下加上,再点拿掉,手填的不动', () => {
    expect(toggleName('', '陈曦')).toBe('陈曦');
    expect(toggleName('陈曦', '张艺')).toBe('陈曦、张艺');
    expect(toggleName('陈曦、张艺', '陈曦')).toBe('张艺');
    expect(toggleName('小王，陈曦', '陈曦')).toBe('小王');
    expect(toggleName('', 'Hatsune Miku')).toBe('Hatsune Miku');
    expect(splitNames(' 陈曦，陈曦 、 张艺 ')).toEqual(['陈曦', '张艺']);
  });
});
