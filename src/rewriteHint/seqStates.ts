import { remapSlotNoNl } from '@/nlSwitch/perSlot';
import { PROMPT_MEMO_KEY } from '@/promptVersions/versions';
import { getContext } from '@/st/context';
import { saveChatSurely } from '@/st/saveChat';

/**
 * 本楼的图换了序号(挪位置、中间插了一张、按画面放回原位)之后,按序号记的那些状态跟着走:
 * 「这张不发自然语言」的勾(存在浏览器里)和提示词历史(消息 extra 的 bbiPromptMemo)。
 * 图片记录的 slotSeq 由各自的写回一并重排,不在这里。perm[旧序号] = 新序号。
 */

/** 提示词历史(按序号记的那份)跟着挪。 */
export function permuteMemo(memo: unknown, swipeId: number, perm: number[]): unknown {
  const bucket = (memo as Record<string, Record<string, unknown>> | undefined)?.[String(swipeId)];
  if (!memo || typeof memo !== 'object' || !bucket) return memo;
  const next: Record<string, unknown> = {};
  for (const [seq, list] of Object.entries(bucket)) next[String(perm[Number(seq)] ?? seq)] = list;
  return { ...(memo as Record<string, unknown>), [String(swipeId)]: next };
}

/** 正文已经按新顺序存好之后调用。没有序号变化就什么都不做。 */
export async function applySeqPerm(at: { chatId: string; floor: number; swipeId: number }, perm: number[]): Promise<void> {
  if (!perm.some((to, from) => to !== from)) return;
  remapSlotNoNl({ chatId: at.chatId, messageId: at.floor, swipeId: at.swipeId }, perm);
  const context = getContext();
  const message = context?.chat?.[at.floor];
  if (!context || !message?.extra?.[PROMPT_MEMO_KEY]) return;
  message.extra = { ...message.extra, [PROMPT_MEMO_KEY]: permuteMemo(message.extra[PROMPT_MEMO_KEY], at.swipeId, perm) };
  await saveChatSurely(context).catch(() => {});
}
