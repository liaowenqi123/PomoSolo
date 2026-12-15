<script setup lang="ts">
/**
 * 认证面板组件
 *
 * 简化版登录/注册面板，参考 deprecated/electron/src/scripts/modules/apiKeyManager.js（967 行）。
 *
 * 功能：
 * - 模式切换拨杆：云端登录 ↔ 本地配置
 * - 云端模式：登录表单 + 注册表单（Tab 切换）
 * - 本地模式：手动输入 API Key
 *
 * 通过 v-model:visible 控制显示。
 */
import { nextTick, onMounted, ref, watch } from "vue";
import Modal from "./Modal.vue";
import { useAuthStore } from "@/stores/auth";
import type { Credentials } from "@/api/auth";

interface Props {
  /** 是否显示 */
  visible: boolean;
  /** 是否允许点击背景关闭 */
  closeOnBackground?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  closeOnBackground: true,
});

const emit = defineEmits<{
  (e: "update:visible", value: boolean): void;
  (e: "logged-in"): void;
}>();

const auth = useAuthStore();

// 当前激活的 Tab：login / register
const activeTab = ref<"login" | "register">("login");

// 登录表单
const loginForm = ref({
  username: "",
  password: "",
  rememberPassword: false,
  autoLogin: false,
});

// 注册表单
const registerForm = ref({
  username: "",
  password: "",
  confirmPassword: "",
});

// 本地 API Key 输入
const localApiKeyInput = ref("");
const showApiKey = ref(false);

// 表单错误信息（注册密码不匹配/空值等本地校验）
const errorMsg = ref<string | null>(null);
// 表单成功信息（注册成功提示）
const successMsg = ref<string | null>(null);

// 待确认的模式切换（用于确认弹窗）
const pendingMode = ref<"cloud" | "local" | null>(null);

// 内部确认弹窗
const confirmVisible = ref(false);

// 提交中守卫（防 Enter / 双击重复提交；store 的 loading 同步置位，这里再兜一层）
const submitting = ref(false);
// 退出登录进行中
const loggingOut = ref(false);
// 模式切换滑块 DOM 引用：取消确认时显式复位勾选状态
const modeSwitchEl = ref<HTMLInputElement | null>(null);

// 「自动登录」必须依赖本地保存的密码：勾选自动登录时联动勾选记住密码
watch(
  () => loginForm.value.autoLogin,
  (auto) => {
    if (auto && !loginForm.value.rememberPassword) {
      loginForm.value.rememberPassword = true;
    }
  },
);
// 取消记住密码时同时取消自动登录（避免"要自动登录却不保存密码"的矛盾状态）
watch(
  () => loginForm.value.rememberPassword,
  (remember) => {
    if (!remember && loginForm.value.autoLogin) {
      loginForm.value.autoLogin = false;
    }
  },
);

/** 清空本地校验/成功提示与 store 错误 */
function clearMessages(): void {
  errorMsg.value = null;
  successMsg.value = null;
  auth.clearError?.();
}

/** 清空密码 / API Key 等敏感输入（关闭面板或登录成功时） */
function clearSensitiveInputs(): void {
  loginForm.value.password = "";
  loginForm.value.rememberPassword = false;
  loginForm.value.autoLogin = false;
  registerForm.value = {
    username: "",
    password: "",
    confirmPassword: "",
  };
  localApiKeyInput.value = "";
  showApiKey.value = false;
}

/** 退出登录后把全部表单复位（含用户名 / Tab） */
function resetFormsAfterLogout(): void {
  activeTab.value = "login";
  loginForm.value = {
    username: "",
    password: "",
    rememberPassword: false,
    autoLogin: false,
  };
  registerForm.value = {
    username: "",
    password: "",
    confirmPassword: "",
  };
  localApiKeyInput.value = "";
  showApiKey.value = false;
}

/** 关闭面板：清空密码与敏感表单 + 提示 */
function handlePanelHidden(): void {
  activeTab.value = "login";
  clearSensitiveInputs();
  clearMessages();
  pendingMode.value = null;
  confirmVisible.value = false;
}

