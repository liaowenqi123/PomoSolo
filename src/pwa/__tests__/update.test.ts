/**
 * PWA 更新检测回归测试
 *
 * 复现：SW 带 skipWaiting/clientsClaim，新 SW 安装后立即 activate，不会停在
 * waiting/installing；旧实现只轮询瞬态 installing/waiting，reg.update() 返回时
 * 新 SW 往往已接管 → 误报「已是最新」，页面仍跑旧 JS。
 * 修复：以页面加载时的 controller 为基线，controller 切换（controllerchange）同样算发现新版本。
 *
 * 运行：npx vitest run src/pwa/__tests__/update.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

type Listener = () => void;

class FakeReg {
  waiting: unknown = null;
  installing: unknown = null;
  active: unknown = null;
  update = vi.fn(async () => {});
}

let controller: ServiceWorker | null = null;
const listeners = new Map<string, Set<Listener>>();
let reg: FakeReg;

function emitControllerChange(): void {
  for (const fn of [...(listeners.get("controllerchange") ?? [])]) fn();
}

const fakeContainer = {
  get controller() {
    return controller;
  },
  getRegistration: vi.fn(async () => reg),
  addEventListener: vi.fn((type: string, fn: Listener) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type)!.add(fn);
  }),
  removeEventListener: vi.fn((type: string, fn: Listener) => {
    listeners.get(type)?.delete(fn);
  }),
};

const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");

async function loadUpdate() {
  const mod = await import("../update");
  return mod;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  listeners.clear();
  controller = null;
  reg = new FakeReg();
  fakeContainer.getRegistration.mockClear();
  fakeContainer.addEventListener.mockClear();
  fakeContainer.removeEventListener.mockClear();
  Object.defineProperty(navigator, "serviceWorker", {
    value: fakeContainer,
    configurable: true,
  });
});

afterEach(() => {
  vi.useRealTimers();
  if (originalServiceWorker) {
    Object.defineProperty(navigator, "serviceWorker", originalServiceWorker);
  } else {
    delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
  }
});

describe("PWA 更新检测", () => {
  it("新 SW 安装过快直接接管（无 waiting/installing）也能发现更新", async () => {
    controller = {} as ServiceWorker; // 加载时由旧 SW1 控制
    const update = await loadUpdate();

    // reg.update() 期间新 SW2 直接激活接管，不停在 waiting/installing
    reg.update.mockImplementation(async () => {
      controller = {} as ServiceWorker;
      emitControllerChange();
    });

    const found = await update.checkForUpdate();
    expect(found).toBe(true);
    expect(update.hasControllerChanged()).toBe(true);
    let available = false;
    update.onUpdateStatus((s) => {
      available = s.available;
    });
    expect(available).toBe(true);
  });

  it("无新版本（controller 不变、无 waiting/installing）→ 返回 false", async () => {
    controller = {} as ServiceWorker;
    const update = await loadUpdate();
    reg.update.mockResolvedValue(undefined);

    const p = update.checkForUpdate();
    // 轮询兜底最长 8s
    await vi.advanceTimersByTimeAsync(8200);
    expect(await p).toBe(false);
    expect(update.hasControllerChanged()).toBe(false);
  });

  it("已有 waiting 的新 SW → 直接报告可更新，无需等 reg.update 轮询", async () => {
    controller = {} as ServiceWorker;
    reg.waiting = {};
    const update = await loadUpdate();
    const found = await update.checkForUpdate();
    expect(found).toBe(true);
  });

  it("controllerchange 事件即时标记新版本（即使 App 尚未轮询）", async () => {
    controller = {} as ServiceWorker;
    const update = await loadUpdate();
    let available = false;
    update.onUpdateStatus((s) => {
      available = s.available;
    });
    expect(available).toBe(false);

    controller = {} as ServiceWorker; // 新 SW 接管
    emitControllerChange();
    expect(available).toBe(true);
  });

  it("首次安装（页面尚无 controller）不算更新，避免首次访问误报「发现新版本」", async () => {
    controller = null;
    reg.update.mockImplementation(async () => {
      // 首次安装：接管后 controller 出现
      controller = {} as ServiceWorker;
      emitControllerChange();
    });
    const update = await loadUpdate();
    const p = update.checkForUpdate();
    await vi.advanceTimersByTimeAsync(8200);
    expect(await p).toBe(false);
    let available = false;
    update.onUpdateStatus((s) => {
      available = s.available;
    });
    expect(available).toBe(false);
  });
});
