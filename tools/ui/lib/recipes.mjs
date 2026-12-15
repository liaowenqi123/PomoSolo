/**
 * 截图配方（recipe）：一次命令，把一组"真实界面状态"全部截下来
 *
 * 为什么用配方而不是另建组件画廊：
 *   本项目多数界面是**状态机驱动**的（面板开合、模式切换、弹窗），
 *   直接用真实 app + IPC mock 点开面板，比另建画廊更贴近真机、也不会与实现漂移。
 *   组件级的极端状态（例如"成就墙只剩 1 个成就"）用 mock 场景覆盖。
 *
 * 配方字段：
 *   target / url / serve / bg / mock / scenario   目标级（同 shot.mjs 的同名参数）
 *   views                                         默认视口
 *   shots[]                                       每个 shot：
 *     name      产物文件名前缀（也是索引里的标识）
 *     clicks[]  依次点击的选择器
 *     evals[]   依次执行的脚本
 *     waitFor   等待页面条件
 *     wait      额外等待 ms
 *     full      整页截图
 *     selector  只截某元素
 *     views     覆盖默认视口
 *     scenario  覆盖 mock 场景
 */

/** 桌面端主窗口右侧那排图标按钮（见 src/components/HeaderButtons.vue，用 title 选择最稳） */
const EXPAND = '[title="展开/收起"]';
const openPanel = (title) => [EXPAND, `[title="${title}"]`];

export const RECIPES = {
  /** 桌面端主窗口：主界面 + 所有面板（真实窗口尺寸 520×560） */
  "desktop-panels": {
    label: "desktop-panels",
    target: "desktop",
    views: ["desktop"],
    shots: [
      { name: "00-main", clicks: [] },
      { name: "01-settings", clicks: openPanel("设置") },
      { name: "02-stats", clicks: openPanel("数据统计") },
      { name: "03-tutorial", clicks: openPanel("教程") },
      { name: "04-ai", clicks: openPanel("AI规划助手") },
      { name: "05-charts", clicks: openPanel("图表") },
      { name: "06-studyroom", clicks: openPanel("自习室") },
      { name: "07-auth", clicks: openPanel("云端登录") },
      { name: "08-dark", clicks: [...openPanel("切换深色模式")] },
    ],
  },

  /** 菜园子窗口（独立窗口 400×520） */
  "desktop-garden": {
    label: "desktop-garden",
    target: "desktop-garden",
    views: ["garden"],
    shots: [
      { name: "00-garden-rich", scenario: "garden-rich" },
      { name: "01-garden-empty", scenario: "fresh" },
    ],
  },

  /** 主窗口在几种 mock 状态下的样子（查"数据少/多"引起的布局问题） */
  "desktop-states": {
    label: "desktop-states",
    target: "desktop",
    views: ["desktop"],
    shots: [
      { name: "00-fresh", scenario: "fresh" },
      { name: "01-focusing", scenario: "focusing" },
      { name: "02-music-playing", scenario: "music-playing" },
      { name: "03-cloud-signed-in", scenario: "cloud-signed-in", clicks: openPanel("云端登录") },
      { name: "04-charts-rich", scenario: "charts-rich", clicks: openPanel("图表") },
    ],
  },

  /**
   * 音乐库面板（v4.8 重点）：三个选项卡各截一张
   * 面板入口在播放器里，class 见 src/components/MusicPlayer.vue
   */
  "desktop-music-library": {
    label: "desktop-music-library",
    target: "desktop",
    scenario: "music-playing",
    views: ["desktop"],
    shots: [
      { name: "00-player", clicks: [] },
      // 点 📋 默认只开紧凑浮层；再点 ⤢ 才进入全屏音乐库（目录/筛选/批量）
      { name: "01-panel-browse", clicks: [".music-playlist-btn", ".music-list__btn"] },
      { name: "02-panel-dir", clicks: [".music-playlist-btn", ".music-list__btn", '.music-playlist__tabs button:nth-of-type(1)'] },
      { name: "03-panel-filter", clicks: [".music-playlist-btn", ".music-list__btn", '.music-playlist__tabs button:nth-of-type(2)'] },
      { name: "04-panel-playlist", clicks: [".music-playlist-btn", ".music-list__btn", '.music-playlist__tabs button:nth-of-type(3)'] },
    ],
  },

  /** 桌面端响应式巡检：同一页面在几种尺寸下（查溢出/挤压） */
  "desktop-responsive": {
    label: "desktop-responsive",
    target: "desktop",
    views: ["desktop", "laptop", "fhd", "qhd"],
    shots: [{ name: "main" }],
  },

  /** PWA：手机 / 桌面 / 断点边界全覆盖 */
  "pwa-screens": {
    label: "pwa-screens",
    target: "pwa",
    views: ["mobile-sm", "mobile", "mobile-lg", "bp-560-below", "bp-560", "tablet", "bp-1200-below", "bp-1200", "fhd", "bp-1920-1200"],
    shots: [{ name: "pwa" }],
  },

  /** 全量巡检：主窗口所有面板 + 菜园子 + 状态 + PWA（耗时较长） */
  "full-sweep": {
    label: "full-sweep",
    target: "desktop",
    views: ["desktop"],
    shots: [
      { name: "00-main" },
      { name: "01-settings", clicks: openPanel("设置") },
      { name: "02-stats", clicks: openPanel("数据统计") },
      { name: "03-charts", clicks: openPanel("图表") },
      { name: "04-ai", clicks: openPanel("AI规划助手") },
      { name: "05-studyroom", clicks: openPanel("自习室") },
      { name: "06-tutorial", clicks: openPanel("教程") },
      { name: "07-auth", clicks: openPanel("云端登录") },
      { name: "08-music-panel", clicks: [".music-playlist-btn"] },
      { name: "09-laptop", views: ["laptop"] },
      { name: "10-fhd", views: ["fhd"] },
    ],
  },
};

