<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { ElMessage, ElMessageBox } from 'element-plus';

import { profilesApi, runsApi } from '@/api/client';
import type {
  FactoryRoutingRole,
  ProfileOption,
  ProjectSummary,
  RunMode,
  RunView,
} from '@/api/types';
import ModelConfigModal from '@/components/ModelConfigModal.vue';
import SafeText from '@/components/SafeText.vue';
import {
  deleteProject,
  deleteProjectRun,
  refreshModelConfig,
  refreshProfiles,
  refreshProjectRuns,
  refreshProjects,
  setDefaultRunMode,
  setModelConfigModalOpen,
  setProjectRoutingSnapshot,
  useWorkspaceStore,
} from '@/stores/workspace';
import { describeError } from '@/utils/errors';
import { formatDateTime } from '@/utils/format';

const route = useRoute();
const router = useRouter();
const workspace = useWorkspaceStore();

const activeTab = ref<'history' | 'models'>('history');
const searchQuery = ref('');
// 每个项目下拉框内当前查看的子面板：历史运行 vs 模型路由
const projectDropdownView = reactive<Record<number, 'runs' | 'routing'>>({});

// 居中模型配置大弹窗开关（与全局 store 同步，支持项目会话内快捷跳转）
const modelModalOpen = computed({
  get: () => workspace.modelConfigModalOpen,
  set: (val: boolean) => setModelConfigModalOpen(val),
});

// 技术选型 AI 解释
const explainingProfileId = ref<string | null>(null);
const profileExplanation = ref('');

const filteredProjects = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return workspace.projects;
  return workspace.projects.filter(
    (p) => p.name.toLowerCase().includes(q) || String(p.id).includes(q),
  );
});

const configuredModelCount = computed(() => {
  const fromApi = workspace.modelConfig?.custom_models;
  if (Array.isArray(fromApi)) {
    return fromApi.length;
  }
  const seen = new Set<string>();
  for (const r of workspace.modelConfig?.roles ?? []) {
    if (!r.model) continue;
    seen.add(`${r.provider}|${r.model}|${r.base_url}|${r.api_key_env}`);
  }
  return seen.size;
});

const configuredBundleCount = computed(
  () => workspace.modelConfig?.bundles?.length ?? 0,
);

function formatFrontendStack(lang: string | null): string {
  if (!lang) return 'Vue 3 + TS';
  const upper = lang.toUpperCase();
  if (upper === 'TS' || upper === 'TYPESCRIPT') return 'Vue 3 + TypeScript';
  if (upper === 'JS' || upper === 'JAVASCRIPT') return 'Vue 3 + JavaScript';
  return `Vue 3 + ${lang}`;
}

function openModelConfigModal(): void {
  modelModalOpen.value = true;
}

function isActiveProject(projectId: number): boolean {
  if (workspace.activeProjectId === projectId) return true;
  if (
    (route.name === 'project-detail' || route.name === 'project-interview') &&
    Number(route.params.id) === projectId
  ) {
    return true;
  }
  return false;
}

function isActiveRun(runId: number): boolean {
  if (route.name === 'run-detail' && Number(route.params.id) === runId) return true;
  if (route.name === 'project-detail' && Number(route.query.run) === runId) return true;
  return false;
}

function runStatusColor(status: string): string {
  if (status === 'SUCCEEDED') return 'var(--af-ok)';
  if (status === 'FAILED') return 'var(--af-err)';
  if (status === 'PAUSED_BUDGET') return 'var(--af-warn)';
  if (status === 'CANCELLED') return 'var(--af-muted)';
  return 'var(--af-accent)';
}

function runStatusShort(status: string): string {
  const map: Record<string, string> = {
    QUEUED: '排队',
    PLANNING: '规划中',
    GENERATING: '组装中',
    VERIFYING: '验收中',
    SUCCEEDED: '已完成',
    FAILED: '失败',
    CANCELLED: '已取消',
    PAUSED_BUDGET: '预算暂停',
  };
  return map[status] ?? status;
}

function getDropdownView(projectId: number): 'runs' | 'routing' {
  return projectDropdownView[projectId] ?? 'runs';
}

