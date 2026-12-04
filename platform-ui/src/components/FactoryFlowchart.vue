<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';

import type {
  FactoryRunView,
  RunDetail,
  RunEvent,
  RunMode,
  SpecView,
} from '@/api/types';
import { formatDateTime, formatMicroYuan } from '@/utils/format';
import {
  buildWorkflowGraph,
  DEPT_STATUS_LABELS,
  FACTORY_PHASE_LABELS,
  STANDARD_STAGES,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowNodeState,
} from '@/utils/workflowLayout';

let instanceCounter = 0;

const props = defineProps<{
  run?: RunDetail | null;
  factoryData?: FactoryRunView | null;
  events?: RunEvent[];
  spec?: SpecView | null;
  runMode?: RunMode;
  selectedNode?: string | null;
  previewOnly?: boolean;
}>();

const emit = defineEmits<{
  (e: 'select-node', nodeId: string, moduleHint?: string): void;
}>();

const svgUid = `af-wf-${++instanceCounter}`;

const graph = computed(() =>
  buildWorkflowGraph({
    run: props.run,
    factoryData: props.factoryData,
    spec: props.spec,
    runMode: props.runMode,
    previewOnly: props.previewOnly,
  }),
);

const isFactoryView = computed(() => graph.value.mode === 'factory');

const isLiveRunning = computed(() => {
  if (!props.run) return false;
  return (
    props.run.status !== 'SUCCEEDED' &&
    props.run.status !== 'FAILED' &&
    props.run.status !== 'CANCELLED'
  );
});

const FACTORY_STAGE_PILLS = [
  { id: 'spec', idx: 1, label: '规格', stateKey: 'spec' },
  { id: 'blueprint', idx: 2, label: '蓝图', stateKey: 'beBlueprint' },
  { id: 'group-backend', idx: 3, label: '后端并行', stateKey: 'beWorkshop' },
  { id: 'be-verify', idx: 4, label: '后端验收', stateKey: 'beVerify' },
  { id: 'group-frontend', idx: 5, label: '前端并行', stateKey: 'feWorkshop' },
  { id: 'e2e', idx: 6, label: '全栈E2E', stateKey: 'e2e' },
  { id: 'delivery', idx: 7, label: '打包交付', stateKey: 'delivery' },
] as const;

const stageNavItems = computed(() => {
  if (isFactoryView.value) {
    return FACTORY_STAGE_PILLS.map((p) => ({
      id: p.id,
      idx: p.idx,
      label: p.label,
      state: graph.value.stageStates[p.stateKey] ?? ('idle' as WorkflowNodeState),
    }));
  }
  return STANDARD_STAGES.map((s) => ({
    id: s.key,
    idx: s.idx,
    label: s.short,
    state: graph.value.stageStates[s.key] ?? ('idle' as WorkflowNodeState),
  }));
});

const currentStepSummary = computed(() => {
  if (!props.run) {
    if (props.spec && !props.spec.confirmed) {
      return '当前规格尚未确认冻结 · 请先在「对话反问流」完成确认，随后即可启动装配';
    }
    return props.runMode === 'factory'
      ? '规格已冻结 · 异步工厂实时工作流已就绪，点击「开始生成」启动多部门并行组装'
      : '规格已冻结 · 点击「开始生成」启动实时装配与 Docker Runner 验收';
  }
  const status = props.run.status;
  if (status === 'SUCCEEDED') {
    return `运行 #${props.run.id} 已完成 · 全部阶段组装与验收通过，交付产物已就绪`;
  }
  if (status === 'FAILED') {
    return `运行 #${props.run.id} 中断（${props.run.error_code ?? 'FAILED'}）· 请在右侧「验收交付」查看失败项与缺陷单`;
  }
  if (status === 'PAUSED_BUDGET') {
    return `运行 #${props.run.id} 预算不足已暂停 · 已完成检查点已持久化，追加预算后可断点续跑`;
  }
  if (status === 'CANCELLED') {
    return `运行 #${props.run.id} 已取消 · 历史调用与成本记录如实保留`;
  }
  if (props.factoryData?.factory_active) {
    const fd = props.factoryData;
    const reworkLane = [...fd.backend_departments, ...fd.frontend_departments].find(
      (l) => l.status === 'REWORK',
    );
    if (reworkLane) {
      return `运行 #${props.run.id} · ${reworkLane.phase === 'frontend' ? 'Stage 5 前端车间' : 'Stage 3 后端车间'} · 部门 ${reworkLane.dept_id} 第 ${reworkLane.current_round} 轮自动返工中`;
    }
    if (fd.current_phase === 'frontend') {
      const done = fd.frontend_departments.filter((l) => l.status === 'PASSED').length;
      return `运行 #${props.run.id} · Stage 5 前端并行车间（${done}/${fd.frontend_departments.length} 部门已通过）`;
    }
    if (fd.current_phase === 'backend') {
      const done = fd.backend_departments.filter((l) => l.status === 'PASSED').length;
      return `运行 #${props.run.id} · Stage 3 后端并行车间（${done}/${fd.backend_departments.length} 部门已通过）`;
    }
    return `运行 #${props.run.id} · Stage 2 总管架构拆解与蓝图冻结中`;
  }
  const phaseMap: Record<string, string> = {
    load_confirmed_spec: `运行 #${props.run.id} · Stage 1 载入已确认规格`,
    resolve_assets: `运行 #${props.run.id} · Stage 2 解析能力包与资产`,
    assemble: `运行 #${props.run.id} · Stage 3 实时装配前后端源码`,
    verify: `运行 #${props.run.id} · Stage 4 Docker Runner 构建与验收`,
  };
  return phaseMap[props.run.phase ?? ''] ?? `运行 #${props.run.id} · 排队等待调度中`;
});

const recentEvents = computed(() => {
  const list = props.events ?? [];
  return [...list].slice(-12).reverse();
});

const latestEvent = computed(() => recentEvents.value[0] ?? null);
const factoryTickerExpanded = ref(false);

function deptStatusTagType(status: string): 'success' | 'danger' | 'warning' | 'info' | 'primary' {
  switch (status) {
    case 'PASSED':
      return 'success';
    case 'FAILED':
      return 'danger';
    case 'REWORK':
      return 'warning';
    case 'QUEUED':
    case 'CANCELLED':
      return 'info';
    default:
      return 'primary';
  }
}

