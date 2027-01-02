import { requestCompletion, requestViaMainApi } from '@/api/client';
import { readBookMemory } from '@/autoTag/bookMemory';
import {
  applyPositionedCharRefs,
  resolveCharAnchors,
  type PositionedCharOp,
} from '@/autoTag/charAnchors';
import { prepareTargetText } from '@/autoTag/clean';
import { beginGeneration, clearGeneration, consumeGeneration } from '@/autoTag/generationGate';
import { autoTagProfile, buildAutoTagMessages } from '@/autoTag/prompt';
import { rebaseImagePositions, type RebaseReport } from '@/autoTag/rebase';
import { buildSlotTaskNote } from '@/autoTag/slotPlan';
import { regenHintNote, withRewriteHint } from '@/rewriteHint/hint';
import { focusImageCount, passageTaskNote, regenImageOptions } from '@/rewriteHint/passage';
import { pinFocusPosition, placeSlotTag, slotExtraUpdate } from '@/rewriteHint/move';
import { addFocusedTags, dropAddedMark, settleSeqStates, waitFloorIdle } from '@/rewriteHint/move';
import { commitFocusSources, rememberFocusSources } from '@/rewriteHint/sources';
import { snapshotSources } from '@/rewriteHint/sources'; // 写回没成时还原段落记录
import { mergeFloorOps, saveNewChars, slotCharOps } from '@/newChars/slotNewChars';
import { manySlotTaskNote, normalizeSlotEdits, replaceManySlots, slotSeqs, type SlotEdit } from '@/rewriteHint/multiRewrite';
import { withSlotPositions } from '@/rewriteHint/slotPosition';
import {
  BBI_CHAR_EXTRA_KEY,
  CHAR_TAG_FIELDS,
  charTagsBeforeFloor,
  createCharTagNewOp,
  createCharTagSetOp,
  emptyCharFields,
  lockedCharTagNames,
  makeCharTagFloorDelta,
  readCharTagFloorDelta,
  recomputeCharTags,
  type CharTagAutoOp,
  type CharTagField,
} from '@/state/charTags';
import { assembleHeavyMessages, heavyFirst, heavyPresetUsable } from '@/autoTag/heavyPreset';
import { floorSubstituter } from '@/autoTag/floorMacros';
import { fixPlanWithDict, tagHintFor, withTagHint } from '@/tagDict/autoTag';
import { injectImageTags, parseImagePlan, type ImagePlan } from '@/autoTag/protocol';
import {
  clearAutoGenerateForFloor,
  consumeAutoGenerate,
  markForAutoGenerate,
} from '@/floor/autoGenerate';
import { applyMessageText, type ApplyMessageResult } from '@/st/messageEdit';
import { fixBookSlots, generatedSlotSeqs, keepBookTags } from '@/bookImages/keep'; // fork:重新生成时书内插图不跟着删
import { getContext, isAiStoryMessage, type STMessage } from '@/st/context';
import {
  hasImageTagTrace,
  parseImageTags,
  serializeImageTag,
  stripImageTags,
} from '@/st/imageTagRegex';
import { getTagGenChannel, isCurrentChatExcluded, settings } from '@/state/settings';

const processed = new Set<string>();
const running = new Map<string, AbortController>();
let bound = false;
const scheduled = new Set<ReturnType<typeof setTimeout>>();
const DIAGNOSTIC_PREFIX = '[BBI][AutoTagDebug]';

function diagnostic(event: string, payload: unknown = null): void {
  const seen = new WeakSet<object>();
  let detail: string;
  try {
    const json = JSON.stringify(payload, (_key, value: unknown) => {
      if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
      if (typeof value === 'bigint') return String(value);
      if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
      if (value && typeof value === 'object') {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
      }
      return value;
    });
    detail = json ?? String(payload);
  } catch (error) {
    detail = JSON.stringify({ stringifyError: error instanceof Error ? error.message : String(error) });
  }
  console.info(`${DIAGNOSTIC_PREFIX} ${event} ${detail}`);
}

/**
 * 放弃本次运行并交代原因:诊断日志照旧记全量,**手动路径必须同时给 toast**。
 *
 * 手动点击是显式意图,静默 return 在用户那里就等于「按钮点了没反应」——查不出、
 * 也没法反馈。自动路径保持安静(每层楼都弹一次没人受得了),它的去向看诊断日志。
 */
function abort(
  floor: number,
  reason: string,
  manual: boolean | undefined,
  hint: string,
  payload: Record<string, unknown> = {},
): void {
  diagnostic('runForFloor:skip', { floor, reason, ...payload });
  if (manual) toastr.warning(hint, '柏宝绘');
}

function activeSwipeId(message: STMessage): number | null {
  if (!Array.isArray(message.swipes)) return null;
  return typeof message.swipe_id === 'number' ? message.swipe_id : 0;
}

