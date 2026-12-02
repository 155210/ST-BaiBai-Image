import { choiceDialog } from '@/components/confirm';
import { isEntryFileSharedHere, type BbiImageEntry } from '@/floor/storage';

/**
 * 楼层卡片和批量画廊共用的删图确认。
 * 文件可能被其他分支共用时多给一个「连文件一起删」按钮;默认按钮只删本线记录。
 * 返回 false = 取消;否则 forceFile 表示用户要求连文件一起删。
 */
export async function confirmImageDelete(
  title: string,
  lead: string,
  entry: BbiImageEntry,
): Promise<false | { forceFile: boolean }> {
  if (!isEntryFileSharedHere(entry)) {
    const result = await choiceDialog({
      title,
      text: `${lead}这张图的聊天记录删掉后无法恢复；images 中的文件会一并删除，files 中的旧图保留。`,
      confirmText: '删除',
      tone: 'danger',
    });
    return result ? { forceFile: false } : false;
  }
  const result = await choiceDialog({
    title,
    text: `${lead}这张图可能被其他分支共用。只删记录：本线看不到这张图，其他分支不受影响，文件留在图库里。连文件一起删：其他分支里的这张图也会显示不出来，无法恢复。`,
    confirmText: '只删记录',
    altText: '连文件一起删',
    tone: 'danger',
  });
  if (!result) return false;
  return { forceFile: result === 'alt' };
}
