import { floorSubstituter } from '@/autoTag/floorMacros';
import { requestCompletion, requestViaMainApi, type ChatMsg } from '@/api/client';
import { prepareTargetText } from '@/autoTag/clean';
import { assembleHeavyMessages, heavyFirst, heavyPresetUsable } from '@/autoTag/heavyPreset';
import { isBookImageTag } from '@/bookImages/keep';
import { getGenRecord, slotKey } from '@/floor/genState';
import { BBI_IMAGE_EXTRA_KEY, type BbiImageStore } from '@/floor/storage';
import { applySeqPerm, permuteMemo } from './seqStates';
import { getContext } from '@/st/context';
import { applyMessageText } from '@/st/messageEdit';
import { parseImageTagContent, parseImageTags, stripImageTags } from '@/st/imageTagRegex';
import { getTagGenChannel, settings } from '@/state/settings';

import { passageLine } from './move';
import { recordedPassageIds } from './sources';

/**
 * fork:「一起改这层的图」里的「按画面放回原位」——图不重出,只把位置乱了的图挪回它画的那段后面。
 *
 * 每张图该放哪:先看出图时记下的段落(挑段落生图 / 再加图记的,「再加图」里标「出过第 N 张」的那份),
 * 放到那几段的最后一段后面——这是准的;没记录的(比如自动写 tag 出的、提示词被改写过的)才问一次 AI,
 * 给它按段编号的正文和这几张的提示词,让它说该放在哪段后面。
 * 然后在正文里把这些 tag 拿掉、插回那段的行尾。书内插图(epub 导入的)不动。
 *
 * 【图片不能丢】图片记录按 promptHash + slotSeq 认领,挪了位置序号会变:同一次写回里把
 * 本楼(当前 swipe)图片记录的 slotSeq 按新顺序重排(与 move.ts 的单张挪位置同一套做法),
 * 提示词历史、「不发自然语言」也跟着挪。本楼还有图在排队/生成时不挪。
 *
 * 问 AI 也认「重型提示词」设置,与自动 tag 同口径:开了「直接用」第一次就用导入的酒馆预设;
 * 否则返回解析不过(没给 JSON、张数/编号不对)之后,剩下的重试改用它。请求本身出错不换。
 */

const TAG_RE = /<bbi_image>[\s\S]+?<\/bbi_image>/gi;

