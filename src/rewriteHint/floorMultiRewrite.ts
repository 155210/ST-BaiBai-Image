import { mesToSync } from '@/longChat/dirty';
import { h, render } from 'vue';

import { requestManySlotTags, type TagRunOutcome } from '@/autoTag/runner';
import { onChatMutation } from '@/floor/chatObserver';
import { backendStatus } from '@/generate';
import { getContext, isAiStoryMessage } from '@/st/context';
import { parseImageTagContent, parseImageTags } from '@/st/imageTagRegex';
import { isCurrentChatExcluded, settings } from '@/state/settings';

import { slotThumb } from './floorPassageGen';
import MultiRewriteDialog from './MultiRewriteDialog.vue';
import { setSlotNoNl, slotNoNl } from '@/nlSwitch/perSlot';
import { multiDraftFrom, multiDraftKey, multiDraftPick, readMultiDraft, saveMultiDraft } from './multiDraft';
import type { SlotEdit } from './multiRewrite';
import { repositionFloor } from './reposition';
import { textBeforeImage, type ImageContextText } from '@/imageContext/before';
import { generatedSlotSeqs } from '@/bookImages/keep';

/**
 * 楼层「⋯」里的「一起改这层的图」(本 fork 独有):列出本楼每张图,各写修改要求,
 * 一次发给 AI 一起改写提示词,写回后这几张一起重出。留空的那张不动。
 */

const BUTTON_CLASS = 'bbi-multi-rewrite-action';
const ICON_CLASS = 'fa-pen-to-square';
const TITLE = '一起改这层的图（每张写修改要求，一次发给 AI）';
// 与 index.ts 的 HOST_ID 一致
const HOST_ID = 'bbi-app-host';
const LEAVE_MS = 160;

let closeCurrent: (() => void) | null = null;

export interface SlotItem {
  seq: number;
  src?: string;
  /** 这张出图不发自然语言(nlSwitch/perSlot.ts) */
  noNl: boolean;
  /** 这张图前面的几段正文(和图片浏览大图下面那块同一份),对照着写修改要求 */
  context?: ImageContextText | null;
  /** 这张图提示词里的角色名,按人物筛图用(slotFilter.ts) */
  names: string[];
}

/** 上次在这一楼填了没改成的要求(multiDraft.ts),打开时带回来。 */
export interface MultiInitial {
  hints: string[];
  common: string;
  who: string;
}

function setRunning(button: HTMLElement, running: boolean): void {
  button.dataset.running = running ? '1' : '';
  button.classList.toggle(ICON_CLASS, !running);
  button.classList.toggle('fa-spinner', running);
  button.classList.toggle('fa-spin', running);
}

function openDialog(
  floor: number,
  items: SlotItem[],
  onSubmit: (edits: SlotEdit[], noNl: boolean[]) => void,
  onReposition: () => void,
  initial?: MultiInitial,
  onDraft?: (hints: string[], common: string, who: string) => void,
): void {
  const root = document.getElementById(HOST_ID)?.shadowRoot;
  if (!root) return;
  closeCurrent?.();
  const container = document.createElement('div');
  root.appendChild(container);
  let closing = false;
  let closed = false;
  const close = () => {
    if (closeCurrent !== close) return;
    closeCurrent = null;
    closing = true;
    paint();
    setTimeout(() => {
      closed = true;
      render(null, container);
      container.remove();
    }, LEAVE_MS);
  };
  closeCurrent = close;
  const paint = () => {
    if (closed) return;
    render(
      h(MultiRewriteDialog, {
        floor,
        items,
        configured: backendStatus().configured,
        closing,
        initial,
        onDraft,
        onClose: close,
        onSubmit: (edits: SlotEdit[], noNl: boolean[]) => {
          if (closing) return;
          close();
          onSubmit(edits, noNl);
        },
        onReposition: () => {
          if (closing) return;
          close();
          onReposition();
        },
      }),
      container,
    );
  };
  paint();
}

function onActivate(button: HTMLElement): void {
  if (button.dataset.running === '1') return;
  openMultiRewriteFor(Number(button.closest('.mes')?.getAttribute('mesid')), button);
}

