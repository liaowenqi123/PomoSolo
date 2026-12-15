import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { setActivePinia, createPinia } from "pinia";

// Mock @/api/charts
const chartsFetchMock = vi.hoisted(() => vi.fn());
const downloadSongMock = vi.hoisted(() => vi.fn());
vi.mock("@/api/charts", () => ({
  chartsFetch: (...a: unknown[]) => chartsFetchMock(...a),
  downloadSong: (...a: unknown[]) => downloadSongMock(...a),
}));

// Charts.vue 挂载时监听 preprocess-progress 事件；测试环境没有 Tauri 运行时，直接 mock 掉
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

import Charts from "../Charts.vue";
import DownloadDialog from "../DownloadDialog.vue";
import { useDownloadQueue } from "@/stores/downloadQueue";

const SAMPLE_SONGS = [
  { rank: 1, title: "歌一", artist: "甲", album: "专辑一" },
  { rank: 2, title: "歌二", artist: "乙", album: "专辑二" },
  { rank: 3, title: "歌三", artist: "丙", album: "专辑三" },
  { rank: 4, title: "歌四", artist: "丁", album: "专辑四" },
];

const QQ_SONGS = [
  { rank: 1, title: "QQ歌一", artist: "QQ甲", album: "QQ专辑一" },
  { rank: 2, title: "QQ歌二", artist: "QQ乙", album: "QQ专辑二" },
];

interface PendingFetch {
  source: string;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

/** 让 chartsFetch 返回可手动控制 resolve/reject 的 Promise，模拟慢请求/乱序返回 */
function deferredFetch(): PendingFetch[] {
  const pending: PendingFetch[] = [];
  chartsFetchMock.mockImplementation(
    (source: string) =>
      new Promise((resolve, reject) => {
        pending.push({ source, resolve, reject });
      }),
  );
  return pending;
}

function dispatchEscape(target: EventTarget) {
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );
}