async function ensureProjectRoutingSnapshot(projectId: number): Promise<void> {
  if (workspace.projectRoutingSnapshots[projectId]?.roles.length) return;
  if (!workspace.projectRuns[projectId]) {
    await refreshProjectRuns(projectId);
  }
  const latestRun = workspace.projectRuns[projectId]?.[0];
  if (!latestRun || typeof runsApi.factory !== 'function') return;
  try {
    const fd = await runsApi.factory(latestRun.id);
    if (fd.model_routing_snapshot?.length) {
      setProjectRoutingSnapshot(projectId, latestRun.id, fd.model_routing_snapshot);
    }
  } catch {
    // 无工厂路由快照时回退展示全局 A04 模型路由
  }
}

function getProjectRoutingRoles(projectId: number): {
  sourceLabel: string;
  roles: FactoryRoutingRole[];
} {
  const snap = workspace.projectRoutingSnapshots[projectId];
  if (snap && snap.roles.length > 0) {
    return {
      sourceLabel: `运行 #${snap.runId} 快照`,
      roles: snap.roles,
    };
  }
  const globalRoles = (workspace.modelConfig?.roles ?? []).map((r) => ({
    role: r.role,
    provider: r.provider,
    model: r.model,
    base_url_host: r.base_url_host,
    api_key_env: r.api_key_env,
    api_key_present: r.api_key_present,
    enabled: r.enabled,
    supports_tools: r.supports_tools,
  }));
  return {
    sourceLabel: '当前全局 A04 路由',
    roles: globalRoles,
  };
}

function selectDropdownView(projectId: number, view: 'runs' | 'routing'): void {
  projectDropdownView[projectId] = view;
  if (view === 'routing') {
    void ensureProjectRoutingSnapshot(projectId);
  }
}

async function toggleProjectRuns(project: ProjectSummary): Promise<void> {
  const next = !workspace.expandedProjectIds[project.id];
  workspace.expandedProjectIds[project.id] = next;
  if (next && !workspace.projectRuns[project.id]) {
    await refreshProjectRuns(project.id);
  }
}

function openProjectChat(project: ProjectSummary): void {
  void router.push({
    name: 'project-detail',
    params: { id: String(project.id) },
    query: { view: 'chat' },
  });
}

function isActiveProjectChat(projectId: number): boolean {
  return (
    route.name === 'project-detail' &&
    Number(route.params.id) === projectId &&
    !route.query.run &&
    route.query.view !== 'flowchart'
  );
}

const deletingProjectId = ref<number | null>(null);
const deletingRunId = ref<number | null>(null);

async function onDeleteRun(project: ProjectSummary, run: RunView): Promise<void> {
  if (deletingRunId.value !== null) return;
  try {
    await ElMessageBox.confirm(
      `确定要删除项目「${project.name}」的历史进程 #${run.id}（${runStatusShort(run.status)}）吗？删除后将永久移除该次运行的任务、事件与工厂泳道记录，且无法恢复。`,
      '删除历史进程',
      {
        confirmButtonText: '确认删除',
        cancelButtonText: '取消',
        type: 'warning',
        center: true,
        confirmButtonClass: 'el-button--danger',
      },
    );
  } catch {
    return;
  }

  deletingRunId.value = run.id;
  try {
    const viewingDeletedRun = isActiveRun(run.id);
    const viewingSameProject =
      route.name === 'project-detail' && Number(route.params.id) === project.id;
    await deleteProjectRun(project.id, run.id);
    ElMessage.success(`已删除历史进程 #${run.id}`);

    const remaining = workspace.projectRuns[project.id] ?? [];
    if (viewingDeletedRun) {
      if (remaining.length > 0) {
        await router.push({
          name: 'project-detail',
          params: { id: String(project.id) },
          query: { run: String(remaining[0].id), view: 'flowchart' },
        });
      } else {
        await router.push({
          name: 'project-detail',
          params: { id: String(project.id) },
          query: { view: 'chat' },
        });
      }
    } else if (viewingSameProject && remaining.length === 0 && route.query.view === 'flowchart') {
      await router.push({
        name: 'project-detail',
        params: { id: String(project.id) },
        query: { view: 'chat' },
      });
    }
  } catch (error) {
    ElMessage.error(describeError(error).message);
  } finally {
    deletingRunId.value = null;
  }
}