/** 读取「记住密码」保存的凭据并回填登录表单（仅云端未登录时） */
async function prefillSavedLogin(): Promise<void> {
  if (auth.isLocalMode) {
    if (auth.localApiKey) localApiKeyInput.value = auth.localApiKey;
    return;
  }
  if (auth.isLoggedIn || activeTab.value !== "login") return;

  let cred: Credentials | null =
    (auth as unknown as { savedCredentials?: Credentials | null })
      .savedCredentials ?? null;
  if (!cred) {
    const loader = (
      auth as unknown as {
        loadSavedCredentials?: () => Promise<Credentials | null>;
      }
    ).loadSavedCredentials;
    if (typeof loader === "function") {
      try {
        cred = (await loader.call(auth)) ?? null;
      } catch {
        cred = null;
      }
    }
  }
  if (!cred || !cred.username) return;

  loginForm.value.username = cred.username;
  loginForm.value.rememberPassword = true;
  loginForm.value.autoLogin = !!cred.autoLogin;
  if (cred.password) {
    loginForm.value.password = cred.password;
  }
}

/** 同步模式切换滑块的勾选状态到真实模式（未确认前保持原状） */
function syncModeSwitch(): void {
  void nextTick(() => {
    if (modeSwitchEl.value) {
      modeSwitchEl.value.checked = auth.isLocalMode;
    }
  });
}

// 同步 store 中的 localApiKey 到输入框
watch(
  () => auth.localApiKey,
  (k) => {
    if (k) localApiKeyInput.value = k;
  },
);

// 当弹窗打开时，确保模式已加载并测试连接；关闭时清空敏感输入与提示
watch(
  () => props.visible,
  (v) => {
    if (v) {
      void prefillSavedLogin();
      if (!auth.mode) void auth.loadMode?.();
      if (auth.connectionOk !== true) {
        void auth.testConnection?.();
      }
    } else {
      handlePanelHidden();
    }
  },
);

// 首次挂载即显示时也回填记住的账号密码（父组件初始 visible=true 时 watch 不会触发）
onMounted(() => {
  if (props.visible) {
    void prefillSavedLogin();
  }
});

// 外部改变模式（模式加载 / 切换完成）时同步滑块
watch(
  () => auth.isLocalMode,
  () => syncModeSwitch(),
);

function onClose(): void {
  handlePanelHidden();
  emit("update:visible", false);
}

/** 触发模式切换：先弹确认 */
function onModeToggleClick(target: "cloud" | "local"): void {
  if (target === auth.mode) {
    syncModeSwitch();
    return;
  }
  pendingMode.value = target;
  confirmVisible.value = true;
  // 滑块先复位到真实模式，只有确认后才真正切换
  syncModeSwitch();
}

/** 滑块 change：不直接改模式，只触发确认；并立即复位 DOM 勾选状态 */
function onModeSwitchChange(e: Event): void {
  const el = e.target as HTMLInputElement;
  const target = el.checked ? "local" : "cloud";
  onModeToggleClick(target);
  el.checked = auth.isLocalMode;
}

/** 确认模式切换 */
async function confirmSwitchMode(): Promise<void> {
  if (!pendingMode.value) return;
  const target = pendingMode.value;
  pendingMode.value = null;
  confirmVisible.value = false;
  await auth.switchMode(target);
  // 重置表单与提示
  resetFormsAfterLogout();
  clearMessages();
  syncModeSwitch();
}

/** 取消模式切换 */
function cancelSwitchMode(): void {
  pendingMode.value = null;
  confirmVisible.value = false;
  // 显式复位复选框，避免取消后仍显示为已切换
  syncModeSwitch();
  if (modeSwitchEl.value) modeSwitchEl.value.checked = auth.isLocalMode;
}

/** 切换登录 / 注册 Tab：清空错误与成功提示，避免提示跨 Tab 残留 */
function switchTab(tab: "login" | "register"): void {
  activeTab.value = tab;
  clearMessages();
}

/** 提交登录 */
async function handleLogin(): Promise<void> {
  if (submitting.value || auth.loading) return;
  const { username, password, rememberPassword, autoLogin } = loginForm.value;
  if (!username.trim() || !password) {
    errorMsg.value = "请输入用户名和密码";
    successMsg.value = null;
    return;
  }
  errorMsg.value = null;
  successMsg.value = null;
  submitting.value = true;
  try {
    const ok = await auth.login(
      username.trim(),
      password,
      rememberPassword,
      autoLogin,
    );
    if (ok) {
      handlePanelHidden();
      emit("logged-in");
      emit("update:visible", false);
    }
  } finally {
    submitting.value = false;
  }
}