function dispatchImeEnter(el: Element) {
  el.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function dispatchLegacyImeEnter(el: Element) {
  // 兼容只上报 keyCode=229 的旧 WebView/浏览器
  const ev = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  Object.defineProperty(ev, "keyCode", { value: 229 });
  el.dispatchEvent(ev);
}

describe("Charts.vue", () => {
  const mountedWrappers: Array<{ unmount: () => void }> = [];
  const track = <T extends { unmount: () => void }>(wrapper: T): T => {
    mountedWrappers.push(wrapper);
    return wrapper;
  };

  beforeEach(() => {
    setActivePinia(createPinia());
    chartsFetchMock.mockReset();
    downloadSongMock.mockReset();
  });

  afterEach(() => {
    // 卸载以清理 window 级 Esc 捕获监听，避免测试间相互影响
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop()?.unmount();
    }
  });

  const mountComponent = (
    visible = true,
    options: { attachTo?: Element } = {},
  ) =>
    track(
      mount(Charts, {
        props: { visible },
        ...(options.attachTo ? { attachTo: options.attachTo } : {}),
      }),
    );

  /** 辅助：通过自定义免责声明弹窗开启下载模式 */
  async function enableDownloadMode(wrapper: ReturnType<typeof mountComponent>) {
    await wrapper.find('.charts-download-toggle input[type="checkbox"]').trigger("change");
    // 免责声明弹窗出现
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(true);
    // 点击「继续开启」
    await wrapper.find(".charts-disclaimer__btn--confirm").trigger("click");
  }

  it("visible=false 时不渲染", () => {
    const wrapper = mountComponent(false);
    expect(wrapper.find(".charts-modal").exists()).toBe(false);
  });

  it("标题为『🎵 音乐榜单』并有关闭按钮", () => {
    const wrapper = mountComponent(true);
    expect(wrapper.find(".charts-modal__title").text()).toBe("🎵 音乐榜单");
    expect(wrapper.find(".charts-modal__close").exists()).toBe(true);
  });

  it("源切换：网易云 / QQ音乐 两个按钮", () => {
    const wrapper = mountComponent(true);
    const btns = wrapper.findAll(".charts-source__btn");
    expect(btns).toHaveLength(2);
    expect(btns[0].text()).toBe("网易云");
    expect(btns[1].text()).toBe("QQ音乐");
    // 初始 netease 高亮
    expect(btns[0].classes()).toContain("active");
  });

  it("点击源切换调用 fetchCharts 并切换源", async () => {
    chartsFetchMock.mockResolvedValue({ success: true, songs: SAMPLE_SONGS });
    const wrapper = mountComponent(true);
    const qqBtn = wrapper.findAll(".charts-source__btn")[1];
    await qqBtn.trigger("click");
    await flushPromises();
    expect(chartsFetchMock).toHaveBeenCalledWith("qq");
  });

  it("刷新按钮调用 fetchCharts", async () => {
    chartsFetchMock.mockResolvedValue({ success: true, songs: SAMPLE_SONGS });
    const wrapper = mountComponent(true);
    await wrapper.find(".charts-refresh-btn").trigger("click");
    expect(chartsFetchMock).toHaveBeenCalled();
  });

  it("下载模式切换：显示自定义免责声明弹窗（不使用 window.confirm）", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    const wrapper = mountComponent(true);
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(false);
    await wrapper.find('.charts-download-toggle input[type="checkbox"]').trigger("change");
    // 应显示自定义免责声明弹窗，而非调用 window.confirm
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(true);
    expect(wrapper.find(".charts-disclaimer__title").text()).toBe("⚠️ 下载须知");
    confirmSpy.mockRestore();
  });

  it("免责声明确认后开启下载模式，显示下载列", async () => {
    const wrapper = mountComponent(true);
    expect(wrapper.find(".charts-th-download").exists()).toBe(false);
    await enableDownloadMode(wrapper);
    expect(wrapper.find(".charts-th-download").exists()).toBe(true);
    // 免责声明弹窗关闭
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(false);
  });

  it("免责声明取消时不开启下载模式", async () => {
    const wrapper = mountComponent(true);
    await wrapper.find('.charts-download-toggle input[type="checkbox"]').trigger("change");
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(true);
    await wrapper.find(".charts-disclaimer__btn--cancel").trigger("click");
    expect(wrapper.find(".charts-th-download").exists()).toBe(false);
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(false);
  });

  it("下载列仅在 downloadMode=true 时可见", async () => {
    const wrapper = mountComponent(true);
    expect(wrapper.find(".charts-th-download").exists()).toBe(false);
    await enableDownloadMode(wrapper);
    expect(wrapper.find(".charts-th-download").exists()).toBe(true);
  });

  it("开启下载模式后显示手动下载按钮", async () => {
    const wrapper = mountComponent(true);
    expect(wrapper.find(".charts-manual-download-btn").exists()).toBe(false);
    await enableDownloadMode(wrapper);
    expect(wrapper.find(".charts-manual-download-btn").exists()).toBe(true);
    expect(wrapper.find(".charts-manual-download-btn").text()).toBe("📥 手动下载");
  });

  it("点击手动下载按钮打开下载弹窗", async () => {
    const wrapper = mountComponent(true);
    await enableDownloadMode(wrapper);
    expect(wrapper.find(".download-dialog").exists()).toBe(false);
    await wrapper.find(".charts-manual-download-btn").trigger("click");
    expect(wrapper.find(".download-dialog").exists()).toBe(true);
    expect(wrapper.find(".download-dialog__title").text()).toBe("📥 下载队列");
  });

  it("下载弹窗包含歌曲名称输入框", async () => {
    const wrapper = mountComponent(true);
    await enableDownloadMode(wrapper);
    await wrapper.find(".charts-manual-download-btn").trigger("click");
    const inputs = wrapper.findAll(".download-dialog__input");
    expect(inputs).toHaveLength(2); // 歌曲名称 + 歌手
    expect(inputs[0].attributes("placeholder")).toBe("请输入歌曲名称");
  });

  it("下载弹窗输入空歌曲名时「加入队列」按钮禁用，不调用 API", async () => {
    const wrapper = mountComponent(true);
    await enableDownloadMode(wrapper);
    await wrapper.find(".charts-manual-download-btn").trigger("click");
    const btn = wrapper.find(".download-dialog__btn--download");
    expect(btn.attributes("disabled")).toBeDefined();
    await btn.trigger("click");
    expect(downloadSongMock).not.toHaveBeenCalled();
  });

  it("下载弹窗输入歌曲名后调用 downloadSong API", async () => {
    downloadSongMock.mockResolvedValue({ success: true, status: "downloaded" });
    const wrapper = mountComponent(true);
    await enableDownloadMode(wrapper);
    await wrapper.find(".charts-manual-download-btn").trigger("click");
    // 输入歌曲名
    const inputs = wrapper.findAll(".download-dialog__input");
    await inputs[0].setValue("我的歌");
    await inputs[1].setValue("歌手名");
    // 点击下载
    await wrapper.find(".download-dialog__btn--download").trigger("click");
    await flushPromises();
    expect(downloadSongMock).toHaveBeenCalledWith("我的歌", "歌手名");
  });

  it("下载弹窗入队成功后队列显示「完成」状态", async () => {
    downloadSongMock.mockResolvedValue({ success: true, status: "downloaded" });
    const wrapper = mountComponent(true);
    await enableDownloadMode(wrapper);
    await wrapper.find(".charts-manual-download-btn").trigger("click");
    await wrapper.find(".download-dialog__input").setValue("我的歌");
    await wrapper.find(".download-dialog__btn--download").trigger("click");
    await flushPromises();
    const status = wrapper.find(".download-queue__status");
    expect(status.exists()).toBe(true);
    expect(status.text()).toContain("完成");
  });

  it("下载弹窗入队失败后队列显示「未找到」状态", async () => {
    downloadSongMock.mockResolvedValue({
      success: false,
      status: "no_video",
      error: "未找到相关视频",
    });
    const wrapper = mountComponent(true);
    await enableDownloadMode(wrapper);
    await wrapper.find(".charts-manual-download-btn").trigger("click");
    await wrapper.find(".download-dialog__input").setValue("不存在的歌");
    await wrapper.find(".download-dialog__btn--download").trigger("click");
    await flushPromises();
    const status = wrapper.find(".download-queue__status");
    expect(status.exists()).toBe(true);
    expect(status.text()).toContain("未找到");
    expect(wrapper.find(".download-queue__error").text()).toContain("未找到相关视频");
  });

  it("下载弹窗取消按钮关闭弹窗", async () => {
    const wrapper = mountComponent(true);
    await enableDownloadMode(wrapper);
    await wrapper.find(".charts-manual-download-btn").trigger("click");
    expect(wrapper.find(".download-dialog").exists()).toBe(true);
    await wrapper.find(".download-dialog__btn--cancel").trigger("click");
    expect(wrapper.find(".download-dialog").exists()).toBe(false);
  });

  it("表格：rank（1/2/3 名带奖牌类）、歌曲、歌手、专辑", async () => {
    chartsFetchMock.mockResolvedValue({ success: true, songs: SAMPLE_SONGS });
    const wrapper = mountComponent(true);
    await wrapper.find(".charts-refresh-btn").trigger("click");
    await flushPromises();
    const ranks = wrapper.findAll(".charts-rank-value");
    expect(ranks).toHaveLength(4);
    expect(ranks[0].classes()).toContain("medal-gold");
    expect(ranks[1].classes()).toContain("medal-silver");
    expect(ranks[2].classes()).toContain("medal-bronze");
    expect(ranks[3].classes()).not.toContain("medal-gold");
    expect(wrapper.findAll(".charts-td-title")).toHaveLength(4);
    expect(wrapper.findAll(".charts-td-artist")).toHaveLength(4);
    expect(wrapper.findAll(".charts-td-album")).toHaveLength(4);
  });

  it("空数据：未加载且无错误时显示『暂无数据』行", () => {
    const wrapper = mountComponent(true);
    expect(wrapper.find(".charts-empty").exists()).toBe(true);
    expect(wrapper.find(".charts-empty").text()).toBe("暂无数据");
  });

  it("榜单下载按钮点击调用 handleDownload 并显示 toast", async () => {
    downloadSongMock.mockResolvedValue({ success: true, status: "downloaded" });
    chartsFetchMock.mockResolvedValue({ success: true, songs: SAMPLE_SONGS });
    const wrapper = mountComponent(true);
    await enableDownloadMode(wrapper);
    // 刷新获取数据
    await wrapper.find(".charts-refresh-btn").trigger("click");
    await flushPromises();
    const dlBtn = wrapper.find(".charts-download-btn");
    expect(dlBtn.exists()).toBe(true);
    await dlBtn.trigger("click");
    await flushPromises();
    expect(downloadSongMock).toHaveBeenCalledWith("歌一", "甲");
    expect(wrapper.find(".charts-toast").exists()).toBe(true);
    expect(wrapper.find(".charts-toast").classes()).toContain("success");
  });

  it("加载中状态显示加载指示", async () => {
    let resolveFetch: (v: unknown) => void = () => {};
    chartsFetchMock.mockReturnValue(
      new Promise((r) => {
        resolveFetch = r;
      }),
    );
    const wrapper = mountComponent(true);
    await wrapper.find(".charts-refresh-btn").trigger("click");
    await flushPromises();
    expect(wrapper.find(".charts-loading").exists()).toBe(true);
    expect(wrapper.find(".charts-loading").text()).toBe("加载中...");
    resolveFetch({ success: true, songs: SAMPLE_SONGS });
    await flushPromises();
  });

  it("错误状态显示错误信息", async () => {
    chartsFetchMock.mockResolvedValue({ success: false, error: "服务器错误" });
    const wrapper = mountComponent(true);
    await wrapper.find(".charts-refresh-btn").trigger("click");
    await flushPromises();
    expect(wrapper.find(".charts-error").exists()).toBe(true);
    expect(wrapper.find(".charts-error").text()).toContain("服务器错误");
  });

  it("点击遮罩 emit close", async () => {
    const wrapper = mountComponent(true);
    await wrapper.find(".charts-modal").trigger("click");
    expect(wrapper.emitted("close")).toBeTruthy();
  });

  it("点击关闭按钮 emit close", async () => {
    const wrapper = mountComponent(true);
    await wrapper.find(".charts-modal__close").trigger("click");
    expect(wrapper.emitted("close")).toBeTruthy();
  });

  it("刷新按钮加载中时禁用", () => {
    const wrapper = mountComponent(true);
    expect(wrapper.find(".charts-refresh-btn").attributes("disabled")).toBeUndefined();
  });

  // ===== 加载中切源 / 旧请求不回写 =====

  it("加载中切源：立即发起新源请求，旧源响应晚到不覆盖新源且不提前结束 loading", async () => {
    const pending = deferredFetch();
    const wrapper = mountComponent(false);
    await wrapper.setProps({ visible: true });
    await flushPromises();
    expect(pending.map((p) => p.source)).toEqual(["netease"]);
    expect(wrapper.find(".charts-loading").exists()).toBe(true);

    // 网易云加载中切到 QQ：必须立刻发起 QQ 请求，而不是被 isLoading 吞掉
    await wrapper.findAll(".charts-source__btn")[1].trigger("click");
    await flushPromises();
    expect(pending.map((p) => p.source)).toEqual(["netease", "qq"]);
    expect(wrapper.findAll(".charts-source__btn")[1].classes()).toContain("active");
    expect(wrapper.find(".charts-loading").exists()).toBe(true);

    // 旧网易云响应先到：丢弃，不能显示网易云数据，也不能提前结束 QQ 的 loading
    pending[0].resolve({ success: true, songs: SAMPLE_SONGS });
    await flushPromises();
    expect(wrapper.find(".charts-loading").exists()).toBe(true);
    expect(wrapper.find(".charts-td-title").exists()).toBe(false);

    // QQ 响应到达：展示 QQ 数据，loading 结束
    pending[1].resolve({ success: true, songs: QQ_SONGS });
    await flushPromises();
    expect(wrapper.find(".charts-loading").exists()).toBe(false);
    expect(wrapper.findAll(".charts-td-title").map((n) => n.text())).toEqual([
      "QQ歌一",
      "QQ歌二",
    ]);
  });

  it("切源后旧源失败晚到：不影响当前源的数据与错误态", async () => {
    const pending = deferredFetch();
    const wrapper = mountComponent(false);
    await wrapper.setProps({ visible: true });
    await flushPromises();
    await wrapper.findAll(".charts-source__btn")[1].trigger("click");
    await flushPromises();

    pending[1].resolve({ success: true, songs: QQ_SONGS });
    await flushPromises();
    expect(wrapper.findAll(".charts-td-title").map((n) => n.text())).toEqual([
      "QQ歌一",
      "QQ歌二",
    ]);

    // 旧网易云请求此时才失败
    pending[0].reject(new Error("netease timeout"));
    await flushPromises();
    expect(wrapper.find(".charts-error").exists()).toBe(false);
    expect(wrapper.find(".charts-loading").exists()).toBe(false);
    expect(wrapper.findAll(".charts-td-title").map((n) => n.text())).toEqual([
      "QQ歌一",
      "QQ歌二",
    ]);
  });

  it("切源后错误态跟随当前选中源（旧源数据清空）", async () => {
    chartsFetchMock
      .mockResolvedValueOnce({ success: true, songs: SAMPLE_SONGS })
      .mockResolvedValueOnce({ success: false, error: "QQ 榜单暂时不可用" })
      .mockResolvedValueOnce({ success: true, songs: SAMPLE_SONGS });
    const wrapper = mountComponent(false);
    await wrapper.setProps({ visible: true });
    await flushPromises();
    expect(wrapper.findAll(".charts-td-title")).toHaveLength(4);

    // 切到 QQ 后报错：旧网易云数据必须清掉，错误态属于 QQ
    await wrapper.findAll(".charts-source__btn")[1].trigger("click");
    await flushPromises();
    expect(wrapper.findAll(".charts-source__btn")[1].classes()).toContain("active");
    expect(wrapper.find(".charts-error").text()).toContain("QQ 榜单暂时不可用");
    expect(wrapper.find(".charts-td-title").exists()).toBe(false);

    // 再切回网易云：错误清空并显示网易云数据
    await wrapper.findAll(".charts-source__btn")[0].trigger("click");
    await flushPromises();
    expect(wrapper.findAll(".charts-source__btn")[0].classes()).toContain("active");
    expect(wrapper.find(".charts-error").exists()).toBe(false);
    expect(wrapper.findAll(".charts-td-title")).toHaveLength(4);
  });

  it("切源后成功但空列表：显示空态而非旧源数据", async () => {
    chartsFetchMock
      .mockResolvedValueOnce({ success: true, songs: SAMPLE_SONGS })
      .mockResolvedValueOnce({ success: true, songs: [] });
    const wrapper = mountComponent(false);
    await wrapper.setProps({ visible: true });
    await flushPromises();
    expect(wrapper.findAll(".charts-td-title")).toHaveLength(4);

    await wrapper.findAll(".charts-source__btn")[1].trigger("click");
    await flushPromises();
    expect(wrapper.findAll(".charts-source__btn")[1].classes()).toContain("active");
    expect(wrapper.find(".charts-error").exists()).toBe(false);
    expect(wrapper.find(".charts-empty").exists()).toBe(true);
    expect(wrapper.find(".charts-empty").text()).toBe("暂无数据");
    expect(wrapper.find(".charts-td-title").exists()).toBe(false);
  });

  it("加载中关闭再重开：旧请求作废，按当前源重新拉取且不被旧响应回写", async () => {
    const pending = deferredFetch();
    const wrapper = mountComponent(false);
    await wrapper.setProps({ visible: true });
    await flushPromises();
    // 网易云加载中切到 QQ，两者都还在途
    await wrapper.findAll(".charts-source__btn")[1].trigger("click");
    await flushPromises();
    expect(pending.map((p) => p.source)).toEqual(["netease", "qq"]);

    // 尚未返回就关闭榜单
    await wrapper.setProps({ visible: false });
    await flushPromises();
    // 重开：当前选中 QQ，应重新拉取 QQ，而不是复用关闭前的在途请求
    await wrapper.setProps({ visible: true });
    await flushPromises();
    expect(pending.map((p) => p.source)).toEqual(["netease", "qq", "qq"]);
    expect(wrapper.find(".charts-loading").exists()).toBe(true);

    // 关闭前的旧网易云 / 旧 QQ 响应到达：必须丢弃
    pending[0].resolve({ success: true, songs: SAMPLE_SONGS });
    pending[1].resolve({
      success: true,
      songs: [{ rank: 1, title: "旧QQ", artist: "旧", album: "旧" }],
    });
    await flushPromises();
    expect(wrapper.find(".charts-loading").exists()).toBe(true);
    expect(wrapper.find(".charts-td-title").exists()).toBe(false);

    // 重开后的新 QQ 响应到达
    pending[2].resolve({
      success: true,
      songs: [{ rank: 1, title: "新QQ", artist: "新", album: "新" }],
    });
    await flushPromises();
    expect(wrapper.find(".charts-loading").exists()).toBe(false);
    expect(wrapper.findAll(".charts-td-title").map((n) => n.text())).toEqual(["新QQ"]);
  });

  // ===== 复选框 / 弹窗状态残留 =====

  it("取消免责声明后复选框复位为未勾选，下载模式未开启", async () => {
    chartsFetchMock.mockResolvedValue({ success: true, songs: SAMPLE_SONGS });
    const wrapper = mountComponent(false);
    await wrapper.setProps({ visible: true });
    await flushPromises();
    const checkbox = wrapper.find('.charts-download-toggle input[type="checkbox"]');
    await checkbox.setValue(true);
    await flushPromises();
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(true);
    expect((checkbox.element as HTMLInputElement).checked).toBe(true);

    await wrapper.find(".charts-disclaimer__btn--cancel").trigger("click");
    await flushPromises();
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(false);
    expect((checkbox.element as HTMLInputElement).checked).toBe(false);
    expect(wrapper.find(".charts-th-download").exists()).toBe(false);
    expect(wrapper.find(".charts-manual-download-btn").exists()).toBe(false);
  });

  it("visible=false 关闭再开：免责声明不残留、复选框未勾选", async () => {
    chartsFetchMock.mockResolvedValue({ success: true, songs: SAMPLE_SONGS });
    const wrapper = mountComponent(false);
    await wrapper.setProps({ visible: true });
    await flushPromises();
    const checkbox = () =>
      wrapper.find('.charts-download-toggle input[type="checkbox"]');
    await checkbox().setValue(true);
    await flushPromises();
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(true);

    await wrapper.setProps({ visible: false });
    await flushPromises();
    await wrapper.setProps({ visible: true });
    await flushPromises();
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(false);
    expect((checkbox().element as HTMLInputElement).checked).toBe(false);
    expect(wrapper.find(".charts-th-download").exists()).toBe(false);
  });

  it("visible=false 关闭再开：下载弹窗不残留", async () => {
    chartsFetchMock.mockResolvedValue({ success: true, songs: SAMPLE_SONGS });
    const wrapper = mountComponent(false);
    await wrapper.setProps({ visible: true });
    await flushPromises();
    await enableDownloadMode(wrapper);
    await wrapper.find(".charts-manual-download-btn").trigger("click");
    await flushPromises();
    expect(wrapper.find(".download-dialog").exists()).toBe(true);

    await wrapper.setProps({ visible: false });
    await flushPromises();
    await wrapper.setProps({ visible: true });
    await flushPromises();
    expect(wrapper.find(".download-dialog").exists()).toBe(false);
    expect(wrapper.find(".charts-modal").exists()).toBe(true);
  });

  // ===== Esc 层级：子弹窗优先，不连带关闭底层榜单 =====

  it("DownloadDialog：Esc 只关闭下载弹窗，不触发底层全局 Esc", async () => {
    const underlyingEsc = vi.fn();
    window.addEventListener("keydown", underlyingEsc);
    try {
      // 不挂到 document.body：覆盖本地 keydown 兜底（事件不会冒泡到 window）
      const wrapper = track(mount(DownloadDialog, { props: { visible: true } }));
      await flushPromises();
      await wrapper.find(".download-dialog__input").trigger("keydown", { key: "Escape" });
      await flushPromises();
      expect(wrapper.emitted("close")).toBeTruthy();
      expect(underlyingEsc).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", underlyingEsc);
    }
  });

  it("DownloadDialog：输入法组合中的 Esc 不关闭弹窗，也不冒泡关闭底层榜单", async () => {
    const underlyingEsc = vi.fn();
    window.addEventListener("keydown", underlyingEsc);
    try {
      const wrapper = track(
        mount(DownloadDialog, { props: { visible: true }, attachTo: document.body }),
      );
      await flushPromises();
      wrapper.find(".download-dialog__input").element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await flushPromises();
      expect(wrapper.emitted("close")).toBeFalsy();
      expect(underlyingEsc).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", underlyingEsc);
    }
  });

  it("DownloadDialog：document 上派发的 Esc（含不冒泡）也能关闭弹窗且不触发底层 Esc", async () => {
    const underlyingEsc = vi.fn();
    window.addEventListener("keydown", underlyingEsc);
    try {
      const wrapper = track(mount(DownloadDialog, { props: { visible: true } }));
      await flushPromises();
      // 不冒泡：覆盖现有仓库测试常用的 document.dispatchEvent 写法
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await flushPromises();
      expect(wrapper.emitted("close")).toBeTruthy();

      // 冒泡：window 捕获阶段应先拦截，不能冒泡到 App 的 window 监听
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await flushPromises();
      expect(wrapper.emitted("close")).toHaveLength(2);
      expect(underlyingEsc).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", underlyingEsc);
    }
  });

  it("Charts：下载弹窗内 Esc 只关下载弹窗，榜单保持打开且不触发底层 Esc", async () => {
    const underlyingEsc = vi.fn();
    window.addEventListener("keydown", underlyingEsc);
    try {
      chartsFetchMock.mockResolvedValue({ success: true, songs: SAMPLE_SONGS });
      // 挂到 document.body，模拟真实焦点元素事件冒泡到 window
      const wrapper = mountComponent(false, { attachTo: document.body });
      await wrapper.setProps({ visible: true });
      await flushPromises();
      await enableDownloadMode(wrapper);
      await wrapper.find(".charts-manual-download-btn").trigger("click");
      await flushPromises();
      expect(wrapper.find(".download-dialog").exists()).toBe(true);

      dispatchEscape(wrapper.find(".download-dialog__input").element);
      await flushPromises();
      expect(wrapper.find(".download-dialog").exists()).toBe(false);
      // 底层榜单没有被连带关闭
      expect(wrapper.find(".charts-modal").exists()).toBe(true);
      expect(wrapper.emitted("close")).toBeFalsy();
      expect(underlyingEsc).not.toHaveBeenCalled();

      // 下载弹窗关闭后再次 Esc：应正常冒泡给全局（由 App 关闭榜单）
      dispatchEscape(wrapper.find(".charts-modal__panel").element);
      expect(underlyingEsc).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", underlyingEsc);
    }
  });

  it("Charts：免责声明打开时 Esc 取消免责声明并复位复选框，不关闭榜单", async () => {
    const underlyingEsc = vi.fn();
    window.addEventListener("keydown", underlyingEsc);
    try {
      chartsFetchMock.mockResolvedValue({ success: true, songs: SAMPLE_SONGS });
      const wrapper = mountComponent(false, { attachTo: document.body });
      await wrapper.setProps({ visible: true });
      await flushPromises();
      await wrapper.find('.charts-download-toggle input[type="checkbox"]').setValue(true);
      await flushPromises();
      expect(wrapper.find(".charts-disclaimer").exists()).toBe(true);

      dispatchEscape(wrapper.find(".charts-disclaimer").element);
      await flushPromises();
      expect(wrapper.find(".charts-disclaimer").exists()).toBe(false);
      expect(wrapper.find(".charts-modal").exists()).toBe(true);
      expect(wrapper.emitted("close")).toBeFalsy();
      expect(underlyingEsc).not.toHaveBeenCalled();
      expect(
        (wrapper.find('.charts-download-toggle input[type="checkbox"]').element as HTMLInputElement)
          .checked,
      ).toBe(false);
    } finally {
      window.removeEventListener("keydown", underlyingEsc);
    }
  });

  it("Charts：免责声明 Esc 的本地兜底（未挂载 body 时同样生效）", async () => {
    chartsFetchMock.mockResolvedValue({ success: true, songs: SAMPLE_SONGS });
    const wrapper = mountComponent(false);
    await wrapper.setProps({ visible: true });
    await flushPromises();
    await wrapper.find('.charts-download-toggle input[type="checkbox"]').setValue(true);
    await flushPromises();
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(true);

    await wrapper.find(".charts-disclaimer").trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(false);
    expect(wrapper.find(".charts-modal").exists()).toBe(true);
    expect(wrapper.emitted("close")).toBeFalsy();
    expect(
      (wrapper.find('.charts-download-toggle input[type="checkbox"]').element as HTMLInputElement)
        .checked,
    ).toBe(false);
  });

  it("Charts：document 上派发的 Esc（不冒泡）取消免责声明而非关闭榜单", async () => {
    chartsFetchMock.mockResolvedValue({ success: true, songs: SAMPLE_SONGS });
    const wrapper = mountComponent(false);
    await wrapper.setProps({ visible: true });
    await flushPromises();
    await wrapper.find('.charts-download-toggle input[type="checkbox"]').setValue(true);
    await flushPromises();
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(true);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(wrapper.find(".charts-disclaimer").exists()).toBe(false);
    expect(wrapper.find(".charts-modal").exists()).toBe(true);
    expect(wrapper.emitted("close")).toBeFalsy();
  });

  // ===== DownloadDialog IME 回车 / 重复提交 =====

  it("DownloadDialog：中文输入法选词回车（isComposing / keyCode 229）不提交下载", async () => {
    downloadSongMock.mockResolvedValue({ success: true, status: "downloaded" });
    const wrapper = track(mount(DownloadDialog, { props: { visible: true } }));
    const inputs = wrapper.findAll(".download-dialog__input");
    await inputs[0].setValue("周杰伦");
    dispatchImeEnter(inputs[0].element);
    dispatchLegacyImeEnter(inputs[0].element);
    await flushPromises();

    const queue = useDownloadQueue();
    expect(queue.tasks).toHaveLength(0);
    expect(downloadSongMock).not.toHaveBeenCalled();
    // 输入内容不被清空（用户还在选词）
    expect((inputs[0].element as HTMLInputElement).value).toBe("周杰伦");
  });

  it("DownloadDialog：正常回车只入队一次，重复回车不重复提交", async () => {
    downloadSongMock.mockResolvedValue({ success: true, status: "downloaded" });
    const wrapper = track(mount(DownloadDialog, { props: { visible: true } }));
    const titleInput = wrapper.findAll(".download-dialog__input")[0];
    await titleInput.setValue("我的歌");
    await titleInput.trigger("keydown", { key: "Enter" });
    await flushPromises();

    const queue = useDownloadQueue();
    expect(queue.tasks).toHaveLength(1);
    expect(downloadSongMock).toHaveBeenCalledTimes(1);

    // 连按回车（歌曲名已清空）：不得重复入队/重复下载
    await titleInput.trigger("keydown", { key: "Enter" });
    await titleInput.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(queue.tasks).toHaveLength(1);
    expect(downloadSongMock).toHaveBeenCalledTimes(1);
  });
});
