/**
 * PWA 更新检测与一键更新（手机端强制刷新到新版本的解决方案）
 *
 * 背景：桌面浏览器有 Ctrl+Shift+R 强制刷新，手机浏览器没有可靠方式绕过
 * Service Worker 缓存。vite-plugin-pwa 生成的 sw.js 自带 skipWaiting + clientsClaim
 * （新 SW 安装即接管），缺的是"主动检查 + 触发刷新"。
 *
 * 方案（2026-12 修复）：
 * - 记住页面加载时的 SW controller 作为基线；检测到"有待激活 SW" **或** controller
 *   已切换（新 SW 安装过快、skipWaiting 直接接管，不会停在 waiting）都算发现新版本；
 * - checkForUpdate()：调 reg.update() 强制检查，同时监听 controllerchange，避免旧实现
 *   只轮询瞬态 installing/waiting 导致误报「已是最新」而页面仍跑旧 JS；
 * - 首次安装（页面尚无 controller）不算更新，接管后记录为基线；
 * - applyUpdate()：controllerchange 后刷新（4s 兜底），若已接管则直接刷新；
 * - SW 注册由 vite-plugin-pwa 注入的 registerSW.js 负责（main.ts 不再重复注册）。
 *
 * 部门：PWA部门 —— 2026-08 PWA 第一版
 */
import { PWA_VERSION } from "./config";

export interface UpdateStatus {
  checking: boolean;
  /** 检测到新版本（SW 已就绪待激活，或已接管页面但 JS 仍是旧版本） */
  available: boolean;
  message: string;
}

let status: UpdateStatus = { checking: false, available: false, message: "" };
const listeners = new Set<(s: UpdateStatus) => void>();

/** 页面加载时控制本页的 SW 基线；变化即表示新版本已接管（需要刷新加载新 JS） */
let baselineController: ServiceWorker | null = null;
let baselineCaptured = false;

function setStatus(patch: Partial<UpdateStatus>): void {
  status = { ...status, ...patch };
  listeners.forEach((fn) => {
    try {
      fn(status);
    } catch {
      /* 忽略监听器异常 */
    }
  });
}

/** 订阅更新状态（返回取消函数） */
export function onUpdateStatus(fn: (s: UpdateStatus) => void): () => void {
  listeners.add(fn);
  fn(status);
  return () => listeners.delete(fn);
}

export function isUpdateSupported(): boolean {
  return typeof navigator !== "undefined" && "serviceWorker" in navigator;
}

/** 记录当前 controller 为"当前版本"基线（首次安装/硬刷新后首次接管时采用，避免误报更新） */
function adoptBaselineIfNeeded(): ServiceWorker | null {
  if (!isUpdateSupported()) return null;
  const current = navigator.serviceWorker.controller ?? null;
  if (!baselineCaptured) {
    baselineCaptured = true;
    baselineController = current;
  } else if (!baselineController && current) {
    // 上次记录时还没有 controller（首次安装进行中）→ 现在接管的是当前版本
    baselineController = current;
  }
  return baselineController;
}

/** controller 是否已相对基线切换（新 SW 已激活并接管本页） */
export function hasControllerChanged(): boolean {
  if (!isUpdateSupported()) return false;
  const baseline = adoptBaselineIfNeeded();
  if (!baseline) return false;
  return navigator.serviceWorker.controller !== baseline;
}

function hasPendingWorker(reg: ServiceWorkerRegistration): boolean {
  return !!(reg.waiting || reg.installing);
}

function markAvailable(): void {
  setStatus({
    checking: false,
    available: true,
    message: `新版本已就绪（v${PWA_VERSION} → 最新）`,
  });
}

/** 等待满足条件（轮询兜底，最长 timeoutMs） */
function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    if (predicate()) {
      resolve();
      return;
    }
    const t0 = Date.now();
    const check = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - t0 > timeoutMs) {
        resolve();
        return;
      }
      setTimeout(check, 200);
    };
    check();
  });
}

