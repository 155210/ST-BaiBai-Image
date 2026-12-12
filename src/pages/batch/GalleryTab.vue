<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';

import BbiSelect from '@/components/BbiSelect.vue';
import { confirmDialog } from '@/components/confirm';
import { batchBlocker, batchState, savedGapMs, startBatch } from '@/batch/controller';
import {
  checkSlotFiles,
  filterSlots,
  type GalleryOrder,
  GALLERY_SIZES,
  listCharacters,
  listSlots,
  NO_CHARACTER,
  type GalleryFilter,
  type GallerySize,
  type GallerySlot,
} from '@/batch/gallery';
import { openGalleryLightbox } from '@/batch/galleryLightbox';
import { parseFloorRange } from '@/batch/range';
import { batchRange, galleryRange } from '@/batch/rangeStore';
import type { BbiImageEntry } from '@/floor/storage';
import { getContext } from '@/st/context';
import { charTagLib } from '@/state/charTags';
import { currentModel, modelOptions, setModel } from '@/state/modelSwitch';
import GalleryItem from './GalleryItem.vue';
import RangeField from './RangeField.vue';

/**
 * 批量页「图片浏览」:按楼层范围翻看每个 tag 的图。逻辑在 batch/gallery.ts。
 * 筛选、顺序、大小记在浏览器本地,不进插件设置。
 */

const props = defineProps<{ chatTick: number; lastFloor: number }>();
const emit = defineEmits<{ goRun: [] }>();

/** fork:出图模型,和「渠道」页读写同一份设置,两边改哪边都同步。 */
const models = computed(modelOptions);
const model = computed<string>({ get: currentModel, set: setModel });

const PREFS_KEY = 'bbi_batch_gallery_prefs';
const FILTERS: { value: GalleryFilter; label: string }[] = [
  { value: 'all', label: '全部卡片' },
  { value: 'has', label: '只看有图' },
  { value: 'none', label: '只看没图' },
  { value: 'stale', label: '只看旧提示词' },
];

const ORDERS: { value: GalleryOrder; label: string }[] = [
  { value: 'asc', label: '楼层正序（旧→新）' },
  { value: 'desc', label: '楼层倒序（新→旧）' },
  { value: 'recent', label: '最近出图在前' },
];

interface Prefs {
  filter: GalleryFilter;
  order: GalleryOrder;
  size: GallerySize;
}

function readPrefs(): Prefs {
  const fallback: Prefs = { filter: 'all', order: 'asc', size: 'l' };
  try {
    // 旧版存的是 reverse: boolean
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<Prefs> & { reverse?: boolean };
    return {
      filter: FILTERS.some(item => item.value === saved.filter) ? saved.filter! : fallback.filter,
      order: ORDERS.some(item => item.value === saved.order) ? saved.order! : saved.reverse ? 'desc' : 'asc',
      size: saved.size && saved.size in GALLERY_SIZES ? saved.size : fallback.size,
    };
  } catch {
    return fallback;
  }
}

const prefs = ref<Prefs>(readPrefs());
watch(
  prefs,
  value => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(value));
    } catch {
      /* 记不住就算了 */
    }
  },
  { deep: true },
);

const slots = shallowRef<GallerySlot[]>([]);
const chatId = ref('');
const page = ref(0);
const loading = ref(false);
const error = ref('');
const note = ref('');
/** chat 不是响应式的:定时 +1,让列表与卡片跟上出图、编辑、删除。 */
const tick = ref(0);
let timer: ReturnType<typeof setInterval> | null = null;

async function load(): Promise<void> {
  const context = getContext();
  const chat = context?.chat;
  error.value = '';
  note.value = '';
  if (!chat || !context.getCurrentChatId()) {
    slots.value = [];
    error.value = '先打开一个聊天';
    return;
  }
  let floors: number[];
  try {
    floors = parseFloorRange(galleryRange.text, chat.length - 1);
  } catch (reason) {
    slots.value = [];
    error.value = reason instanceof Error ? reason.message : String(reason);
    return;
  }
  // 换了聊天:上一个聊天选的人物不带过来
  if (chatId.value !== (context.getCurrentChatId() ?? '')) character.value = '';
  chatId.value = context.getCurrentChatId() ?? '';
  slots.value = listSlots(chat, floors);
  page.value = 0;
  loading.value = true;
  try {
    const gone = await checkSlotFiles(chat, slots.value);
    if (gone) note.value = `有 ${gone} 张图的文件已经被删了（多半是在图库里删的），这些按「没图」算。`;
  } finally {
    loading.value = false;
    tick.value++;
  }
}

