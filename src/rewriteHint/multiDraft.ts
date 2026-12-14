import { textMark } from './pickDraft';

/**
 * 「一起改这层的图」里填的修改要求,填一下存一下(本 fork 独有)。
 *
 * 以前只在弹窗里:AI 改失败、点了取消、手机把页面杀了,填的要求就全没了,要重新输入。
 * 现在存在浏览器 localStorage 里,再打开同一楼自动带回来;改成功了或点「清空」才删。
 * 每张图的要求按那张图当时的提示词认(不按第几张):中途加图、挪位置后序号变了也找得回;
 * 提示词已经变了的那张(说明改过了)要求就不带了。
 */

const STORAGE_KEY = 'bbi-multi-rewrite-drafts';
const MAX_DRAFTS = 30;

export interface MultiDraft {
  /** 每张写了要求的图:mark 是那张图提示词的指纹 */
  hints: Array<{ mark: string; seq: number; text: string }>;
  common: string;
  who: string;
  savedAt: number;
}

type Drafts = Record<string, MultiDraft>;

function load(): Drafts {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Drafts) : {};
  } catch {
    return {};
  }
}

function store(drafts: Drafts): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(drafts));
  } catch {
    // 存不下(隐私模式 / 空间满)就算了,不影响改图本身
  }
}

function isDraft(value: unknown): value is MultiDraft {
  const draft = value as MultiDraft;
  return (
    !!draft &&
    typeof draft.common === 'string' &&
    typeof draft.who === 'string' &&
    Array.isArray(draft.hints) &&
    draft.hints.every(h => !!h && typeof h.mark === 'string' && typeof h.text === 'string' && typeof h.seq === 'number')
  );
}

export function multiDraftKey(chatId: string, floor: number, swipeId: number): string {
  return `${chatId}\u0000${floor}\u0000${swipeId}`;
}

export interface DraftSlot {
  seq: number;
  /** 这张图现在的提示词原文 */
  tag: string;
}

/** 弹窗里现在填的 → 存档;什么都没填返回 undefined(调用方据此删掉存档)。 */
export function multiDraftFrom(
  slots: DraftSlot[],
  hints: string[],
  common: string,
  who: string,
  now = Date.now(),
): MultiDraft | undefined {
  const kept = slots
    .map((slot, i) => ({ mark: textMark(slot.tag), seq: slot.seq, text: hints[i] ?? '' }))
    .filter(hint => hint.text.trim());
  if (!kept.length && !common.trim()) return undefined;
  return { hints: kept, common, who, savedAt: now };
}

/**
 * 存档 → 现在这几张图各自的要求(和 slots 一一对应)。
 * 提示词没变的才带回来,同样提示词有好几张时先对同一个序号的;一条都带不回来返回 undefined。
 */
export function multiDraftPick(
  draft: MultiDraft | undefined,
  slots: DraftSlot[],
): { hints: string[]; common: string; who: string } | undefined {
  if (!isDraft(draft)) return undefined;
  const left = draft.hints.filter(hint => hint.text.trim());
  const take = (match: (hint: MultiDraft['hints'][number]) => boolean): string | undefined => {
    const at = left.findIndex(match);
    return at < 0 ? undefined : left.splice(at, 1)[0].text;
  };
  const marks = slots.map(slot => textMark(slot.tag));
  const hints: Array<string | undefined> = slots.map((slot, i) => take(h => h.mark === marks[i] && h.seq === slot.seq));
  slots.forEach((_, i) => {
    hints[i] ??= take(h => h.mark === marks[i]);
  });
  const out = hints.map(text => text ?? '');
  if (!out.some(text => text.trim()) && !draft.common.trim()) return undefined;
  return { hints: out, common: draft.common, who: draft.who };
}

export function readMultiDraft(key: string): MultiDraft | undefined {
  const draft = load()[key];
  return isDraft(draft) ? draft : undefined;
}

export function saveMultiDraft(key: string, draft: MultiDraft | undefined): void {
  const drafts = load();
  const had = key in drafts;
  delete drafts[key];
  if (draft) drafts[key] = draft;
  else if (!had) return;
  const keys = Object.keys(drafts);
  for (const old of keys.slice(0, Math.max(0, keys.length - MAX_DRAFTS))) delete drafts[old];
  store(drafts);
}