async function onDeleteProject(project: ProjectSummary): Promise<void> {
  if (deletingProjectId.value !== null) return;
  try {
    await ElMessageBox.confirm(
      `确定要删除项目「${project.name}」吗？删除后将永久移除该项目的规格草稿与历史运行记录，且无法恢复。`,
      '删除项目警告',
      {
        confirmButtonText: '确认删除',
        cancelButtonText: '取消',
        type: 'warning',
        confirmButtonClass: 'el-button--danger',
      },
    );
  } catch {
    return;
  }

  deletingProjectId.value = project.id;
  try {
    const viewingDeleted =
      workspace.activeProjectId === project.id ||
      ((route.name === 'project-detail' || route.name === 'project-interview') &&
        Number(route.params.id) === project.id);
    await deleteProject(project.id);
    ElMessage.success(`已删除项目「${project.name}」`);
    if (viewingDeleted) {
      await router.push({ name: 'projects' });
    }
  } catch (error) {
    ElMessage.error(describeError(error).message);
  } finally {
    deletingProjectId.value = null;
  }
}

function openRun(projectId: number, runId: number): void {
  void router.push({
    name: 'project-detail',
    params: { id: String(projectId) },
    query: { run: String(runId), view: 'flowchart' },
  });
}

function goNewProject(): void {
  void router.push({ name: 'project-new' });
}

function onModeChange(mode: RunMode): void {
  setDefaultRunMode(mode);
}

async function onExplainProfile(option: ProfileOption): Promise<void> {
  const targetProjectId = workspace.activeProjectId ?? workspace.projects[0]?.id;
  if (!targetProjectId) {
    ElMessage.warning('请先创建项目后再获取 AI 选型解释');
    return;
  }
  explainingProfileId.value = option.profile_id;
  try {
    const res = await profilesApi.explain(targetProjectId, option.profile_id);
    profileExplanation.value = `${option.profile_id}: ${res.explanation}`;
  } catch (error) {
    ElMessage.error(describeError(error).message);
  } finally {
    explainingProfileId.value = null;
  }
}

watch(
  () => workspace.activeProjectId,
  (pid) => {
    if (pid) {
      workspace.expandedProjectIds[pid] = true;
      void refreshProjectRuns(pid);
    }
  },
);

onMounted(() => {
  void Promise.all([refreshProjects(), refreshModelConfig(), refreshProfiles()]);
});
</script>

