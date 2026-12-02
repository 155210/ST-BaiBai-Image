/**
 * fork:「一起改这层的图」按人物筛图——只看出现了某人的那几张,底下的共同要求只改这几张。
 *
 * 算「出现」:这张图的多人提示词里有这个名字(NAI 角色块),或它前面那几段正文里提到了。
 * 只用 tag 出图(没有角色块)时靠正文判断,所以也能筛。
 */

export interface FilterableSlot {
  seq: number;
  /** 这张图提示词里的角色名(NAI 多人角色块) */
  names: string[];
  /** 图前正文 */
  context?: { passages: string[] } | null;
}

const norm = (s: string) => s.trim().toLowerCase();

/** 筛选栏的快捷人名:本楼各张图里出现过的角色名,按出现张数从多到少。 */
export function slotNameChips(items: FilterableSlot[]): string[] {
  const count = new Map<string, { name: string; n: number }>();
  for (const item of items) {
    for (const name of new Set(item.names.map(n => n.trim()).filter(Boolean))) {
      const k = norm(name);
      const hit = count.get(k) ?? { name, n: 0 };
      hit.n++;
      count.set(k, hit);
    }
  }
  return [...count.values()].sort((a, b) => b.n - a.n).map(e => e.name);
}

/** 这张图里有没有这个人。没填名字 = 全都算。 */
export function slotHasName(item: FilterableSlot, query: string): boolean {
  const q = norm(query);
  if (!q) return true;
  if (item.names.some(name => norm(name).includes(q))) return true;
  return (item.context?.passages ?? []).some(p => norm(p).includes(q));
}
