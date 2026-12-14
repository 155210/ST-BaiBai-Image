<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import BbiTextarea from '@/components/BbiTextarea.vue';
import Icon from '@/components/Icon.vue';
import ModalMask from '@/components/ModalMask.vue';

import type { MultiInitial, SlotItem } from './floorMultiRewrite';
import { combineSlotEdits, type SlotEdit } from './multiRewrite';
import { slotHasName, slotNameChips, splitNames, toggleName } from './slotFilter';

/**
 * 「一起改这层的图」弹窗(floorMultiRewrite.ts 命令式挂载,纪律同 PromptEditor:状态走 props/emit)。
 * 每张一张图 + 图前面的几段正文 + 一个输入框,写了要求的才改,留空的不动;底下「每张都要改」写了就每张都改。
 */
const props = defineProps<{
  floor: number;
  items: SlotItem[];
  configured: boolean;
  closing?: boolean;
  /** 上次填了没改成的要求 */
  initial?: MultiInitial;
  /** 填的东西变了就叫一次,由调用方存起来 */
  onDraft?: (hints: string[], common: string, who: string) => void;
}>();

const emit = defineEmits<{
  /** noNl:每张(按 items 顺序)出图时发不发自然语言 */
  (e: 'submit', edits: SlotEdit[], noNl: boolean[]): void;
  (e: 'close'): void;
  /** 按画面放回原位:不重出图,只让 AI 看每张画的是哪段,挪回那段后面(reposition.ts) */
  (e: 'reposition'): void;
}>();

const open = ref(false);
const hints = ref<string[]>(props.items.map((_, i) => props.initial?.hints[i] ?? ''));
const common = ref(props.initial?.common ?? '');
/** 打开时带回了上次的要求:提示一句,点「清空」可以重来 */
const restored = ref(!!props.initial);
const noNl = ref<boolean[]>(props.items.map(item => item.noNl));
/** 按人物筛(可以选好几个人):只列出现了其中任何一个人的图,底下的共同要求也只改这几张。 */
const who = ref(props.initial?.who ?? '');
const chips = computed(() => slotNameChips(props.items));
const shown = computed(() => props.items.map(item => slotHasName(item, who.value)));
const shownSeqs = computed(() => new Set(props.items.filter((_, i) => shown.value[i]).map(item => item.seq)));
const picked = computed(() => splitNames(who.value));
const filtering = computed(() => picked.value.length > 0);
const pickedLabel = computed(() => picked.value.join('、'));
function isPicked(name: string): boolean {
  return picked.value.some(n => n.toLowerCase() === name.trim().toLowerCase());
}
function pick(name: string): void {
  who.value = toggleName(who.value, name);
}
const filled = computed(() =>
  combineSlotEdits(
    props.items.map((item, i) => ({ seq: item.seq, hint: hints.value[i] ?? '' })),
    common.value,
    filtering.value ? shownSeqs.value : undefined,
  ),
);

watch([hints, common, who], () => props.onDraft?.([...hints.value], common.value, who.value), { deep: true });

function clearAll(): void {
  hints.value = props.items.map(() => '');
  common.value = '';
  who.value = '';
  restored.value = false;
}

watch(
  () => props.closing,
  value => {
    if (value) open.value = false;
  },
);

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  event.stopPropagation();
  emit('close');
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown, true);
  requestAnimationFrame(() => {
    open.value = true;
  });
});
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown, true);
});
</script>