function formatDurationMs(ms: number | null): string {
  if (ms === null || ms < 0) return '—';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function formatEventPayload(payload: Record<string, unknown>): string {
  const keys = Object.keys(payload);
  if (keys.length === 0) return '—';
  const raw = JSON.stringify(payload);
  return raw.length > 140 ? `${raw.slice(0, 140)}…` : raw;
}

function edgeStroke(state: WorkflowNodeState): string {
  switch (state) {
    case 'done':
      return 'var(--af-ok)';
    case 'active':
      return 'var(--af-accent)';
    case 'warn':
      return 'var(--af-warn)';
    default:
      return 'var(--af-border-strong)';
  }
}

function edgeMarkerEnd(state: WorkflowNodeState): string {
  return `url(#${svgUid}-arrow-${state})`;
}

// ================= INTERACTIVE WORKFLOW CANVAS (PAN / ZOOM / AUTO-FOCUS) =================
const viewportRef = ref<HTMLElement | null>(null);
const panX = ref(0);
const panY = ref(0);
const zoom = ref(1);
const isDragging = ref(false);
const isAnimatingCamera = ref(false);
const followActive = ref(true);

const MIN_ZOOM = 0.45;
const MAX_ZOOM = 1.4;

let dragStartClientX = 0;
let dragStartClientY = 0;
let dragStartPanX = 0;
let dragStartPanY = 0;
let resizeObserver: ResizeObserver | null = null;

function getViewportSize(): { w: number; h: number } {
  const el = viewportRef.value;
  if (!el) return { w: 960, h: 380 };
  const rect = el.getBoundingClientRect();
  return {
    w: rect.width > 0 ? rect.width : el.clientWidth || 960,
    h: rect.height > 0 ? rect.height : el.clientHeight || 380,
  };
}

function clampZoom(z: number): number {
  return Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z)) * 100) / 100;
}

function fitToViewport(animate = true): void {
  const { w, h } = getViewportSize();
  const g = graph.value;
  if (g.width <= 0 || g.height <= 0) return;

  const pad = 20;
  const scaleX = (w - pad * 2) / g.width;
  const scaleY = (h - pad * 2) / g.height;
  const nextZoom = clampZoom(Math.min(1, scaleX, scaleY));

  isAnimatingCamera.value = animate;
  zoom.value = nextZoom;
  panX.value = Math.round((w - g.width * nextZoom) / 2);
  panY.value = Math.round((h - g.height * nextZoom) / 2);
}

function focusOnBox(
  box: { x: number; y: number; width: number; height: number },
  animate = true,
): void {
  const { w, h } = getViewportSize();
  const g = graph.value;

  // If the entire workflow already fits comfortably at 100%, center the whole graph.
  if (g.width <= w - 24 && g.height <= h - 16) {
    isAnimatingCamera.value = animate;
    zoom.value = 1;
    panX.value = Math.round((w - g.width) / 2);
    panY.value = Math.round((h - g.height) / 2);
    return;
  }

  const targetZoom = clampZoom(Math.min(1, Math.max(0.78, (h - 24) / Math.max(g.height, 1))));
  const nodeCenterX = box.x + box.width / 2;
  const nodeCenterY = box.y + box.height / 2;

  let nextPanX = Math.round(w / 2 - nodeCenterX * targetZoom);
  let nextPanY = Math.round(h / 2 - nodeCenterY * targetZoom);

  // Soft clamp so canvas stays nicely framed inside viewport bounds
  const minPanX = Math.min(20, w - g.width * targetZoom - 24);
  const maxPanX = 24;
  nextPanX = Math.max(minPanX, Math.min(maxPanX, nextPanX));

  const scaledH = g.height * targetZoom;
  if (scaledH <= h) {
    nextPanY = Math.round((h - scaledH) / 2);
  } else {
    const minPanY = h - scaledH - 18;
    const maxPanY = 18;
    nextPanY = Math.max(minPanY, Math.min(maxPanY, nextPanY));
  }

  isAnimatingCamera.value = animate;
  zoom.value = targetZoom;
  panX.value = nextPanX;
  panY.value = nextPanY;
}

function focusOnTargetId(targetId: string | null, animate = true): void {
  if (!targetId) {
    fitToViewport(animate);
    return;
  }
  const g = graph.value;
  const node = g.nodes.find((n) => n.id === targetId);
  if (node) {
    focusOnBox(node, animate);
    return;
  }
  const group = g.groups.find((gr) => gr.id === targetId);
  if (group) {
    focusOnBox(group, animate);
    return;
  }
  fitToViewport(animate);
}

function focusActiveNode(animate = true): void {
  followActive.value = true;
  if (!props.run && props.previewOnly) {
    fitToViewport(animate);
    return;
  }
  focusOnTargetId(graph.value.activeNodeId, animate);
}

function onStagePillClick(pillId: string): void {
  followActive.value = false;
  focusOnTargetId(pillId, true);
  // Also emit select-node for real stage nodes or first dept in group
  if (pillId === 'group-backend') {
    const firstBe = graph.value.nodes.find((n) => n.phase === 'backend' && n.kind === 'department');
    if (firstBe) emit('select-node', firstBe.id, firstBe.moduleHint);
  } else if (pillId === 'group-frontend') {
    const firstFe = graph.value.nodes.find((n) => n.phase === 'frontend' && n.kind === 'department');
    if (firstFe) emit('select-node', firstFe.id, firstFe.moduleHint);
  } else {
    emit('select-node', pillId);
  }
}

function onNodeClick(node: WorkflowNode): void {
  if (node.kind === 'placeholder') return;
  emit('select-node', node.id, node.moduleHint);
}

function zoomBy(delta: number): void {
  const { w, h } = getViewportSize();
  const prevZoom = zoom.value;
  const nextZoom = clampZoom(prevZoom + delta);
  if (nextZoom === prevZoom) return;
  const ratio = nextZoom / prevZoom;
  const cx = w / 2;
  const cy = h / 2;
  isAnimatingCamera.value = true;
  zoom.value = nextZoom;
  panX.value = Math.round(cx - (cx - panX.value) * ratio);
  panY.value = Math.round(cy - (cy - panY.value) * ratio);
  followActive.value = false;
}

function resetZoom(): void {
  const { w, h } = getViewportSize();
  const g = graph.value;
  isAnimatingCamera.value = true;
  zoom.value = 1;
  panX.value = g.width <= w ? Math.round((w - g.width) / 2) : 20;
  panY.value = Math.round((h - g.height) / 2);
  followActive.value = false;
}

