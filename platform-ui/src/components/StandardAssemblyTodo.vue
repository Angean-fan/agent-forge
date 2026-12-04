<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';

import type {
  FactoryDepartmentLane,
  FactoryRunView,
  RunDetail,
  RunMode,
  SpecView,
} from '@/api/types';
import {
  buildWorkflowGraph,
  DEPT_STATUS_LABELS,
  laneToNodeState,
  STANDARD_STAGES,
  type WorkflowNodeState,
} from '@/utils/workflowLayout';

const props = defineProps<{
  run?: RunDetail | null;
  factoryData?: FactoryRunView | null;
  spec?: SpecView | null;
  runMode?: RunMode;
  selectedNode?: string | null;
}>();

const emit = defineEmits<{
  (e: 'select-node', nodeId: string, moduleHint?: string): void;
}>();

// 默认在顶栏以文本文档小图标显示，点击下拉展开详细装配清单，绝不遮挡正文内容
const open = ref(false);
const rootRef = ref<HTMLElement | null>(null);

interface TodoStageItem {
  id: string;
  idx: number;
  label: string;
  state: WorkflowNodeState;
  detail?: string;
  subLanes?: FactoryDepartmentLane[];
  phase?: 'backend' | 'frontend';
}

const graph = computed(() =>
  buildWorkflowGraph({
    run: props.run,
    factoryData: props.factoryData,
    spec: props.spec,
    runMode: props.runMode,
    previewOnly: !props.run,
  }),
);

const isFactoryList = computed(() => graph.value.mode === 'factory');

const stageItems = computed<TodoStageItem[]>(() => {
  const states = graph.value.stageStates;
  if (isFactoryList.value) {
    const fd = props.factoryData;
    const beLanes = fd?.backend_departments ?? [];
    const feLanes = fd?.frontend_departments ?? [];
    const bePassed = beLanes.filter((l) => l.status === 'PASSED').length;
    const fePassed = feLanes.filter((l) => l.status === 'PASSED').length;
    return [
      { id: 'spec', idx: 1, label: '冻结规格载入', state: states.spec ?? 'idle' },
      { id: 'blueprint', idx: 2, label: '总管架构拆解 & 蓝图', state: states.beBlueprint ?? 'idle' },
      {
        id: 'group-backend',
        idx: 3,
        label: '后端并行部门泳道',
        state: states.beWorkshop ?? 'idle',
        detail: beLanes.length ? `${bePassed}/${beLanes.length}` : undefined,
        subLanes: beLanes,
        phase: 'backend',
      },
      {
        id: 'be-verify',
        idx: 4,
        label: '后端合流 & Runner 验收',
        state: states.beVerify ?? 'idle',
        detail: fd?.integration_rounds.backend ? `第 ${fd.integration_rounds.backend} 轮` : undefined,
      },
      {
        id: 'group-frontend',
        idx: 5,
        label: '前端并行部门泳道',
        state: states.feWorkshop ?? 'idle',
        detail: feLanes.length ? `${fePassed}/${feLanes.length}` : undefined,
        subLanes: feLanes,
        phase: 'frontend',
      },
      { id: 'e2e', idx: 6, label: '全栈总装 & E2E', state: states.e2e ?? 'idle' },
      { id: 'delivery', idx: 7, label: '交付产物打包', state: states.delivery ?? 'idle' },
    ];
  }
  return STANDARD_STAGES.map((s) => ({
    id: s.key,
    idx: s.idx,
    label: s.short,
    state: states[s.key] ?? 'idle',
  }));
});

const doneCount = computed(
  () => stageItems.value.filter((s) => s.state === 'done').length,
);

const totalCount = computed(() => stageItems.value.length);

const hasActive = computed(() =>
  stageItems.value.some((s) => s.state === 'active'),
);

const hasWarn = computed(() =>
  stageItems.value.some((s) => s.state === 'warn'),
);

function stateLabel(state: WorkflowNodeState): string {
  if (state === 'done') return '已完成';
  if (state === 'active') return '进行中';
  if (state === 'warn') return '返工/异常';
  return '待执行';
}

function onSelectStage(item: TodoStageItem): void {
  if (item.id === 'group-backend' && item.subLanes?.length) {
    const focusLane =
      item.subLanes.find((l) => l.status === 'REWORK') ??
      item.subLanes.find((l) => l.status !== 'PASSED') ??
      item.subLanes[0];
    emit('select-node', `be-${focusLane.dept_id}`, focusLane.dept_id);
    return;
  }
  if (item.id === 'group-frontend' && item.subLanes?.length) {
    const focusLane =
      item.subLanes.find((l) => l.status === 'REWORK') ??
      item.subLanes.find((l) => l.status !== 'PASSED') ??
      item.subLanes[0];
    emit('select-node', `fe-${focusLane.dept_id}`, focusLane.dept_id);
    return;
  }
  emit('select-node', item.id);
}

