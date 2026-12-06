/**
 * 窗口活动状态 → <html data-window-inactive>
 *
 * WebView2 在窗口失焦/最小化后仍会持续合成无限 CSS 动画；用根节点属性配合
 * global.css 的 animation-play-state: paused 统一暂停，避免每个组件各写监听。
 */
export function installWindowActivityPause(
  doc: Document = document,
  win: Window = window,
): () => void {
  const root = doc.documentElement;

  const sync = (): void => {
    const inactive = doc.visibilityState === "hidden" || !doc.hasFocus();
    if (inactive) root.setAttribute("data-window-inactive", "true");
    else root.removeAttribute("data-window-inactive");
  };

  doc.addEventListener("visibilitychange", sync);
  win.addEventListener("blur", sync);
  win.addEventListener("focus", sync);
  win.addEventListener("pageshow", sync);
  sync();

  return () => {
    doc.removeEventListener("visibilitychange", sync);
    win.removeEventListener("blur", sync);
    win.removeEventListener("focus", sync);
    win.removeEventListener("pageshow", sync);
    root.removeAttribute("data-window-inactive");
  };
}