function onViewportMouseDown(e: MouseEvent): void {
  if (e.button !== 0) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest('.wf-node, .wf-controls, button')) return;
  isDragging.value = true;
  isAnimatingCamera.value = false;
  followActive.value = false;
  dragStartClientX = e.clientX;
  dragStartClientY = e.clientY;
  dragStartPanX = panX.value;
  dragStartPanY = panY.value;
  window.addEventListener('mousemove', onWindowMouseMove);
  window.addEventListener('mouseup', onWindowMouseUp);
}

function onWindowMouseMove(e: MouseEvent): void {
  if (!isDragging.value) return;
  panX.value = Math.round(dragStartPanX + (e.clientX - dragStartClientX));
  panY.value = Math.round(dragStartPanY + (e.clientY - dragStartClientY));
}

function onWindowMouseUp(): void {
  isDragging.value = false;
  window.removeEventListener('mousemove', onWindowMouseMove);
  window.removeEventListener('mouseup', onWindowMouseUp);
}

function onViewportWheel(e: WheelEvent): void {
  // Pinch / Ctrl+Wheel zooms smoothly; Shift+Wheel or horizontal trackpad pans horizontally.
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.1 : -0.1;
    zoomBy(delta);
    return;
  }
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
    e.preventDefault();
    isAnimatingCamera.value = false;
    followActive.value = false;
    const dx = e.shiftKey && Math.abs(e.deltaX) < 1 ? e.deltaY : e.deltaX;
    panX.value = Math.round(panX.value - dx);
  }
}

const stageTransformStyle = computed(() => ({
  width: `${graph.value.width}px`,
  height: `${graph.value.height}px`,
  transform: `translate3d(${panX.value}px, ${panY.value}px, 0) scale(${zoom.value})`,
}));

const viewportMinHeightStyle = computed(() => {
  const ideal = isFactoryView.value
    ? Math.min(520, Math.max(350, graph.value.height + 24))
    : 256;
  return { height: `${ideal}px` };
});

const zoomPercent = computed(() => Math.round(zoom.value * 100));

function edgeParticleDur(edge: WorkflowEdge): string {
  return edge.state === 'warn' ? '1.35s' : '1.8s';
}

watch(
  () => [graph.value.activeNodeId, graph.value.mode, graph.value.nodes.length],
  () => {
    if (!followActive.value) return;
    void nextTick(() => {
      if (!props.run && props.previewOnly) {
        fitToViewport(true);
      } else {
        focusOnTargetId(graph.value.activeNodeId, true);
      }
    });
  },
);

onMounted(() => {
  void nextTick(() => {
    if (!props.run && props.previewOnly) {
      fitToViewport(false);
    } else {
      focusOnTargetId(graph.value.activeNodeId, false);
    }
  });
  if (typeof ResizeObserver !== 'undefined' && viewportRef.value) {
    resizeObserver = new ResizeObserver(() => {
      if (!followActive.value) return;
      if (!props.run && props.previewOnly) {
        fitToViewport(false);
      } else {
        focusOnTargetId(graph.value.activeNodeId, false);
      }
    });
    resizeObserver.observe(viewportRef.value);
  }
});

onUnmounted(() => {
  window.removeEventListener('mousemove', onWindowMouseMove);
  window.removeEventListener('mouseup', onWindowMouseUp);
  resizeObserver?.disconnect();
});
</script>