/** 提交注册 */
async function handleRegister(): Promise<void> {
  if (submitting.value || auth.loading) return;
  const { username, password, confirmPassword } = registerForm.value;
  if (!username.trim() || !password) {
    errorMsg.value = "请输入用户名和密码";
    successMsg.value = null;
    return;
  }
  if (password !== confirmPassword) {
    errorMsg.value = "两次输入的密码不一致";
    successMsg.value = null;
    return;
  }
  errorMsg.value = null;
  successMsg.value = null;
  submitting.value = true;
  try {
    const ok = await auth.register(username.trim(), password);
    if (!ok) {
      errorMsg.value = auth.lastError ?? "注册失败";
      return;
    }
    // 注册成功 → 提示 + 自动登录（记住密码 + 开启自动登录）
    successMsg.value = "注册成功，正在自动登录...";
    const autoLoginOk = await auth.login(username.trim(), password, true, true);
    if (autoLoginOk) {
      // 自动登录成功 → 关闭面板
      handlePanelHidden();
      emit("logged-in");
      emit("update:visible", false);
    } else {
      // 自动登录失败兜底：清掉 store 错误（避免盖住成功提示），
      // 切回登录 Tab 并自动填写刚注册的账号密码
      auth.clearError?.();
      successMsg.value = "注册成功！请登录";
      activeTab.value = "login";
      loginForm.value = {
        username: username.trim(),
        password,
        rememberPassword: true,
        autoLogin: true,
      };
    }
  } finally {
    submitting.value = false;
  }
}

/** 保存本地 API Key */
async function handleSaveLocalApiKey(): Promise<void> {
  if (submitting.value || auth.loading) return;
  errorMsg.value = null;
  successMsg.value = null;
  submitting.value = true;
  try {
    const ok = await auth.saveLocalApiKey(localApiKeyInput.value.trim());
    if (ok) {
      handlePanelHidden();
      emit("logged-in");
      emit("update:visible", false);
    }
  } finally {
    submitting.value = false;
  }
}

/** 退出登录：清空敏感表单与提示，回到登录 Tab */
async function handleLogout(): Promise<void> {
  if (loggingOut.value) return;
  loggingOut.value = true;
  try {
    await auth.logout();
  } finally {
    loggingOut.value = false;
    resetFormsAfterLogout();
    clearMessages();
    syncModeSwitch();
  }
}

/** 中文输入法组词确认时的 Enter 不得触发提交（isComposing / keyCode 229） */
function isImeEnter(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229;
}

function onLoginEnter(e: KeyboardEvent): void {
  if (e.key !== "Enter" || isImeEnter(e)) return;
  if (submitting.value || auth.loading) return;
  void handleLogin();
}

function onRegisterEnter(e: KeyboardEvent): void {
  if (e.key !== "Enter" || isImeEnter(e)) return;
  if (submitting.value || auth.loading) return;
  void handleRegister();
}

function onLocalKeyEnter(e: KeyboardEvent): void {
  if (e.key !== "Enter" || isImeEnter(e)) return;
  if (submitting.value || auth.loading) return;
  void handleSaveLocalApiKey();
}
</script>

