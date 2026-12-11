import { BBI_IMAGE_EXTRA_KEY, type BbiImageStore } from '@/floor/storage';
import { getContext } from '@/st/context';
import { saveChatSurely } from '@/st/saveChat';

/**
 * 聊天改名后把图片记录里记的聊天名一起改掉。
 *
 * 每条图片记录存了出图时的聊天名(entry.chatId),删图时拿它和当前聊天比:不一样就当成
 * 「从别的聊天复制来的、文件可能共用」,只删记录不删文件(storage.isImageFileShared)。
 * 聊天一改名,改名前出的图全都对不上,删图再也删不掉文件,图库里越积越多。
 * 酒馆改名会发 CHAT_RENAMED(带新旧文件名),在这里把本聊天的记录改成新名字。
 */

const bare = (name: unknown): string => String(name ?? '').replace(/\.jsonl$/i, '');

function renameInExtra(extra: Record<string, unknown> | undefined, from: string, to: string): boolean {
  const store = extra?.[BBI_IMAGE_EXTRA_KEY] as BbiImageStore | undefined;
  if (!extra || !store || typeof store !== 'object') return false;
  let changed = false;
  const next: BbiImageStore = {};
  for (const [swipe, bucket] of Object.entries(store)) {
    next[swipe] = {};
    for (const [hash, list] of Object.entries(bucket ?? {})) {
      next[swipe][hash] = Array.isArray(list)
        ? list.map(entry => {
            if (entry?.chatId !== from) return entry;
            changed = true;
            return { ...entry, chatId: to };
          })
        : list;
    }
  }
  if (changed) extra[BBI_IMAGE_EXTRA_KEY] = next;
  return changed;
}

/** 把整个聊天里记着旧名的图片记录改成新名(含各 swipe 自己那份 extra)。返回有没有改动。 */
export function renameChatInImages(
  chat: Array<{ extra?: Record<string, unknown>; swipe_info?: Array<{ extra?: Record<string, unknown> }> }>,
  oldName: string,
  newName: string,
): boolean {
  const from = bare(oldName);
  const to = bare(newName);
  if (!from || !to || from === to) return false;
  let changed = false;
  for (const message of chat) {
    if (!message) continue;
    if (renameInExtra(message.extra, from, to)) changed = true;
    for (const info of message.swipe_info ?? []) if (renameInExtra(info?.extra, from, to)) changed = true;
  }
  return changed;
}

export function bindChatRename(): void {
  const context = getContext();
  const event = context?.eventTypes?.CHAT_RENAMED;
  if (!context?.eventSource || !event) return; // 旧版酒馆没有这个事件:保持原来的保守行为
  context.eventSource.on(event, (data: unknown) => {
    const { oldFileName, newFileName } = (data ?? {}) as { oldFileName?: string; newFileName?: string };
    const current = getContext();
    // 改的是别的聊天(从聊天列表里改名)就不管:它的记录不在内存里
    if (!current || bare(current.getCurrentChatId?.()) !== bare(newFileName)) return;
    if (!renameChatInImages(current.chat ?? [], String(oldFileName ?? ''), String(newFileName ?? ''))) return;
    void saveChatSurely(current).catch(error => console.warn('[柏宝绘] 聊天改名后更新图片记录失败', error));
  });
}