<template>
  <div class="flow-shell" data-testid="assembly-flowchart">
    <!-- Top Live Progress Banner with Animated Progress Track -->
    <div
      class="flow-banner"
      :class="{
        'banner-ok': run?.status === 'SUCCEEDED',
        'banner-warn': run?.status === 'FAILED' || run?.status === 'PAUSED_BUDGET',
        'banner-live': isLiveRunning,
      }"
    >
      <div class="banner-main-row">
        <span
          v-if="isLiveRunning"
          class="af-pulse-dot banner-pulse"
        />
        <span
          v-else-if="run?.status === 'SUCCEEDED'"
          class="banner-done-icon"
          aria-hidden="true"
        >
          ✓
        </span>
        <span class="banner-text">{{ currentStepSummary }}</span>
        <span class="af-mono banner-step-pill" data-testid="workflow-active-step">
          {{ graph.activeStepLabel }}
        </span>
        <span v-if="run" class="af-mono banner-cost">
          {{ run.tasks.done }}/{{ run.tasks.total }} 任务 · {{ formatMicroYuan(run.cost.settled_micro) }}
        </span>
        <span class="af-mono banner-pct" data-testid="workflow-progress-pct">
          {{ graph.progressPercent }}%
        </span>
      </div>
      <div class="banner-progress-track" aria-hidden="true">
        <div
          class="banner-progress-fill"
          :class="{
            'fill-live': isLiveRunning,
            'fill-ok': run?.status === 'SUCCEEDED',
            'fill-warn': run?.status === 'FAILED' || run?.status === 'PAUSED_BUDGET',
          }"
          :style="{ width: `${graph.progressPercent}%` }"
        />
      </div>
    </div>

    <!-- Main Horizontal Workflow Canvas Card -->
    <div
      class="flow-canvas"
      :data-testid="
        isFactoryView
          ? factoryData?.factory_active
            ? 'factory-swimlanes'
            : 'factory-preview-flow'
          : 'live-run-flowchart'
      "
    >
      <!-- Canvas Top Meta Strip & Quick Stage Stepper -->
      <div class="flow-meta-strip">
        <div class="live-title-group">
          <span class="flow-title">
            {{ isFactoryView ? '异步工厂多部门泳道视图' : '实时运行流程图' }}
          </span>
          <template v-if="isFactoryView && factoryData">
            <el-tag
              size="small"
              type="primary"
              disable-transitions
              data-testid="factory-phase"
            >
              {{ FACTORY_PHASE_LABELS[factoryData.current_phase] ?? factoryData.current_phase }}
            </el-tag>
            <span class="af-mono meta-chip">
              后端总装大循环：第 {{ factoryData.integration_rounds.backend ?? 0 }} 轮
            </span>
            <span class="af-mono meta-chip">
              前端总装大循环：第 {{ factoryData.integration_rounds.frontend ?? 0 }} 轮
            </span>
          </template>
          <template v-else-if="!isFactoryView">
            <span v-if="run" class="af-mono meta-chip">Run #{{ run.id }} · {{ run.status }}</span>
            <span v-else class="af-mono meta-chip">待启动</span>
          </template>
        </div>

        <!-- Horizontal Quick-Jump Stage Stepper -->
        <div class="stage-stepper" role="navigation" aria-label="工作流阶段导航">
          <button
            v-for="item in stageNavItems"
            :key="item.id"
            type="button"
            class="stepper-pill"
            :class="`state-${item.state}`"
            :title="`定位到阶段 ${item.idx}：${item.label}`"
            @click="onStagePillClick(item.id)"
          >
            <span class="stepper-dot" />
            <span class="af-mono stepper-idx">{{ item.idx }}</span>
            <span>{{ item.label }}</span>
          </button>
        </div>
      </div>

      <!-- Interactive Dot-Grid Workflow Viewport -->
      <div
        ref="viewportRef"
        class="wf-viewport"
        :class="{ dragging: isDragging }"
        :style="viewportMinHeightStyle"
        data-testid="workflow-viewport"
        @mousedown="onViewportMouseDown"
        @wheel="onViewportWheel"
        @dblclick="fitToViewport(true)"
      >
        <div
          class="wf-stage"
          :class="{ animating: isAnimatingCamera }"
          :style="stageTransformStyle"
          data-testid="workflow-stage"
        >
          <!-- Layer 1: Parallel Group Frames (Backend / Frontend Workshops) -->
          <div
            v-for="group in graph.groups"
            :key="group.id"
            class="wf-group"
            :class="`state-${group.state}`"
            :data-testid="group.testId"
            :style="{
              left: `${group.x}px`,
              top: `${group.y}px`,
              width: `${group.width}px`,
              height: `${group.height}px`,
            }"
          >
            <div class="wf-group-head">
              <div class="wf-group-title-row">
                <span class="dag-step-badge" :class="`badge-${group.state}`">{{ group.stepIndex }}</span>
                <span class="wf-group-title">{{ group.title }}（{{ group.count }}）</span>
              </div>
              <span
                v-if="group.state === 'active' || group.state === 'warn'"
                class="active-step-pill"
                :class="{ 'pill-warn': group.state === 'warn' }"
              >
                {{ group.state === 'warn' ? '返工处理中' : '当前所在步骤' }}
              </span>
              <span v-else class="af-mono wf-group-sub">{{ group.subtitle }}</span>
            </div>
          </div>

          <!-- Layer 2: SVG Cubic Bezier Edges + Animated Flow Particles -->
          <svg
            class="wf-edges-svg"
            :width="graph.width"
            :height="graph.height"
            :viewBox="`0 0 ${graph.width} ${graph.height}`"
            aria-hidden="true"
            data-testid="workflow-edges-svg"
          >
            <defs>
              <marker
                :id="`${svgUid}-arrow-done`"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--af-ok)" />
              </marker>
              <marker
                :id="`${svgUid}-arrow-active`"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--af-accent)" />
              </marker>
              <marker
                :id="`${svgUid}-arrow-warn`"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--af-warn)" />
              </marker>
              <marker
                :id="`${svgUid}-arrow-idle`"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--af-border-strong)" />
              </marker>
            </defs>

            <g v-for="edge in graph.edges" :key="edge.id" :data-edge-state="edge.state">
              <!-- Soft aura path under active/warn edges -->
              <path
                v-if="edge.animated"
                :d="edge.path"
                fill="none"
                :stroke="edgeStroke(edge.state)"
                stroke-width="6"
                stroke-linecap="round"
                opacity="0.16"
              />
              <!-- Main cubic Bezier connector -->
              <path
                :d="edge.path"
                fill="none"
                :stroke="edgeStroke(edge.state)"
                :stroke-width="edge.state === 'idle' ? 1.5 : 2"
                stroke-linecap="round"
                :opacity="edge.state === 'idle' ? 0.65 : 1"
                :class="{
                  'wf-edge-flow': edge.state === 'active',
                  'wf-edge-warn': edge.state === 'warn',
                }"
                :marker-end="edgeMarkerEnd(edge.state)"
              />
              <!-- Traveling energy particles along live Bezier curve -->
              <g v-if="edge.animated" class="wf-edge-particles">
                <circle r="3.4" :fill="edgeStroke(edge.state)" class="wf-particle">
                  <animateMotion
                    :dur="edgeParticleDur(edge)"
                    repeatCount="indefinite"
                    :path="edge.path"
                  />
                </circle>
                <circle r="2.4" :fill="edgeStroke(edge.state)" opacity="0.65" class="wf-particle">
                  <animateMotion
                    :dur="edgeParticleDur(edge)"
                    begin="0.9s"
                    repeatCount="indefinite"
                    :path="edge.path"
                  />
                </circle>
              </g>
            </g>
          </svg>

          <!-- Layer 3: Workflow Nodes (Stage Cards + Fan-out Department Cards) -->
          <div
            v-for="node in graph.nodes"
            :key="node.id"
            :role="node.kind === 'placeholder' ? undefined : 'button'"
            :tabindex="node.kind === 'placeholder' ? -1 : 0"
            class="wf-node"
            :class="[
              `kind-${node.kind}`,
              `state-${node.state}`,
              {
                selected: selectedNode === node.id,
                'is-focus-target': graph.activeNodeId === node.id && (node.state === 'active' || node.state === 'warn'),
              },
            ]"
            :data-testid="node.testId ?? `workflow-node-${node.id}`"
            :style="{
              left: `${node.x}px`,
              top: `${node.y}px`,
              width: `${node.width}px`,
              minHeight: `${node.height}px`,
            }"
            @click="onNodeClick(node)"
            @keydown.enter.prevent="onNodeClick(node)"
          >
            <!-- Top animated shimmer status rail -->
            <span class="wf-node-rail" aria-hidden="true" />

            <!-- Connection Ports (n8n/Dify anchors) -->
            <span
              v-if="node.hasInputPort"
              class="wf-port wf-port-in"
              :class="`port-${node.state}`"
              aria-hidden="true"
            />
            <span
              v-if="node.hasOutputPort"
              class="wf-port wf-port-out"
              :class="`port-${node.state}`"
              aria-hidden="true"
            />

            <!-- DEPARTMENT CARD CONTENT -->
            <template v-if="node.kind === 'department' && node.lane">
              <div class="dept-card-head">
                <span class="dept-name-wrap">
                  <span
                    v-if="node.state === 'active' || node.state === 'warn'"
                    class="af-pulse-dot dept-live-dot"
                    :class="{ 'dot-warn': node.state === 'warn' }"
                  />
                  <span class="dept-name af-mono">{{ node.lane.dept_id }}</span>
                </span>
                <el-tag :type="deptStatusTagType(node.lane.status)" size="small" disable-transitions>
                  {{ DEPT_STATUS_LABELS[node.lane.status] ?? node.lane.status }}
                </el-tag>
              </div>

              <div class="step-track">
                <span
                  v-for="step in node.deptSteps"
                  :key="step.key"
                  class="step-pill"
                  :class="`step-${step.state}`"
                >
                  {{ step.label }}
                </span>
              </div>

              <div class="dept-metrics af-mono">
                <span>轮次：{{ node.lane.current_round }} / {{ node.lane.max_rounds }}</span>
                <span>耗时：{{ formatDurationMs(node.lane.duration_ms) }}</span>
                <span class="dept-metric-wide">
                  测试：{{ node.lane.test_status ?? '未运行' }}
                  <template v-if="node.lane.test_exit_code !== null">（exit {{ node.lane.test_exit_code }}）</template>
                </span>
                <span class="dept-metric-wide">
                  费用：{{ formatMicroYuan(node.lane.cost_micro) }}（{{ node.lane.input_tokens }}/{{ node.lane.output_tokens }} tok）
                </span>
              </div>
              <p v-if="node.lane.error_code" class="dept-error af-mono">{{ node.lane.error_code }}</p>
            </template>

            <!-- PLACEHOLDER CARD CONTENT -->
            <template v-else-if="node.kind === 'placeholder'">
              <div class="stage-card-head">
                <span class="dag-step-badge" :class="`badge-${node.state}`">{{ node.stepIndex }}</span>
                <span class="stage-card-title">{{ node.title }}</span>
              </div>
              <p class="placeholder-desc">{{ node.subtitle }}</p>
            </template>

            <!-- STANDARD / FACTORY STAGE CARD CONTENT -->
            <template v-else>
              <div class="stage-card-head">
                <span class="dag-step-badge" :class="`badge-${node.state}`">
                  <template v-if="node.state === 'done'">✓</template>
                  <template v-else-if="node.state === 'warn'">!</template>
                  <template v-else>{{ node.stepIndex }}</template>
                </span>
                <span class="stage-card-title">{{ node.title }}</span>
              </div>
              <p class="stage-card-sub af-mono">{{ node.subtitle }}</p>
              <div class="stage-card-foot">
                <span
                  v-if="node.state === 'active'"
                  class="live-status-chip chip-active"
                >
                  <span class="af-pulse-dot chip-dot" />
                  <span>正在执行</span>
                </span>
                <span
                  v-else-if="node.state === 'warn'"
                  class="live-status-chip chip-warn"
                >
                  <span class="af-pulse-dot chip-dot dot-warn" />
                  <span>{{ node.badgeText }}</span>
                </span>
                <span
                  v-else-if="node.state === 'done'"
                  class="live-status-chip chip-done"
                >
                  {{ node.badgeText }}
                </span>
                <span v-else class="live-status-chip chip-idle">
                  {{ node.badgeText }}
                </span>
              </div>
            </template>
          </div>
        </div>

        <!-- Floating Bottom-Right Canvas Controls (n8n-style Toolbar) -->
        <div class="wf-controls" data-testid="workflow-controls">
          <button
            type="button"
            class="ctrl-btn"
            title="缩小画布"
            data-testid="workflow-zoom-out"
            @click="zoomBy(-0.12)"
          >
            −
          </button>
          <button
            type="button"
            class="ctrl-btn ctrl-pct af-mono"
            title="重置为 100%"
            data-testid="workflow-zoom-reset"
            @click="resetZoom"
          >
            {{ zoomPercent }}%
          </button>
          <button
            type="button"
            class="ctrl-btn"
            title="放大画布"
            data-testid="workflow-zoom-in"
            @click="zoomBy(0.12)"
          >
            +
          </button>
          <span class="ctrl-sep" aria-hidden="true" />
          <button
            type="button"
            class="ctrl-btn ctrl-text"
            title="适应整个工作流（也可双击空白处）"
            data-testid="workflow-fit"
            @click="followActive = false; fitToViewport(true)"
          >
            适应
          </button>
          <button
            type="button"
            class="ctrl-btn ctrl-text"
            :class="{ active: followActive }"
            title="自动平滑跟随当前正在执行的步骤"
            data-testid="workflow-follow"
            @click="focusActiveNode(true)"
          >
            <span v-if="followActive" class="follow-dot" />
            聚焦当前
          </button>
        </div>

        <!-- Subtle bottom-left interaction hint -->
        <div class="wf-hint af-mono" aria-hidden="true">
          拖拽空白平移 · Ctrl+滚轮缩放 · 点击节点查看详情
        </div>
      </div>

      <!-- Compact Live Event Ticker (Factory Mode) -->
      <div v-if="isFactoryView && recentEvents.length > 0" class="factory-ticker">
        <div class="ticker-bar" @click="factoryTickerExpanded = !factoryTickerExpanded">
          <span class="ticker-label">最新动态</span>
          <span v-if="latestEvent" class="af-mono ev-seq">#{{ latestEvent.sequence }}</span>
          <span v-if="latestEvent" class="ev-type af-mono">{{ latestEvent.type }}</span>
          <span v-if="latestEvent" class="ev-payload af-mono">{{ formatEventPayload(latestEvent.payload) }}</span>
          <span class="ticker-toggle af-mono">
            {{ factoryTickerExpanded ? '收起' : `展开 ${recentEvents.length} 条` }}
          </span>
        </div>
        <ul v-if="factoryTickerExpanded" class="live-event-list ticker-list">
          <li v-for="ev in recentEvents.slice(0, 8)" :key="ev.sequence" class="live-event-row">
            <span class="af-mono ev-seq">#{{ ev.sequence }}</span>
            <span class="ev-type af-mono">{{ ev.type }}</span>
            <span class="ev-payload af-mono">{{ formatEventPayload(ev.payload) }}</span>
            <span class="ev-time af-mono">{{ formatDateTime(ev.created_at) }}</span>
          </li>
        </ul>
      </div>

      <!-- Standard Mode Live Execution Timeline -->
      <div v-if="!isFactoryView" class="live-timeline-card">
        <div class="live-timeline-head">
          <span class="live-timeline-title">实时推进轨迹</span>
          <span v-if="run" class="af-mono meta-chip">
            更新于 {{ formatDateTime(run.updated_at) }}
          </span>
        </div>

        <div v-if="!run" class="workshop-placeholder">
          点击下方「开始生成」启动构建。
        </div>
        <div v-else-if="recentEvents.length === 0" class="workshop-placeholder">
          等待执行事件...
        </div>
        <ul v-else class="live-event-list">
          <li v-for="ev in recentEvents" :key="ev.sequence" class="live-event-row">
            <span class="af-mono ev-seq">#{{ ev.sequence }}</span>
            <span class="ev-type af-mono">{{ ev.type }}</span>
            <span class="ev-payload af-mono">{{ formatEventPayload(ev.payload) }}</span>
            <span class="ev-time af-mono">{{ formatDateTime(ev.created_at) }}</span>
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>

