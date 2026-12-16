import { describe, expect, it } from 'vitest';

import { mergeFloorOps, slotCharOps } from './slotNewChars';

const op = (kind: 'new' | 'set', name: string, field = 'body', value = 'petite') =>
  ({ op: (kind === 'new' ? { kind, name } : { kind, name, field, value }) as never, sourceLine: 0 });
const names = (out: { op: unknown }[]) => out.map(i => (i.op as { name: string }).name);

describe('单张重写 / 挑段落也收新角色和角色变化', () => {
  it('只留库里没有的新建,同一次重复建只算一次', () => {
    const out = slotCharOps([op('new', '陈曦'), op('new', '张艺'), op('new', ' 陈曦 ')], [{ name: '张艺' }, { name: '黄' }]);
    expect(names(out)).toEqual(['陈曦']);
  });

  it('已有角色体型变了(变矮)要收', () => {
    const known = [{ name: '山内清香', fields: { body: 'tall, slim' } }];
    expect(names(slotCharOps([op('set', '山内清香', 'body', 'petite, short')], known))).toEqual(['山内清香']);
  });

  it('和库里现值一样的不重复记', () => {
    const known = [{ name: '山内清香', fields: { body: 'petite, short' } }];
    expect(slotCharOps([op('set', '山内清香', 'body', ' petite, short ')], known)).toEqual([]);
  });

  it('库里没有、这次也没新建的人,改字段不收;刚建的人紧接着的变化照收', () => {
    expect(slotCharOps([op('set', '路人')], [])).toEqual([]);
    expect(names(slotCharOps([op('new', '小雪'), op('set', '小雪', 'hair', 'short hair')], []))).toEqual(['小雪', '小雪']);
  });

  it('合进本楼增量:同 swipe 接在后面,换了 swipe 就重来', () => {
    const a = { kind: 'new', name: 'A' } as never;
    const b = { kind: 'new', name: 'B' } as never;
    expect(mergeFloorOps({ swipe: 0, ops: [a] }, 0, [b])).toEqual([a, b]);
    expect(mergeFloorOps({ swipe: 1, ops: [a] }, 0, [b])).toEqual([b]);
    expect(mergeFloorOps(null, 0, [b])).toEqual([b]);
  });
});