/** 每张图给 AI 看的提示词摘要:tag + 自然语言 + 角色,太长截断。 */
export function tagSummary(raw: string, max = 400): string {
  const c = parseImageTagContent(raw);
  const chars = c.characters.map(ch => `${ch.name}(${ch.tag})`).join('；');
  const text = [c.tag, c.nl, chars ? `角色：${chars}` : ''].filter(Boolean).join(' | ');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function buildRepositionMessages(passages: Array<{ id: string; text: string }>, summaries: string[]): ChatMsg[] {
  return [
    {
      role: 'system',
      content:
        '你是小说插图排版助手。每张插图画的是正文里某一段描写的瞬间，应该紧跟在那一段后面。只输出 JSON，不要解释。',
    },
    {
      role: 'user',
      content: [
        '下面是一楼小说正文（每段前面是段落编号），和这楼几张插图的提示词。插图现在的位置乱了。',
        '请判断每张插图画的是正文里哪一段描写的画面，给出它应该放在哪一段后面。',
        '',
        '【正文】',
        ...passages.map(p => `⟦${p.id}⟧ ${p.text}`),
        '',
        '【插图】',
        ...summaries.map((s, i) => `图${i + 1}：${s}`),
        '',
        `只输出：{"positions":["P3","P7"]}，共 ${summaries.length} 项，第 i 项是图 i 应该放在后面的那段编号（必须是上面出现过的编号）。`,
      ].join('\n'),
    },
  ];
}

/** 解析 AI 的回答:每张图放在哪段后面。对不上(张数不对、编号不存在)就抛错,调用方重试。 */
export function parsePositions(raw: string, count: number, ids: string[]): string[] {
  const match = String(raw ?? '').match(/\{[\s\S]*\}/);
  if (!match) throw new Error('AI 没有返回 JSON');
  const data = JSON.parse(match[0]) as { positions?: unknown };
  const list = Array.isArray(data.positions) ? data.positions : [];
  const out = list.map(item => {
    const value = typeof item === 'string' || typeof item === 'number' ? item : (item as { after?: unknown })?.after;
    const id = String(value ?? '').replace(/[⟦⟧\s]/g, '').toUpperCase();
    return /^\d+$/.test(id) ? `P${id}` : id;
  });
  if (out.length !== count) throw new Error(`AI 给了 ${out.length} 个位置，本楼有 ${count} 张图`);
  const bad = out.find(id => !ids.includes(id));
  if (bad) throw new Error(`AI 给的段落编号 ${bad} 不存在`);
  return out;
}

/** 第 line 行(0-based)行尾的字符偏移;越界返回 null。 */
function lineEnd(text: string, line: number): number | null {
  const newline = /\r\n|\n|\r/g;
  let current = 0;
  for (let match = newline.exec(text); match; match = newline.exec(text)) {
    if (current === line) return match.index;
    current += 1;
  }
  return current === line ? text.length : null;
}

/**
 * 把第 seq 个 tag 挪到 targets[seq] 那段后面(没给的 tag 不动)。同一段后面有几张时按原来的先后。
 * 返回新正文和 perm(perm[旧序号] = 新序号);对不上返回 null。
 */
export function reorderTags(
  text: string,
  targets: Map<number, string>,
  stripTags: string[],
): { text: string; perm: number[] } | null {
  const spans = [...text.matchAll(TAG_RE)];
  if (![...targets.keys()].every(seq => spans[seq])) return null;
  // 从后往前删,前面的偏移不受影响;连同它前面那个换行一起删(注入时就是「换行 + tag」)
  let removed = text;
  for (let seq = spans.length - 1; seq >= 0; seq--) {
    if (!targets.has(seq)) continue;
    const span = spans[seq];
    let start = span.index ?? 0;
    let end = start + span[0].length;
    const before = /(?:\r\n|\n|\r)$/.exec(removed.slice(0, start));
    if (before) start -= before[0].length;
    else {
      const after = /^(?:\r\n|\n|\r)/.exec(removed.slice(end));
      if (after) end += after[0].length;
    }
    removed = removed.slice(0, start) + removed.slice(end);
  }
  const eol = /\r\n|\n|\r/.exec(text)?.[0] ?? '\n';
  // 每段的插入点(行尾偏移)→ 按原顺序插进去的 tag
  const inserts = new Map<number, number[]>();
  for (const [seq, id] of [...targets.entries()].sort((a, b) => a[0] - b[0])) {
    const line = passageLine(removed, id, stripTags);
    const at = line === null ? null : lineEnd(removed, line);
    if (at === null) return null;
    inserts.set(at, [...(inserts.get(at) ?? []), seq]);
  }
  let out = removed;
  for (const at of [...inserts.keys()].sort((a, b) => b - a)) {
    const block = (inserts.get(at) ?? []).map(seq => `${eol}${spans[seq][0]}`).join('');
    out = out.slice(0, at) + block + out.slice(at);
  }
  // 新顺序:挪过的按插入点算位置,没挪的按它在 removed 里的位置
  const placed: Array<{ seq: number; pos: number; tie: number }> = [];
  inserts.forEach((seqs, at) => seqs.forEach((seq, k) => placed.push({ seq, pos: at, tie: 1 + k })));
  const kept = [...removed.matchAll(TAG_RE)];
  const keptSeqs = spans.map((_, seq) => seq).filter(seq => !targets.has(seq));
  kept.forEach((m, k) => placed.push({ seq: keptSeqs[k], pos: m.index ?? 0, tie: 0 }));
  placed.sort((a, b) => a.pos - b.pos || a.tie - b.tie);
  const perm: number[] = [];
  placed.forEach((p, i) => {
    perm[p.seq] = i;
  });
  return { text: out, perm };
}

/** 图片记录按新顺序重排 slotSeq(返回新对象)。 */
export function permuteStore(store: BbiImageStore | undefined, swipeId: number, perm: number[]): BbiImageStore | undefined {
  const bucket = store?.[String(swipeId)];
  if (!store || !bucket) return store;
  const next: Record<string, BbiImageStore[string][string]> = {};
  for (const [hash, list] of Object.entries(bucket)) {
    next[hash] = list.map(entry => ({ ...entry, slotSeq: perm[entry.slotSeq ?? 0] ?? entry.slotSeq ?? 0 }));
  }
  return { ...store, [String(swipeId)]: next };
}

export type RepositionResult =
  | { kind: 'done'; total: number; moved: number; byRecord: number; byAi: number }
  | { kind: 'skipped'; reason: string }
  | { kind: 'failed'; reason: string };

/** 按画面把本楼柏宝绘生成的图放回原位,不重新出图。 */
export async function repositionFloor(floor: number): Promise<RepositionResult> {
  const context = getContext();
  const message = context?.chat?.[floor];
  if (!context || !message) return { kind: 'skipped', reason: '找不到这一楼' };
  const chatId = context.getCurrentChatId?.() ?? '';
  const swipeId = message.swipe_id ?? 0;
  const mes = message.mes ?? '';
  const tags = parseImageTags(mes);
  const seqs = tags.flatMap((tag, seq) => (isBookImageTag(tag) ? [] : [seq]));
  if (!seqs.length) return { kind: 'skipped', reason: '本楼没有柏宝绘生成的图' };
  for (let seq = 0; seq < tags.length; seq++) {
    const phase = getGenRecord(slotKey(chatId, floor, swipeId, seq))?.phase;
    if (phase === 'queued' || phase === 'generating') return { kind: 'skipped', reason: '本楼还有图在出，等出完再放回原位' };
  }
  const stripTags = settings.excludes.customStripTags;
  const passages = prepareTargetText(stripImageTags(mes), stripTags).segments.map(s => ({ id: s.id, text: s.text }));
  if (!passages.length) return { kind: 'skipped', reason: '本楼正文没有段落' };
  // 记下过出图段落的按记录放(那组的最后一段),剩下的才问 AI
  const recorded = recordedPassageIds(floor);
  const targets = new Map<number, string>();
  for (const seq of seqs) {
    const picked = recorded.get(seq);
    if (picked?.length) targets.set(seq, picked[picked.length - 1]);
  }
  const ask = seqs.filter(seq => !targets.has(seq));
  if (ask.length) {
    const positions = await askPositions(floor, passages, ask.map(seq => tags[seq]));
    if (typeof positions === 'string') return { kind: 'failed', reason: positions };
    ask.forEach((seq, i) => targets.set(seq, positions[i]));
  }
  const byRecord = seqs.length - ask.length;
  return writePositions(floor, chatId, swipeId, message, tags, targets, stripTags, byRecord, ask.length);
}

/** 问 AI 这几张图该放在哪段后面;失败返回原因。 */
async function askPositions(
  floor: number,
  passages: Array<{ id: string; text: string }>,
  rawTags: string[],
): Promise<string[] | string> {
  const ids = passages.map(p => p.id);
  const messages = buildRepositionMessages(
    passages,
    rawTags.map(raw => tagSummary(raw)),
  );
  const channel = getTagGenChannel();
  const retries = Math.max(0, Math.floor(Number(settings.autoTag.retryCount) || 0));
  const preset = settings.autoTag.heavyPreset;
  const context = getContext();
  const heavy = heavyPresetUsable(preset)
    ? assembleHeavyMessages(
        preset.entries,
        messages,
        floorSubstituter(context?.chat, floor, typeof context?.substituteParams === 'function' ? context.substituteParams.bind(context) : undefined), // fork:{{lastMessage}} 等按目标楼展开
        preset.squash,
      )
    : null;
  let useHeavy = heavyFirst(preset);
  let positions: string[] | null = null;
  let lastError = '';
  for (let attempt = 0; attempt <= retries && !positions; attempt++) {
    const parsed: { value: string[] | null } = { value: null };
    const check = { parseFailed: false };
    const validate = (raw: string) => {
      check.parseFailed = true;
      parsed.value = parsePositions(raw, rawTags.length, ids);
      check.parseFailed = false;
    };
    const attemptHeavy = useHeavy && !!heavy;
    const attemptMessages = attemptHeavy && heavy ? heavy : messages;
    const tier = attemptHeavy ? ' · 重型预设' : '';
    const source = `按画面放回原位(第 ${floor} 楼${retries > 0 ? ` · 第 ${attempt + 1} 次` : ''}${tier})`;
    try {
      if (channel) await requestCompletion(channel, attemptMessages, { source, validate, floor });
      else await requestViaMainApi(attemptMessages, { source, validate });
      positions = parsed.value;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (check.parseFailed) useHeavy = true;
    }
  }
  return positions ?? (lastError || 'AI 没给出位置');
}

async function writePositions(
  floor: number,
  chatId: string,
  swipeId: number,
  message: NonNullable<ReturnType<typeof getContext>>['chat'][number],
  tags: string[],
  targets: Map<number, string>,
  stripTags: string[],
  byRecord: number,
  byAi: number,
): Promise<RepositionResult> {
  let perm: number[] | null = null;
  const result = await applyMessageText(
    floor,
    current => {
      // 问 AI 的时候正文被改了(tag 数变了)就不动,免得挪错
      if (parseImageTags(current).join('\u0000') !== tags.join('\u0000')) return null;
      const next = reorderTags(current, targets, stripTags);
      if (!next) return null;
      perm = next.perm;
      return next.text;
    },
    chatId,
    swipeId,
    message,
    {
      key: BBI_IMAGE_EXTRA_KEY,
      get value() {
        const store = getContext()?.chat?.[floor]?.extra?.[BBI_IMAGE_EXTRA_KEY] as BbiImageStore | undefined;
        return perm ? permuteStore(store, swipeId, perm) : store;
      },
    },
  );
  if (result !== 'saved' || !perm) {
    return { kind: 'failed', reason: result === 'build-failed' ? '正文中途被改了或段落对不上，没有挪' : `没保存上（${result}）` };
  }
  const finalPerm: number[] = perm;
  await applySeqPerm({ chatId, floor, swipeId }, finalPerm);
  return { kind: 'done', total: targets.size, moved: finalPerm.filter((to, from) => to !== from).length, byRecord, byAi };
}

export { permuteMemo };