<template>
  <aside class="wb-sidebar" data-testid="workbench-sidebar">
    <!-- Top Segmented Switcher + New Project CTA -->
    <div class="sb-top">
      <div class="sb-segment" role="tablist" aria-label="侧边栏导航">
        <button
          type="button"
          class="sb-seg-btn"
          :class="{ active: activeTab === 'history' }"
          data-testid="sidebar-tab-history"
          @click="activeTab = 'history'"
        >
          历史记录
        </button>
        <button
          type="button"
          class="sb-seg-btn"
          :class="{ active: activeTab === 'models' }"
          data-testid="sidebar-tab-models"
          @click="activeTab = 'models'"
        >
          工具配置
        </button>
      </div>

      <button type="button" class="sb-new-btn" data-testid="sidebar-new-project" @click="goNewProject">
        <svg class="sb-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
        <span>新建项目</span>
      </button>
    </div>

    <!-- TAB 1: HISTORY (Projects + Expandable Runs) -->
    <div v-show="activeTab === 'history'" class="sb-body af-scroll" data-testid="sidebar-history-panel">
      <div class="sb-search-wrap">
        <svg class="sb-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="11" cy="11" r="8" />
          <line x1="21" y1="21" x2="16.65" y2="16.65" />
        </svg>
        <input
          v-model="searchQuery"
          type="text"
          class="sb-search-input"
          placeholder="搜索项目..."
          aria-label="搜索项目"
        />
      </div>

      <div class="sb-section-head">
        <span>历史项目</span>
        <span class="af-mono">{{ filteredProjects.length }}</span>
      </div>

      <div v-if="workspace.projectsLoading && !workspace.projects.length" class="sb-empty">
        加载项目中...
      </div>
      <div v-else-if="!filteredProjects.length" class="sb-empty">
        暂无匹配项目，点击上方新建开始
      </div>

      <div v-else class="sb-project-list">
        <div
          v-for="project in filteredProjects"
          :key="project.id"
          class="sb-project-card"
          :class="{ active: isActiveProject(project.id) }"
        >
          <div class="sb-project-row" :data-testid="`project-row-${project.id}`">
            <button
              type="button"
              class="sb-expand-btn"
              :aria-label="workspace.expandedProjectIds[project.id] ? '收起项目历史' : '展开项目历史'"
              @click.stop="toggleProjectRuns(project)"
            >
              <svg
                class="sb-chevron"
                :class="{ rotated: workspace.expandedProjectIds[project.id] }"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
              >
                <polyline points="9 18 15 12 9 6" />
              </svg>
            </button>
            <button
              type="button"
              class="sb-project-main"
              :data-testid="`project-toggle-${project.id}`"
              @click="toggleProjectRuns(project)"
            >
              <span class="sb-project-name">{{ project.name }}</span>
              <span class="sb-project-time af-mono">{{ formatDateTime(project.created_at).slice(5) }}</span>
            </button>
            <div class="sb-row-trailing">
              <span
                class="sb-status-pill"
                :class="project.active_spec_id === null ? 'pill-draft' : 'pill-frozen'"
              >
                {{ project.active_spec_id === null ? '草稿' : '已冻结' }}
              </span>
              <button
                type="button"
                class="sb-delete-btn"
                :disabled="deletingProjectId === project.id"
                :aria-label="`删除项目 ${project.name}`"
                title="删除项目"
                :data-testid="`delete-project-${project.id}`"
                @click.stop="onDeleteProject(project)"
              >
                <svg class="sb-trash-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="3 6 5 6 21 6" />
                  <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                  <path d="M10 11v6" />
                  <path d="M14 11v6" />
                  <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                </svg>
              </button>
            </div>
          </div>

          <!-- Nested Dropdown: Historical Runs & Model Routing Snapshot -->
          <div
            v-if="workspace.expandedProjectIds[project.id]"
            class="sb-runs-list"
            :data-testid="`project-dropdown-${project.id}`"
          >
            <div class="sb-sub-tabs">
              <button
                type="button"
                class="sb-sub-tab"
                :class="{ active: getDropdownView(project.id) === 'runs' }"
                :data-testid="`project-subtab-runs-${project.id}`"
                @click.stop="selectDropdownView(project.id, 'runs')"
              >
                历史进程 ({{ workspace.projectRuns[project.id]?.length ?? 0 }})
              </button>
              <button
                type="button"
                class="sb-sub-tab"
                :class="{ active: getDropdownView(project.id) === 'routing' }"
                :data-testid="`project-subtab-routing-${project.id}`"
                @click.stop="selectDropdownView(project.id, 'routing')"
              >
                模型路由
              </button>
            </div>

            <!-- Sub-tab 1: Historical Chat & Runs -->
            <template v-if="getDropdownView(project.id) === 'runs'">
              <button
                type="button"
                class="sb-run-item sb-chat-entry"
                :class="{ active: isActiveProjectChat(project.id) }"
                :data-testid="`project-chat-entry-${project.id}`"
                @click="openProjectChat(project)"
              >
                <span class="sb-run-dot" style="background: var(--af-accent);" />
                <span class="sb-run-id">需求对话与规格</span>
                <span class="sb-run-status">{{ project.active_spec_id === null ? '草稿' : '已冻结' }}</span>
              </button>

              <div
                v-if="!(workspace.projectRuns[project.id]?.length)"
                class="sb-run-empty"
              >
                尚无构建运行记录
              </div>
              <div
                v-for="run in workspace.projectRuns[project.id] ?? []"
                :key="run.id"
                role="button"
                tabindex="0"
                class="sb-run-item"
                :class="{ active: isActiveRun(run.id) }"
                :data-testid="`project-run-entry-${run.id}`"
                @click="openRun(project.id, run.id)"
                @keydown.enter.prevent="openRun(project.id, run.id)"
              >
                <span
                  class="sb-run-dot"
                  :style="{ background: runStatusColor(run.status) }"
                />
                <span class="af-mono sb-run-id">#{{ run.id }}</span>
                <span class="sb-run-status-slot" @click.stop>
                  <span class="sb-run-status-text">{{ runStatusShort(run.status) }}</span>
                  <button
                    type="button"
                    class="sb-run-delete-btn"
                    :disabled="deletingRunId === run.id"
                    :title="`删除历史进程 #${run.id}`"
                    :aria-label="`删除历史进程 #${run.id}`"
                    :data-testid="`delete-run-${run.id}`"
                    @click.stop="onDeleteRun(project, run)"
                  >
                    <svg
                      class="sb-trash-icon"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <polyline points="3 6 5 6 21 6" />
                      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                      <path d="M10 11v6" />
                      <path d="M14 11v6" />
                      <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                    </svg>
                  </button>
                </span>
              </div>
            </template>

            <!-- Sub-tab 2: Per-Project Model Routing Snapshot -->
            <div
              v-else
              class="sb-routing-box"
              :data-testid="`project-routing-panel-${project.id}`"
            >
              <div class="sb-routing-head">
                <span class="af-mono sb-routing-src">{{ getProjectRoutingRoles(project.id).sourceLabel }}</span>
                <button
                  type="button"
                  class="sb-link-btn"
                  @click.stop="openModelConfigModal"
                >
                  去编辑
                </button>
              </div>
              <div
                v-if="!getProjectRoutingRoles(project.id).roles.length"
                class="sb-run-empty"
              >
                暂无路由信息
              </div>
              <div
                v-for="role in getProjectRoutingRoles(project.id).roles"
                :key="`${project.id}-${role.role}`"
                class="sb-routing-row"
              >
                <span
                  class="sb-key-dot"
                  :class="role.api_key_present ? 'dot-ok' : 'dot-warn'"
                  :title="`${role.api_key_env}: ${role.api_key_present ? '已注入' : '未注入'}`"
                />
                <span class="af-mono sb-routing-role">{{ role.role }}</span>
                <span class="af-mono sb-routing-model" :title="`${role.model} @ ${role.base_url_host}`">
                  {{ role.model }}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- TAB 2: TOOL CONFIGURATION (Model Config at Top + Default Run Mode + Tech Profiles) -->
    <div v-show="activeTab === 'models'" class="sb-body af-scroll" data-testid="sidebar-model-config">
      <!-- Model Config Modal Trigger (Top-most for novice discoverability) -->
      <div class="sb-card sb-model-entry-card" data-testid="sidebar-model-entry-card">
        <div class="sb-card-head">
          <span class="sb-card-title">模型配置</span>
          <span class="sb-muted-tag af-mono">
            {{ configuredModelCount }} 模型{{ configuredBundleCount ? ` · ${configuredBundleCount} 搭配` : '' }}
          </span>
        </div>
        <p class="sb-hint">
          配置 BASE_URL 与 API_KEY 自动拉取模型，并管理整套角色模型搭配方案。
        </p>
        <button
          type="button"
          class="sb-model-config-btn"
          data-testid="open-model-config-btn"
          @click="openModelConfigModal"
        >
          <svg class="sb-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
          <span>模型配置</span>
        </button>
      </div>

      <!-- Default Run Mode -->
      <div class="sb-card">
        <div class="sb-card-head">
          <span class="sb-card-title">默认模式</span>
        </div>
        <div class="sb-mode-toggle">
          <button
            type="button"
            class="sb-mode-btn"
            :class="{ active: workspace.defaultRunMode === 'standard' }"
            @click="onModeChange('standard')"
          >
            标准装配
          </button>
          <button
            type="button"
            class="sb-mode-btn"
            :class="{ active: workspace.defaultRunMode === 'factory' }"
            @click="onModeChange('factory')"
          >
            异步工厂
          </button>
        </div>
      </div>

      <!-- Existing Technical Profiles -->
      <div class="sb-card" data-testid="sidebar-tech-profiles">
        <div class="sb-card-head">
          <span class="sb-card-title">已有技术选型</span>
          <button
            type="button"
            class="sb-link-btn"
            @click="router.push({ name: 'profiles' })"
          >
            全部组合 →
          </button>
        </div>
        <div v-if="workspace.profiles.length" class="sb-profile-list">
          <div
            v-for="opt in workspace.profiles"
            :key="`${opt.profile_id}@${opt.profile_version}`"
            class="sb-profile-item"
          >
            <div class="sb-profile-top">
              <span class="af-mono sb-profile-id">{{ opt.profile_id }}@{{ opt.profile_version }}</span>
              <span v-if="opt.recommended" class="sb-ok-badge">推荐</span>
            </div>
            <div class="sb-profile-tags">
              <span class="sb-tech-tag">{{ formatFrontendStack(opt.frontend_language) }}</span>
              <span class="sb-tech-tag">Spring Boot + {{ opt.orm ?? 'MyBatis-Plus' }}</span>
            </div>
            <p v-if="opt.notes.length" class="sb-profile-note">{{ opt.notes[0] }}</p>
            <button
              type="button"
              class="sb-link-btn"
              :disabled="explainingProfileId === opt.profile_id"
              @click="onExplainProfile(opt)"
            >
              {{ explainingProfileId === opt.profile_id ? '生成解释中...' : 'AI 通俗解释' }}
            </button>
          </div>
        </div>
        <div v-else class="sb-profile-list">
          <div class="sb-profile-item">
            <div class="sb-profile-top">
              <span class="af-mono sb-profile-id">demo-ts-mp@0.3</span>
              <span class="sb-ok-badge">推荐</span>
            </div>
            <div class="sb-profile-tags">
              <span class="sb-tech-tag">Vue 3 + TypeScript</span>
              <span class="sb-tech-tag">Spring Boot + MyBatis-Plus</span>
            </div>
          </div>
          <div class="sb-profile-item">
            <div class="sb-profile-top">
              <span class="af-mono sb-profile-id">demo-js-mp@0.1</span>
            </div>
            <div class="sb-profile-tags">
              <span class="sb-tech-tag">Vue 3 + JavaScript</span>
              <span class="sb-tech-tag">Spring Boot + MyBatis-Plus</span>
            </div>
          </div>
          <div class="sb-profile-item">
            <div class="sb-profile-top">
              <span class="af-mono sb-profile-id">demo-ts-mb@0.1</span>
            </div>
            <div class="sb-profile-tags">
              <span class="sb-tech-tag">Vue 3 + TypeScript</span>
              <span class="sb-tech-tag">Spring Boot + MyBatis</span>
            </div>
          </div>
        </div>
        <div v-if="profileExplanation" class="sb-explain-box">
          <SafeText :text="profileExplanation" />
        </div>
      </div>
    </div>

    <!-- Centered Large Model Configuration Modal -->
    <ModelConfigModal v-model="modelModalOpen" />
  </aside>