// 模块加载即捕获基线 + 监听 controllerchange：
// 即使 App 侧轮询尚未开始，新 SW 安装完成接管也能立刻标记 available。
if (isUpdateSupported()) {
  adoptBaselineIfNeeded();
  try {
    navigator.serviceWorker.addEventListener?.("controllerchange", () => {
      if (hasControllerChanged()) markAvailable();
    });
  } catch {
    /* 忽略 */
  }
}

/** 强制检查更新：reg.update() 绕过浏览器懒调度，检测新 SW 即 available=true */
export async function checkForUpdate(): Promise<boolean> {
  if (!isUpdateSupported()) return false;
  setStatus({ checking: true });
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) {
      setStatus({ checking: false });
      return false;
    }

    const baselineAtStart = adoptBaselineIfNeeded();
    if (!baselineAtStart) {
      // 首次安装/页面尚未被 SW 控制：仍强制检查一次（硬刷新后也可能有旧 SW 在等更新），
      // 等接管完成后记为当前基线——首次接管不算"发现新版本"。
      try {
        await reg.update();
      } catch {
        /* 忽略：首次安装期检查失败不提示 */
      }
      await waitFor(() => !!navigator.serviceWorker.controller, 8000);
      adoptBaselineIfNeeded();
      setStatus({ checking: false, available: false, message: "" });
      return false;
    }

    // 已有等待/安装中的新 SW，或 controller 已切换（新 SW 接管太快）→ 发现新版本
    if (hasPendingWorker(reg) || hasControllerChanged()) {
      markAvailable();
      return true;
    }

    let controllerChangedDuringCheck = false;
    const onControllerChange = () => {
      controllerChangedDuringCheck = true;
    };
    navigator.serviceWorker.addEventListener?.("controllerchange", onControllerChange);
    let available = false;
    try {
      await reg.update();
      // 轮询等待：waiting/installing 出现，或 controller 相对基线切换（skipWaiting 直接激活）
      await waitFor(
        () => hasPendingWorker(reg) || controllerChangedDuringCheck || hasControllerChanged(),
        8000,
      );
      available = hasPendingWorker(reg) || controllerChangedDuringCheck || hasControllerChanged();
    } finally {
      navigator.serviceWorker.removeEventListener?.("controllerchange", onControllerChange);
    }
    if (available) {
      markAvailable();
      return true;
    }
    setStatus({ checking: false, available: false, message: "" });
    return false;
  } catch (e) {
    console.warn("[PWA] 更新检查失败:", e);
    setStatus({ checking: false, available: status.available });
    return false;
  }
}

/**
 * 应用更新：新 SW 自带 skipWaiting + clientsClaim，激活后 controllerchange
 * 触发 → 刷新页面加载新资源（4s 兜底强刷）。
 */
export function applyUpdate(): void {
  void (async () => {
    const reload = () => window.location.reload();
    if (!isUpdateSupported()) {
      reload();
      return;
    }
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) {
      reload();
      return;
    }
    const sw = reg.waiting || reg.installing;
    if (sw) {
      let reloaded = false;
      const reloadOnce = () => {
        if (reloaded) return;
        reloaded = true;
        reload();
      };
      navigator.serviceWorker.addEventListener?.("controllerchange", reloadOnce);
      // sw.js 自带 skipWaiting；若安装/接管较慢，4s 兜底强刷
      setTimeout(reloadOnce, 4000);
      return;
    }
    // 无待激活 SW：若新 SW 已接管（controller 已相对基线切换）→ 直接刷新加载新资源；
    // 否则先强制检查一次，仍无更新再兜底强刷。
    if (hasControllerChanged()) {
      reload();
      return;
    }
    const found = await checkForUpdate();
    if (found) {
      applyUpdate();
    } else {
      reload();
    }
  })();
}