<style scoped>
.flow-shell {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* ================= TOP LIVE BANNER ================= */
.flow-banner {
  position: relative;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  border: 1px solid var(--af-accent-border);
  background: var(--af-accent-soft);
  font-size: 12px;
  font-weight: 500;
  color: var(--af-fg);
}

.flow-banner.banner-ok {
  border-color: var(--af-ok-border);
  background: var(--af-ok-soft);
}

.flow-banner.banner-warn {
  border-color: var(--af-warn-border);
  background: var(--af-warn-soft);
}

.banner-main-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 13px;
  flex-wrap: wrap;
}

.banner-pulse {
  background: var(--af-accent);
  color: var(--af-accent);
  flex-shrink: 0;
}

.banner-done-icon {
  width: 16px;
  height: 16px;
  border-radius: 99px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: 700;
  background: var(--af-ok);
  color: #ffffff;
  flex-shrink: 0;
}

.banner-text {
  flex: 1;
  min-width: 180px;
  line-height: 1.45;
}

.banner-step-pill {
  font-size: 10.5px;
  padding: 2px 8px;
  border-radius: 99px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface);
  color: var(--af-fg-secondary);
  flex-shrink: 0;
}

.banner-cost {
  font-size: 11px;
  color: var(--af-fg-secondary);
  flex-shrink: 0;
}