/** 列出所有配方（--list-recipes） */
export function listRecipes() {
  return Object.entries(RECIPES).map(([k, r]) => ({
    name: k,
    label: r.label ?? k,
    target: r.target ?? r.url ?? "(自定义 url)",
    shots: (r.shots ?? []).map((s) => s.name),
  }));
}

/* ══════════════════════════════════════════════════════════════════════════
 * 真实窗口驱动配方（desktop-drive.mjs 用）
 *
 * 与上面的浏览器配方区别：
 *   - 上面用 CSS 选择器 + CDP 输入（在**浏览器**里点）
 *   - 这里用 **UIA 无障碍名称**（在**真实 Tauri 窗口**里点）
 *
 * `expect` 是关键：点击后要求这些文案**从无到有**出现，否则判为点击未生效。
 * 不写 expect 的步骤只截图，不做点击验证。
 *
 * ⚠️ InvokePattern 会**绕过命中测试**（直接调 handler）——它能证明"逻辑通"，
 *    但不能证明"用户点得到"。要测遮挡/热区，加 --allow-sendinput 走真鼠标。
 * ══════════════════════════════════════════════════════════════════════════ */

/** 按 HTML `title`（→ UIA HelpText）定位按钮 —— 比 emoji 稳定得多 */
const byTitle = (title) => ({ controlType: "Button", helpTextContains: title });

/** 真实窗口里那排图标按钮的 emoji 名称（**不推荐**，仅留作对照） */
const uiaBtn = (icon) => ({ name: icon, controlType: "Button" });

/**
 * 计时器按钮 / 模式标签 / 专注开关的定位器（2026-12 真窗口实测）。
 *
 * 关键发现（`uia.ps1 -Action dump` 实测的 UIA 树）：
 *   · 「开始 / 暂停 / 重置」是真正的 Button，带 InvokePattern → 不用 SendInput；
 *   · 「单次 / 计划 / 正向」标签在 UIA 里是**两层**：
 *       外层 `<span class="mode-label">` → Group（name 为空、带 invoke）
 *       内层文字 → Text（name=中文、无任何 pattern）
 *     所以按 `classNameContains: "mode-label"` + `index` 点外层 Group 即可（InvokePattern），
 *     既稳定又不用 `--allow-sendinput`。DOM 顺序固定：0=单次 1=计划 2=正向。
 *   · 「专注模式」开关 `<div class="focus-mode-switch">` → name 为空的 Group + invoke；
 *     「专注模式」「开启/关闭」只是相邻的 Text，**不能**当点击目标。
 */
const modeLabel = (index) => ({ controlType: "Group", classNameContains: "mode-label", index });
const MODE_SINGLE = modeLabel(0);
const MODE_PLAN = modeLabel(1);
const MODE_STOPWATCH = modeLabel(2);

/** 专注模式开关本体（name 为空，靠 className 定位；InvokePattern 触发 @click） */
const FOCUS_SWITCH = { controlType: "Group", classNameContains: "focus-mode-switch" };