/** fork:按人物筛选(查同一个人前后画得一不一致)。人物名单跟着聊天走,不记进本地。 */
const character = ref('');
const characters = computed(() => {
  void tick.value;
  return listCharacters(getContext()?.chat ?? [], slots.value, charTagLib.entries);
});
const characterOptions = computed(() => {
  const { rows, none } = characters.value;
  const options = [
    { value: '', label: '全部人物' },
    ...rows.map(row => ({ value: row.name, label: `${row.name}（${row.count} 张）` })),
  ];
  if (none && rows.length) options.push({ value: NO_CHARACTER, label: `没认出人物（${none} 张）` });
  // 选着的人在这个范围里已经没有了(换了范围、改了提示词):选项留着,免得下拉框显示成空白
  if (character.value && !options.some(option => option.value === character.value)) {
    options.push({ value: character.value, label: `${character.value === NO_CHARACTER ? '没认出人物' : character.value}（0 张）` });
  }
  return options;
});

const list = computed(() => {
  void tick.value;
  const chat = getContext()?.chat ?? [];
  return filterSlots(chat, slots.value, prefs.value.filter, prefs.value.order, character.value, charTagLib.entries);
});

const perPage = computed(() => GALLERY_SIZES[prefs.value.size].page);
const pages = computed(() => Math.max(1, Math.ceil(list.value.length / perPage.value)));
const pageSlots = computed(() => {
  const at = Math.min(page.value, pages.value - 1);
  return list.value.slice(at * perPage.value, (at + 1) * perPage.value);
});
const pageInput = ref('1');
watch([page, pages], () => {
  if (page.value > pages.value - 1) page.value = pages.value - 1;
  pageInput.value = String(page.value + 1);
});

const top = ref<HTMLElement | null>(null);

function goto(target: number): void {
  page.value = Math.max(0, Math.min(pages.value - 1, target));
  pageInput.value = String(page.value + 1);
  top.value?.scrollIntoView({ block: 'start' });
}

function jumpInput(): void {
  const target = Math.floor(Number(pageInput.value));
  if (target >= 1) goto(target - 1);
  else pageInput.value = String(page.value + 1);
}

/** 照搬批量生成的范围并刷新。 */
function syncRange(): void {
  galleryRange.text = batchRange.text;
  void load();
}

/** 点开大图;灯箱里左右切到别的卡片时,列表翻到那一页。 */
function openImage(slot: GallerySlot, entry: BbiImageEntry): void {
  const snapshot = list.value;
  openGalleryLightbox({
    list: snapshot,
    index: snapshot.indexOf(slot),
    entry,
    // 大图开着时新出的图也翻得到(列表按现在的筛选和顺序重算)
    live: () => list.value,
    onShow: index => {
      const target = Math.floor(index / perPage.value);
      if (target !== page.value) {
        page.value = target;
        pageInput.value = String(target + 1);
      }
    },
  });
}

function setSize(size: GallerySize): void {
  // 换档时尽量停在同一批图附近
  const first = page.value * perPage.value;
  prefs.value.size = size;
  page.value = Math.floor(first / GALLERY_SIZES[size].page);
}

watch(
  () => [prefs.value.filter, prefs.value.order, character.value],
  () => {
    page.value = 0;
  },
);

/** 只看没图 / 只看旧提示词时,一键把这些交给批量出图。 */
const bulk = computed(() => {
  const filter = prefs.value.filter;
  // 批量出图按整楼跑,筛了人物时会把同楼别人的图也带上,所以这时不给一键按钮
  if ((filter !== 'none' && filter !== 'stale') || !list.value.length || character.value) return null;
  return {
    mode: filter,
    floors: [...new Set(list.value.map(slot => slot.floor))].sort((a, b) => a - b),
    label: filter === 'stale' ? `这 ${list.value.length} 张全部按新提示词重出` : `这 ${list.value.length} 张全部出图`,
  };
});

async function runBulk(): Promise<void> {
  const plan = bulk.value;
  if (!plan) return;
  const blocker = batchBlocker('image');
  if (blocker) {
    toastr.warning(blocker, '柏宝绘');
    return;
  }
  const ok = await confirmDialog({
    title: '批量出图',
    text:
      `${plan.floors.length} 楼里的 ${list.value.length} 张${plan.mode === 'stale' ? '按新提示词重出' : '出图'}，` +
      `一张一张按顺序出，会消耗出图额度。进度在「批量生成」里看。`,
    confirmText: '开始',
  });
  if (!ok) return;
  startBatch('image', plan.floors, savedGapMs('image'), { mode: plan.mode });
  emit('goRun');
}

watch(
  () => props.chatTick,
  () => void load(),
);

onMounted(() => {
  void load();
  timer = setInterval(() => tick.value++, 1500);
});

onUnmounted(() => {
  if (timer) clearInterval(timer);
});
</script>