</template>

<style scoped>
.wb-sidebar {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  background: var(--af-sidebar);
  overflow: hidden;
}

.sb-top {
  padding: 10px;
  border-bottom: 1px solid var(--af-border);
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex-shrink: 0;
}

.sb-segment {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--af-surface);
  border: 1px solid var(--af-border);
}

.sb-seg-btn {
  border: none;
  background: transparent;
  color: var(--af-muted);
  font-size: 12px;
  font-weight: 500;
  padding: 5px 8px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}

.sb-seg-btn.active {
  background: var(--af-surface-2);
  color: var(--af-fg);
}

.sb-new-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  border-radius: 8px;
  border: 1px solid var(--af-btn-primary-bg);
  background: var(--af-btn-primary-bg);
  color: var(--af-btn-primary-fg);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 140ms ease;
}

.sb-new-btn:hover {
  background: var(--af-btn-primary-hover);
}

.sb-icon {
  width: 14px;
  height: 14px;
}

.sb-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.sb-search-wrap {
  position: relative;
}

.sb-search-icon {
  position: absolute;
  left: 9px;
  top: 50%;
  transform: translateY(-50%);
  width: 13px;
  height: 13px;
  color: var(--af-muted);
  pointer-events: none;
}

.sb-search-input {
  width: 100%;
  height: 30px;
  padding: 0 8px 0 28px;
  border-radius: 7px;
  border: 1px solid var(--af-border);
  background: var(--af-surface);
  color: var(--af-fg);
  font-size: 12px;
  outline: none;
}

