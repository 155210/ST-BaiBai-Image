import { slotKey } from '@/floor/genState';
import { getContext } from '@/st/context';
import { saveChatSurely } from '@/st/saveChat';

import { nlForSend } from './send';

/**
 * 单张图「出图不发自然语言」(本 fork 独有)。
 *
 * 渠道上的「生成自然语言」管全部;这里按张记:图片浏览大图的菜单、「一起改这层的图」里勾了的那几张,
 * 出图时只发 tag。正文里的 tag 不动(理由同 send.ts)。
 *
 * 存在哪:消息 extra 的 bbiNoNl[swipeId] = 勾了的序号数组,跟着这一楼走——删掉前面的楼、
 * 聊天改名、换设备都不会错位。早先存在浏览器里(按 聊天名|楼号|swipe|序号 记,最多 300 张),
 * 楼号一变就挂到别的图上;旧记录仍然认,这一楼第一次改勾选时搬进 extra。
 * 不是当前聊天的楼(拿不到消息)才退回浏览器那份。
 */

export const NO_NL_KEY = 'bbiNoNl';
const STORAGE_KEY = 'bbi-no-nl-slots';
const MAX = 300;

function load(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

function store(keys: string[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(keys.slice(-MAX)));
  } catch {
    // 存不下就只在这次生效不了,不影响出图
  }
}

export interface SlotRef {
  chatId: string;
  messageId: number;
  swipeId: number;
  seq: number;
}

function keyOf(at: SlotRef): string {
  return slotKey(at.chatId, at.messageId, at.swipeId, at.seq);
}

/** 这一楼的消息(只在它属于当前聊天时拿得到)。 */
function messageOf(at: Omit<SlotRef, 'seq'>): { extra?: Record<string, unknown> } | null {
  const context = getContext();
  if (!context || context.getCurrentChatId?.() !== at.chatId) return null;
  return context.chat?.[at.messageId] ?? null;
}

/** extra 里记的序号;这个 swipe 还没记过返回 null(调用方退回浏览器那份旧记录)。 */
function extraSeqs(message: { extra?: Record<string, unknown> } | null, swipeId: number): number[] | null {
  const list = (message?.extra?.[NO_NL_KEY] as Record<string, unknown> | undefined)?.[String(swipeId)];
  return Array.isArray(list) ? list.filter((n): n is number => Number.isInteger(n)) : null;
}

function writeExtraSeqs(message: { extra?: Record<string, unknown> }, swipeId: number, seqs: number[]): void {
  const all = { ...((message.extra?.[NO_NL_KEY] as Record<string, unknown> | undefined) ?? {}) };
  all[String(swipeId)] = [...new Set(seqs)].sort((a, b) => a - b);
  message.extra = { ...(message.extra ?? {}), [NO_NL_KEY]: all };
  const context = getContext();
  if (context?.saveChat) void saveChatSurely(context).catch(() => {});
}

/** 浏览器里这一楼这个 swipe 的旧记录:勾了的序号。take = 顺手删掉(搬进 extra 时用)。 */
function legacySeqs(at: Omit<SlotRef, 'seq'>, take = false): number[] {
  const prefix = `${at.chatId}|${at.messageId}|${at.swipeId}|`;
  const keys = load();
  const mine = keys.filter(k => k.startsWith(prefix));
  if (take && mine.length) store(keys.filter(k => !k.startsWith(prefix)));
  return mine.map(k => Number(k.slice(prefix.length))).filter(n => Number.isInteger(n));
}

export function slotNoNl(at: SlotRef): boolean {
  const seqs = extraSeqs(messageOf(at), at.swipeId);
  return seqs ? seqs.includes(at.seq) : load().includes(keyOf(at));
}

export function setSlotNoNl(at: SlotRef, on: boolean): void {
  const message = messageOf(at);
  if (message) {
    const seqs = (extraSeqs(message, at.swipeId) ?? legacySeqs(at, true)).filter(seq => seq !== at.seq);
    if (on) seqs.push(at.seq);
    writeExtraSeqs(message, at.swipeId, seqs);
    return;
  }
  const key = keyOf(at);
  const keys = load().filter(k => k !== key);
  if (on) keys.push(key);
  store(keys);
}

/** 出图前过一遍:这张勾了「不发自然语言」就把 nl 清掉再发。 */
export function nlForSlot<T extends SlotRef & { nl: string; characters: { name: string; tag: string; nl: string }[] }>(job: T): T {
  return slotNoNl(job) ? nlForSend(false, job) : job;
}

/** 本楼的图挪了位置(按画面放回原位):「不发自然语言」跟着图走。perm[旧序号] = 新序号。 */
export function remapSlotNoNl(at: Omit<SlotRef, 'seq'>, perm: number[]): void {
  const message = messageOf(at);
  const seqs = extraSeqs(message, at.swipeId);
  if (message && seqs) {
    const next = seqs.map(seq => perm[seq] ?? seq);
    if (next.some((seq, i) => seq !== seqs[i])) writeExtraSeqs(message, at.swipeId, next);
    return;
  }
  const keys = load();
  const moved = new Map(perm.map((to, from) => [keyOf({ ...at, seq: from }), keyOf({ ...at, seq: to })]));
  if (!keys.some(k => moved.has(k))) return;
  store(keys.map(k => moved.get(k) ?? k));
}