<template>
  <div ref="top" class="bbi-sections">
    <RangeField v-model="galleryRange.text" :last-floor="lastFloor" note="改完点「刷新列表」。">
      <template #actions>
        <button class="bbi-btn bbi-btn-sm" type="button" title="照搬「批量生成」的楼层范围并刷新列表" @click="syncRange">
          同步批量
        </button>
      </template>
    </RangeField>
    <div v-if="models.length" class="bbi-gmodel">
      <span class="bbi-field-label">出图模型</span>
      <BbiSelect v-model="model" :options="models" class="bbi-gmodel-select" aria-label="出图模型" />
    </div>
    <div class="bbi-gtools">
      <BbiSelect v-model="prefs.filter" :options="FILTERS" class="bbi-gfilter" />
      <button class="bbi-btn bbi-btn-sm" type="button" :disabled="loading" @click="load">刷新列表</button>
      <BbiSelect v-model="prefs.order" :options="ORDERS" class="bbi-gfilter" />
      <div class="bbi-segmented bbi-gsizes" role="tablist" aria-label="图片大小">
        <button
          v-for="(item, size) in GALLERY_SIZES"
          :key="size"
          class="bbi-seg"
          :class="{ 'is-on': prefs.size === size }"
          type="button"
          role="tab"
          :aria-selected="prefs.size === size"
          @click="setSize(size)"
        >
          {{ item.label }}
        </button>
      </div>
    </div>

    <div v-if="characters.rows.length || character" class="bbi-gmodel">
      <span class="bbi-field-label">只看人物</span>
      <BbiSelect v-model="character" :options="characterOptions" class="bbi-gmodel-select" aria-label="只看人物" />
    </div>

    <p class="bbi-field-hint" :class="{ 'bbi-gerror': error }">
      <template v-if="error">{{ error }}</template>
      <template v-else-if="loading">检查图片文件…</template>
      <template v-else>共 {{ list.length }} 张卡片 · 第 {{ Math.min(page, pages - 1) + 1 }}/{{ pages }} 页</template>
    </p>
    <p v-if="note" class="bbi-field-hint">{{ note }}</p>

    <button
      v-if="bulk"
      class="bbi-btn bbi-btn-primary"
      type="button"
      :disabled="batchState.running !== null"
      @click="runBulk"
    >
      {{ bulk.label }}
    </button>

    <template v-for="position in ['top', 'bottom']" :key="position">
      <div v-if="list.length > perPage" class="bbi-gpager" :data-position="position">
        <button type="button" title="首页" :disabled="page <= 0" @click="goto(0)">«</button>
        <button type="button" title="上一页" :disabled="page <= 0" @click="goto(page - 1)">‹</button>
        <span class="bbi-gpager-num">
          <input
            v-model="pageInput"
            type="number"
            min="1"
            :max="pages"
            inputmode="numeric"
            @keydown.enter="($event.target as HTMLInputElement).blur()"
            @change="jumpInput"
          />
          / {{ pages }}
        </span>
        <button type="button" title="下一页" :disabled="page >= pages - 1" @click="goto(page + 1)">›</button>
        <button type="button" title="尾页" :disabled="page >= pages - 1" @click="goto(pages - 1)">»</button>
      </div>
      <div
        v-if="position === 'top'"
        class="bbi-ggrid"
        :style="{ gridTemplateColumns: `repeat(${GALLERY_SIZES[prefs.size].cols}, minmax(0, 1fr))` }"
      >
        <GalleryItem
          v-for="slot in pageSlots"
          :key="`${slot.floor}:${slot.seq}`"
          :slot="slot"
          :chat-id="chatId"
          :size="prefs.size"
          :tick="tick"
          @open="entry => openImage(slot, entry)"
        />
        <p v-if="!pageSlots.length && !loading && !error" class="bbi-field-hint bbi-gempty">
          {{ character ? '这个范围里没有符合筛选的卡片，换个人物或筛选条件试试。' : '这个范围里没有卡片。先在上面填楼层范围，再点「刷新列表」。' }}
        </p>
      </div>
    </template>
  </div>
</template>

<style scoped>
.bbi-gmodel {
  display: flex;
  gap: 8px;
  align-items: center;
}
.bbi-gmodel .bbi-field-label {
  flex: none;
}
.bbi-gmodel-select {
  flex: 1 1 auto;
  min-width: 0;
}
.bbi-gtools {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.bbi-gfilter {
  min-width: 128px;
}
.bbi-gsizes .bbi-seg {
  padding: 6px 12px;
}
.bbi-gerror {
  color: var(--bbi-danger);
}
.bbi-ggrid {
  display: grid;
  gap: 8px;
}
.bbi-gempty {
  grid-column: 1 / -1;
}
.bbi-gpager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
.bbi-gpager button {
  min-width: 36px;
  height: 34px;
  border: 1px solid var(--bbi-line-strong);
  border-radius: var(--bbi-radius-sm);
  background: var(--bbi-surface);
  color: var(--bbi-ink);
  font-size: 16px;
  cursor: pointer;
}
.bbi-gpager button:disabled {
  opacity: 0.4;
  cursor: default;
}
.bbi-gpager-num {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 13px;
  color: var(--bbi-ink-soft);
}
.bbi-gpager-num input {
  width: 52px;
  height: 32px;
  padding: 0 4px;
  border: 1px solid var(--bbi-line-strong);
  border-radius: var(--bbi-radius-sm);
  background: var(--bbi-surface);
  color: var(--bbi-ink);
  text-align: center;
  font-size: 13px;
}
</style>
