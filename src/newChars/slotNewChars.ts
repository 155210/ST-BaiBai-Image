import type { PositionedCharOp } from '@/autoTag/charAnchors';
import { getContext } from '@/st/context';
import { saveChatSurely } from '@/st/saveChat';
import {
  BBI_CHAR_EXTRA_KEY,
  makeCharTagFloorDelta,
  readCharTagFloorDelta,
  recomputeCharTags,
  type CharTagAutoOp,
} from '@/state/charTags';

/**
 * fork:单张重写 / 挑段落加图 / 挑段落重画时,AI 报的角色变化也要收下。
 *
 * 上游在这几条路上把 AI 的 changes 全扔了(怕首次分析建过的档再建一遍)。可用户常常
 * 就是让它「把缺的人补进角色库」,或者正好挑中了角色变样(变矮、剪发)的那段,AI 照做了,
 * 结果库里一点没变。这里放行两种:
 * - 「新建」且名字在本楼为止的库里确实没有;
 * - 改库里已有角色的某一栏,且新值和库里现在的不一样(一样的就是重复,不收)。
 */

const key = (name: string) => name.trim().toLowerCase();

type KnownEntry = { name: string; fields?: Partial<Record<string, string>>; raw?: string; nl?: string };

function currentValue(entry: KnownEntry, field: string): string {
  if (field === 'raw') return entry.raw ?? '';
  if (field === 'nl') return entry.nl ?? '';
  return entry.fields?.[field] ?? '';
}

/** 留下库里没有的新角色建档,以及对已有角色真正有变化的字段更新(同一次里重复建同一个人只算一次)。 */
export function slotCharOps(ops: PositionedCharOp[], known: KnownEntry[]): PositionedCharOp[] {
  const byKey = new Map(known.map(entry => [key(entry.name), entry]));
  const created = new Set<string>();
  return ops.filter(item => {
    const k = key(item.op.name);
    if (!k) return false;
    if (item.op.kind === 'new') {
      if (byKey.has(k) || created.has(k)) return false;
      created.add(k);
      return true;
    }
    const entry = byKey.get(k);
    if (!entry) return created.has(k); // 同一次输出里刚建的人,紧接着的变化照收
    return currentValue(entry, item.op.field).trim() !== item.op.value.trim();
  });
}

/** 合进这一楼已有的角色增量:同一 swipe 就接在后面,换过 swipe 的旧增量不算数。 */
export function mergeFloorOps(existing: { swipe: number; ops: CharTagAutoOp[] } | null, swipe: number, ops: CharTagAutoOp[]): CharTagAutoOp[] {
  const kept = existing && existing.swipe === swipe ? existing.ops : [];
  return [...kept, ...ops];
}

/** 正文写回成功后,把新角色和角色变化记进这一楼并落盘,再刷新角色库。 */
export async function saveNewChars(floor: number, swipe: number, ops: CharTagAutoOp[]): Promise<void> {
  if (!ops.length) return;
  const ctx = getContext();
  const message = ctx?.chat?.[floor];
  if (!ctx || !message) return;
  const delta = makeCharTagFloorDelta(mergeFloorOps(readCharTagFloorDelta(message), swipe, ops), swipe);
  message.extra = { ...(message.extra ?? {}), [BBI_CHAR_EXTRA_KEY]: delta };
  recomputeCharTags();
  await saveChatSurely(ctx);
  const added = ops.filter(op => op.kind === 'new').map(op => op.name);
  const changed = [...new Set(ops.filter(op => op.kind === 'set').map(op => op.name))];
  if (added.length) toastr.info(`已把 ${added.join('、')} 加进本聊天的角色库`, '柏宝绘');
  if (changed.length) toastr.info(`已按剧情更新 ${changed.join('、')} 的角色档案`, '柏宝绘');
}