/** 计时器按钮：UIA Name 即按钮文案（开始/暂停/重置） */
const byName = (name) => ({ name, controlType: "Button" });
const BTN_START = byName("开始");
const BTN_PAUSE = byName("暂停");
const BTN_RESET = byName("重置");

/**
 * 面板关闭按钮。
 *
 * ⚠️ **必须排除窗口控件**：`×` 这个名字同时属于
 *   · 窗口关闭按钮  `window-controls__btn window-controls__btn--close`
 *   · 各面板关闭按钮 `settings-panel__close` 等
 * 不加 `classNameNotContains` 就会匹配到**窗口关闭按钮**，一点就把整个应用关掉
 * （踩过：drive 第 3 步报"进程未运行"，因为第 2 步把应用关了）。
 */
const UIA_CLOSE = { name: "×", controlType: "Button", classNameNotContains: "window-controls" };

/**
 * 顶部图标栏的「展开/收起」。
 *
 * ⚠️ **点面板前后图标栏状态不同**：面板打开时图标栏是展开的（9 个按钮都在无障碍树里），
 * 面板关闭后图标栏**收起**，主题/统计/AI 等按钮**从树里消失**（浏览器侧审计里
 * `header-buttons-hidden` 被 `covered` 就是同一机制）。
 * 所以「先展开再点」在关闭过面板之后是**必需**的，否则会报"找不到元素"。
 */
const UIA_EXPAND = byTitle("展开/收起");