<template>
  <Modal
    :visible="visible"
    :title="auth.isLocalMode ? '⚙️ 本地配置' : '☁️ 云端登录'"
    :close-on-background="closeOnBackground"
    width="380px"
    @close="onClose"
    @update:visible="(v) => emit('update:visible', v)"
  >
    <!-- 模式切换拨杆 -->
    <div class="mode-toggle-container">
      <span
        class="mode-label"
        :class="{ active: auth.isCloudMode }"
        @click="onModeToggleClick('cloud')"
      >☁️ 云端</span>
      <label class="mode-toggle-switch">
        <input
          ref="modeSwitchEl"
          type="checkbox"
          :checked="auth.isLocalMode"
          @change="onModeSwitchChange"
        />
        <span class="mode-toggle-slider"></span>
      </label>
      <span
        class="mode-label"
        :class="{ active: auth.isLocalMode }"
        @click="onModeToggleClick('local')"
      >⚙️ 本地</span>
    </div>

    <!-- 连接状态 -->
    <div
      v-if="auth.isCloudMode"
      class="connection-status"
      :class="{
        connected: auth.connectionOk === true,
        disconnected: auth.connectionOk === false,
        checking: auth.connectionOk === null,
      }"
    >
      {{
        auth.connectionOk === true
          ? "● 已连接"
          : auth.connectionOk === false
            ? "● 连接失败"
            : "● 检测中..."
      }}
    </div>

    <!-- 云端模式 -->
    <div v-if="auth.isCloudMode" class="auth-cloud-panel">
      <!-- 已登录 -->
      <div v-if="auth.isLoggedIn" class="logged-in-panel">
        <p class="welcome-text">欢迎, {{ auth.session?.username }}!</p>
        <p class="user-meta">
          ID: {{ auth.session?.id }}
          <span v-if="auth.session?.admin"> | Admin</span>
        </p>
        <button
          class="btn btn-secondary"
          :disabled="loggingOut"
          @click="handleLogout"
        >
          {{ loggingOut ? "退出中..." : "退出登录" }}
        </button>
      </div>

      <!-- 未登录：登录/注册 Tab -->
      <div v-else class="auth-form-panel">
        <div class="login-tabs">
          <div
            class="login-tab"
            :class="{ active: activeTab === 'login' }"
            @click="switchTab('login')"
          >
            登录
          </div>
          <div
            class="login-tab"
            :class="{ active: activeTab === 'register' }"
            @click="switchTab('register')"
          >
            注册
          </div>
        </div>

        <!-- 登录表单 -->
        <div v-if="activeTab === 'login'" class="login-form">
          <input
            v-model="loginForm.username"
            class="form-input"
            type="text"
            placeholder="用户名"
            @keydown="onLoginEnter"
          />
          <input
            v-model="loginForm.password"
            class="form-input"
            type="password"
            placeholder="密码"
            @keydown="onLoginEnter"
          />
          <label class="checkbox-row">
            <input v-model="loginForm.rememberPassword" type="checkbox" />
            <span>记住密码</span>
          </label>
          <label class="checkbox-row">
            <input v-model="loginForm.autoLogin" type="checkbox" />
            <span>自动登录</span>
          </label>
          <button
            class="btn btn-primary"
            :disabled="auth.loading || submitting"
            @click="handleLogin"
          >
            {{ auth.loading || submitting ? "登录中..." : "登录" }}
          </button>
        </div>

        <!-- 注册表单 -->
        <div v-else class="login-form">
          <input
            v-model="registerForm.username"
            class="form-input"
            type="text"
            placeholder="用户名"
            @keydown="onRegisterEnter"
          />
          <input
            v-model="registerForm.password"
            class="form-input"
            type="password"
            placeholder="密码"
            @keydown="onRegisterEnter"
          />
          <input
            v-model="registerForm.confirmPassword"
            class="form-input"
            type="password"
            placeholder="确认密码"
            @keydown="onRegisterEnter"
          />
          <button
            class="btn btn-primary"
            :disabled="auth.loading || submitting"
            @click="handleRegister"
          >
            {{ auth.loading || submitting ? "注册中..." : "注册" }}
          </button>
        </div>
      </div>
    </div>

    <!-- 本地模式 -->
    <div v-else class="auth-local-panel">
      <p class="local-hint">
        手动输入 DeepSeek API Key（
        <a
          href="https://platform.deepseek.com"
          target="_blank"
          rel="noopener"
        >去申请</a
        >）
      </p>
      <input
        v-model="localApiKeyInput"
        class="form-input"
        :type="showApiKey ? 'text' : 'password'"
        placeholder="sk-..."
        @keydown="onLocalKeyEnter"
      />
      <label class="checkbox-row">
        <input v-model="showApiKey" type="checkbox" />
        <span>显示 API Key</span>
      </label>
      <button
        class="btn btn-primary"
        :disabled="auth.loading || submitting"
        @click="handleSaveLocalApiKey"
      >
        保存配置
      </button>
    </div>

    <!-- 错误信息 -->
    <p v-if="errorMsg" class="auth-message error">{{ errorMsg }}</p>
    <p v-else-if="successMsg" class="auth-message success">{{ successMsg }}</p>
    <p v-else-if="auth.lastError" class="auth-message error">{{ auth.lastError }}</p>

    <!-- 模式切换确认弹窗 -->
    <Modal
      :visible="confirmVisible"
      :title="pendingMode === 'local' ? '切换到本地配置' : '切换到云端登录'"
      :close-on-background="true"
      width="360px"
      @close="cancelSwitchMode"
      @update:visible="(v) => (confirmVisible = v)"
    >
      <p class="confirm-message">
        {{
          pendingMode === "local"
            ? "切换后云端登录凭据将被清除，需要重新输入 API Key。确定要切换吗？"
            : "切换后本地保存的 API Key 将被删除。确定要切换吗？"
        }}
      </p>
      <template #footer>
        <button class="btn btn-secondary" @click="cancelSwitchMode">取消</button>
        <button class="btn btn-primary" @click="confirmSwitchMode">确定</button>
      </template>
    </Modal>
  </Modal>
