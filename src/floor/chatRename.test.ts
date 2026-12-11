import { describe, expect, it } from 'vitest';

import { renameChatInImages } from '@/floor/chatRename';
import { BBI_IMAGE_EXTRA_KEY, isImageFileShared } from '@/floor/storage';

const entry = (chatId: string) => ({ generationId: 'g', path: '/user/images/x/a.png', prompt: 'p', seed: 1, status: 'ready', createdAt: 1, chatId });

describe('聊天改名后图片记录跟着改名', () => {
  it('旧名的记录改成新名(带 .jsonl 也认),别的聊天复制来的不动', () => {
    const mine = { [BBI_IMAGE_EXTRA_KEY]: { '0': { h: [entry('old'), entry('other')] } } };
    const swipe = { [BBI_IMAGE_EXTRA_KEY]: { '1': { h: [entry('old')] } } };
    const chat = [{ extra: mine, swipe_info: [{ extra: swipe }] }, {}];

    expect(renameChatInImages(chat, 'old.jsonl', 'new.jsonl')).toBe(true);

    const list = (mine[BBI_IMAGE_EXTRA_KEY] as Record<string, Record<string, Array<{ chatId: string }>>>)['0'].h;
    expect(list.map(e => e.chatId)).toEqual(['new', 'other']);
    expect(isImageFileShared(list[0] as never, 'new', {})).toBe(false);
    expect(isImageFileShared(list[1] as never, 'new', {})).toBe(true);
    const swiped = (swipe[BBI_IMAGE_EXTRA_KEY] as Record<string, Record<string, Array<{ chatId: string }>>>)['1'].h;
    expect(swiped[0].chatId).toBe('new');
  });

  it('没有要改的就不算改动', () => {
    expect(renameChatInImages([{ extra: {} }], 'a', 'b')).toBe(false);
    expect(renameChatInImages([{ extra: {} }], 'a', 'a')).toBe(false);
  });
});
