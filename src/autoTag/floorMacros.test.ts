import { describe, expect, it } from 'vitest';
import type { STMessage } from '@/st/context';
import { assembleHeavyMessages, heavySlotEntry, type HeavyEntry } from './heavyPreset';
import { floorSubstituter, substituteAtFloor } from './floorMacros';

const msg = (mes: string, is_user = false, extra: Partial<STMessage> = {}): STMessage =>
  ({ mes, is_user, is_system: false, name: is_user ? 'U' : 'C', ...extra }) as STMessage;

const chat: STMessage[] = [
  msg('开场'),
  msg('用户甲', true),
  msg('第二楼正文<bbi_image>{"tag":"old"}</bbi_image>', false, { swipes: ['a', 'b'], swipe_id: 1 }),
  msg('用户乙', true),
  msg('最新一楼正文'),
];

describe('substituteAtFloor', () => {
  it('把 lastMessage 一类宏换成目标楼的值,而不是最新楼', () => {
    const out = substituteAtFloor(
      '{{lastCharMessage}}|{{lastMessage}}|{{ lastUserMessage }}|{{LASTMESSAGEID}}|{{currentSwipeId}}/{{lastSwipeId}}',
      chat,
      2,
    );
    expect(out).toBe('第二楼正文|第二楼正文|用户甲|2|2/2');
  });

  it('其余宏交给酒馆的 substituteParams,正文里的 $& 不被当成替换模式', () => {
    const local = [...chat];
    local[2] = msg('价格 $& 元');
    const out = substituteAtFloor('{{char}}说:{{lastCharMessage}}', local, 2, t => t.replace('{{char}}', '小雪'));
    expect(out).toBe('小雪说:价格 $& 元');
  });

  it('被隐藏的目标楼也算 lastCharMessage', () => {
    const local = [...chat];
    local[2] = msg('隐藏楼', false, { is_system: true });
    expect(substituteAtFloor('{{lastCharMessage}}', local, 2)).toBe('隐藏楼');
  });

  it('没给楼号时原样交给 substitute', () => {
    expect(substituteAtFloor('{{lastMessage}}', chat, undefined, t => `[${t}]`)).toBe('[{{lastMessage}}]');
  });

  it('重型预设条目按目标楼展开', () => {
    const entries: HeavyEntry[] = [
      { ...heavySlotEntry(), id: 'x', name: 'x', content: '给这一楼写 tag:{{lastCharMessage}}', enabled: true },
      heavySlotEntry(),
    ];
    const out = assembleHeavyMessages(entries, [{ role: 'user', content: '默认' }], floorSubstituter(chat, 2));
    expect(out[0].content).toBe('给这一楼写 tag:第二楼正文');
  });
});