</template>

<style scoped>
.mode-toggle-container {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  margin-bottom: 16px;
}

.mode-label {
  font-size: 13px;
  color: rgba(255, 255, 255, 0.6);
  cursor: pointer;
  user-select: none;
  transition: color 0.2s ease;
}

.mode-label.active {
  color: var(--accent, #e94560);
  font-weight: 600;
}

.mode-toggle-switch {
  position: relative;
  display: inline-block;
  width: 40px;
  height: 22px;
  flex-shrink: 0;
}

.mode-toggle-switch input {
  opacity: 0;
  width: 0;
  height: 0;
}

.mode-toggle-slider {
  position: absolute;
  cursor: pointer;
  inset: 0;
  background: rgba(255, 255, 255, 0.1);
  border-radius: 22px;
  transition: background 0.25s ease;
}

.mode-toggle-slider::before {
  content: "";
  position: absolute;
  height: 16px;
  width: 16px;
  left: 3px;
  bottom: 3px;
  background: #fff;
  border-radius: 50%;
  transition: transform 0.25s ease;
}

.mode-toggle-switch input:checked + .mode-toggle-slider {
  background: var(--accent, #e94560);
}

.mode-toggle-switch input:checked + .mode-toggle-slider::before {
  transform: translateX(18px);
}

.connection-status {
  text-align: center;
  font-size: 12px;
  margin-bottom: 12px;
}

.connection-status.connected {
  color: #4ecca3;
}

.connection-status.disconnected {
  color: #e94560;
}

.connection-status.checking {
  color: rgba(255, 255, 255, 0.5);
}

.login-tabs {
  display: flex;
  background: rgba(255, 255, 255, 0.05);
  border-radius: 10px;
  padding: 3px;
  margin-bottom: 14px;
}

.login-tab {
  flex: 1;
  text-align: center;
  padding: 8px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 13px;
  color: rgba(255, 255, 255, 0.6);
  transition: all 0.2s ease;
}

.login-tab.active {
  background: var(--accent, #e94560);
  color: #fff;
  font-weight: 600;
}

.login-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.form-input {
  width: 100%;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(255, 255, 255, 0.05);
  color: rgba(255, 255, 255, 0.9);
  font-size: 14px;
  box-sizing: border-box;
  outline: none;
  transition: border-color 0.2s ease;
  min-height: 40px;
}

.form-input:focus {
  border-color: var(--accent, #e94560);
}

.checkbox-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: rgba(255, 255, 255, 0.6);
  cursor: pointer;
}

.checkbox-row input[type="checkbox"] {
  cursor: pointer;
}

.btn {
  padding: 10px 16px;
  border-radius: 8px;
  border: none;
  cursor: pointer;
  font-size: 14px;
  font-weight: 500;
  transition: opacity 0.2s ease;
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn-primary {
  background: var(--accent, #e94560);
  color: #fff;
}

.btn-primary:hover:not(:disabled) {
  opacity: 0.9;
}

.btn-secondary {
  background: rgba(255, 255, 255, 0.08);
  color: rgba(255, 255, 255, 0.9);
}

.logged-in-panel {
  text-align: center;
  padding: 12px 0;
}

.welcome-text {
  font-size: 16px;
  font-weight: 600;
  margin: 0 0 6px;
  color: #fff;
}

.user-meta {
  font-size: 12px;
  color: rgba(255, 255, 255, 0.6);
  margin: 0 0 16px;
}

.auth-local-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.local-hint {
  font-size: 13px;
  color: rgba(255, 255, 255, 0.6);
  margin: 0 0 4px;
}

.local-hint a {
  color: var(--accent, #e94560);
}

.auth-message {
  margin-top: 12px;
  font-size: 13px;
  padding: 8px 10px;
  border-radius: 6px;
}

.auth-message.error {
  color: #e94560;
  background: rgba(233, 69, 96, 0.1);
}

.auth-message.success {
  color: #81c784;
  background: rgba(76, 175, 80, 0.12);
}

.confirm-message {
  margin: 0;
  line-height: 1.5;
  font-size: 14px;
  color: rgba(255, 255, 255, 0.9);
}

</style>
