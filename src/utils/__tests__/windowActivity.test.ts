import { describe, it, expect, vi, afterEach } from "vitest";
import { installWindowActivityPause } from "../windowActivity";

const originalVisibility = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");

function setVisibility(value: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => value,
  });
}

describe("installWindowActivityPause", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.removeAttribute("data-window-inactive");
    delete (document as unknown as { visibilityState?: DocumentVisibilityState }).visibilityState;
    if (originalVisibility) Object.defineProperty(Document.prototype, "visibilityState", originalVisibility);
  });

  it("聚焦可见时移除标记，失焦/隐藏时加上标记，卸载后清理", () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    setVisibility("visible");

    const stop = installWindowActivityPause(document, window);
    expect(document.documentElement.hasAttribute("data-window-inactive")).toBe(false);

    hasFocus.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
    expect(document.documentElement.getAttribute("data-window-inactive")).toBe("true");

    hasFocus.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    expect(document.documentElement.hasAttribute("data-window-inactive")).toBe(false);

    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(document.documentElement.getAttribute("data-window-inactive")).toBe("true");

    stop();
    expect(document.documentElement.hasAttribute("data-window-inactive")).toBe(false);
  });
});