.banner-pct {
  font-size: 11px;
  font-weight: 700;
  color: var(--af-accent);
  flex-shrink: 0;
}

.banner-ok .banner-pct {
  color: var(--af-ok);
}

.banner-warn .banner-pct {
  color: var(--af-warn);
}

.banner-progress-track {
  height: 3px;
  width: 100%;
  background: rgba(127, 127, 127, 0.14);
}

.banner-progress-fill {
  height: 100%;
  background: var(--af-accent);
  transition: width 420ms cubic-bezier(0.22, 1, 0.36, 1);
  position: relative;
}

.banner-progress-fill.fill-live::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(
    90deg,
    transparent 0%,
    rgba(255, 255, 255, 0.45) 50%,
    transparent 100%
  );
  animation: wf-shimmer 1.6s ease-in-out infinite;
}

.banner-progress-fill.fill-ok {
  background: var(--af-ok);
}

.banner-progress-fill.fill-warn {
  background: var(--af-warn);
}

/* ================= FLOW CANVAS CARD ================= */
.flow-canvas {
  border-radius: 12px;
  border: 1px solid var(--af-border-strong);
  background-color: var(--af-surface);
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.flow-meta-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.live-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.flow-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--af-fg);
}

.meta-chip {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface-2);
  color: var(--af-muted);
}

/* Quick-Jump Horizontal Stepper */
.stage-stepper {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.stepper-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 99px;
  border: 1px solid var(--af-border);
  background: var(--af-bg);
  color: var(--af-muted);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease;
}

.stepper-pill:hover {
  border-color: var(--af-accent-border);
  color: var(--af-fg);
}

.stepper-dot {
  width: 6px;
  height: 6px;
  border-radius: 99px;
  background: var(--af-border-strong);
}

.stepper-pill.state-done {
  border-color: var(--af-ok-border);
  color: var(--af-ok);
}

.stepper-pill.state-done .stepper-dot {
  background: var(--af-ok);
}

.stepper-pill.state-active {
  border-color: var(--af-accent);
  background: var(--af-accent-soft);
  color: var(--af-accent);
  font-weight: 600;
}

.stepper-pill.state-active .stepper-dot {
  background: var(--af-accent);
  animation: wf-dot-blink 1.4s ease-in-out infinite;
}

.stepper-pill.state-warn {
  border-color: var(--af-warn-border);
  background: var(--af-warn-soft);
  color: var(--af-warn);
  font-weight: 600;
}

.stepper-pill.state-warn .stepper-dot {
  background: var(--af-warn);
  animation: wf-dot-blink 1.1s ease-in-out infinite;
}

.stepper-idx {
  font-size: 10px;
  opacity: 0.8;
}

/* ================= INTERACTIVE WORKFLOW VIEWPORT ================= */
.wf-viewport {
  position: relative;
  width: 100%;
  overflow: hidden;
  border-radius: 10px;
  border: 1px solid var(--af-border);
  background-color: var(--af-bg);
  background-image: radial-gradient(var(--af-grid-dot) 1.2px, transparent 1.2px);
  background-size: 20px 20px;
  cursor: grab;
  user-select: none;
}

.wf-viewport.dragging {
  cursor: grabbing;
}

.wf-stage {
  position: relative;
  transform-origin: 0 0;
  will-change: transform;
}

.wf-stage.animating {
  transition: transform 380ms cubic-bezier(0.22, 1, 0.36, 1);
}

.wf-edges-svg {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: visible;
  z-index: 2;
}

.wf-edge-flow {
  stroke-dasharray: 8 6;
  animation: af-dash-flow 0.95s linear infinite;
}

.wf-edge-warn {
  stroke-dasharray: 6 6;
  animation: af-dash-flow 0.75s linear infinite;
}

/* ================= GROUP FRAMES (FAN-OUT COLUMNS) ================= */
.wf-group {
  position: absolute;
  border-radius: 14px;
  border: 1.5px dashed var(--af-border-strong);
  background: rgba(127, 127, 127, 0.03);
  z-index: 1;
  transition: border-color 220ms ease, background-color 220ms ease, box-shadow 220ms ease;
}

