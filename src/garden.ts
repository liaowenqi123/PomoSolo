import { createApp, watch } from "vue";
import { createPinia } from "pinia";
import GardenMain from "./components/garden/GardenMain.vue";
import { useGardenStore } from "./stores/garden";
import { useSettingsStore } from "./stores/settings";
import { installTodayWatcher, todayKey } from "./utils/today";
import "./styles/global.css";

const pinia = createPinia();
const app = createApp(GardenMain);
app.use(pinia);

// 菜园子是独立窗口：设置在主窗口里保存，这里启动时加载并同步“种植轮盘模式”。
// 轮盘关闭后，GardenMain 走传统模式（先在背包选种，再点空地）。
const settings = useSettingsStore(pinia);
const garden = useGardenStore(pinia);
watch(
  () => settings.settings.plantWheelMode,
  (enabled) => {
    garden.plantWheelMode = enabled;
  },
  { immediate: true },
);
void settings.load();
// 菜园子窗口可能长期开着：跨天后刷新签到状态与本周记录
installTodayWatcher();
watch(todayKey, () => {
  void garden.load();
  void garden.checkState();
});

app.mount("#app");