export const DRIVE_RECIPES = {
  /** 真实窗口：主界面 + 各面板逐个点开并校验 */
  "desktop-panels": {
    label: "真实窗口 · 面板巡检",
    steps: [
      { name: "00-main" },
      { name: "01-settings", clicks: [UIA_EXPAND, byTitle("设置")], expect: ["外观模式", "恢复默认", "最小化行为"] },
      { name: "02-close-settings", click: UIA_CLOSE, expectGone: ["外观模式", "恢复默认"] },
      { name: "03-stats", clicks: [UIA_EXPAND, byTitle("数据统计")], expect: ["今日番茄", "今日专注（分钟）", "累计专注（分钟）"] },
      { name: "04-close-stats", click: UIA_CLOSE, expectGone: ["今日番茄"] },
      // 用面板内独有文案断言（"教程" 本身已在主界面按钮 title 里，会误判为“点击前就存在”）
      { name: "05-tutorial", clicks: [UIA_EXPAND, byTitle("教程")], expect: ["📖 使用教程"] },
      { name: "06-close-tutorial", click: UIA_CLOSE, optional: true },
      { name: "07-ai", clicks: [UIA_EXPAND, byTitle("AI规划助手")], expect: ["✨ 生成计划"] },
      {
        name: "08-close-ai",
        // AI 弹窗自己的关闭按钮是 ✕（不是窗口的 ×），必须用 className 区分
        click: { name: "✕", controlType: "Button", classNameContains: "ai-modal__close" },
      },
      { name: "09-charts", clicks: [UIA_EXPAND, byTitle("图表")], expect: ["🎵 音乐榜单"] },
      {
        name: "10-close-charts",
        click: { name: "✕", controlType: "Button", classNameContains: "charts-modal__close" },
      },
      { name: "11-auth", clicks: [UIA_EXPAND, byTitle("云端登录")], expect: ["⚙️ 本地"] },
    ],
  },

  /** 真实窗口：主界面 + 设置面板开合 + 主题切换（最短的有效巡检） */
  "desktop-quick": {
    label: "真实窗口 · 快速巡检",
    steps: [
      { name: "00-main" },
      { name: "01-settings", clicks: [UIA_EXPAND, byTitle("设置")], expect: ["外观模式", "恢复默认"] },
      { name: "02-close", click: UIA_CLOSE, expectGone: ["外观模式", "恢复默认"] },
      {
        name: "03-toggle-theme",
        clicks: [UIA_EXPAND, byTitle("切换深色模式")],
        // 主题切换没有稳定的"新增文案"可断言（深色/浅色标签在设置面板里，此时面板已关）。
        // 证据 = 截图 + 该步 UIA dump 里主题按钮 Name 的翻转（☀️ ↔ 🌙）。
        note: "证据见截图与该步 UIA dump：主题按钮 Name 应在 ☀️ / 🌙 之间翻转",
      },
      { name: "04-settings-in-dark", clicks: [UIA_EXPAND, byTitle("设置")], expect: ["外观模式", "恢复默认"] },
    ],
  },

  /** 真实窗口：只截主界面（不点击，纯取证） */
  "desktop-plain": {
    label: "真实窗口 · 仅截图",
    steps: [{ name: "00-main" }],
  },

  /**
   * 真实窗口：音乐库的两态（紧凑浮层 → 全屏曲库）。
   *
   * 设计：点 📋 默认开**紧凑浮层**（扁平列表，瞄一眼/随手切歌），
   * 全屏曲库（目录树/筛选/批量）需要显式点 ⤢ 展开。
   * 定位一律用 **title**（UIA 的 HelpText）—— 图标按钮的可访问名是 emoji
   * 或为空，靠 className 又会和同族按钮混淆，只有 title 是稳定且唯一的。
   */
  "desktop-music-panel": {
    label: "真实窗口 · 音乐库（紧凑 + 全屏）",
    steps: [
      { name: "00-main" },
      {
        name: "01-compact-list",
        click: { controlType: "Button", classNameContains: "music-playlist-btn" },
        // 用紧凑浮层里**恒存在**的元素名做校验：
        //   标题是「播放列表」还是「全部歌曲」取决于有没有建过队列，不确定；
        //   而 ⤢ 展开按钮一定在。注意 expect 要求**列出的名字全部命中**，
        //   所以不能把两个候选都写上。
        expect: ["展开为音乐库"],
        note: "默认打开紧凑浮层（扁平列表，瞄一眼 / 随手切歌）",
      },
      {
        name: "02-expand-full",
        click: byTitle("展开为音乐库"),
        expect: ["音乐库"],
        note: "⤢ 展开为全屏曲库",
      },
      {
        name: "03-tab-filter",
        click: { controlType: "Button", classNameContains: "music-playlist__tab filter" },
        expect: ["🔍 搜索歌曲…"],
        note: "搜索框的可访问名就是它的 placeholder",
      },
      {
        name: "04-back-to-compact",
        click: byTitle("返回紧凑列表"),
        expectGone: ["音乐库"],
        note: "← 收回紧凑浮层（不是关闭面板）",
      },
    ],
  },

  /**
   * 真实窗口：计时主流程（单次 / 正向 / 计划）。
   *
   * 断言全部用**文案差集**（点击后从无到有 / 从有到无）：
   *   · 单次：25:00 → 开始（暂停/专注中...）→ 重置（25:00/开始/准备开始专注工作）；
   *   · 正向：点「正向」→ 00:00 且专注开关隐藏 → 开始 → 暂停（计时冻结）→ 重置回 00:00；
   *   · 计划：切计划 → 加「+ 工作」→ 开始（整个计划）→ 重置（回 25:00、计划项保留）。
   *
   * 数据安全：全程不打开专注模式，不触发惩罚；正向计时 < 1 分钟（不写统计）。
   * 唯一会碰数据的是「运行中重置」的 `garden.recordFocus(false)`（放弃专注→连击清零），
   * 连击本来就是 0 时实测 data/garden 文件哈希不变；如你的真实数据有连击，先备份。
   *
   * 时序说明：`expect` 里的 `00:00` / `25:00` 依赖计时器显示值。由于 UIA 每次遍历约 1.3s，
   * 开始→暂停→重置之间已过去数秒，重置前显示必为 00:0x / 24:5x 而非目标值，差集断言稳定。
   * （音乐播放器空闲显示 `0:00`，与计时器的 `00:00` 不冲突。）
   */
  "desktop-timer": {
    label: "真实窗口 · 计时/正向/计划（开始→暂停→重置）",
    steps: [
      { name: "00-main", note: "初始态：单次 25:00 / 开始 / 准备开始专注工作 / 专注模式关闭" },
      {
        name: "01-single-start",
        click: BTN_START,
        expect: ["暂停", "专注中..."],
        expectGone: ["开始", "准备开始专注工作"],
        note: "点「开始」：按钮变「暂停」、状态变「专注中...」",
      },
      {
        name: "02-single-reset",
        click: BTN_RESET,
        expect: ["开始", "准备开始专注工作", "25:00"],
        expectGone: ["暂停", "专注中..."],
        note: "运行中重置（未开专注）：回到 25:00 /「开始」；不弹惩罚弹窗",
      },
      {
        name: "03-stopwatch-mode",
        click: MODE_STOPWATCH,
        expect: ["正向计时", "从零开始累计", "00:00", "准备开始正向计时"],
        expectGone: ["时间预设", "专注模式"],
        note: "点「正向」：计时归零 00:00；侧栏变正向说明；专注模式开关隐藏（v-if）",
      },
      {
        name: "04-stopwatch-start",
        click: BTN_START,
        expect: ["暂停", "正向计时中..."],
        expectGone: ["开始", "准备开始正向计时"],
        note: "正向计时开始（从 00:00 累加）",
      },
      {
        name: "05-stopwatch-pause",
        click: BTN_PAUSE,
        expect: ["开始", "正向计时已暂停"],
        expectGone: ["暂停", "正向计时中..."],
        note: "暂停：按钮回「开始」、状态变「正向计时已暂停」、计时冻结（冻结值见截图 / 该步 UIA dump）",
      },
      {
        name: "06-stopwatch-reset",
        click: BTN_RESET,
        expect: ["00:00", "准备开始正向计时"],
        note: "暂停中重置：回到 00:00（不是 25:00）；本次 <1 分钟，不写统计",
      },
      {
        name: "07-plan-mode",
        click: MODE_PLAN,
        expect: ["番茄计划", "点击下方按钮添加计划", "+ 工作", "25:00", "准备开始计划"],
        expectGone: ["正向计时", "从零开始累计", "00:00"],
        note: "切到计划模式：空计划提示 + 添加按钮；计时恢复 25:00",
      },
      {
        name: "08-plan-add-work",
        click: { name: "+ 工作", controlType: "Button" },
        expect: ["25min"],
        expectGone: ["点击下方按钮添加计划"],
        note: "添加一项 25 分钟工作",
      },
      {
        name: "09-plan-start",
        click: BTN_START,
        expect: ["暂停", "专注中..."],
        expectGone: ["开始", "准备开始计划"],
        note: "计划模式点「开始」= 开始整个计划（从第一项起）",
      },
      {
        name: "10-plan-reset",
        click: BTN_RESET,
        expect: ["开始", "准备开始计划", "25:00"],
        expectGone: ["暂停", "专注中..."],
        note: "计划运行中重置：停止计划并回到 25:00；计划项保留",
      },
      {
        name: "11-plan-add-break",
        click: { name: "+ 休息", controlType: "Button" },
        expect: ["5min"],
        note: "重置后计划仍可编辑：再加一项 5 分钟休息",
      },
      { name: "12-end", note: "结束态：计划列表含 25min + 5min，计时 25:00" },
    ],
  },

  /**
   * 真实窗口：专注模式奖惩闭环。
   *
   * 覆盖最近修复的关键点：
   *   · 开关可点（Group.focus-mode-switch + InvokePattern）→ 文案「关闭」→「开启」；
   *   · 运行中点「暂停」是空操作（不能轻易停）；
   *   · 运行中点「重置」→ 真实调用 Rust `garden.punish` → 弹出「🌱 专注模式已中断」损失弹窗，
   *     同时计时器重置、专注模式关闭；
   *   · 弹窗关闭后**功能验证**专注确已关闭：此时「开始→暂停」能生效（若专注仍开启，暂停无变化 → 断言失败）。
   *
   * ⚠️ 数据副作用（重要）：本配方会真实执行一次惩罚 ——
   *    菜园子未成熟作物枯萎（第二次惩罚会永久清除）、连击清零、totalLosses+1。
   *    运行前请备份 `%APPDATA%\com.pomosolo.app\PomoSolo\data\`（data.json / garden_data.json / settings.json），
   *    跑完关闭应用后还原。配方不清理真实菜园 / 统计。
   */
  "desktop-focus": {
    label: "真实窗口 · 专注模式（禁暂停 / 重置惩罚 / 关闭验证）⚠️会触发真实惩罚",
    steps: [
      { name: "00-main", note: "初始态：专注模式关闭、25:00；⚠️运行前请备份 app data（本配方会触发真实惩罚）" },
      {
        name: "01-focus-on",
        click: FOCUS_SWITCH,
        expect: ["开启"],
        expectGone: ["关闭"],
        note: "点专注开关：状态「关闭」→「开启」",
      },
      {
        name: "02-start",
        click: BTN_START,
        expect: ["暂停", "专注中..."],
        expectGone: ["开始", "准备开始专注工作"],
        note: "开始专注：按钮变「暂停」、状态「专注中...」",
      },
      {
        name: "03-pause-blocked",
        click: BTN_PAUSE,
        note: "专注运行中点「暂停」应为空操作。此步没有文案变化，无法用差集断言；证据 = 下一步重置弹出惩罚弹窗（若暂停生效，phase 会变 paused，重置就不会走惩罚、不会弹窗）。",
      },
      {
        name: "04-reset-punish",
        click: BTN_RESET,
        expect: ["开始", "准备开始专注工作", "专注模式中断，菜园子受到损失", "知道了", "关闭"],
        expectGone: ["暂停", "专注中...", "开启"],
        note: "运行中重置 → 真实惩罚：弹「专注模式中断，菜园子受到损失」+「知道了」；计时重置为 25:00/开始；专注开关回「关闭」。⚠️ 本步已改动真实菜园数据",
      },
      {
        name: "05-close-modal",
        click: { name: "知道了", controlType: "Button" },
        expectGone: ["🌱 专注模式已中断", "专注模式中断，菜园子受到损失", "知道了"],
        note: "点「知道了」关闭惩罚结果弹窗",
      },
      {
        name: "06-focus-off-start",
        click: BTN_START,
        expect: ["暂停", "专注中..."],
        expectGone: ["开始", "准备开始专注工作"],
        note: "专注已关闭：可正常再次开始",
      },
      {
        name: "07-focus-off-pause-works",
        click: BTN_PAUSE,
        expect: ["开始", "准备开始专注工作"],
        expectGone: ["暂停", "专注中..."],
        note: "功能断言：暂停生效 ⇒ 专注模式确实已关闭（若仍开启则本步无任何变化、断言失败）",
      },
      {
        name: "08-reset-25",
        click: BTN_RESET,
        expect: ["25:00"],
        note: "暂停态重置回到 25:00；不再弹惩罚弹窗",
      },
      { name: "09-end", note: "结束态截图：专注模式关闭、25:00、无弹窗" },
    ],
  },

  /**
   * 真实窗口：**真鼠标**点模式标签（命中测试 / 热区）。
   *
   * ⚠️ 必须加 `--allow-sendinput`：UIA 树里「单次/计划/正向」的外层可点 Group 有 invoke，
   *    按 className 点走的是 InvokePattern；只有**内层 Text**（name=中文、无 pattern）
   *    才必须回退 Win32 SendInput。本配方专门点 Text，验证标签真的"点得到"。
   *    会移动系统光标，且要求窗口不被其它窗口遮挡。
   */
  "desktop-timer-realclick": {
    label: "真实窗口 · 真鼠标点模式标签（需 --allow-sendinput）",
    steps: [
      { name: "00-main" },
      {
        name: "01-click-forward-text",
        click: { name: "正向", controlType: "Text" },
        expect: ["正向计时", "从零开始累计", "00:00"],
        expectGone: ["时间预设", "专注模式"],
        note: "真鼠标点 Text「正向」（SendInput 命中测试）；必须加 --allow-sendinput",
      },
      {
        name: "02-click-single-text",
        click: { name: "单次", controlType: "Text" },
        expect: ["时间预设", "25:00"],
        expectGone: ["正向计时", "从零开始累计", "00:00"],
        note: "真鼠标点 Text「单次」切回单次模式",
      },
    ],
  },
};

export function listDriveRecipes() {
  const describe = (c) => {
    if (!c) return "";
    if (c.helpTextContains) return `title=「${c.helpTextContains}」`;
    if (c.name) return `name=「${c.name}」${c.classNameNotContains ? `（排除 ${c.classNameNotContains}）` : ""}`;
    if (c.nameContains) return `name 含「${c.nameContains}」`;
    return JSON.stringify(c);
  };
  return Object.entries(DRIVE_RECIPES).map(([k, r]) => ({
    name: k,
    label: r.label ?? k,
    steps: (r.steps ?? []).map((s) => {
      const clicks = s.clicks?.length ? s.clicks : (s.click ? [s.click] : []);
      const what = clicks.map(describe).filter(Boolean).join(" → ");
      const assert = s.expect?.length ? `  [期望出现: ${s.expect.join("/")}]`
        : (s.expectGone?.length ? `  [期望消失: ${s.expectGone.join("/")}]` : "");
      return `${s.name}${what ? `  ← ${what}` : ""}${assert}`;
    }),
  }));
}