.wf-group.state-active {
  border-color: var(--af-accent-border);
  background: var(--af-accent-soft);
  box-shadow: inset 0 0 24px rgba(91, 140, 255, 0.08);
}

.wf-group.state-warn {
  border-color: var(--af-warn-border);
  background: var(--af-warn-soft);
}

.wf-group.state-done {
  border-color: var(--af-ok-border);
  background: rgba(52, 211, 153, 0.04);
}

.wf-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 8px 12px 4px;
}

.wf-group-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.wf-group-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--af-fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.wf-group-sub {
  font-size: 9.5px;
  color: var(--af-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 110px;
}

/* ================= WORKFLOW NODES ================= */
.wf-node {
  position: absolute;
  z-index: 3;
  border-radius: 11px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface);
  padding: 11px 12px 10px;
  display: flex;
  flex-direction: column;
  gap: 7px;
  cursor: pointer;
  user-select: text;
  box-shadow: var(--af-shadow-sm);
  transition:
    border-color 180ms ease,
    box-shadow 220ms ease,
    transform 180ms ease,
    background-color 180ms ease;
}

.wf-node.kind-placeholder {
  border-style: dashed;
  cursor: default;
  background: var(--af-surface-2);
  opacity: 0.88;
}

.wf-node:not(.kind-placeholder):hover {
  border-color: var(--af-accent-border);
  transform: translateY(-1px);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.16);
}

.wf-node.selected {
  border-color: var(--af-accent);
  box-shadow: 0 0 0 2px var(--af-accent-soft), 0 0 0 1px var(--af-accent);
}

.wf-node.state-done {
  border-color: var(--af-ok-border);
}

.wf-node.state-active {
  border-color: var(--af-accent);
  background: var(--af-surface-2);
  box-shadow:
    0 0 0 1px var(--af-accent-border),
    0 0 22px rgba(91, 140, 255, 0.22);
}

.wf-node.state-active.is-focus-target {
  animation: wf-active-aura 2.2s ease-in-out infinite;
}

.wf-node.state-warn {
  border-color: var(--af-warn);
  background: var(--af-surface-2);
  box-shadow:
    0 0 0 1px var(--af-warn-border),
    0 0 20px rgba(251, 191, 36, 0.2);
}

.wf-node.state-warn.is-focus-target {
  animation: wf-warn-aura 1.8s ease-in-out infinite;
}

/* Top shimmer rail inside each node */
.wf-node-rail {
  position: absolute;
  top: 0;
  left: 10px;
  right: 10px;
  height: 2.5px;
  border-radius: 0 0 4px 4px;
  background: transparent;
  overflow: hidden;
}

.state-done > .wf-node-rail {
  background: var(--af-ok);
}

.state-active > .wf-node-rail {
  background: linear-gradient(
    90deg,
    transparent 0%,
    var(--af-accent) 45%,
    #93c5fd 55%,
    transparent 100%
  );
  background-size: 200% 100%;
  animation: wf-rail-sweep 1.5s linear infinite;
}

.state-warn > .wf-node-rail {
  background: linear-gradient(
    90deg,
    transparent 0%,
    var(--af-warn) 50%,
    transparent 100%
  );
  background-size: 200% 100%;
  animation: wf-rail-sweep 1.2s linear infinite;
}

/* Connection Ports */
.wf-port {
  position: absolute;
  top: 50%;
  width: 9px;
  height: 9px;
  border-radius: 99px;
  background: var(--af-surface);
  border: 2px solid var(--af-border-strong);
  transform: translateY(-50%);
  pointer-events: none;
  z-index: 4;
}

.wf-port-in {
  left: -5px;
}

.wf-port-out {
  right: -5px;
}

.wf-port.port-done {
  border-color: var(--af-ok);
  background: var(--af-ok);
}

.wf-port.port-active {
  border-color: var(--af-accent);
  background: var(--af-accent);
  box-shadow: 0 0 8px var(--af-accent);
}

.wf-port.port-warn {
  border-color: var(--af-warn);
  background: var(--af-warn);
  box-shadow: 0 0 8px var(--af-warn);
}

/* Stage Node Internals */
.stage-card-head {
  display: flex;
  align-items: center;
  gap: 7px;
}

.dag-step-badge {
  width: 20px;
  height: 20px;
  border-radius: 99px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 700;
  background: var(--af-surface-2);
  border: 1px solid var(--af-border-strong);
  color: var(--af-muted);
  flex-shrink: 0;
}

.dag-step-badge.badge-done {
  background: var(--af-ok-soft);
  border-color: var(--af-ok-border);
  color: var(--af-ok);
}

.dag-step-badge.badge-active {
  background: var(--af-accent-soft);
  border-color: var(--af-accent);
  color: var(--af-accent);
}

.dag-step-badge.badge-warn {
  background: var(--af-warn-soft);
  border-color: var(--af-warn);
  color: var(--af-warn);
}

.stage-card-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--af-fg);
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stage-card-sub {
  margin: 0;
  font-size: 10.5px;
  color: var(--af-muted);
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  flex: 1;
}

.placeholder-desc {
  margin: 2px 0 0;
  font-size: 11px;
  color: var(--af-muted);
  line-height: 1.45;
}

.stage-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: auto;
}

.live-status-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 10px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 99px;
  border: 1px solid transparent;
}

.live-status-chip.chip-active {
  background: var(--af-accent-soft);
  border-color: var(--af-accent-border);
  color: var(--af-accent);
}

.live-status-chip.chip-warn {
  background: var(--af-warn-soft);
  border-color: var(--af-warn-border);
  color: var(--af-warn);
}

.live-status-chip.chip-done {
  background: var(--af-ok-soft);
  border-color: var(--af-ok-border);
  color: var(--af-ok);
}

.live-status-chip.chip-idle {
  background: var(--af-surface-2);
  border-color: var(--af-border);
  color: var(--af-muted);
}

.chip-dot {
  width: 6px;
  height: 6px;
  background: var(--af-accent);
  color: var(--af-accent);
}

.dot-warn {
  background: var(--af-warn) !important;
  color: var(--af-warn) !important;
}

/* Department Node Internals */
.dept-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.dept-name-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dept-live-dot {
  width: 6px;
  height: 6px;
  background: var(--af-accent);
  color: var(--af-accent);
  flex-shrink: 0;
}

