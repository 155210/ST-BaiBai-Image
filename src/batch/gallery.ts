import { slotImageState, slotJob, type SlotImageState } from '@/batch/imageFloor';
import { backendStatus } from '@/generate';
import { getGenRecord, slotKey, type GenRecord } from '@/floor/genState';
import { generateSlot } from '@/floor/slotGenerate';
import { confirmImageMissing, isImageMissing } from '@/floor/missingImages';
import { confirmImageDelete } from '@/floor/deleteConfirm';
import { hydrateMessage } from '@/floor/hydrate';
import {
  deleteImageResult,
  historyEntries,
  latestStaleEntry,
  promptHash,
  readStore,
  type BbiImageEntry,
} from '@/floor/storage';
import { charTagLib, type CharTagEntry } from '@/state/charTags';
import { closePanel } from '@/state/ui';
import { detectCharacters } from './galleryChars';
import { getContext, isAiStoryMessage, type STContext, type STMessage } from '@/st/context';
import { parseImageTagContent, parseImageTags, type ImageTagContent } from '@/st/imageTagRegex';

/**
 * 批量页「图片浏览」:按楼层范围列出每个 tag 槽位(一个 tag = 一张卡片)和它的图。
 * 全部从聊天数据算,不需要楼层显示在页面上;操作走与楼层卡片同一套函数。
 */

export interface GallerySlot {
  floor: number;
  seq: number;
}

export type GalleryFilter = 'all' | SlotImageState;
/** asc = 楼层正序;desc = 楼层倒序;recent = 最近出图的在前(重新生成过的会排到最前)。 */
export type GalleryOrder = 'asc' | 'desc' | 'recent';
export type GallerySize = 'l' | 'm' | 's';

/** 大 = 一行 1 张,中 = 一行 2 张,小 = 一行 3 张;每页张数随档位变。 */
export const GALLERY_SIZES: Record<GallerySize, { cols: number; page: number; label: string }> = {
  l: { cols: 1, page: 8, label: '大' },
  m: { cols: 2, page: 12, label: '中' },
  s: { cols: 3, page: 18, label: '小' },
};

/** 范围内有 tag 的 AI 楼,每个 tag 一个槽位。 */
export function listSlots(chat: STMessage[], floors: number[]): GallerySlot[] {
  return floors.flatMap(floor => {
    const message = chat[floor];
    if (!isAiStoryMessage(message)) return [];
    return parseImageTags(message.mes).map((_, seq) => ({ floor, seq }));
  });
}

export interface SlotView {
  floor: number;
  seq: number;
  swipeId: number;
  /** tag 原文(含 <bbi_image> 壳)。 */
  tag: string;
  content: ImageTagContent;
  state: SlotImageState;
  /** 当前提示词的图(文件还在的),时间正序。 */
  history: BbiImageEntry[];
  /** 没有当前提示词的图时,旧提示词最新的那张。 */
  stale: BbiImageEntry | null;
}

/** 现读一个槽位;楼没了或 tag 少了返回 null。 */
export function readSlot(chat: STMessage[], slot: GallerySlot): SlotView | null {
  const message = chat[slot.floor];
  if (!isAiStoryMessage(message)) return null;
  const tag = parseImageTags(message.mes)[slot.seq];
  if (tag === undefined) return null;
  const swipeId = message.swipe_id ?? 0;
  const store = readStore(message);
  const hash = promptHash(tag);
  const alive = (entry: BbiImageEntry | null) => !!entry?.path && !isImageMissing(entry.path);
  const history = historyEntries(store, swipeId, hash, slot.seq).filter(alive);
  const staleEntry = latestStaleEntry(store, swipeId, hash, slot.seq);
  return {
    ...slot,
    swipeId,
    tag,
    content: parseImageTagContent(tag),
    state: slotImageState(message, tag, slot.seq),
    history,
    stale: !history.length && alive(staleEntry) ? staleEntry : null,
  };
}

/**
 * 这个槽位最近一次出图的时间(不论新旧提示词,文件还在的才算);没有图返回 0。
 * 只读 extra 里的记录,不解析 tag,2000 张卡片每次重算也不卡。
 */