.sb-search-input:focus {
  border-color: var(--af-accent-border);
}

.sb-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  font-weight: 600;
  color: var(--af-muted);
  padding: 0 2px;
  letter-spacing: 0.02em;
}

.sb-empty {
  font-size: 12px;
  color: var(--af-muted);
  padding: 14px 8px;
  text-align: center;
}

.sb-project-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.sb-project-card {
  border-radius: 9px;
  border: 1px solid var(--af-border);
  background: transparent;
  padding: 6px;
  transition: border-color 140ms ease, background 140ms ease;
}

.sb-project-card:hover {
  background: var(--af-surface);
}

.sb-project-card.active {
  background: var(--af-surface);
  border-color: var(--af-accent-border);
}

.sb-project-row {
  display: flex;
  align-items: center;
  gap: 4px;
}

.sb-expand-btn {
  width: 20px;
  height: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--af-muted);
  cursor: pointer;
  flex-shrink: 0;
  border-radius: 4px;
}

.sb-expand-btn:hover {
  background: var(--af-surface-2);
  color: var(--af-fg);
}

.sb-chevron {
  width: 12px;
  height: 12px;
  transition: transform 140ms ease;
}

.sb-chevron.rotated {
  transform: rotate(90deg);
}

.sb-project-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  border: none;
  background: transparent;
  color: var(--af-fg);
  padding: 2px 4px;
  cursor: pointer;
  text-align: left;
}