.dept-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--af-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.step-track {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 4px;
}

.step-pill {
  text-align: center;
  font-size: 10px;
  padding: 2px 3px;
  border-radius: 4px;
  background: var(--af-surface-2);
  color: var(--af-muted);
  transition: background-color 180ms ease, color 180ms ease;
}

.step-done {
  background: var(--af-ok-soft);
  color: var(--af-ok);
}

.step-active {
  background: var(--af-accent-soft);
  color: var(--af-accent);
  font-weight: 600;
  box-shadow: inset 0 0 0 1px var(--af-accent-border);
  animation: wf-step-pulse 1.5s ease-in-out infinite;
}

.step-warn {
  background: var(--af-warn-soft);
  color: var(--af-warn);
  font-weight: 600;
  box-shadow: inset 0 0 0 1px var(--af-warn-border);
}

.dept-metrics {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 2px 6px;
  font-size: 10px;
  color: var(--af-muted);
}

.dept-metric-wide {
  grid-column: span 2;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dept-error {
  margin: 0;
  font-size: 10px;
  color: var(--af-err);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.active-step-pill {
  font-size: 10px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 99px;
  background: var(--af-accent-soft);
  border: 1px solid var(--af-accent-border);
  color: var(--af-accent);
  flex-shrink: 0;
}

.active-step-pill.pill-warn {
  background: var(--af-warn-soft);
  border-color: var(--af-warn-border);
  color: var(--af-warn);
}

/* ================= FLOATING CANVAS CONTROLS ================= */
.wf-controls {
  position: absolute;
  right: 12px;
  bottom: 12px;
  z-index: 8;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 4px;
  border-radius: 9px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.22);
  backdrop-filter: blur(8px);
}

.ctrl-btn {
  border: none;
  background: transparent;
  color: var(--af-fg-secondary);
  font-size: 12px;
  font-weight: 600;
  height: 26px;
  min-width: 26px;
  padding: 0 7px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}

.ctrl-btn:hover {
  background: var(--af-surface-hover);
  color: var(--af-fg);
}

.ctrl-btn.active {
  background: var(--af-accent-soft);
  color: var(--af-accent);
}

.ctrl-pct {
  min-width: 44px;
  font-size: 11px;
  font-weight: 500;
}

.ctrl-text {
  font-size: 11px;
  font-weight: 500;
}

.ctrl-sep {
  width: 1px;
  height: 16px;
  background: var(--af-border-strong);
  margin: 0 2px;
}

.follow-dot {
  width: 6px;
  height: 6px;
  border-radius: 99px;
  background: var(--af-accent);
  animation: wf-dot-blink 1.4s ease-in-out infinite;
}

.wf-hint {
  position: absolute;
  left: 12px;
  bottom: 12px;
  z-index: 6;
  font-size: 10px;
  color: var(--af-muted);
  background: var(--af-surface);
  border: 1px solid var(--af-border);
  border-radius: 6px;
  padding: 3px 8px;
  opacity: 0.85;
  pointer-events: none;
}

/* ================= FACTORY TICKER & STANDARD TIMELINE ================= */
.factory-ticker {
  border-radius: 8px;
  border: 1px solid var(--af-border);
  background: var(--af-bg);
  overflow: hidden;
}

.ticker-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  font-size: 11px;
  cursor: pointer;
}

.ticker-bar:hover {
  background: var(--af-surface-2);
}

.ticker-label {
  font-weight: 600;
  color: var(--af-fg-secondary);
  flex-shrink: 0;
}

.ticker-toggle {
  font-size: 10.5px;
  color: var(--af-accent);
  flex-shrink: 0;
}

.ticker-list {
  padding: 0 8px 8px;
}

.live-timeline-card {
  border-radius: 10px;
  border: 1px solid var(--af-border);
  background: var(--af-bg);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.live-timeline-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.live-timeline-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--af-fg);
}

.live-event-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.live-event-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 7px;
  background: var(--af-surface);
  border: 1px solid var(--af-border);
  font-size: 11px;
}

.ev-seq {
  color: var(--af-muted);
  min-width: 28px;
}

.ev-type {
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--af-accent-soft);
  color: var(--af-accent);
  font-weight: 500;
  flex-shrink: 0;
}

.ev-payload {
  flex: 1;
  color: var(--af-fg-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ev-time {
  color: var(--af-muted);
  flex-shrink: 0;
}

.workshop-placeholder {
  font-size: 12px;
  color: var(--af-muted);
  padding: 10px;
  border-radius: 8px;
  border: 1px dashed var(--af-border-strong);
  text-align: center;
}

/* ================= KEYFRAME ANIMATIONS ================= */
@keyframes wf-shimmer {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(100%);
  }
}

@keyframes wf-rail-sweep {
  0% {
    background-position: 200% 0;
  }
  100% {
    background-position: -200% 0;
  }
}

@keyframes wf-active-aura {
  0%,
  100% {
    box-shadow:
      0 0 0 1px var(--af-accent-border),
      0 0 16px rgba(91, 140, 255, 0.22);
  }
  50% {
    box-shadow:
      0 0 0 3px var(--af-accent-soft),
      0 0 28px rgba(91, 140, 255, 0.38);
  }
}

@keyframes wf-warn-aura {
  0%,
  100% {
    box-shadow:
      0 0 0 1px var(--af-warn-border),
      0 0 14px rgba(251, 191, 36, 0.2);
  }
  50% {
    box-shadow:
      0 0 0 3px var(--af-warn-soft),
      0 0 26px rgba(251, 191, 36, 0.36);
  }
}

@keyframes wf-dot-blink {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.35;
  }
}

@keyframes wf-step-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.65;
  }
}

@media (max-width: 780px) {
  .wf-hint {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .wf-edge-flow,
  .wf-edge-warn,
  .wf-node.state-active.is-focus-target,
  .wf-node.state-warn.is-focus-target,
  .state-active > .wf-node-rail,
  .state-warn > .wf-node-rail,
  .banner-progress-fill.fill-live::after,
  .stepper-pill.state-active .stepper-dot,
  .stepper-pill.state-warn .stepper-dot,
  .step-active,
  .follow-dot {
    animation: none !important;
  }

  .wf-edge-particles {
    display: none;
  }

  .wf-stage.animating {
    transition: none;
  }
}
</style>
