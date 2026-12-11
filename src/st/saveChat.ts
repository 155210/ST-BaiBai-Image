/**
 * 单楼写回用的「存盘」:酒馆的 saveChat 在上一次保存还没完成时只等 1 秒,等不到就在控制台
 * 写一句警告后**直接返回、不保存也不抛错**(script.js saveChatConditional)。调用方看到的是
 * 「保存成功」,内容却只在内存里,这时刷新页面,tag 和图片记录就丢了。
 *
 * 外面看不到酒馆的「正在保存」标志,只能看耗时:被放弃的那次一定等满了 1 秒。
 * 所以一次调用拖到接近 1 秒就当它可能被放弃,再存一次(那时上一次保存多半已经结束);
 * 真的只是存得慢的话,多存一次也只是多一次请求。批量流程另有逐楼核对(batch/verifySaved.ts)。
 */

/** 酒馆等上一次保存的上限是 1000ms,每 100ms 看一次;留一点余量。 */
const MAYBE_SKIPPED_MS = 950;
const MAX_TRIES = 3;

export async function saveChatSurely(
  context: { saveChat: () => Promise<void> },
  now: () => number = () => Date.now(),
): Promise<void> {
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const startedAt = now();
    await context.saveChat();
    if (now() - startedAt < MAYBE_SKIPPED_MS) return;
  }
  console.warn('[柏宝绘] 酒馆一直在保存别的内容，这次写入可能还没存到服务器（下次保存会一起带上）');
}