.sb-project-name {
  max-width: 100%;
  font-size: 12.5px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-project-time {
  font-size: 10px;
  color: var(--af-muted);
  line-height: 1.2;
}

.sb-row-trailing {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  height: 22px;
  flex-shrink: 0;
}

.sb-status-pill {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 99px;
  flex-shrink: 0;
  font-weight: 500;
}

.sb-delete-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--af-muted);
  opacity: 0.4;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease, opacity 120ms ease;
}

.sb-project-row:hover .sb-delete-btn,
.sb-project-row:focus-within .sb-delete-btn,
.sb-project-card.active .sb-delete-btn {
  opacity: 1;
}

.sb-delete-btn:hover {
  background: var(--af-err-soft);
  color: var(--af-err);
}

.sb-delete-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.sb-trash-icon {
  width: 13px;
  height: 13px;
}

.pill-draft {
  background: var(--af-surface-2);
  color: var(--af-muted);
}

.pill-frozen {
  background: var(--af-ok-soft);
  color: var(--af-ok);
}

.sb-runs-list {
  margin-top: 6px;
  padding-top: 6px;
  padding-left: 8px;
  border-top: 1px solid var(--af-border);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.sb-sub-tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  padding: 2px;
  border-radius: 6px;
  background: var(--af-bg);
  border: 1px solid var(--af-border);
}

.sb-sub-tab {
  border: none;
  background: transparent;
  color: var(--af-muted);
  font-size: 10.5px;
  font-weight: 500;
  padding: 3px 4px;
  border-radius: 4px;
  cursor: pointer;
}

.sb-sub-tab.active {
  background: var(--af-surface-2);
  color: var(--af-fg);
}

.sb-routing-box {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px 2px;
}

.sb-routing-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 0 2px 2px;
}

.sb-routing-src {
  font-size: 10px;
  color: var(--af-muted);
}

.sb-routing-row {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 3px 5px;
  border-radius: 5px;
  background: var(--af-surface-2);
  font-size: 10.5px;
}

.sb-routing-role {
  color: var(--af-muted);
  flex-shrink: 0;
}

.sb-routing-model {
  color: var(--af-fg);
  margin-left: auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-run-empty {
  font-size: 11px;
  color: var(--af-muted);
  padding: 2px 6px;
}

.sb-run-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  border: none;
  background: transparent;
  color: var(--af-fg-secondary);
  font-size: 11.5px;
  padding: 4px 6px;
  border-radius: 6px;
  cursor: pointer;
  text-align: left;
}