export function slotLatestAt(chat: STMessage[], slot: GallerySlot): number {
  const message = chat[slot.floor];
  const bucket = message ? readStore(message)?.[String(message.swipe_id ?? 0)] : undefined;
  let latest = 0;
  for (const list of Object.values(bucket ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if ((entry.slotSeq ?? 0) !== slot.seq || !entry.path || isImageMissing(entry.path)) continue;
      if (entry.createdAt > latest) latest = entry.createdAt;
    }
  }
  return latest;
}

/** 「按人物筛选」里的「没认出人物」:提示词里没写名字、也对不上角色库的卡片。 */
export const NO_CHARACTER = '\u0000none';

/** 每条消息解析一次:正文和角色库都没变就用上次的结果(列表每 1.5 秒重算一遍,几千张卡片也不卡)。 */
const namesCache = new WeakMap<STMessage, { mes: string; lib: readonly CharTagEntry[]; names: string[][] }>();

/**
 * 这张卡片画了哪些人物;楼没了或认不出返回空数组。
 * tag 里写了名字的用名字,没写的拿角色库的外貌词去对(见 galleryChars.ts)。
 */
export function slotCharacters(
  chat: STMessage[],
  slot: GallerySlot,
  library: readonly CharTagEntry[] = charTagLib.entries,
): string[] {
  const message = chat[slot.floor];
  if (!message || typeof message.mes !== 'string') return [];
  let cached = namesCache.get(message);
  if (!cached || cached.mes !== message.mes || cached.lib !== library) {
    cached = {
      mes: message.mes,
      lib: library,
      names: parseImageTags(message.mes).map(tag => detectCharacters(parseImageTagContent(tag), library)),
    };
    namesCache.set(message, cached);
  }
  return cached.names[slot.seq] ?? [];
}

export interface CharacterCount {
  name: string;
  count: number;
}

