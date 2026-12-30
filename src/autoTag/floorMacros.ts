import type { STMessage } from '@/st/context';
import { stripImageTags } from '@/st/imageTagRegex';

/**
 * fork:按「目标楼」展开酒馆里跟聊天位置有关的宏。
 *
 * 酒馆的 {{lastMessage}} / {{lastCharMessage}} 等永远取**整段聊天的最后一楼**。重型预设
 * 和世界书条目里常写这类宏(「根据 {{lastCharMessage}} 写生图 tag」),自动 tag 跑的是最新楼,
 * 两边碰巧一致;单楼操作、批量对旧楼写 tag 时就成了「让写 34 楼,预设里塞的却是最新一楼」,
 * 模型照着最新楼写。这里在交给 substituteParams 之前,先把这几个宏换成目标楼的值:
 * 当作聊天只到目标楼为止,其余宏照旧交给酒馆。
 */

interface MacroRule {
  name: string;
  value: () => string;
}

function lastIndex(chat: STMessage[], end: number, pick: (m: STMessage) => boolean): number {
  for (let i = Math.min(end, chat.length - 1); i >= 0; i--) if (chat[i] && pick(chat[i])) return i;
  return -1;
}

function textAt(chat: STMessage[], index: number, floor: number): string {
  if (index < 0) return '';
  const mes = chat[index]?.mes ?? '';
  // 目标楼去掉旧的生图 tag:与默认提示词里的「目标正文」同一口径(重新生成时旧 tag 不是正文)
  return index === floor ? stripImageTags(mes) : mes;
}

export function floorMacroRules(chat: STMessage[], floor: number): MacroRule[] {
  const target = chat[floor];
  return [
    { name: 'lastMessage', value: () => textAt(chat, floor, floor) },
    { name: 'lastMessageId', value: () => String(floor) },
    // 目标楼就是要写 tag 的那一楼:即使被 /hide 隐藏(is_system)也算它
    { name: 'lastCharMessage', value: () => textAt(chat, target && !target.is_user ? floor : lastIndex(chat, floor, m => !m.is_user && !m.is_system), floor) },
    { name: 'lastUserMessage', value: () => textAt(chat, lastIndex(chat, floor, m => m.is_user && !m.is_system), floor) },
    { name: 'lastSwipeId', value: () => (Array.isArray(target?.swipes) ? String(target.swipes.length) : '') },
    { name: 'currentSwipeId', value: () => (typeof target?.swipe_id === 'number' ? String(target.swipe_id + 1) : '') },
  ];
}

/** 先换掉目标楼相关的宏,再交给 substitute(酒馆 substituteParams)展开其余的。 */
export function substituteAtFloor(
  text: string,
  chat: STMessage[] | undefined,
  floor: number | undefined,
  substitute?: (text: string) => string,
): string {
  let out = text;
  if (chat && typeof floor === 'number' && floor >= 0 && floor < chat.length && out.includes('{{')) {
    for (const rule of floorMacroRules(chat, floor)) {
      const re = new RegExp(`\\{\\{\\s*${rule.name}\\s*\\}\\}`, 'gi');
      // 函数形式替换:正文里的 $& 之类不会被当成替换模式
      if (re.test(out)) out = out.replace(re, () => rule.value());
    }
  }
  return substitute ? substitute(out) : out;
}

/** 给 assembleHeavyMessages 用的 substitute:按目标楼展开。 */
export function floorSubstituter(
  chat: STMessage[] | undefined,
  floor: number | undefined,
  substitute?: (text: string) => string,
): (text: string) => string {
  return text => substituteAtFloor(text, chat, floor, substitute);
}