.sb-run-item:hover {
  background: var(--af-surface-2);
}

.sb-run-item.active {
  background: var(--af-accent-soft);
  color: var(--af-fg);
}

.sb-run-dot {
  width: 6px;
  height: 6px;
  border-radius: 99px;
  flex-shrink: 0;
}

.sb-run-id {
  font-weight: 600;
}

.sb-run-status {
  color: var(--af-muted);
  margin-left: auto;
  font-size: 11px;
}

.sb-run-status-slot {
  position: relative;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  min-width: 44px;
  height: 20px;
  flex-shrink: 0;
}

.sb-run-status-text {
  color: var(--af-muted);
  font-size: 11px;
  line-height: 1;
  transition: opacity 120ms ease;
}

.sb-run-delete-btn {
  position: absolute;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  width: 22px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 5px;
  background: var(--af-err-soft);
  color: var(--af-err);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transition: opacity 120ms ease, background-color 120ms ease, transform 120ms ease;
}

.sb-run-status-slot:hover .sb-run-status-text,
.sb-run-status-slot:focus-within .sb-run-status-text {
  opacity: 0;
}

.sb-run-status-slot:hover .sb-run-delete-btn,
.sb-run-status-slot:focus-within .sb-run-delete-btn {
  opacity: 1;
  pointer-events: auto;
}

.sb-run-delete-btn:hover:not(:disabled) {
  background: var(--af-err);
  color: #ffffff;
}

.sb-run-delete-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.sb-card {
  border-radius: 9px;
  border: 1px solid var(--af-border);
  background: var(--af-surface);
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.sb-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.sb-card-title {
  font-size: 12px;
  font-weight: 600;
}

.sb-muted-tag {
  font-size: 10.5px;
  color: var(--af-muted);
}

.sb-mode-toggle {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 3px;
  padding: 2px;
  border-radius: 7px;
  background: var(--af-surface-2);
  border: 1px solid var(--af-border);
}

.sb-mode-btn {
  border: none;
  background: transparent;
  color: var(--af-muted);
  font-size: 11.5px;
  font-weight: 500;
  padding: 4px 6px;
  border-radius: 5px;
  cursor: pointer;
}

.sb-mode-btn.active {
  background: var(--af-surface);
  color: var(--af-fg);
}

.sb-hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--af-muted);
}

.sb-link-btn {
  border: none;
  background: transparent;
  color: var(--af-accent);
  font-size: 11px;
  cursor: pointer;
  padding: 0;
  text-align: left;
}

.sb-link-btn:hover {
  text-decoration: underline;
}

.sb-profile-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.sb-profile-item {
  padding: 8px 9px;
  border-radius: 7px;
  background: var(--af-surface-2);
  border: 1px solid var(--af-border);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.sb-profile-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}

.sb-profile-id {
  font-size: 11.5px;
  font-weight: 600;
}

.sb-ok-badge {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--af-ok-soft);
  color: var(--af-ok);
}

.sb-profile-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.sb-tech-tag {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--af-surface);
  border: 1px solid var(--af-border);
  color: var(--af-fg-secondary);
}

.sb-profile-note {
  margin: 0;
  font-size: 11px;
  line-height: 1.45;
  color: var(--af-muted);
}

.sb-explain-box {
  font-size: 11.5px;
  padding: 8px;
  border-radius: 7px;
  background: var(--af-surface-2);
  border: 1px solid var(--af-accent-border);
  color: var(--af-fg-secondary);
}

.sb-model-config-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  width: 100%;
  height: 34px;
  border-radius: 8px;
  border: 1px solid var(--af-btn-primary-bg);
  background: var(--af-btn-primary-bg);
  color: var(--af-btn-primary-fg);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 140ms ease;
}

.sb-model-config-btn:hover {
  background: var(--af-btn-primary-hover);
}

.sb-key-dot {
  width: 7px;
  height: 7px;
  border-radius: 99px;
  flex-shrink: 0;
}

.dot-ok {
  background: var(--af-ok);
}

.dot-warn {
  background: var(--af-warn);
}
</style>
