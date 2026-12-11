interface PendingGeneration {
  chatId: string;
  type: string;
}

let pending: PendingGeneration | null = null;

/** Only a real, non-dry-run character generation may arm automatic tag creation. */
export function beginGeneration(chatId: string, type: unknown, dryRun: unknown): void {
  if (!chatId || dryRun || typeof type !== 'string' || type === 'quiet' || type === 'impersonate') return;
  pending = { chatId, type };
}

/**
 * 酒馆收尾时发出的渲染类型不一定等于开始时的类型:非流式的 saveReply 会把 regenerate
 * 改写成 normal,非流式「继续」开始是 continue、渲染是 appendFinal。逐字比对会让这些
 * 路径永远对不上(自动 tag 静默失效),所以只认「是不是一次真实生成的收尾渲染」。
 */
const GENERATION_RENDER_TYPES = new Set(['normal', 'regenerate', 'swipe', 'continue', 'append', 'appendFinal']);

/** Consume the generation only when its final rendered message belongs to the same run and chat. */
export function consumeGeneration(chatId: string, type: unknown): boolean {
  if (!pending || pending.chatId !== chatId) return false;
  if (pending.type !== type && !(typeof type === 'string' && GENERATION_RENDER_TYPES.has(type))) return false;
  pending = null;
  return true;
}

export function clearGeneration(): void {
  pending = null;
}
