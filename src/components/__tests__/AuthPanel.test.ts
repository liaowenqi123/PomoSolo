import { describe, it, expect, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { ref, computed, reactive, nextTick } from "vue";
import { setActivePinia, createPinia } from "pinia";
import type { Credentials } from "@/api/auth";

// Mock @tauri-apps/api/core（AuthPanel 通过 store 间接依赖）
const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

// ===== Mock auth store =====
// 使用 reactive 包裹以模拟 Pinia 的 ref 自动解包行为
function createMockStore() {
  const mode = ref<"cloud" | "local">("cloud");
  const session = ref<{
    id: number;
    username: string;
    admin: boolean;
  } | null>(null);
  const localApiKey = ref<string | null>(null);
  const loading = ref(false);
  const connectionOk = ref<boolean | null>(null);
  const lastError = ref<string | null>(null);
  const savedCredentials = ref<Credentials | null>(null);

  return reactive({
    mode,
    session,
    localApiKey,
    loading,
    connectionOk,
    lastError,
    savedCredentials,
    isLoggedIn: computed(() => session.value !== null),
    isLocalMode: computed(() => mode.value === "local"),
    isCloudMode: computed(() => mode.value === "cloud"),
    hasApiKey: computed(() =>
      mode.value === "local" ? !!localApiKey.value : session.value !== null,
    ),
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    saveLocalApiKey: vi.fn(),
    switchMode: vi.fn(),
    loadMode: vi.fn(),
    testConnection: vi.fn(),
    loadSavedCredentials: vi.fn(),
    clearError: vi.fn(),
  });
}

let mockStore: ReturnType<typeof createMockStore>;

vi.mock("@/stores/auth", () => ({
  useAuthStore: () => mockStore,
}));

import AuthPanel from "../AuthPanel.vue";

describe("AuthPanel.vue", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    invokeMock.mockReset();
    mockStore = createMockStore();
  });

  const mountComponent = (props: Record<string, unknown> = {}) =>
    mount(AuthPanel, {
      props: { visible: true, ...props },
    });

  // ===== 可见性 =====

  it("visible=false 时 Modal 不渲染内容", () => {
    const wrapper = mountComponent({ visible: false });
    expect(wrapper.find(".mode-toggle-container").exists()).toBe(false);
  });

  it("visible=true 时应渲染模式切换容器", () => {
    const wrapper = mountComponent();
    expect(wrapper.find(".mode-toggle-container").exists()).toBe(true);
  });

  // ===== 模式切换 =====

  it("cloud 模式应显示登录表单面板（auth-cloud-panel）", () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();
    expect(wrapper.find(".auth-cloud-panel").exists()).toBe(true);
    expect(wrapper.find(".auth-local-panel").exists()).toBe(false);
  });

  it("local 模式应显示本地 API Key 输入面板（auth-local-panel）", () => {
    mockStore.mode = "local";
    const wrapper = mountComponent();
    expect(wrapper.find(".auth-local-panel").exists()).toBe(true);
    expect(wrapper.find(".auth-cloud-panel").exists()).toBe(false);
  });

  // ===== 连接状态 =====

  it("cloud 模式 + 连接成功时 connection-status 应有 connected 类", () => {
    mockStore.mode = "cloud";
    mockStore.connectionOk = true;
    const wrapper = mountComponent();
    const status = wrapper.find(".connection-status");
    expect(status.exists()).toBe(true);
    expect(status.classes()).toContain("connected");
    expect(status.classes()).not.toContain("disconnected");
    expect(status.text()).toContain("已连接");
  });

  it("cloud 模式 + 连接失败时 connection-status 应有 disconnected 类", () => {
    mockStore.mode = "cloud";
    mockStore.connectionOk = false;
    const wrapper = mountComponent();
    const status = wrapper.find(".connection-status");
    expect(status.exists()).toBe(true);
    expect(status.classes()).toContain("disconnected");
    expect(status.text()).toContain("连接失败");
  });

  // ===== 登录/注册 Tab =====

  it("cloud 未登录时应显示登录/注册 Tab", () => {
    mockStore.mode = "cloud";
    mockStore.session = null;
    const wrapper = mountComponent();
    const tabs = wrapper.findAll(".login-tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[0].text()).toBe("登录");
    expect(tabs[1].text()).toBe("注册");
  });

  it("初始 Tab 应为 login", () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();
    const tabs = wrapper.findAll(".login-tab");
    expect(tabs[0].classes()).toContain("active");
    expect(tabs[1].classes()).not.toContain("active");
  });

  it("点击注册 Tab 应切换到注册表单", async () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();
    const tabs = wrapper.findAll(".login-tab");
    await tabs[1].trigger("click");

    expect(tabs[1].classes()).toContain("active");
    const inputs = wrapper.findAll(".login-form .form-input");
    expect(inputs).toHaveLength(3);
    expect(inputs[2].attributes("placeholder")).toBe("确认密码");
  });

  it("登录 Tab 应有用户名 + 密码输入框", () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();
    const inputs = wrapper.findAll(".login-form .form-input");
    expect(inputs).toHaveLength(2);
    expect(inputs[0].attributes("placeholder")).toBe("用户名");
    expect(inputs[1].attributes("placeholder")).toBe("密码");
  });

  it("登录 Tab 应有记住密码 + 自动登录复选框", () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();
    const checkboxes = wrapper.findAll(".checkbox-row");
    const labels = checkboxes.map((c) => c.text());
    expect(labels).toContain("记住密码");
    expect(labels).toContain("自动登录");
  });

  it("注册 Tab 应有用户名 + 密码 + 确认密码输入框", async () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();
    await wrapper.findAll(".login-tab")[1].trigger("click");

    const inputs = wrapper.findAll(".login-form .form-input");
    expect(inputs).toHaveLength(3);
    expect(inputs[0].attributes("placeholder")).toBe("用户名");
    expect(inputs[1].attributes("placeholder")).toBe("密码");
    expect(inputs[2].attributes("placeholder")).toBe("确认密码");
  });

  // ===== 登录行为 =====

  it("点击登录按钮应调用 auth.login 并传递表单参数", async () => {
    mockStore.mode = "cloud";
    mockStore.login.mockResolvedValue(true);
    const wrapper = mountComponent();

    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("alice");
    await inputs[1].setValue("secret123");

    const checkboxes = wrapper.findAll('.checkbox-row input[type="checkbox"]');
    await checkboxes[0].setValue(true); // rememberPassword
    await checkboxes[1].setValue(true); // autoLogin

    const loginBtn = wrapper.find(".btn-primary");
    await loginBtn.trigger("click");

    expect(mockStore.login).toHaveBeenCalledWith(
      "alice",
      "secret123",
      true,
      true,
    );
  });

  it("登录成功后应 emit logged-in + update:visible(false)", async () => {
    mockStore.mode = "cloud";
    mockStore.login.mockResolvedValue(true);
    const wrapper = mountComponent();

    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("alice");
    await inputs[1].setValue("secret123");

    await wrapper.find(".btn-primary").trigger("click");

    expect(wrapper.emitted("logged-in")).toBeTruthy();
    const updateEvents = wrapper.emitted("update:visible");
    expect(updateEvents).toBeTruthy();
    expect(updateEvents![updateEvents!.length - 1]).toEqual([false]);
  });

  it("登录失败时不应 emit logged-in", async () => {
    mockStore.mode = "cloud";
    mockStore.login.mockResolvedValue(false);
    const wrapper = mountComponent();

    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("alice");
    await inputs[1].setValue("secret123");

    await wrapper.find(".btn-primary").trigger("click");

    expect(wrapper.emitted("logged-in")).toBeFalsy();
  });

  it("密码框按 Enter 应触发登录", async () => {
    mockStore.mode = "cloud";
    mockStore.login.mockResolvedValue(true);
    const wrapper = mountComponent();

    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("alice");
    await inputs[1].setValue("secret123");

    await inputs[1].trigger("keydown", { key: "Enter" });

    expect(mockStore.login).toHaveBeenCalledWith(
      "alice",
      "secret123",
      false,
      false,
    );
  });

  it("用户名或密码为空时点击登录不应调用 auth.login", async () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();

    await wrapper.find(".btn-primary").trigger("click");

    expect(mockStore.login).not.toHaveBeenCalled();
  });

  // ===== 注册行为 =====

  it("注册时密码不匹配不应调用 auth.register", async () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();

    await wrapper.findAll(".login-tab")[1].trigger("click");

    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("bob");
    await inputs[1].setValue("password123");
    await inputs[2].setValue("different456");

    await wrapper.find(".btn-primary").trigger("click");

    expect(mockStore.register).not.toHaveBeenCalled();
  });

  it("注册时密码匹配应调用 auth.register", async () => {
    mockStore.mode = "cloud";
    mockStore.register.mockResolvedValue(true);
    const wrapper = mountComponent();

    await wrapper.findAll(".login-tab")[1].trigger("click");

    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("bob");
    await inputs[1].setValue("password123");
    await inputs[2].setValue("password123");

    await wrapper.find(".btn-primary").trigger("click");

    expect(mockStore.register).toHaveBeenCalledWith("bob", "password123");
  });

  it("注册成功后应自动登录（记住密码 + 自动登录）并关闭面板", async () => {
    mockStore.mode = "cloud";
    mockStore.register.mockResolvedValue(true);
    mockStore.login.mockResolvedValue(true);
    const wrapper = mountComponent();

    await wrapper.findAll(".login-tab")[1].trigger("click");
    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("bob");
    await inputs[1].setValue("password123");
    await inputs[2].setValue("password123");
    await wrapper.find(".btn-primary").trigger("click");

    // 自动登录使用刚注册的账号密码，并开启记住密码 + 自动登录
    expect(mockStore.login).toHaveBeenCalledWith("bob", "password123", true, true);
    // 关闭面板 + 通知登录成功
    expect(wrapper.emitted("logged-in")).toBeTruthy();
    expect(wrapper.emitted("update:visible")?.slice(-1)?.[0]?.[0]).toBe(false);
  });

  it("注册成功但自动登录失败时应切回登录 Tab 并自动填写账号密码", async () => {
    mockStore.mode = "cloud";
    mockStore.register.mockResolvedValue(true);
    mockStore.login.mockResolvedValue(false);
    const wrapper = mountComponent();

    await wrapper.findAll(".login-tab")[1].trigger("click");
    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("bob");
    await inputs[1].setValue("password123");
    await inputs[2].setValue("password123");
    await wrapper.find(".btn-primary").trigger("click");
    await nextTick();

    // 显示注册成功提示
    expect(wrapper.find(".auth-message.success").text()).toContain("注册成功");
    // 切回登录 Tab，账号密码已自动填充
    expect(wrapper.findAll(".login-tab")[0].classes()).toContain("active");
    const loginInputs = wrapper.findAll(".login-form .form-input");
    expect((loginInputs[0].element as HTMLInputElement).value).toBe("bob");
    expect((loginInputs[1].element as HTMLInputElement).value).toBe("password123");
    // 不关闭面板
    expect(wrapper.emitted("update:visible")?.slice(-1)?.[0]?.[0]).not.toBe(false);
  });

  it("注册失败时应显示错误提示且不自动登录", async () => {
    mockStore.mode = "cloud";
    mockStore.register.mockResolvedValue(false);
    mockStore.lastError = "用户名已存在";
    const wrapper = mountComponent();

    await wrapper.findAll(".login-tab")[1].trigger("click");
    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("bob");
    await inputs[1].setValue("password123");
    await inputs[2].setValue("password123");
    await wrapper.find(".btn-primary").trigger("click");
    await nextTick();

    expect(mockStore.login).not.toHaveBeenCalled();
    expect(wrapper.find(".auth-message.error").text()).toContain("用户名已存在");
    expect(wrapper.emitted("update:visible")).toBeFalsy();
  });

  // ===== 已登录状态 =====

  it("已登录时应显示欢迎信息 + 用户名", () => {
    mockStore.mode = "cloud";
    mockStore.session = { id: 42, username: "alice", admin: false };
    const wrapper = mountComponent();

    const welcome = wrapper.find(".welcome-text");
    expect(welcome.exists()).toBe(true);
    expect(welcome.text()).toContain("alice");
  });

  it("已登录时应显示用户 ID", () => {
    mockStore.mode = "cloud";
    mockStore.session = { id: 42, username: "alice", admin: false };
    const wrapper = mountComponent();

    const meta = wrapper.find(".user-meta");
    expect(meta.exists()).toBe(true);
    expect(meta.text()).toContain("42");
  });

  it("已登录 + admin 应显示 Admin 标识", () => {
    mockStore.mode = "cloud";
    mockStore.session = { id: 1, username: "root", admin: true };
    const wrapper = mountComponent();

    const meta = wrapper.find(".user-meta");
    expect(meta.text()).toContain("Admin");
  });

  it("已登录 + 非 admin 不应显示 Admin 标识", () => {
    mockStore.mode = "cloud";
    mockStore.session = { id: 1, username: "alice", admin: false };
    const wrapper = mountComponent();

    const meta = wrapper.find(".user-meta");
    expect(meta.text()).not.toContain("Admin");
  });

  it("点击退出登录按钮应调用 auth.logout", async () => {
    mockStore.mode = "cloud";
    mockStore.session = { id: 1, username: "alice", admin: false };
    mockStore.logout.mockResolvedValue(undefined);
    const wrapper = mountComponent();

    const logoutBtn = wrapper.find(".btn-secondary");
    expect(logoutBtn.text()).toContain("退出登录");

    await logoutBtn.trigger("click");

    expect(mockStore.logout).toHaveBeenCalled();
  });

  // ===== 本地模式 =====

  it("local 模式应显示 API Key 输入框 + 保存按钮", () => {
    mockStore.mode = "local";
    const wrapper = mountComponent();

    const input = wrapper.find(".auth-local-panel .form-input");
    expect(input.exists()).toBe(true);
    expect(input.attributes("placeholder")).toBe("sk-...");

    const btn = wrapper.find(".auth-local-panel .btn-primary");
    expect(btn.exists()).toBe(true);
    expect(btn.text()).toContain("保存配置");
  });

  it("local 模式 API Key 输入框默认 type=password", () => {
    mockStore.mode = "local";
    const wrapper = mountComponent();

    const input = wrapper.find(".auth-local-panel .form-input");
    expect(input.attributes("type")).toBe("password");
  });

  it("勾选『显示 API Key』后输入框 type 应变为 text", async () => {
    mockStore.mode = "local";
    const wrapper = mountComponent();

    const checkbox = wrapper.find(
      '.auth-local-panel .checkbox-row input[type="checkbox"]',
    );
    await checkbox.setValue(true);

    const input = wrapper.find(".auth-local-panel .form-input");
    expect(input.attributes("type")).toBe("text");
  });

  it("点击保存配置应调用 auth.saveLocalApiKey", async () => {
    mockStore.mode = "local";
    mockStore.saveLocalApiKey.mockResolvedValue(true);
    const wrapper = mountComponent();

    const input = wrapper.find(".auth-local-panel .form-input");
    await input.setValue("sk-my-key");

    await wrapper.find(".auth-local-panel .btn-primary").trigger("click");

    expect(mockStore.saveLocalApiKey).toHaveBeenCalledWith("sk-my-key");
  });

  it("保存成功后应 emit logged-in + update:visible(false)", async () => {
    mockStore.mode = "local";
    mockStore.saveLocalApiKey.mockResolvedValue(true);
    const wrapper = mountComponent();

    const input = wrapper.find(".auth-local-panel .form-input");
    await input.setValue("sk-my-key");

    await wrapper.find(".auth-local-panel .btn-primary").trigger("click");

    expect(wrapper.emitted("logged-in")).toBeTruthy();
    const updateEvents = wrapper.emitted("update:visible");
    expect(updateEvents).toBeTruthy();
    expect(updateEvents![updateEvents!.length - 1]).toEqual([false]);
  });

  // ===== 错误信息 =====

  it("auth.lastError 存在时应显示错误信息", () => {
    mockStore.lastError = "用户名或密码错误";
    const wrapper = mountComponent();

    const err = wrapper.find(".auth-message.error");
    expect(err.exists()).toBe(true);
    expect(err.text()).toBe("用户名或密码错误");
  });

  it("auth.lastError 为 null 时不应显示错误信息", () => {
    mockStore.lastError = null;
    const wrapper = mountComponent();

    expect(wrapper.find(".auth-message.error").exists()).toBe(false);
  });

  // ===== 模式切换确认弹窗 =====

  it("点击模式切换应弹出确认弹窗", async () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();

    const localLabel = wrapper.findAll(".mode-label")[1];
    await localLabel.trigger("click");

    expect(wrapper.text()).toContain("确定要切换吗？");
  });

  it("确认弹窗点击『取消』应关闭弹窗且不切换模式", async () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();

    await wrapper.findAll(".mode-label")[1].trigger("click");
    expect(wrapper.text()).toContain("确定要切换吗？");

    const cancelBtn = wrapper.findAll("button").find((b) => b.text() === "取消");
    await cancelBtn!.trigger("click");

    await nextTick();
    expect(wrapper.text()).not.toContain("确定要切换吗？");
    expect(mockStore.switchMode).not.toHaveBeenCalled();
  });

  it("确认弹窗点击『确定』应调用 auth.switchMode 并重置表单", async () => {
    mockStore.mode = "cloud";
    mockStore.switchMode.mockResolvedValue(undefined);
    const wrapper = mountComponent();

    await wrapper.findAll(".mode-label")[1].trigger("click");

    const confirmBtn = wrapper.findAll("button").find((b) => b.text() === "确定");
    await confirmBtn!.trigger("click");

    expect(mockStore.switchMode).toHaveBeenCalledWith("local");
  });

  it("切换到 cloud 时确认弹窗标题应为『切换到云端登录』", async () => {
    mockStore.mode = "local";
    const wrapper = mountComponent();

    await wrapper.findAll(".mode-label")[0].trigger("click");

    expect(wrapper.text()).toContain("切换到云端登录");
  });

  it("切换到 local 时确认弹窗标题应为『切换到本地配置』", async () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();

    await wrapper.findAll(".mode-label")[1].trigger("click");

    expect(wrapper.text()).toContain("切换到本地配置");
  });

  // ===== loading 状态 =====

  it("loading=true 时登录按钮应禁用并显示『登录中...』", () => {
    mockStore.mode = "cloud";
    mockStore.loading = true;
    const wrapper = mountComponent();

    const btn = wrapper.find(".btn-primary");
    expect(btn.attributes("disabled")).toBeDefined();
    expect(btn.text()).toContain("登录中...");
  });

  it("loading=true 时注册按钮应禁用并显示『注册中...』", async () => {
    mockStore.mode = "cloud";
    mockStore.loading = true;
    const wrapper = mountComponent();

    await wrapper.findAll(".login-tab")[1].trigger("click");

    const btn = wrapper.find(".btn-primary");
    expect(btn.attributes("disabled")).toBeDefined();
    expect(btn.text()).toContain("注册中...");
  });

  // ===== 敏感表单残留 / 登出清理 =====

  it("退出登录后应清空密码、用户名并回到登录 Tab", async () => {
    mockStore.mode = "cloud";
    mockStore.login.mockImplementation(async () => {
      mockStore.session = { id: 1, username: "alice", admin: false };
      return true;
    });
    mockStore.logout.mockImplementation(async () => {
      mockStore.session = null;
    });
    const wrapper = mountComponent();

    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("alice");
    await inputs[1].setValue("secret123");
    await wrapper.find(".btn-primary").trigger("click");
    await flushPromises();
    expect(wrapper.find(".logged-in-panel").exists()).toBe(true);

    await wrapper.find(".logged-in-panel .btn-secondary").trigger("click");
    await flushPromises();

    // 退出后应显示登录表单，密码/用户名均已清空
    const loginInputs = wrapper.findAll(".login-form .form-input");
    expect(loginInputs).toHaveLength(2);
    expect((loginInputs[0].element as HTMLInputElement).value).toBe("");
    expect((loginInputs[1].element as HTMLInputElement).value).toBe("");
    expect(mockStore.clearError).toHaveBeenCalled();
  });

  it("关闭面板应清空密码、敏感输入与错误提示，重新打开不残留旧密码", async () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();

    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("alice");
    await inputs[1].setValue("secret123");

    await wrapper.find(".modal-close-btn").trigger("click");
    await flushPromises();

    // 密码已清空（用户名可保留以便再次登录）
    const afterClose = wrapper.findAll(".login-form .form-input");
    expect((afterClose[1].element as HTMLInputElement).value).toBe("");
    expect((afterClose[0].element as HTMLInputElement).value).toBe("alice");

    await wrapper.setProps({ visible: false });
    await wrapper.setProps({ visible: true });
    await flushPromises();
    const reopened = wrapper.findAll(".login-form .form-input");
    expect((reopened[1].element as HTMLInputElement).value).toBe("");
  });

  it("关闭面板应清除错误提示（切 Tab 后也不残留）", async () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();

    await wrapper.findAll(".login-tab")[1].trigger("click");
    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("bob");
    await inputs[1].setValue("password123");
    await inputs[2].setValue("different456");
    await wrapper.find(".btn-primary").trigger("click");
    await flushPromises();
    expect(wrapper.find(".auth-message.error").exists()).toBe(true);

    await wrapper.find(".modal-close-btn").trigger("click");
    await flushPromises();
    expect(wrapper.find(".auth-message.error").exists()).toBe(false);
  });

  it("切换 Tab 应清空错误与成功提示", async () => {
    mockStore.mode = "cloud";
    mockStore.register.mockResolvedValue(true);
    mockStore.login.mockResolvedValue(false);
    const wrapper = mountComponent();

    // 注册成功但自动登录失败 → 显示成功提示
    await wrapper.findAll(".login-tab")[1].trigger("click");
    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("bob");
    await inputs[1].setValue("password123");
    await inputs[2].setValue("password123");
    await wrapper.find(".btn-primary").trigger("click");
    await flushPromises();
    expect(wrapper.find(".auth-message.success").exists()).toBe(true);

    // 切回注册 Tab（同一 Tab 点击也应清空提示）
    await wrapper.findAll(".login-tab")[1].trigger("click");
    await flushPromises();
    expect(wrapper.find(".auth-message.success").exists()).toBe(false);
    expect(mockStore.clearError).toHaveBeenCalled();
  });

  it("注册校验失败后切换 Tab 应清除错误提示", async () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();

    await wrapper.findAll(".login-tab")[1].trigger("click");
    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("bob");
    await inputs[1].setValue("password123");
    await inputs[2].setValue("different456");
    await wrapper.find(".btn-primary").trigger("click");
    await flushPromises();
    expect(wrapper.find(".auth-message.error").text()).toContain("不一致");

    await wrapper.findAll(".login-tab")[0].trigger("click");
    await flushPromises();
    expect(wrapper.find(".auth-message.error").exists()).toBe(false);
  });

  // ===== 记住密码回填 / 自动登录联动 =====

  it("打开面板时应回填记住的账号、密码与勾选状态", async () => {
    mockStore.mode = "cloud";
    mockStore.loadSavedCredentials.mockResolvedValue({
      username: "alice",
      password: "secret123",
      autoLogin: true,
    });
    const wrapper = mountComponent();
    await flushPromises();

    const inputs = wrapper.findAll(".login-form .form-input");
    expect((inputs[0].element as HTMLInputElement).value).toBe("alice");
    expect((inputs[1].element as HTMLInputElement).value).toBe("secret123");
    const checkboxes = wrapper.findAll('.checkbox-row input[type="checkbox"]');
    expect((checkboxes[0].element as HTMLInputElement).checked).toBe(true);
    expect((checkboxes[1].element as HTMLInputElement).checked).toBe(true);
  });

  it("已缓存的记住密码凭据应直接回填，且 autoLogin=false 时不勾自动登录", async () => {
    mockStore.mode = "cloud";
    mockStore.savedCredentials = {
      username: "alice",
      password: "secret123",
      autoLogin: false,
    };
    const wrapper = mountComponent();
    await flushPromises();

    const inputs = wrapper.findAll(".login-form .form-input");
    expect((inputs[0].element as HTMLInputElement).value).toBe("alice");
    expect((inputs[1].element as HTMLInputElement).value).toBe("secret123");
    const checkboxes = wrapper.findAll('.checkbox-row input[type="checkbox"]');
    expect((checkboxes[0].element as HTMLInputElement).checked).toBe(true);
    expect((checkboxes[1].element as HTMLInputElement).checked).toBe(false);
    expect(mockStore.loadSavedCredentials).not.toHaveBeenCalled();
  });

  it("勾选自动登录应联动勾选记住密码；取消记住密码应取消自动登录", async () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();
    const checkbox = (index: number) =>
      wrapper.findAll('.checkbox-row input[type="checkbox"]')[index]
        .element as HTMLInputElement;

    // checkboxes[0] = 记住密码，checkboxes[1] = 自动登录
    await wrapper
      .findAll('.checkbox-row input[type="checkbox"]')[1]
      .setValue(true);
    await nextTick();
    expect(checkbox(0).checked).toBe(true);
    expect(checkbox(1).checked).toBe(true);

    await wrapper
      .findAll('.checkbox-row input[type="checkbox"]')[0]
      .setValue(false);
    await nextTick();
    expect(checkbox(0).checked).toBe(false);
    expect(checkbox(1).checked).toBe(false);
  });

  // ===== 中文输入法 / loading 守卫 =====

  function dispatchEnter(el: Element, init: { isComposing?: boolean; keyCode?: number } = {}) {
    const ev = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      isComposing: init.isComposing ?? false,
    });
    if (init.keyCode !== undefined) {
      Object.defineProperty(ev, "keyCode", { value: init.keyCode });
    }
    el.dispatchEvent(ev);
  }

  it("中文输入法组词回车（isComposing）不应触发登录", async () => {
    mockStore.mode = "cloud";
    mockStore.login.mockResolvedValue(true);
    const wrapper = mountComponent();
    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("alice");
    await inputs[1].setValue("secret123");

    dispatchEnter(inputs[1].element, { isComposing: true });
    await flushPromises();
    expect(mockStore.login).not.toHaveBeenCalled();

    dispatchEnter(inputs[1].element, { keyCode: 229 });
    await flushPromises();
    expect(mockStore.login).not.toHaveBeenCalled();

    // 正常回车仍应登录
    dispatchEnter(inputs[1].element);
    await flushPromises();
    expect(mockStore.login).toHaveBeenCalledTimes(1);
  });

  it("中文输入法组词回车（isComposing）不应触发注册与本地保存", async () => {
    mockStore.mode = "cloud";
    mockStore.register.mockResolvedValue(true);
    const wrapper = mountComponent();

    await wrapper.findAll(".login-tab")[1].trigger("click");
    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("bob");
    await inputs[1].setValue("password123");
    await inputs[2].setValue("password123");
    dispatchEnter(inputs[2].element, { isComposing: true });
    await flushPromises();
    expect(mockStore.register).not.toHaveBeenCalled();

    // 本地模式：输入法回车不应保存
    mockStore.mode = "local";
    await nextTick();
    const localInput = wrapper.find(".auth-local-panel .form-input");
    await localInput.setValue("sk-my-key");
    dispatchEnter(localInput.element, { keyCode: 229 });
    await flushPromises();
    expect(mockStore.saveLocalApiKey).not.toHaveBeenCalled();
  });

  it("Enter 提交应有 loading 守卫，防止重复提交", async () => {
    mockStore.mode = "cloud";
    let resolveLogin: (v: boolean) => void = () => {};
    mockStore.login.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveLogin = resolve;
        }),
    );
    const wrapper = mountComponent();
    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("alice");
    await inputs[1].setValue("secret123");

    // 第一次回车后走 loading 守卫，第二次回车不应再次提交
    await inputs[1].trigger("keydown", { key: "Enter" });
    await inputs[1].trigger("keydown", { key: "Enter" });
    expect(mockStore.login).toHaveBeenCalledTimes(1);

    resolveLogin(false);
    await flushPromises();

    // loading=true 时同样不应提交
    mockStore.loading = true;
    await inputs[1].trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(mockStore.login).toHaveBeenCalledTimes(1);
  });

  it("loading=true 时点击登录按钮不应重复调用 auth.login", async () => {
    mockStore.mode = "cloud";
    mockStore.loading = true;
    const wrapper = mountComponent();
    const inputs = wrapper.findAll(".login-form .form-input");
    await inputs[0].setValue("alice");
    await inputs[1].setValue("secret123");

    await wrapper.find(".btn-primary").trigger("click");
    await flushPromises();
    expect(mockStore.login).not.toHaveBeenCalled();
  });

  // ===== 模式切换复选框 =====

  it("取消切换模式时复选框应显式复位为未勾选", async () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();

    // 点击本地标签弹出确认（此时复选框不应提前变成已勾选）
    await wrapper.findAll(".mode-label")[1].trigger("click");
    const cb = wrapper.find(".mode-toggle-switch input");
    expect((cb.element as HTMLInputElement).checked).toBe(false);

    // 模拟 DOM 残留勾选后取消，应复位
    (cb.element as HTMLInputElement).checked = true;
    const cancelBtn = wrapper.findAll("button").find((b) => b.text() === "取消");
    await cancelBtn!.trigger("click");
    await flushPromises();
    expect((cb.element as HTMLInputElement).checked).toBe(false);
    expect(mockStore.switchMode).not.toHaveBeenCalled();
  });

  it("点击拨杆后取消，复选框同样复位", async () => {
    mockStore.mode = "cloud";
    const wrapper = mountComponent();
    const cb = wrapper.find(".mode-toggle-switch input");

    await cb.setValue(true);
    await flushPromises();
    expect(wrapper.text()).toContain("确定要切换吗？");
    expect((cb.element as HTMLInputElement).checked).toBe(false);

    const cancelBtn = wrapper.findAll("button").find((b) => b.text() === "取消");
    await cancelBtn!.trigger("click");
    await flushPromises();
    expect((cb.element as HTMLInputElement).checked).toBe(false);
  });
});