function textHash(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

interface RunOptions {
  /** 手动触发(楼层按钮):绕过 autoTag.enabled 与 processed 去重;空结果也给出反馈。 */
  manual?: boolean;
  /** 重新生成:先把已有 tag 从正文剔除再分析/注入;旧图片保留在卡片历史里。 */
  replace?: boolean;
  /**
   * 单槽位提示词重写(卡片「AI 重写提示词」):只替换该 seq 的 tag,其余 tag 与图片一字不动。
   * **画面不变**——写回按 seq 原位替换,模型返回的 position 压根不参与写回,措辞口径见
   * slotPlan.buildSlotTaskNote。分析基底同样剔除全部旧 tag,但强制输出恰好 1 张,
   * 且忽略本次 AI 的 changes(首次全量分析已为整楼建过档)。
   */
  slot?: { seq: number; /** fork:用户写的重写要求,见 rewriteHint/。 */ hint?: string; /** fork:一起改几张 */ many?: SlotEdit[] };
  /**
   * 批量调用:不弹逐楼 toast(结果走返回值,由调用方汇总),也不挂自动出图标记——
   * 批量写的楼大多不在页面上,标记会一直挂到用户翻到那楼才突然出图。
   */
  quiet?: boolean;
  /** fork:还没 tag 的楼「挑一段生图」——只为用户点选的段落画 1 张,见 rewriteHint/passage.ts。 */
  focus?: string;
  /** fork:已有图的楼「再加一张」——配合 focus,新图插到所选段落后,原有 tag 与图不动。 */
  add?: boolean;
  /** fork:楼层「重新生成」不指定段落时用户填的「最多几张」,覆盖设置里的上限。 */
  count?: number;
  /** fork:楼层「重新生成」不指定段落时用户写的要求,见 rewriteHint/hint.ts regenHintNote。 */
  regenHint?: string;
}

/**
 * 一次运行的结局,供批量等调用方计数与重试;自动/楼层按钮路径忽略它。
 * skipped = 开跑前就被闸门拦下(不是剧情楼、已有 tag 等);aborted = 被取消(切聊天/手动停止)。
 */
export type TagRunOutcome =
  | { kind: 'written' | 'none' | 'skipped' | 'aborted' }
  | { kind: 'failed'; reason?: string };

/** 放弃写入的用户可读原因。文本变化已不在其中——那是正常情况,会 rebase 后照常写入。 */
const ABANDON_REASON: Partial<Record<ApplyMessageResult, string>> = {
  'chat-changed': '已切换聊天，本次没有写入生图 tag',
  'floor-changed': '该楼层已被删除或替换，本次没有写入生图 tag',
  'swipe-changed': '已切换 swipe，本次没有写入生图 tag',
  'build-failed': '楼层正文已被大幅改写或已存在生图 tag，本次没有写入',
  unavailable: '当前聊天不可写入，本次没有写入生图 tag',
};

/** 重定位结果的一行摘要;全部原位命中时返回空串(无需记日志)。 */
function describeRebase(report: RebaseReport): string {
  if (!report.remapped && !report.drifted) return '';
  const parts = [`原位 ${report.anchored}`];
  if (report.remapped) parts.push(`跟随改写句 ${report.remapped}`);
  if (report.drifted) parts.push(`顺延到上一段 ${report.drifted}`);
  return parts.join(' · ');
}

/** 把 AI 报告的 changes 转成当前楼层操作;真正写回在正文 CAS 成功时一次完成。 */
function planChangeOps(plan: ImagePlan): PositionedCharOp[] {
  const ops: PositionedCharOp[] = [];
  for (const change of plan.changes) {
    let op: CharTagAutoOp | null = null;
    if (change.field === 'new') {
      // value 可能是结构化字段的 JSON 串(protocol.ts 拼),也可能是整串 tag 文本
      let fields: Partial<Record<CharTagField, string>> | null = null;
      let value = '';
      if (change.value.startsWith('{')) {
        try {
          const parsed = JSON.parse(change.value) as Record<string, unknown>;
          const picked: Partial<Record<CharTagField, string>> = {};
          for (const field of CHAR_TAG_FIELDS) {
            const value = parsed[field];
            if (typeof value === 'string' && value.trim()) picked[field] = value.trim();
          }
          if (Object.keys(picked).length) fields = picked;
        } catch {
          /* 非 JSON → 当整串处理 */
        }
      }
      if (!fields && change.value) value = change.value;
      op = createCharTagNewOp(
        {
          name: change.name,
          fields: { ...emptyCharFields(), ...(fields ?? {}) },
          raw: value,
          nl: change.nl ?? '',
          source: 'ai',
          desc: '',
        },
        change.reason,
      );
    } else if (change.field === 'nl') {
      op = createCharTagSetOp(change.name, 'nl', change.value || change.nl || '', change.reason);
    } else {
      op = createCharTagSetOp(change.name, change.field, change.value, change.reason);
    }
    if (op) ops.push({ op, sourceLine: change.sourceLine });
  }
  return ops.sort((left, right) => left.sourceLine - right.sourceLine);
}

async function runForFloor(floor: number, opts: RunOptions = {}): Promise<TagRunOutcome> {
  const context = getContext();
  const notify = opts.manual && !opts.quiet;
  diagnostic('runForFloor:enter', {
    floor,
    manual: Boolean(opts.manual),
    replace: Boolean(opts.replace),
    slotSeq: opts.slot?.seq ?? null,
    chatId: context?.getCurrentChatId?.() ?? '',
    extensionEnabled: settings.enabled,
    autoTagEnabled: settings.autoTag.enabled,
  });
  if (!context) {
    abort(floor, 'missing-context', notify, 'SillyTavern 还没就绪，请稍后重试');
    return { kind: 'skipped' };
  }
  if (!settings.enabled) {
    abort(floor, 'extension-disabled', notify, '柏宝绘已停用，请先在插件设置里开启');
    return { kind: 'skipped' };
  }
  if (!opts.manual && !settings.autoTag.enabled) {
    diagnostic('runForFloor:skip', { floor, reason: 'auto-tag-disabled' });
    return { kind: 'skipped' };
  }
  // 排除角色闸门(与柏宝书同名单):该角色名所在聊天的自动 tag 全流程停用,
  // 手动按钮也在 actionButton 层撤掉,这里做兜底(手动触发时给反馈)。
  if (isCurrentChatExcluded()) {
    abort(floor, 'chat-excluded', notify, '该角色已被排除，不生成生图 tag');
    return { kind: 'skipped' };
  }
  const message = context.chat[floor];
  const messageDiagnostic = message
    ? {
        isUser: message.is_user,
        isSystem: message.is_system,
        textLength: typeof message.mes === 'string' ? message.mes.length : -1,
        extraType: message.extra?.type ?? null,
      }
    : null;
  // 与楼层按钮同一个谓词(st/context.ts):被 /hide 隐藏的普通楼算剧情楼,照样能跑
  if (!isAiStoryMessage(message)) {
    abort(floor, 'not-ai-story-message', notify, '这一楼不是可插图的剧情楼层（用户楼 / ST 系统楼）', {
      message: messageDiagnostic,
    });
    return { kind: 'skipped' };
  }
  const rawSource = message.mes;
  const slot = opts.slot;
  // 单槽重写的目标:开跑时快照第 seq 条 tag 的原文,写回前用它确认 seq 指的还是同一条
  // (同提示词编辑弹窗的纪律)。正文这会儿已经没这条 tag = 期间被删/换 swipe,直接放弃。
  const slotRawTag = slot ? parseImageTags(rawSource)[slot.seq] : undefined;
  if (slot && slotRawTag === undefined) {
    abort(
      floor,
      'slot-missing',
      true,
      `第 ${slot.seq + 1} 张图片的提示词已不存在（可能已换 swipe 或被编辑），本次没有重写`,
    );
    return { kind: 'skipped' };
  }
  // 探测口径与按钮层同源(imageTagRegex.hasImageTagTrace):两侧漂移过一次——
  // 按钮只认开标签、这里认开也认闭,只剩 `</bbi_image>` 的楼就卡成「点了没反应」。
  // 单槽重写以「本楼已有 tag」为前提,不受此闸门拦截。
  if (hasImageTagTrace(rawSource) && !opts.replace && !slot && !opts.add) {
    abort(
      floor,
      'already-has-image-tag',
      notify,
      '本楼已有生图 tag，没有确认重新生成，本次未改动',
    );
    if (!opts.manual) console.debug(`[柏宝绘] 第 ${floor} 楼已经含有 bbi_image tag，跳过自动分析`);
    return { kind: 'skipped' };
  }
  // replace / slot:分析都基于剔除旧 tag 后的正文。写回时 replace 让旧 tag 随之消失,
  // slot 按 seq 原位替换——别的 tag 在写回基底里原样保留。
  const source = opts.replace || slot || opts.add ? stripImageTags(rawSource) : rawSource;
  if (!source.trim()) {
    abort(floor, 'empty-source', notify, '本楼正文是空的（或只剩生图 tag），没有可分析的内容');
    return { kind: 'skipped' };
  }
  const preparedTarget = prepareTargetText(source, settings.excludes.customStripTags);
  if (!preparedTarget.segments.length) {
    abort(
      floor,
      'no-target-segments',
      notify,
      '本楼正文清洗后没剩下叙事内容（可能被「剔除标签」名单或思维链/注释规则全删了），没有可分析的段落',
      { sourceLength: source.length },
    );
    return { kind: 'skipped' };
  }

  const chatId = context.getCurrentChatId?.() ?? '';
  if (!chatId) {
    abort(floor, 'missing-chat-id', notify, '当前没有打开的聊天，本次没有生成生图 tag');
    return { kind: 'skipped' };
  }
  const swipeId = activeSwipeId(message);
  const identity = `${chatId}\u0000${floor}\u0000${swipeId ?? 'none'}\u0000${textHash(source)}`;
  // 手动是显式意图:即使同一正文自动流程已处理过(比如结论是无需插图)也照跑,
  // 但仍写入 processed,防止自动流程随后对同一正文重复请求。
  if (!opts.manual && processed.has(identity)) {
    diagnostic('runForFloor:skip', { floor, reason: 'already-processed', chatId, swipeId, identity });
    return { kind: 'skipped' };
  }
  processed.add(identity);
  diagnostic('runForFloor:start', {
    floor,
    chatId,
    swipeId,
    identity,
    sourceLength: source.length,
    segmentCount: preparedTarget.segments.length,
  });

  const runKey = `${chatId}\u0000${floor}`;
  const previous = running.get(runKey);
  if (previous) {
    previous.abort();
    // 每楼一把锁:同一楼后来的请求会顶掉前一个。手动点的要说一声,不然前一张就是「点了没反应」
    if (opts.manual && !opts.quiet) toastr.info('这一楼上一个还没写完的提示词请求已停掉，改跑这一次', '柏宝绘');
  }
  const controller = new AbortController();
  running.set(runKey, controller);

  try {
    const memory = readBookMemory(floor, context.chat[floor]?.mes ?? '', context.name1);
    // 单槽重写:库文本要包含本楼已落档的增量(首次全量分析建的档),否则 AI 会把
    // 已建档角色当新人重写。charTagsBeforeFloor(floor + 1) 正好含本楼(swipe 匹配时生效)。
    // 指定段落的重新生成也算「增量」:模型只看选中的那几段,整体替换本楼的角色记录会把
    // 首次在这一楼建档、这次没被画到的人从角色库里冲掉。
    const keepFloorChars = !!(slot || opts.add || (opts.replace && opts.focus));
    const entriesBefore = keepFloorChars ? charTagsBeforeFloor(floor + 1) : charTagsBeforeFloor(floor);
    // 锁定名(全局库 ⊖ 本聊天基线):AI 的 changes 对这些名字一律无效,库文本里带 [locked] 标记
    const lockedNames = lockedCharTagNames();
    // 纯本地渲染:建档由主请求在同一次输出里完成(changes 的 field="new")
    const anchors = resolveCharAnchors(entriesBefore, lockedNames);
    // 单槽重写:协议强制「恰好 1 张」,并把该槽位当前提示词与其余槽位摘要带给模型
    // (锚住同一个画面、别抢别人的画面)。min/max 要同时覆盖 build 的规则文案与下面的
    // parse 校验,只改一处会自相矛盾。
    const focusCount = slot ? (slot.many?.length ?? 1) : focusImageCount(opts.focus); // fork:挑段落几组就几张
    const promptOptions = slot || opts.focus // fork:挑一段生图同样恰好 1 张
      ? { ...settings.autoTag, minImages: focusCount, maxImages: focusCount }
      : regenImageOptions(settings.autoTag, opts.count); // fork:重新生成时用户定的张数上限
    // 协议形态开跑时快照一次:写协议、验收与收尾同一份,用户中途拨开关也不会前后不一
    const profile = autoTagProfile();
    const builtMessages = await buildAutoTagMessages(
      context,
      floor,
      promptOptions,
      memory,
      preparedTarget,
      anchors.text,
      slot ? withSlotPositions(slot.many ? manySlotTaskNote(rawSource, slot.many) : withRewriteHint(buildSlotTaskNote(rawSource, slot.seq), slot.hint), rawSource, slotSeqs(slot), settings.excludes.customStripTags) : opts.focus ? passageTaskNote(opts.focus) : regenHintNote(opts.regenHint), // fork:报上图的位置 / 重新生成的要求
      profile,
    );
    const messages = withTagHint(builtMessages, await tagHintFor(settings.autoTag.tagDict, `${slot?.hint ?? ''}\n${opts.focus ?? ''}\n${opts.regenHint ?? ''}\n${preparedTarget.promptText}`)); // fork:标签库参考
    const channel = getTagGenChannel();
    // 失败重试:请求异常与「返回无法解析/校验不通过」都视为可重试的异常(后者常见于模型没遵守协议);
    // 中止信号立即收手,不消耗重试。parseImagePlan 对坏输出抛错,「无画面」则是正常返回空数组。
    // 解析/校验放进 validate 回调:不过则请求历史如实记为失败(而非「HTTP 拿到文本」的绿色成功),
    // 错误原样抛回这里走重试——显示与行为同口径。
    const retries = Math.max(0, Math.floor(Number(settings.autoTag.retryCount) || 0));
    let plan: ImagePlan | null = null;
    let lastError = '';
    // 重型自定义提示词:默认提示词返回解析/校验不过之后,剩下的重试改用导入的酒馆预设
    // (请求异常照旧用当前这套重试)。开跑时快照一份,下一楼重新从默认开始。
    const heavy = heavyPresetUsable(settings.autoTag.heavyPreset)
      ? assembleHeavyMessages(
          settings.autoTag.heavyPreset.entries,
          messages,
          floorSubstituter(context.chat, floor, typeof context.substituteParams === 'function' ? context.substituteParams.bind(context) : undefined), // fork:{{lastMessage}} 等按目标楼展开
          settings.autoTag.heavyPreset.squash,
        )
      : null;
    let useHeavy = heavyFirst(settings.autoTag.heavyPreset); // fork:直接用重型预设
    for (let attempt = 0; attempt <= retries && !plan; attempt++) {
      if (controller.signal.aborted) {
        processed.delete(identity);
        return { kind: 'aborted' };
      }
      // 本次失败是否出在解析/校验(而非请求本身);对象壳理由同下面的 parsed
      const check = { parseFailed: false };
      try {
        // parsed 用对象壳装着:validate 闭包写入,await 之后读取——请求成功 + 验收通过才非空。
        // (直接 let 会被 TS 收窄成 null:闭包内的赋值控制流分析看不见。)
        const parsed: { plan: ImagePlan | null } = { plan: null };
        const validate = (raw: string) => {
          check.parseFailed = true;
          const candidate = parseImagePlan(
            raw,
            preparedTarget.segments,
            promptOptions.minImages,
            promptOptions.maxImages,
          );
          // 单槽重写忽略本次 changes,不校验建档 nl —— 校验它会为一份会被丢弃的
          // changes 白白消耗重试次数。NAI 关了自然语言时协议不要 nl,也就不验。
          if (
            !slot &&
            profile.naiCharPrompts &&
            profile.nl &&
            candidate.changes.some(change => change.field === 'new' && !change.nl?.trim())
          ) {
            throw new Error('NAI 4.5/V5 建档必须附带 nl 外貌描述');
          }
          parsed.plan = candidate;
          check.parseFailed = false;
        };
        const attemptHeavy = useHeavy && !!heavy;
        const attemptMessages = attemptHeavy ? heavy : messages;
        // 有重试时给 source 带上第几次,历史里两条记录一眼看出是重试关系
        const tier = attemptHeavy ? ' · 重型预设' : '';
        const source = slot
          ? `重写提示词(第 ${floor} 楼 · 第 ${slot.seq + 1} 张${retries > 0 ? ` · 第 ${attempt + 1} 次` : ''}${tier})`
          : retries > 0
            ? `自动 tag(第 ${floor} 楼 · 第 ${attempt + 1} 次${tier})`
            : `自动 tag(第 ${floor} 楼)`;
        if (channel) {
          await requestCompletion(channel, attemptMessages, {
            signal: controller.signal,
            source,
            validate,
            floor, // fork:流式时楼层上的实时折叠区
          });
        } else {
          await requestViaMainApi(attemptMessages, {
            signal: controller.signal,
            source,
            validate,
          });
        }
        if (controller.signal.aborted) {
          processed.delete(identity);
          return { kind: 'aborted' };
        }
        plan = parsed.plan;
      } catch (error) {
        if (controller.signal.aborted) {
          processed.delete(identity);
          return { kind: 'aborted' };
        }
        lastError = error instanceof Error ? error.message : String(error);
        if (check.parseFailed) useHeavy = true;
        console.warn(`[柏宝绘] 第 ${floor} 楼第 ${attempt + 1}/${retries + 1} 次生成 tag 失败`, error);
      }
    }
    if (!plan) {
      // 重试耗尽:允许同一正文在后续重新渲染后再试
      processed.delete(identity);
      const reason = `${lastError}${retries > 0 ? `(已自动重试 ${retries} 次)` : ''}`;
      if (!opts.quiet) toastr.error(reason, '柏宝绘自动 tag 失败');
      return { kind: 'failed', reason };
    }

    await fixPlanWithDict(settings.autoTag.tagDict, plan, opts.quiet); // fork:标签库纠正写法
    if (opts.focus) pinFocusPosition(plan.images, preparedTarget.segments, opts.focus); // fork:图钉到所选段落后
    if (opts.focus) rememberFocusSources(floor, plan.images, preparedTarget.segments, opts.focus); // fork:记下每张图按哪几段出的

    // 单槽重写/加图/挑段落:上游不落 changes(怕和首次全量分析重复)。fork 只收真正新增的:
    // 库里没有的人,和已有角色跟库里现值不一样的字段(剧情里变矮、剪发),见 slotCharOps。
    const planOps = keepFloorChars ? slotCharOps(planChangeOps(plan), entriesBefore) : planChangeOps(plan); // fork:重写/加图/挑段落也收新角色和角色变化
    // 锁定角色(全局库)不接受 AI changes:丢弃,不写入楼层、不参与 @替换。
    // 重放侧 applyCharTagOps 也会按锁定名再拦一次(旧消息里可能已存这类 ops)。
    const effectiveOps = lockedNames.size
      ? planOps.filter(item => !lockedNames.has(item.op.name))
      : planOps;
    const floorOps = effectiveOps.map(item => item.op);
    const previousDelta = readCharTagFloorDelta(message);

    // @占位符按正文位置替换：变化前图片用旧档，变化位置及之后用新档。
    const unknownNames = new Set<string>();
    for (const image of plan.images) {
      // 协议只要 tag 时,模型照写的 nl 一律丢掉(ComfyUI 关自然语言同一口径):
      // 留着它就会照常发送,开关等于没关。渠道锁了方向则统一改记锁定值——出图本就按锁走,
      // 这里只是让 tag 里记的方向与实际画幅一致。
      if (!profile.nl) {
        image.nl = '';
        for (const character of image.characters) character.nl = '';
      }
      if (profile.lockedSize) image.size = profile.lockedSize;
      const tagRes = applyPositionedCharRefs(
        image.tag,
        anchors.entries,
        effectiveOps,
        image.sourceLine,
        'tag',
        lockedNames,
      );
      if (tagRes.text) image.tag = tagRes.text;
      if (image.nl) {
        const nlRes = applyPositionedCharRefs(
          image.nl,
          anchors.entries,
          effectiveOps,
          image.sourceLine,
          'nl',
          lockedNames,
        );
        image.nl = nlRes.text;
        for (const n of nlRes.unknown) unknownNames.add(n);
      }
      for (const character of image.characters) {
        const charTag = applyPositionedCharRefs(
          character.tag,
          anchors.entries,
          effectiveOps,
          image.sourceLine,
          'tag',
          lockedNames,
        );
        character.tag = charTag.text;
        for (const n of charTag.unknown) unknownNames.add(n);
        if (character.nl) {
          const charNl = applyPositionedCharRefs(
            character.nl,
            anchors.entries,
            effectiveOps,
            image.sourceLine,
            'nl',
            lockedNames,
          );
          character.nl = charNl.text;
          for (const n of charNl.unknown) unknownNames.add(n);
        }
      }
      for (const n of tagRes.unknown) unknownNames.add(n);
    }
    if (unknownNames.size) {
      // 模型认为这是角色、却没给它建档 —— 该角色在图里将完全没有外貌。
      // 这是漏建档唯一的确定性信号,藏进控制台等于没有,必须让用户看见。
      const names = [...unknownNames].join('、');
      console.warn('[柏宝绘] AI 引用了库里没有的角色占位符,已剥除:', names);
      if (!opts.quiet) toastr.warning(`角色「${names}」没有建档，本次画面中缺少其外貌`, '柏宝绘');
    }

    // 单槽重写没给出新提示词:保留原提示词与原图,不替换(空 images 不是错误)。
    if (slot && !plan.images.length) {
      toastr.info('模型没有给出新的提示词，本张保持原样', '柏宝绘');
      return { kind: 'none' };
    }
    // 没有图片、没有角色变化、也没有旧楼层变化要清理时,保持原来的无写入早退。
    if (!plan.images.length && !floorOps.length && !previousDelta) {
      if (opts.manual && !opts.quiet) toastr.info('模型认为本楼没有值得插图的画面', '柏宝绘');
      else console.debug(`[柏宝绘] 第 ${floor} 楼无需插图`);
      return { kind: 'none' };
    }

    // 触发 MESSAGE_EDITED / MESSAGE_UPDATED,卡片水合挂载时消费标记并自动开始生成
    // (见 floor/autoGenerate.ts);写回失败则撤销标记。
    // 单槽重写是用户在卡片上的显式意图(同提示词编辑弹窗的「应用并重新生成」),
    // 不受 autoTag.autoGenerate 开关约束,一律 force 出图。
    const markSwipeId = message.swipe_id ?? 0;
    const marked = plan.images.length > 0 && !opts.quiet && !opts.add && (settings.autoTag.autoGenerate || !!slot); // fork:挑段落也听自动生成图片开关
    if (marked) {
      if (slot) {
        for (const seq of slotSeqs(slot)) markForAutoGenerate(chatId, floor, markSwipeId, seq, 'force'); // fork:一起改几张都要重出
      }
      // 整楼写 tag 的标记在 buildNext 里挂(markNewTags):书内插图放回原位后新 tag 的序号才定得下来
    }
    const markNewTags = (text: string | null): string | null => {
      if (text === null || !marked || slot) return text;
      for (const seq of generatedSlotSeqs(text)) {
        markForAutoGenerate(chatId, floor, markSwipeId, seq, opts.focus ? 'force' : undefined); // fork:挑一段生图是显式意图
      }
      return text;
    };
    // 正文在 buildNext 里基于「落盘那一刻的真实正文」现算:分析期间别的插件对正文的修改
    // (翻译/润色/追加状态栏/改写句子)全部保留,tag 按叙事行重新定位后照常注入。
    let rebaseNote = '';
    if (opts.add) await waitFloorIdle(floor); // fork:加图等本楼正在出的图收尾再插
    const undoSources = snapshotSources(floor); // 写回没成就把段落记录还原
    const result = await applyMessageText(
      floor,
      currentText => {
        // 单槽重写:只替换第 seq 条 tag,正文与其它 tag 一字不动,也不需要位置重定位。
        // 模型返回的 position 在这里刻意不参与——画面钉死在原位,它只负责重写内容。
        // 开跑时快照的原文对不上 = 期间被用户/别的流程改过,放弃覆盖(同提示词编辑弹窗)。
        if (slot) {
          if (slot.many) return replaceManySlots(currentText, rawSource, slot.many, plan.images.map(serializeImageTag)); // fork:一起改几张
          if (parseImageTags(currentText)[slot.seq] !== slotRawTag) return null;
          // fork:挑了段落就挪到那段后面(见 rewriteHint/move.ts),否则与上游一样原位替换
          return placeSlotTag(currentText, { chatId, floor, swipeId: markSwipeId, seq: slot.seq }, serializeImageTag(plan.images[0]), slot.hint);
        }
        if (opts.add) return addFocusedTags(currentText, { chatId, floor, swipeId: markSwipeId }, plan.images.map(image => ({ tag: serializeImageTag(image), passageId: image.position }))); // fork:再加几张
        if (opts.focus) commitFocusSources(floor, markSwipeId); // fork:段落记录随这次写回存盘
        // replace 路径同样以当前正文为基底剔除旧 tag,不能用旧快照
        const base = opts.replace ? stripImageTags(currentText) : currentText;
        const keepBooks = (text: string) => (opts.replace ? keepBookTags(currentText, text) : text); // fork:书内插图放回原位
        if (!plan.images.length) return keepBooks(base);
        // 请求期间用户/别的插件已经贴过 tag:再注入就是重复,交回 build-failed 走放弃分支
        if (!opts.replace && hasImageTagTrace(currentText)) return null;
        const rebased = rebaseImagePositions(
          base,
          preparedTarget.segments,
          plan.images,
          settings.excludes.customStripTags,
        );
        if (!rebased) return null;
        rebaseNote = describeRebase(rebased.report);
        return markNewTags(keepBooks(injectImageTags(base, rebased.images)));
      },
      chatId,
      swipeId,
      message,
      // 单槽不写法:本楼角色增量与其它槽位图片都不归它管,不传 extraUpdate 即保持原样。
      slot || opts.add // fork:加图同样走图片记录重排
        ? slotExtraUpdate(floor) // fork:挪位置时图片记录的序号一起重排
        : {
            key: BBI_CHAR_EXTRA_KEY,
            // 指定段落重新生成:接在本楼原有记录后面,不整体替换
            value: makeCharTagFloorDelta(
              opts.replace && opts.focus ? mergeFloorOps(previousDelta, swipeId ?? 0, floorOps) : floorOps,
              swipeId ?? 0,
            ),
          },
    );
    if (result === 'saved') {
      if (opts.replace) await fixBookSlots(getContext(), floor, swipeId ?? 0); // fork:书内插图的图片记录对上新序号
      if (slot || opts.add) await saveNewChars(floor, swipeId ?? 0, floorOps); // fork:新角色记进本楼
      if (slot || opts.add) await settleSeqStates(floor); // fork:图换了序号,按序号记的勾和提示词历史跟着走
      if (slot) {
        toastr.success(`已重写第 ${slotSeqs(slot).map(seq => seq + 1).join('、')} 张的提示词，正在按新提示词出图`, '柏宝绘'); // fork:一起改几张
        return { kind: 'written' };
      }
      recomputeCharTags();
      if (rebaseNote) console.info(`[柏宝绘] 第 ${floor} 楼 tag 位置重定位:${rebaseNote}`);
      if (plan.images.length) {
        if (!opts.quiet) toastr.success(`已在第 ${floor} 楼插入 ${plan.images.length} 个生图 tag`, '柏宝绘');
      } else if (opts.manual && !opts.quiet) {
        toastr.info('模型认为本楼没有值得插图的画面', '柏宝绘');
      } else {
        console.debug(`[柏宝绘] 第 ${floor} 楼无需插图`);
      }
      return { kind: plan.images.length ? 'written' : 'none' };
    }
    undoSources();
    // 撤销标记只撤自己那一枚:clearAutoGenerateForFloor 会连累同楼其它槽位的待消费标记。
    if (marked) {
      if (slot) for (const seq of slotSeqs(slot)) consumeAutoGenerate(chatId, floor, markSwipeId, seq); // fork:撤掉这几张的标记
      else clearAutoGenerateForFloor(chatId, floor);
    }
    if (opts.add) dropAddedMark(floor); // fork:加图没写成就撤掉它的出图标记
    console.info(`[柏宝绘] 第 ${floor} 楼放弃写入生图 tag：${result}`);
    // 单槽重写的放弃原因与全量不同:正文其它部分改没改不重要,关键是这一条 tag 被改过
    if (slot && result === 'build-failed') {
      toastr.warning('这张图的提示词在生成期间已被改动，本次没有覆盖它', '柏宝绘');
    } else {
      const reason = ABANDON_REASON[result] ?? '本次没有写入生图 tag';
      if (!opts.quiet) toastr.warning(reason, '柏宝绘');
      return { kind: 'failed', reason };
    }
    return { kind: 'failed' };
  } catch (error) {
    // 请求失败或被切换聊天取消时允许同一正文在后续重新渲染后重试。
    processed.delete(identity);
    // 异常发生在挂标记之后时(如保存失败回滚),撤销本楼标记,不留残留。
    // 单槽只撤自己那一枚:clearAutoGenerateForFloor 会连累同楼其它槽位的待消费标记。
    if (slot) {
      // fork:异常时撤这几张。挂标记用的是当时显示的 swipe,请求期间换过 swipe 的话两个口径都撤一遍
      for (const sid of new Set([swipeId ?? 0, context.chat[floor]?.swipe_id ?? 0])) {
        for (const seq of slotSeqs(slot)) consumeAutoGenerate(chatId, floor, sid, seq);
      }
    } else if (opts.add) dropAddedMark(floor); // fork:加图只撤自己那枚
    else clearAutoGenerateForFloor(chatId, floor);
    if (controller.signal.aborted) return { kind: 'aborted' };
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[柏宝绘] 第 ${floor} 楼自动生成 tag 失败`, error);
    if (!opts.quiet) toastr.error(message, '柏宝绘自动 tag 失败');
    return { kind: 'failed', reason: message };
  } finally {
    if (running.get(runKey) === controller) running.delete(runKey);
  }
}

function cancelAll(): void {
  diagnostic('cancelAll', { scheduled: scheduled.size, running: running.size });
  clearGeneration();
  for (const timer of scheduled) clearTimeout(timer);
  scheduled.clear();
  for (const controller of running.values()) controller.abort();
  running.clear();
}

function scheduleForGeneratedFloor(floor: number, chatId: string): void {
  diagnostic('schedule', { floor, chatId });
  const timer = setTimeout(() => {
    scheduled.delete(timer);
    const currentChatId = getContext()?.getCurrentChatId?.() ?? '';
    diagnostic('schedule:fire', { floor, chatId, currentChatId, sameChat: currentChatId === chatId });
    if (currentChatId !== chatId) return;
    void runForFloor(floor);
  }, 0);
  scheduled.add(timer);
}

/**
 * 楼层按钮的手动入口。replace=true 用于「已有 tag 重新生成」:
 * 剔除旧 tag → 分析 → 写回新 tag(旧 tag 随写回消失,旧图留在卡片历史)。
 */
export async function requestFloorTags(
  floor: number,
  opts: { replace?: boolean; quiet?: boolean } = {},
): Promise<TagRunOutcome> {
  return runForFloor(floor, { manual: true, replace: opts.replace, quiet: opts.quiet });
}

/**
 * 「AI 重写提示词」的手动入口:只重写并替换第 seq 条 tag(0-based)。
 *
 * 入口在提示词编辑弹窗里(floor/promptEditor.ts)——手改与 AI 改是同一件事的两种手段。
 * 调用方把本函数交给 floor/tagPlanState.ts 的 runTagPlan 托管:请求的生命周期归那个
 * store,**关掉弹窗不中断重写**。
 *
 * 画的仍是原来那个瞬间:写回按 seq 原位替换,模型返回的 position 不参与,措辞口径见
 * slotPlan.buildSlotTaskNote(把该槽位当前提示词喂回去当锚点)。
 * 分析基底剔除全部旧 tag(AI 不该把 tag 当正文),强制输出 1 张;本楼其它 tag 与图片
 * 一字不动,旧图留在该槽位历史里。本次 AI 输出的 changes 一律忽略(首次全量分析时已建档)。
 */
/** fork:还没 tag 的楼「挑一段生图」,hint 是 passageHint 拼好的「只画这几段」要求。 */
export async function requestFocusedTags(floor: number, hint: string, add = false): Promise<TagRunOutcome> {
  return runForFloor(floor, { manual: true, focus: hint, add });
}

/** fork:已有 tag 的楼「重新生成」:focus = 指定段落(几组几张),count = 不指定时最多几张,hint = 不指定时写的要求。 */
export async function requestRegenTags(floor: number, choice: { focus?: string; count?: number; hint?: string }): Promise<TagRunOutcome> {
  return runForFloor(floor, { manual: true, replace: true, focus: choice.focus, count: choice.count, regenHint: choice.hint });
}

/** fork:同一楼一起改几张(各自的修改要求一次发给 AI),见 rewriteHint/multiRewrite.ts。 */
export async function requestManySlotTags(floor: number, edits: SlotEdit[]): Promise<TagRunOutcome> {
  const many = normalizeSlotEdits(edits);
  if (!many.length) return { kind: 'none' };
  return runForFloor(floor, { manual: true, slot: { seq: many[0].seq, hint: many[0].hint, many } });
}

export async function requestSlotTag(floor: number, seq: number, hint = ''): Promise<void> {
  await runForFloor(floor, { manual: true, slot: { seq, hint } });
}

/** 中止某楼在途的 tag 请求(全量分析与单槽重写共用同一把「每楼一把」的锁)。 */
export function cancelFloorTags(floor: number): void {
  const chatId = getContext()?.getCurrentChatId?.() ?? '';
  running.get(`${chatId}\u0000${floor}`)?.abort();
}

/** Only pair automatic tagging with the final render of a real ST generation. */
export function bindAutoTagging(): void {
  if (bound) {
    diagnostic('bind:skip', { reason: 'already-bound' });
    return;
  }
  const context = getContext();
  const events = context?.eventTypes;
  if (!context?.eventSource || !events?.GENERATION_STARTED || !events.CHARACTER_MESSAGE_RENDERED) {
    diagnostic('bind:skip', {
      reason: 'missing-events',
      hasContext: Boolean(context),
      hasEventSource: Boolean(context?.eventSource),
      generationStarted: events?.GENERATION_STARTED ?? null,
      characterRendered: events?.CHARACTER_MESSAGE_RENDERED ?? null,
    });
    return;
  }
  bound = true;

  diagnostic('bind', {
    generationStarted: events.GENERATION_STARTED,
    characterRendered: events.CHARACTER_MESSAGE_RENDERED,
    generationEnded: events.GENERATION_ENDED ?? null,
    generationStopped: events.GENERATION_STOPPED ?? null,
    chatChanged: events.CHAT_CHANGED,
  });
  context.eventSource.on(
    events.GENERATION_STARTED,
    (type: unknown, options: unknown, dryRun: unknown) => {
      const chatId = getContext()?.getCurrentChatId?.() ?? '';
      const eligible = Boolean(
        chatId && !dryRun && typeof type === 'string' && type !== 'quiet' && type !== 'impersonate',
      );
      diagnostic('GENERATION_STARTED', { chatId, type, dryRun, eligible, options });
      beginGeneration(chatId, type, dryRun);
    },
  );
  context.eventSource.on(events.CHARACTER_MESSAGE_RENDERED, (messageId: unknown, type: unknown) => {
    const chatId = getContext()?.getCurrentChatId?.() ?? '';
    const matched = consumeGeneration(chatId, type);
    diagnostic('CHARACTER_MESSAGE_RENDERED', { chatId, messageId, type, matched });
    if (!matched) return;
    const floor = typeof messageId === 'number' ? messageId : Number(messageId);
    if (!Number.isInteger(floor) || floor < 0) {
      diagnostic('render:skip', { chatId, messageId, type, reason: 'invalid-floor' });
      return;
    }
    // Do not block ST finalization, and pin the deferred run to the originating chat.
    scheduleForGeneratedFloor(floor, chatId);
  });
  if (events.GENERATION_ENDED) {
    context.eventSource.on(events.GENERATION_ENDED, (...args: unknown[]) => {
      // ST may emit this before the final CHARACTER_MESSAGE_RENDERED; that render consumes the gate.
      diagnostic('GENERATION_ENDED', { args, action: 'keep-pending-until-final-render' });
    });
  }
  if (events.GENERATION_STOPPED) {
    context.eventSource.on(events.GENERATION_STOPPED, (...args: unknown[]) => {
      diagnostic('GENERATION_STOPPED', { args });
      clearGeneration();
    });
  }
  context.eventSource.on(events.CHAT_CHANGED, (...args: unknown[]) => {
    diagnostic('CHAT_CHANGED', { args, currentChatId: getContext()?.getCurrentChatId?.() ?? '' });
    cancelAll();
  });
}
