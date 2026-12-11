import App from '@/App.vue';
import { bindAutoTagging } from '@/autoTag/runner';
import { bindTagActionButtons } from '@/floor/actionButton';
import { bindFloorStreamPanels } from '@/stream/floorPanel';
import { bindPassageGenButtons } from '@/rewriteHint/floorPassageGen';
import { bindFloorHydration } from '@/floor/hydrate';
import { injectMenuButton } from '@/menu';
import { registerPublicInterface } from '@/public/register';
import { bindCharTagSync } from '@/state/charTags';
import { initGlobalCharTags } from '@/state/globalCharTags';
import { bindModelArtistMemory } from '@/modelArtist/memory'; // fork:切模型时画师串跟着切
import { hydrateSettings } from '@/state/settings';
import { ui } from '@/state/ui';
import { guardEditableArrowKeys } from '@/st/keyboard';
import { ensureImageTagRegexRegistered, isRegexExtensionDisabled } from '@/st/imageTagRegex';
import { bindChatRename } from '@/floor/chatRename';
import { syncTopBarButton } from '@/topbar';
import { checkForUpdate } from '@/update';
import { versionedAssetUrl } from '@/version';
// 这两行让 Vite 把全局样式打进 dist/index.css(随后注入 shadow root)
import '@/styles/base.css';
import '@/styles/theme.css';
import { createApp, watch } from 'vue';

const HOST_ID = 'bbi-app-host';

/**
 * 可继承的排版属性——shadow DOM 不隔离继承,这些会透过 host 从 ST 漏进来。
 * 在 host 上用内联 !important 钉死,从根上切断继承链。
 */
const INHERITED_RESET: Record<string, string> = {
  'font-family':
    "'MiSans','HarmonyOS Sans SC','PingFang SC','Microsoft YaHei',-apple-system,BlinkMacSystemFont,'Segoe UI','Inter',system-ui,sans-serif",
  'font-size': '14px',
  'font-weight': '400',
  'font-style': 'normal',
  'font-variant': 'normal',
  'line-height': '1.6',
  'letter-spacing': 'normal',
  'word-spacing': 'normal',
  'text-align': 'left',
  'text-transform': 'none',
  'text-indent': '0',
  'text-shadow': 'none',
  'white-space': 'normal',
  color: '#1c242c',
  direction: 'ltr',
};

function mount() {
  // host 元素留在 ST 的 light DOM,Vue 应用整体活在它的 shadow root 里。
  let host = document.getElementById(HOST_ID);
  if (!host) {
    host = document.createElement('div');
    host.id = HOST_ID;
    document.body.appendChild(host);
  }

  // host 不参与布局(窗口内部用 fixed 定位),并切断继承
  host.style.setProperty('display', 'contents', 'important');
  for (const [prop, value] of Object.entries(INHERITED_RESET)) {
    host.style.setProperty(prop, value, 'important');
  }

  const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  shadow.textContent = '';
  guardEditableArrowKeys(shadow);

  // 把我们构建出的 dist/index.css 以 <link> 注入 shadow root——
  // 这样样式只在这棵 shadow 树内生效,ST 全局样式进不来,我们的也出不去。
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  // index.js 与 index.css 在 dist 同级,据当前模块 URL 推导,部署路径无关。
  link.href = versionedAssetUrl('./index.css', import.meta.url);
  shadow.appendChild(link);

  const container = document.createElement('div');
  shadow.appendChild(container);

  const app = createApp(App);
  app.mount(container);

  $(window).on('pagehide', () => app.unmount());
}

$(() => {
  mount();
  injectMenuButton();
  // 顶栏快速打开按钮:按开关注入/移除。watch 在开关变化(含 hydrate 回灌真值)时同步。
  syncTopBarButton(ui.showTopBar);
  watch(
    () => ui.showTopBar,
    on => syncTopBarButton(on),
  );
  // 等 ST 的 getContext 就绪后再 hydrate 设置(加载顺序不确定时轮询)
  hydrateWhenReady();
});

async function hydrateWhenReady(attempt = 0) {
  if ((window as unknown as { SillyTavern?: { getContext?: unknown } }).SillyTavern?.getContext) {
    // 每一步单独保护:以前共用一个 try,前面任何一步抛错,后面的绑定全部跳过(楼层卡片、
    // 自动 tag、公开接口一起没了),而且只在控制台留一行。现在哪步坏了只少哪步,并弹一次提示。
    const failed: string[] = [];
    const step = (name: string, run: () => void): void => {
      try {
        run();
      } catch (e) {
        failed.push(name);
        console.error(`[柏宝绘] 启动步骤「${name}」出错`, e);
      }
    };
    try {
      await hydrateSettings();
    } catch (e) {
      failed.push('载入设置');
      console.error('[柏宝绘] 设置载入失败', e);
    }
    // 全局库必须在 bindCharTagSync 之前初始化:首次重算就要把全局条目合进派生库
    step('全局角色库', () => initGlobalCharTags());
    step('角色库同步', () => bindCharTagSync());
    step('注册生图标签正则', () => ensureImageTagRegexRegistered());
    step('自动写 tag', () => bindAutoTagging());
    step('楼层图片卡片', () => bindFloorHydration());
    step('聊天改名', () => bindChatRename()); // 聊天改名后图片记录里的聊天名跟着改
    step('楼层按钮', () => bindTagActionButtons());
    step('流式折叠区', () => bindFloorStreamPanels()); // fork:楼层上的流式实时折叠区
    step('挑一段生图', () => bindPassageGenButtons()); // fork:还没 tag 的楼「挑一段生图」
    step('画师串记忆', () => bindModelArtistMemory()); // fork:切模型时画师串跟着切
    // 公开接口必须排在 hydrateSettings 之后:设置回灌前 getBackendStatus() 读的是
    // 默认值,会把配好的用户报成「未配置」。排在 bindCharTagSync 之后则是为了让
    // ready 事件里的 revision 已经对应真实角色库。
    step('公开接口', () => registerPublicInterface());
    void checkForUpdate();
    if (failed.length) {
      toastr.error(`启动时有 ${failed.length} 步出错：${failed.join('、')}。相关功能可能不可用，详情见浏览器控制台。`, '柏宝绘', { timeOut: 0 });
    } else {
      console.log(`[柏宝绘] 已加载 v${__BBI_VERSION__},设置已同步`);
    }
    if (isRegexExtensionDisabled()) {
      toastr.warning('酒馆自带的 Regex（正则）扩展被禁用了，生图标签会直接显示在正文里并发给 AI。请到「扩展 → 管理扩展」里启用它。', '柏宝绘', { timeOut: 0 });
    }
    return;
  }
  if (attempt > 40) {
    // 最多约 20s
    console.error('[柏宝绘] 等了 20 秒酒馆还没就绪,插件没有启动;刷新页面再试');
    return;
  }
  setTimeout(() => hydrateWhenReady(attempt + 1), 500);
}