<template>
  <ModalMask :open="open" top-layer no-mask-close @close="emit('close')">
    <div class="bbi-modal" role="dialog" aria-modal="true" aria-label="一起改这层的图">
      <header class="bbi-modal-head">
        <span class="bbi-modal-title">一起改这层的图（第 {{ floor }} 楼）</span>
        <button class="bbi-icon-mini" type="button" title="关闭" @click="emit('close')">
          <Icon name="close" />
        </button>
      </header>
      <p class="bbi-multi-rewrite__tip">给要改的那几张写修改要求，留空的不动；每张都要改的写在最下面。几张一起只问一次 AI，改完一起重新出图，旧图留在卡片历史里。填的要求会自动存着，没改成或关掉了再打开还在。</p>
      <p v-if="restored" class="bbi-multi-rewrite__tip">已带上上次在这一楼填的要求，可以直接再发；想重填点左下角「清空」。</p>
      <div class="bbi-multi-rewrite__filter">
        <label class="bbi-multi-rewrite__filter-row">
          <span class="bbi-modal-label">只看出现了谁（可以选好几个人）</span>
          <input v-model="who" class="bbi-input" type="text" enterkeyhint="done" placeholder="点下面的名字，或填名字用顿号隔开；留空看全部" />
        </label>
        <div v-if="chips.length" class="bbi-multi-rewrite__chips">
          <button
            v-for="name in chips"
            :key="name"
            type="button"
            class="bbi-seg"
            :class="{ 'is-on': isPicked(name) }"
            :aria-pressed="isPicked(name)"
            @click="pick(name)"
          >
            {{ name }}
          </button>
        </div>
        <p v-if="filtering" class="bbi-multi-rewrite__filter-count">
          {{ shownSeqs.size ? `有「${pickedLabel}」${picked.length > 1 ? '其中任何一个' : ''}的图：${shownSeqs.size} 张` : `没有图里出现「${pickedLabel}」` }}
        </p>
      </div>
      <ul class="bbi-multi-rewrite__list">
        <li v-for="(item, i) in items" v-show="shown[i]" :key="item.seq" class="bbi-multi-rewrite__item">
          <span class="bbi-multi-rewrite__no">第 {{ item.seq + 1 }} 张</span>
          <img v-if="item.src" class="bbi-multi-rewrite__img" :src="item.src" :alt="`第 ${item.seq + 1} 张`" loading="lazy" />
          <span v-else class="bbi-multi-rewrite__noimg">这张还没出图</span>
          <div v-if="item.context" class="bbi-multi-rewrite__context">
            <span class="bbi-multi-rewrite__context-label">图前正文</span>
            <p v-if="item.context.atStart" class="bbi-multi-rewrite__context-p is-muted">这张图在正文开头，前面没有文字。</p>
            <p v-for="(text, k) in item.context.passages" :key="k" class="bbi-multi-rewrite__context-p">{{ text }}</p>
          </div>
          <BbiTextarea
            v-model="hints[i]"
            :rows="1"
            :max-rows="4"
            placeholder="这张怎么改（留空不改），比如：换成全身构图"
          />
          <label class="bbi-multi-rewrite__nonl">
            <input v-model="noNl[i]" type="checkbox" class="bbi-checkbox" />
            出图不发自然语言（只发 tag）
          </label>
        </li>
      </ul>
      <label class="bbi-multi-rewrite__common">
        <span class="bbi-modal-label">{{ filtering ? `这 ${shownSeqs.size} 张都要改的（可留空）` : '每张都要改的（可留空）' }}</span>
        <BbiTextarea
          v-model="common"
          :rows="1"
          :max-rows="3"
          enterkeyhint="done"
          :placeholder="filtering ? `只改上面筛出来的图，比如：${picked[0]}换成泳装` : '写了就每张都改，比如：都换成夜晚、加上下雨'"
        />
      </label>
      <footer class="bbi-modal-foot bbi-multi-rewrite__foot">
        <button
          class="bbi-btn"
          type="button"
          :disabled="!configured"
          title="图不重新出，按出图时记下的段落（没记录的问 AI）把图挪回那段后面"
          @click="emit('reposition')"
        >
          按画面放回原位
        </button>
        <button class="bbi-btn" type="button" title="清掉填好的要求，重新填" @click="clearAll">清空</button>
        <span class="bbi-multi-rewrite__spacer"></span>
        <button class="bbi-btn" type="button" title="关掉弹窗，填的要求会留着" @click="emit('close')">取消</button>
        <button
          class="bbi-btn bbi-btn-primary"
          type="button"
          :disabled="!filled.length || !configured"
          :title="configured ? '' : '请先在柏宝绘「渠道」页完成配置'"
          @click="emit('submit', filled, [...noNl])"
        >
          一起改{{ filled.length ? ` ${filled.length} 张` : '' }}
        </button>
      </footer>
    </div>
  </ModalMask>
</template>

<style scoped>
/* 按钮钉在弹窗底部,不用滑到最下面才看得到(与 .bbi-modal-head 的 sticky 对称,负 margin 抵消 18px 内边距) */
.bbi-multi-rewrite__foot {
  position: sticky;
  bottom: -18px;
  z-index: 1;
  margin: 0 -18px -18px;
  padding: 12px 18px 18px;
  border-top: 1px solid var(--bbi-line);
  background: var(--bbi-bg);
}

.bbi-multi-rewrite__nonl {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  opacity: 0.85;
}

.bbi-multi-rewrite__filter {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 6px;
}

.bbi-multi-rewrite__filter-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.bbi-multi-rewrite__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.bbi-multi-rewrite__chips .bbi-seg {
  flex: 0 0 auto;
  padding: 5px 12px;
  border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
  border-radius: 999px;
}

.bbi-multi-rewrite__chips .bbi-seg.is-on {
  border-color: var(--bbi-accent);
}

.bbi-multi-rewrite__filter-count {
  margin: 0;
  font-size: 12.5px;
  opacity: 0.8;
}

.bbi-multi-rewrite__tip {
  margin: 0;
  font-size: 12.5px;
  opacity: 0.8;
}

.bbi-multi-rewrite__list {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 12px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.bbi-multi-rewrite__item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid color-mix(in srgb, currentColor 15%, transparent);
  border-radius: 6px;
}

.bbi-multi-rewrite__img {
  display: block;
  align-self: center;
  max-width: 100%;
  max-height: 34vh;
  border-radius: 4px;
  object-fit: contain;
}

.bbi-multi-rewrite__context {
  max-height: 7.5em;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  padding: 6px 10px;
  border-left: 3px solid var(--bbi-accent, oklch(0.75 0.12 70));
  border-radius: 4px;
  background: color-mix(in srgb, currentColor 6%, transparent);
  font-size: 12.5px;
  line-height: 1.6;
  user-select: text;
}

.bbi-multi-rewrite__context-label {
  display: block;
  margin-bottom: 2px;
  font-size: 11px;
  opacity: 0.6;
}

.bbi-multi-rewrite__context-p {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

.bbi-multi-rewrite__context-p + .bbi-multi-rewrite__context-p {
  margin-top: 4px;
}

.bbi-multi-rewrite__context-p.is-muted {
  opacity: 0.6;
}

.bbi-multi-rewrite__noimg {
  padding: 16px 0;
  font-size: 12.5px;
  text-align: center;
  opacity: 0.6;
}

.bbi-multi-rewrite__no {
  font-size: 13px;
  font-weight: 600;
}

.bbi-multi-rewrite__common {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 4px;
}

.bbi-multi-rewrite__spacer {
  flex: 1 1 auto;
}
</style>