function onSelectLane(phase: 'backend' | 'frontend', lane: FactoryDepartmentLane): void {
  const prefix = phase === 'backend' ? 'be' : 'fe';
  emit('select-node', `${prefix}-${lane.dept_id}`, lane.dept_id);
}

function onDocClick(event: MouseEvent): void {
  if (!open.value || !rootRef.value) return;
  if (!rootRef.value.contains(event.target as Node)) {
    open.value = false;
  }
}

onMounted(() => {
  document.addEventListener('click', onDocClick);
});

onUnmounted(() => {
  document.removeEventListener('click', onDocClick);
});
</script>

<template>
  <div
    ref="rootRef"
    class="topbar-todo-wrap"
    :aria-label="isFactoryList ? '异步工厂装配清单' : '标准确定性装配清单'"
    data-testid="standard-todo-widget"
  >
    <button
      type="button"
      class="todo-trigger"
      :class="{ open, active: hasActive, warn: hasWarn, done: doneCount === totalCount }"
      :aria-expanded="open"
      :title="`装配清单（${doneCount}/${totalCount} · ${graph.progressPercent}%）`"
      aria-label="装配清单"
      data-testid="standard-todo-toggle"
      @click.stop="open = !open"
    >
      <!-- 文本文档小图标 -->
      <svg
        class="todo-doc-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
        <polyline points="14 2 14 8 20 8" />
        <line x1="8" y1="13" x2="16" y2="13" />
        <line x1="8" y1="17" x2="13.5" y2="17" />
        <line x1="8" y1="9" x2="10.5" y2="9" />
      </svg>
      <span
        v-if="hasActive || hasWarn || doneCount === totalCount"
        class="todo-status-badge"
        :class="{
          'dot-ok': doneCount === totalCount,
          'dot-warn': hasWarn,
          'dot-active': hasActive,
        }"
        aria-hidden="true"
      />
    </button>

    <div v-if="open" class="todo-popover" data-testid="standard-todo-popover">
      <div class="popover-head">
        <span class="popover-title">{{ isFactoryList ? '异步工厂装配清单' : '标准确定性装配' }}</span>
        <span class="af-mono popover-meta">
          {{ doneCount }}/{{ totalCount }} · {{ graph.progressPercent }}%
        </span>
      </div>
      <div class="popover-progress-track" aria-hidden="true">
        <div
          class="popover-progress-fill"
          :class="{
            'fill-ok': doneCount === totalCount,
            'fill-warn': hasWarn,
          }"
          :style="{ width: `${graph.progressPercent}%` }"
        />
      </div>
      <ul class="todo-list af-scroll">
        <li
          v-for="item in stageItems"
          :key="item.id"
          class="todo-group-item"
        >
          <div
            role="button"
            tabindex="0"
            class="todo-item"
            :class="[`todo-${item.state}`, { selected: selectedNode === item.id }]"
            :data-testid="`todo-stage-${item.id}`"
            @click="onSelectStage(item)"
            @keydown.enter.prevent="onSelectStage(item)"
          >
            <span class="todo-check af-mono">
              <template v-if="item.state === 'done'">✓</template>
              <template v-else-if="item.state === 'active'">●</template>
              <template v-else-if="item.state === 'warn'">!</template>
              <template v-else>○</template>
            </span>
            <span class="todo-label">{{ item.idx }}. {{ item.label }}</span>
            <span v-if="item.detail" class="todo-detail af-mono">{{ item.detail }}</span>
            <span class="todo-state af-mono">{{ stateLabel(item.state) }}</span>
          </div>

          <!-- 并行部门子清单（仅工厂模式且已派发部门时展示） -->
          <ul v-if="item.subLanes?.length && item.phase" class="todo-sub-list">
            <li
              v-for="lane in item.subLanes"
              :key="`${item.phase}-${lane.dept_id}`"
              role="button"
              tabindex="0"
              class="todo-sub-item"
              :class="[
                `todo-${laneToNodeState(lane)}`,
                { selected: selectedNode === `${item.phase === 'backend' ? 'be' : 'fe'}-${lane.dept_id}` },
              ]"
              :data-testid="`todo-lane-${item.phase}-${lane.dept_id}`"
              @click="onSelectLane(item.phase, lane)"
              @keydown.enter.prevent="onSelectLane(item.phase, lane)"
            >
              <span class="sub-dot" :class="`dot-${laneToNodeState(lane)}`" />
              <span class="sub-name af-mono">{{ lane.dept_id }}</span>
              <span class="sub-round af-mono">R{{ lane.current_round }}/{{ lane.max_rounds }}</span>
              <span class="todo-state af-mono">{{ DEPT_STATUS_LABELS[lane.status] ?? lane.status }}</span>
            </li>
          </ul>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.topbar-todo-wrap {
  position: relative;
  flex-shrink: 0;
}