/** 按楼号打开(楼层按钮、批量页「单楼操作」共用);button 给了就在上面转圈。 */
export function openMultiRewriteFor(floor: number, button?: HTMLElement, onDone?: (outcome: TagRunOutcome) => void): void {
  const message = Number.isInteger(floor) ? getContext()?.chat?.[floor] : undefined;
  if (!message) {
    toastr.warning('找不到这一楼的消息，请刷新页面后重试', '柏宝绘');
    return;
  }
  if (!settings.enabled) {
    toastr.warning('柏宝绘已停用，请先在插件设置里开启', '柏宝绘');
    return;
  }
  const at = { chatId: getContext()?.getCurrentChatId?.() ?? '', messageId: floor, swipeId: message.swipe_id ?? 0 };
  // 书内插图（epub 导入的）不列：改写会换掉它的标记，原图就对不上了
  const tags = parseImageTags(message.mes ?? '');
  const items = generatedSlotSeqs(message.mes ?? '').map(seq => ({
    seq,
    src: slotThumb(floor, seq),
    noNl: slotNoNl({ ...at, seq }),
    context: textBeforeImage(message.mes ?? '', seq, settings.excludes.customStripTags),
    names: parseImageTagContent(tags[seq] ?? '').characters.map(c => c.name),
  }));
  if (!items.length) {
    toastr.info(parseImageTags(message.mes ?? '').length ? '本楼只有书内插图，没有柏宝绘生成的图可改' : '本楼还没有图', '柏宝绘');
    return;
  }
  // 填的要求存在本地:改失败、点取消、页面被杀了都还在,改成功才删
  const draftKey = multiDraftKey(at.chatId, floor, at.swipeId);
  const draftSlots = items.map(item => ({ seq: item.seq, tag: tags[item.seq] ?? '' }));
  const initial = multiDraftPick(readMultiDraft(draftKey), draftSlots);
  const onDraft = (hints: string[], common: string, who: string) =>
    saveMultiDraft(draftKey, multiDraftFrom(draftSlots, hints, common, who));
  openDialog(floor, items, (edits, noNl) => {
    items.forEach((item, i) => setSlotNoNl({ ...at, seq: item.seq }, noNl[i] ?? false));
    if (button) setRunning(button, true);
    void requestManySlotTags(floor, edits)
      .then(outcome => {
        if (outcome.kind === 'written') saveMultiDraft(draftKey, undefined);
        else if (outcome.kind !== 'none') toastr.info(`第 ${floor} 楼这次没改成，填的要求还留着，再点「一起改这层的图」可以直接重发`, '柏宝绘');
        onDone?.(outcome);
      })
      .finally(() => button && setRunning(button, false));
  }, () => {
    if (button) setRunning(button, true);
    toastr.info(`正在把第 ${floor} 楼的图放回原位…`, '柏宝绘');
    void repositionFloor(floor)
      .then(result => {
        if (result.kind === 'done') {
          const how = result.byAi ? `${result.byRecord} 张按出图时记下的段落放，${result.byAi} 张没记录、由 AI 判断` : '全部按出图时记下的段落放';
          toastr.success(
            result.moved ? `第 ${floor} 楼挪了 ${result.moved} 张图回原位（${how}），图没有重新出` : `第 ${floor} 楼的 ${result.total} 张图本来就在对的位置（${how}）`,
            '柏宝绘',
          );
        } else if (result.kind === 'skipped') toastr.info(result.reason, '柏宝绘');
        else toastr.error(`没放回原位：${result.reason}`, '柏宝绘');
      })
      .catch(error => toastr.error(`没放回原位：${error instanceof Error ? error.message : String(error)}`, '柏宝绘'))
      .finally(() => button && setRunning(button, false));
  }, initial, onDraft);
}

function createButton(): HTMLDivElement {
  const button = document.createElement('div');
  button.className = `mes_button fa-solid ${ICON_CLASS} ${BUTTON_CLASS}`;
  button.title = TITLE;
  button.setAttribute('role', 'button');
  button.setAttribute('tabindex', '0');
  const activate = () => onActivate(button);
  button.addEventListener('click', activate);
  button.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      activate();
    }
  });
  return button;
}

/** 有图的剧情楼才给;正在跑的那颗不撤。 */
function syncButtons(): void {
  const chat = getContext()?.chat;
  if (!chat) return;
  const excluded = isCurrentChatExcluded();
  for (const mesEl of mesToSync()) { // fork:长聊天只看变过的楼
    const extra = mesEl.querySelector('.extraMesButtons');
    if (!extra) continue;
    const floor = Number(mesEl.getAttribute('mesid'));
    const message = Number.isInteger(floor) ? chat[floor] : undefined;
    const wanted = !excluded && isAiStoryMessage(message) && generatedSlotSeqs(message?.mes ?? '').length > 0;
    const existing = extra.querySelector<HTMLElement>(`.${BUTTON_CLASS}`);
    if (wanted && !existing) extra.appendChild(createButton());
    else if (!wanted && existing && existing.dataset.running !== '1') existing.remove();
  }
}

let bound = false;

/** 跟着「挑一段生图」按钮一起绑定(共用 #chat 观察器)。 */
export function bindMultiRewriteButtons(): void {
  if (bound) return;
  bound = true;
  onChatMutation(syncButtons);
  syncButtons();
}
