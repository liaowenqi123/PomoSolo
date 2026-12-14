<script setup lang="ts">
/**
 * 侧边栏收起按钮
 *
 * 参照原 Electron 版 .sidebar-collapse-btn 样式：
 *   侧边栏右边缘竖条按钮，点击收起/展开侧边栏。
 */
const props = defineProps<{
  collapsed: boolean;
}>();

const emit = defineEmits<{
  toggle: [];
}>();
</script>

<template>
  <button
    class="sidebar-collapse-btn"
    :class="{ collapsed: props.collapsed }"
    title="收起侧边栏"
    @click="emit('toggle')"
  >
    <span class="sidebar-collapse-icon">{{ props.collapsed ? "▶" : "◀" }}</span>
  </button>
</template>

<style scoped>
.sidebar-collapse-btn {
  position: absolute;
  left: 160px;
  top: 50%;
  transform: translateY(-50%);
  /* 视觉上仍是 8×50 的细条，但点击热区扩到 24×60（WCAG 2.5.8 指针目标下限）。
     透明按钮 + ::before 画细条，避免细条本身成为难以命中的目标。 */
  width: 24px;
  height: 60px;
  padding: 0;
  background: transparent;
  border: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  transition: left 0.3s cubic-bezier(0.4, 0, 0.2, 1),
              width 0.2s ease;
  z-index: var(--z-sidebar-btn);
}

.sidebar-collapse-btn::before {
  content: "";
  position: absolute;
  left: 0;
  top: 5px;
  width: 8px;
  height: 50px;
  background: rgba(255, 255, 255, 0.15);
  border: 1px solid rgba(255, 255, 255, 0.2);
  border-left: none;
  border-radius: 0 6px 6px 0;
  transition: background 0.2s ease,
              width 0.2s ease,
              height 0.2s ease,
              top 0.2s ease,
              border-radius 0.2s ease;
}

.sidebar-collapse-btn:hover::before {
  background: rgba(255, 255, 255, 0.25);
  width: 10px;
  height: 60px;
  top: 0;
  border-radius: 0 8px 8px 0;
}

/* 收起状态：按钮移到窗口最左边，左边变成可见边界，因此补上 border-left */
.sidebar-collapse-btn.collapsed {
  left: 0;
}

.sidebar-collapse-btn.collapsed::before {
  border-left: 1px solid rgba(255, 255, 255, 0.2);
  border-radius: 0 6px 6px 0;
}

.sidebar-collapse-icon {
  position: relative;
  left: 0;
  font-size: 8px;
  color: rgba(255, 255, 255, 0.6);
  transition: transform 0.3s ease;
}
</style>