.todo-trigger {
  position: relative;
  width: 30px;
  height: 28px;
  padding: 0;
  border-radius: 7px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface-2);
  color: var(--af-fg-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: border-color 140ms ease, background 140ms ease, color 140ms ease;
}

.todo-trigger:hover,
.todo-trigger.open {
  border-color: var(--af-accent-border);
  background: var(--af-surface-hover);
  color: var(--af-fg);
}

.todo-doc-icon {
  width: 15px;
  height: 15px;
  display: block;
}

.todo-status-badge {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 6px;
  height: 6px;
  border-radius: 99px;
  border: 1px solid var(--af-surface-2);
  background: var(--af-muted);
}

.todo-status-badge.dot-active {
  background: var(--af-accent);
}

.todo-status-badge.dot-ok {
  background: var(--af-ok);
}

.todo-status-badge.dot-warn {
  background: var(--af-warn);
}

.todo-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  width: 286px;
  z-index: 40;
  border-radius: 10px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-sidebar);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.32);
  overflow: hidden;
}

.popover-head {
  padding: 9px 11px;
  background: var(--af-surface-2);
  border-bottom: 1px solid var(--af-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.popover-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--af-fg);
}

.popover-meta {
  font-size: 10.5px;
  color: var(--af-muted);
}

.popover-progress-track {
  height: 2.5px;
  width: 100%;
  background: rgba(127, 127, 127, 0.14);
}

.popover-progress-fill {
  height: 100%;
  background: var(--af-accent);
  transition: width 320ms ease;
}

.popover-progress-fill.fill-ok {
  background: var(--af-ok);
}

.popover-progress-fill.fill-warn {
  background: var(--af-warn);
}

.todo-list {
  list-style: none;
  margin: 0;
  padding: 6px;
  max-height: 380px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.todo-group-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.todo-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 7px;
  border-radius: 6px;
  font-size: 11.5px;
  color: var(--af-fg-secondary);
  cursor: pointer;
  transition: background 120ms ease;
}

.todo-item:hover {
  background: var(--af-surface-hover);
}

.todo-item.selected {
  background: var(--af-accent-soft);
}

.todo-check {
  width: 14px;
  text-align: center;
  font-size: 11px;
  flex-shrink: 0;
  color: var(--af-muted);
}

.todo-done .todo-check {
  color: var(--af-ok);
}

.todo-done .todo-label {
  color: var(--af-muted);
}

.todo-active .todo-check {
  color: var(--af-accent);
}

.todo-active .todo-label {
  color: var(--af-fg);
  font-weight: 600;
}

.todo-warn .todo-check {
  color: var(--af-warn);
}

.todo-warn .todo-label {
  color: var(--af-warn);
  font-weight: 600;
}

.todo-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.todo-detail {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--af-surface-2);
  color: var(--af-muted);
  flex-shrink: 0;
}

.todo-state {
  font-size: 10px;
  color: var(--af-muted);
  flex-shrink: 0;
}

.todo-active > .todo-state {
  color: var(--af-accent);
  font-weight: 600;
}

.todo-done > .todo-state {
  color: var(--af-ok);
}

.todo-warn > .todo-state {
  color: var(--af-warn);
  font-weight: 600;
}

.todo-sub-list {
  list-style: none;
  margin: 0 0 3px 16px;
  padding: 0 0 0 8px;
  border-left: 1px solid var(--af-border-strong);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.todo-sub-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  border-radius: 5px;
  font-size: 11px;
  color: var(--af-fg-secondary);
  cursor: pointer;
  transition: background 120ms ease;
}

.todo-sub-item:hover {
  background: var(--af-surface-hover);
}

.todo-sub-item.selected {
  background: var(--af-accent-soft);
}

.sub-dot {
  width: 5.5px;
  height: 5.5px;
  border-radius: 99px;
  background: var(--af-border-strong);
  flex-shrink: 0;
}

.sub-dot.dot-done {
  background: var(--af-ok);
}

.sub-dot.dot-active {
  background: var(--af-accent);
}

.sub-dot.dot-warn {
  background: var(--af-warn);
}

.sub-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--af-fg);
}

.sub-round {
  font-size: 10px;
  color: var(--af-muted);
  flex-shrink: 0;
}
</style>