/** 范围里出现过的人物和各自的卡片数(多的在前,一样多按名字排);none = 没认出人物的卡片数。 */
export function listCharacters(
  chat: STMessage[],
  slots: GallerySlot[],
  library?: readonly CharTagEntry[],
): { rows: CharacterCount[]; none: number } {
  const counts = new Map<string, number>();
  let none = 0;
  for (const slot of slots) {
    const names = slotCharacters(chat, slot, library);
    if (!names.length) none++;
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const rows = [...counts].map(([name, count]) => ({ name, count }));
  rows.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { rows, none };
}

/** character:'' = 不按人物筛;NO_CHARACTER = 只看没认出人物的;其它 = 只看画了这个人的(合照也算)。 */
export function filterSlots(
  chat: STMessage[],
  slots: GallerySlot[],
  filter: GalleryFilter,
  order: GalleryOrder,
  character = '',
  library?: readonly CharTagEntry[],
): GallerySlot[] {
  const byState = filter === 'all' ? slots : slots.filter(slot => readSlot(chat, slot)?.state === filter);
  const list = !character
    ? byState
    : byState.filter(slot => {
        const names = slotCharacters(chat, slot, library);
        return character === NO_CHARACTER ? !names.length : names.includes(character);
      });
  if (order === 'desc') return [...list].reverse();
  if (order === 'recent') {
    // 最近出图的在前;一样新(或都没图)的按楼层倒序
    const at = new Map(list.map(slot => [slot, slotLatestAt(chat, slot)]));
    return [...list].sort((a, b) => at.get(b)! - at.get(a)! || b.floor - a.floor || b.seq - a.seq);
  }
  return list;
}

/** 查过的文件(不论在不在)不重复查。 */
const checked = new Set<string>();

/**
 * 逐个问服务器这些图片文件还在不在(HEAD,不下载图片)。确认 404 的记进 missingImages 册,
 * 楼层卡片与这里都会按「没图」算(多半是在图库里删掉的)。网络出错一律当它还在。
 */
export async function checkSlotFiles(chat: STMessage[], slots: GallerySlot[]): Promise<number> {
  const paths = new Set<string>();
  for (const slot of slots) {
    const message = chat[slot.floor];
    const bucket = message ? readStore(message)?.[String(message.swipe_id ?? 0)] : undefined;
    if (!bucket) continue;
    for (const list of Object.values(bucket)) {
      for (const entry of list) {
        if ((entry.slotSeq ?? 0) === slot.seq && entry.path && !checked.has(entry.path)) paths.add(entry.path);
      }
    }
  }
  const queue = [...paths];
  let gone = 0;
  const worker = async () => {
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      if (await confirmImageMissing(path)) gone++;
      checked.add(path);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
  return gone;
}

/** 关掉柏宝绘窗口,交给 ST 自己的 /chat-jump 跳到那一楼(没显示出来的旧楼它会自己加载)。 */
export async function jumpToFloor(floor: number): Promise<void> {
  const context = getContext() as
    | (STContext & { executeSlashCommandsWithOptions?: (text: string) => Promise<unknown> })
    | null;
  if (!context?.executeSlashCommandsWithOptions) {
    toastr.warning('这个版本的酒馆不支持跳转楼层', '柏宝绘');
    return;
  }
  closePanel();
  try {
    await context.executeSlashCommandsWithOptions(`/chat-jump ${floor}`);
  } catch (error) {
    console.warn('[柏宝绘] 跳转楼层失败', error);
    toastr.warning(`没能跳到第 ${floor} 楼`, '柏宝绘');
  }
}

/** 卡片和大图上显示的进度字样。 */
export function busyLabel(record: GenRecord | undefined): string {
  if (!record) return '';
  if (record.retry) return `受限，等第 ${record.retry.attempt}/${record.retry.max} 次重试`;
  return record.phase === 'queued' ? '排队中…' : '生成中…';
}

/** 生成中 / 排队中:这时不能再点重roll 或编辑。 */
export function isSlotBusy(chatId: string, view: SlotView): boolean {
  const phase = getGenRecord(slotKey(chatId, view.floor, view.swipeId, view.seq))?.phase;
  return phase === 'queued' || phase === 'generating';
}

/** 重roll:按楼层里现在的 tag 出一张新图,与卡片上的「重绘 / 生成图片」同一条路。 */
export async function regenerateSlot(floor: number, seq: number): Promise<void> {
  const status = backendStatus();
  if (!status.configured) {
    toastr.warning(status.reason || '出图渠道还没配好', '柏宝绘');
    return;
  }
  const context = getContext();
  const chatId = context?.getCurrentChatId?.() ?? '';
  const message = context?.chat?.[floor];
  if (!chatId || !message) return;
  const job = slotJob(chatId, floor, message, seq);
  if (!job) return;
  const phase = getGenRecord(slotKey(chatId, floor, job.swipeId, seq))?.phase;
  if (phase === 'queued' || phase === 'generating') return;
  await generateSlot(job);
}

/** 删一张图(与卡片上的删除同一套:先确认,删记录和 images 里的文件)。 */
export async function deleteSlotImage(
  floor: number,
  swipeId: number,
  entry: BbiImageEntry,
  roll?: { index: number; total: number },
): Promise<boolean> {
  // 一张卡片 roll 过好几次时写清楚只删哪一次,免得以为整组都没了
  const which =
    roll && roll.total > 1
      ? `只删第 ${roll.index + 1}/${roll.total} 次这一张，另外 ${roll.total - 1} 次保留。`
      : '同一提示词的其它历史结果不受影响。';
  const choice = await confirmImageDelete(
    roll && roll.total > 1 ? `删除第 ${roll.index + 1} 次这张图` : '删除这张图',
    which,
    entry,
  );
  if (!choice) return false;
  // 旧提示词的图在别的 hash 桶里,要用它自己的 promptHash
  const removed = await deleteImageResult(floor, swipeId, promptHash(entry.prompt), entry.generationId, choice.forceFile);
  if (!removed) {
    toastr.error('删除失败,聊天记录未能保存', '柏宝绘');
    return false;
  }
  if (removed === 'kept') {
    toastr.info('这张图可能被其他分支共用，只删了本线的记录，文件保留（可在图库里删除）', '柏宝绘');
  }
  const context = getContext();
  if (context) hydrateMessage(floor, context);
  return true;
}
