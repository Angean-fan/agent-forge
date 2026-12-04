<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';

import { ElMessage } from 'element-plus';

import type {
  CustomModelPreset,
  ModelBundleView,
  ModelRoleConfig,
  ModelRoleUpdateItem,
  ProjectModelRoutingUpdatePayload,
  ProjectModelRoutingView,
} from '@/api/types';
import {
  refreshModelConfig,
  refreshProjectModelRouting,
  saveModelBundle,
  saveProjectModelRouting,
  setModelConfigModalOpen,
  setProjectRoutingSnapshot,
  useWorkspaceStore,
} from '@/stores/workspace';
import { describeError } from '@/utils/errors';

const props = withDefaults(
  defineProps<{
    /** 传入正整数时直接读写对应项目；留空或 null 时进入新建项目草稿模式（通过 v-model:draftRouting 同步）。 */
    projectId?: number | null;
    draftRouting?: ProjectModelRoutingUpdatePayload | null;
    teleported?: boolean;
  }>(),
  {
    projectId: null,
    draftRouting: null,
    teleported: true,
  },
);

const emit = defineEmits<{
  'update:draftRouting': [value: ProjectModelRoutingUpdatePayload];
}>();

const workspace = useWorkspaceStore();

const TOOL_REQUIRED_ROLES = new Set(['coding', 'complex_repair', 'dept_coder', 'dept_tester']);
const INHERIT_VALUE = '__inherit__';

const modalOpen = ref(false);
const saving = ref(false);
const errorMessage = ref('');
const showSaveBundle = ref(false);
const bundleNameInput = ref('');
const savingBundle = ref(false);

const isDraftMode = computed(() => !(typeof props.projectId === 'number' && props.projectId > 0));

const bundles = computed<ModelBundleView[]>(() => workspace.modelConfig?.bundles ?? []);

const customModels = computed<CustomModelPreset[]>(() => {
  const fromApi = workspace.modelConfig?.custom_models;
  if (Array.isArray(fromApi)) {
    return fromApi;
  }
  return [];
});

function buildDraftRoutingView(): ProjectModelRoutingView {
  const draftVal = props.draftRouting;
  const globalRoles = workspace.modelConfig?.roles ?? [];
  const rawBundleId = draftVal?.bundle_id ?? null;
  const matchedBundle = rawBundleId ? bundles.value.find((b) => b.id === rawBundleId) ?? null : null;

  const overridesMap: Record<string, ModelRoleConfig> = {};
  for (const item of draftVal?.role_overrides ?? []) {
    const baseRole = globalRoles.find((r) => r.role === item.role);
    let host = '';
    try {
      host = new URL(item.base_url).hostname;
    } catch {
      host = '';
    }
    overridesMap[item.role] = {
      role: item.role,
      label: baseRole?.label ?? item.role,
      provider: item.provider,
      model: item.model,
      base_url: item.base_url,
      base_url_host: host,
      api_key_env: item.api_key_env,
      api_key_present: true,
      enabled: true,
      supports_tools: item.supports_tools,
      max_output_tokens: item.max_output_tokens ?? 8192,
      timeout_seconds: item.timeout_seconds ?? 180,
      source: 'project',
    };
  }

  const effectiveRoles: ModelRoleConfig[] = globalRoles.map((baseRole) => {
    if (overridesMap[baseRole.role]) {
      return overridesMap[baseRole.role];
    }
    if (matchedBundle && matchedBundle.roles[baseRole.role]) {
      return { ...matchedBundle.roles[baseRole.role], source: 'bundle' };
    }
    return baseRole;
  });

  const overrideCount = Object.keys(overridesMap).length;
  return {
    project_id: 0,
    bundle_id: matchedBundle?.id ?? null,
    bundle_name: matchedBundle?.name ?? null,
    is_custom: Boolean(matchedBundle || overrideCount > 0),
    override_count: overrideCount,
    role_overrides: overridesMap,
    effective_roles: effectiveRoles,
  };
}

const routing = computed<ProjectModelRoutingView | null>(() => {
  if (isDraftMode.value) {
    return buildDraftRoutingView();
  }
  return workspace.projectModelRoutings[props.projectId as number] ?? null;
});

const effectiveRoles = computed<ModelRoleConfig[]>(
  () => routing.value?.effective_roles ?? workspace.modelConfig?.roles ?? [],
);

const activeBundle = computed<ModelBundleView | null>(() => {
  const bid = routing.value?.bundle_id;
  if (!bid) return null;
  return bundles.value.find((b) => b.id === bid) ?? null;
});

const triggerLabel = computed(() => {
  const current = routing.value;
  if (!current || !current.is_custom) {
    return '全局默认';
  }
  if (current.bundle_name && current.override_count > 0) {
    return `${current.bundle_name} +${current.override_count}`;
  }
  if (current.bundle_name) {
    return current.bundle_name;
  }
  return `项目专用 (${current.override_count})`;
});

function normalizeUrl(url: string): string {
  return (url || '').trim().replace(/\/+$/, '');
}

function roleToUpdateItem(role: ModelRoleConfig): ModelRoleUpdateItem {
  return {
    role: role.role,
    provider: role.provider,
    model: role.model,
    base_url: role.base_url,
    api_key_env: role.api_key_env,
    enabled: true,
    supports_tools: role.supports_tools,
    max_output_tokens: role.max_output_tokens ?? 8192,
    timeout_seconds: role.timeout_seconds ?? 180,
  };
}

function isPresetIncompatibleForRole(role: ModelRoleConfig, preset: CustomModelPreset): boolean {
  return TOOL_REQUIRED_ROLES.has(role.role) && !preset.supports_tools;
}

function inheritedModelName(roleName: string): string {
  const bundle = activeBundle.value;
  if (bundle && bundle.roles[roleName]) {
    return bundle.roles[roleName].model;
  }
  const globalRole = (workspace.modelConfig?.roles ?? []).find((r) => r.role === roleName);
  return globalRole?.model ?? '默认';
}

function selectedValueForRole(role: ModelRoleConfig): string {
  const override = routing.value?.role_overrides?.[role.role];
  if (!override) {
    return INHERIT_VALUE;
  }
  const ovUrl = normalizeUrl(override.base_url);
  const found = customModels.value.find(
    (p) =>
      p.provider === override.provider &&
      p.model === override.model &&
      normalizeUrl(p.base_url) === ovUrl &&
      p.api_key_env === override.api_key_env,
  );
  return found?.id ?? '';
}

function syncSidebarRoutingPreview(view: ProjectModelRoutingView): void {
  if (isDraftMode.value || !props.projectId) return;
  setProjectRoutingSnapshot(
    props.projectId,
    0,
    view.effective_roles.map((r) => ({
      role: r.role,
      provider: r.provider,
      model: r.model,
      base_url_host: r.base_url_host,
      api_key_env: r.api_key_env,
      api_key_present: r.api_key_present,
      enabled: true,
      supports_tools: r.supports_tools,
    })),
  );
}

async function openPicker(): Promise<void> {
  modalOpen.value = true;
  errorMessage.value = '';
  const tasks: Promise<unknown>[] = [];
  if (!isDraftMode.value && props.projectId) {
    tasks.push(refreshProjectModelRouting(props.projectId));
  }
  if (!workspace.modelConfig) {
    tasks.push(refreshModelConfig());
  }
  if (tasks.length) {
    await Promise.all(tasks);
  }
}

function closePicker(): void {
  modalOpen.value = false;
  showSaveBundle.value = false;
  bundleNameInput.value = '';
  errorMessage.value = '';
}

function openGlobalModelLibrary(): void {
  closePicker();
  setModelConfigModalOpen(true);
}

async function onSelectBundle(bundleId: string | null): Promise<void> {
  if (saving.value) return;
  errorMessage.value = '';
  if (isDraftMode.value) {
    emit('update:draftRouting', {
      bundle_id: bundleId,
      role_overrides: [],
    });
    const matched = bundleId ? bundles.value.find((b) => b.id === bundleId) : null;
    ElMessage.success(
      `新项目已选用 ${matched ? `方案「${matched.name}」` : '全局默认搭配'}`,
    );
    return;
  }

  saving.value = true;
  try {
    const updated = await saveProjectModelRouting(props.projectId as number, {
      bundle_id: bundleId,
      role_overrides: [],
    });
    syncSidebarRoutingPreview(updated);
    const label = updated.bundle_name ? `方案「${updated.bundle_name}」` : '全局默认搭配';
    ElMessage.success(`当前项目已切换为 ${label}`);
  } catch (error) {
    errorMessage.value = describeError(error).message;
  } finally {
    saving.value = false;
  }
}

async function onChangeRoleModel(role: ModelRoleConfig, value: string): Promise<void> {
  if (saving.value) return;
  const currentOverrides = routing.value?.role_overrides ?? {};
  const nextOverridesMap: Record<string, ModelRoleUpdateItem> = {};
  for (const [k, v] of Object.entries(currentOverrides)) {
    nextOverridesMap[k] = roleToUpdateItem(v);
  }

  let toastText = '';
  if (value === INHERIT_VALUE) {
    delete nextOverridesMap[role.role];
    toastText = `「${role.label}」已恢复跟随${routing.value?.bundle_name ? `方案「${routing.value.bundle_name}」` : '全局默认'}`;
  } else {
    const preset = customModels.value.find((p) => p.id === value);
    if (!preset) return;
    if (isPresetIncompatibleForRole(role, preset)) {
      errorMessage.value = `角色「${role.label}」必须使用支持工具调用的模型。`;
      return;
    }
    nextOverridesMap[role.role] = {
      role: role.role,
      provider: preset.provider,
      model: preset.model,
      base_url: preset.base_url,
      api_key_env: preset.api_key_env,
      enabled: true,
      supports_tools: preset.supports_tools,
      max_output_tokens: preset.max_output_tokens ?? role.max_output_tokens ?? 8192,
      timeout_seconds: preset.timeout_seconds ?? role.timeout_seconds ?? 180,
    };
    toastText = `本项目「${role.label}」已切换为 ${preset.name}`;
  }

  errorMessage.value = '';
  const nextPayload: ProjectModelRoutingUpdatePayload = {
    bundle_id: routing.value?.bundle_id ?? null,
    role_overrides: Object.values(nextOverridesMap),
  };

  if (isDraftMode.value) {
    emit('update:draftRouting', nextPayload);
    ElMessage.success(toastText);
    return;
  }

  saving.value = true;
  try {
    const updated = await saveProjectModelRouting(props.projectId as number, nextPayload);
    syncSidebarRoutingPreview(updated);
    ElMessage.success(toastText);
  } catch (error) {
    errorMessage.value = describeError(error).message;
  } finally {
    saving.value = false;
  }
}

async function onSaveAsBundle(): Promise<void> {
  const name = bundleNameInput.value.trim();
  if (!name) {
    errorMessage.value = '请输入搭配方案名称。';
    return;
  }
  const sourceRoles = effectiveRoles.value;
  if (!sourceRoles.length) return;
  savingBundle.value = true;
  errorMessage.value = '';
  try {
    const prevIds = new Set(bundles.value.map((b) => b.id));
    const updatedCfg = await saveModelBundle({
      name,
      roles: sourceRoles.map(roleToUpdateItem),
    });
    const created = (updatedCfg.bundles ?? []).find((b) => !prevIds.has(b.id) && b.name === name)
      ?? (updatedCfg.bundles ?? []).find((b) => b.name === name);
    if (created) {
      if (isDraftMode.value) {
        emit('update:draftRouting', {
          bundle_id: created.id,
          role_overrides: [],
        });
      } else {
        const updatedProj = await saveProjectModelRouting(props.projectId as number, {
          bundle_id: created.id,
          role_overrides: [],
        });
        syncSidebarRoutingPreview(updatedProj);
      }
    }
    bundleNameInput.value = '';
    showSaveBundle.value = false;
    ElMessage.success(`已另存为全局搭配方案「${name}」并应用到当前项目`);
  } catch (error) {
    errorMessage.value = describeError(error).message;
  } finally {
    savingBundle.value = false;
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && modalOpen.value) {
    closePicker();
  }
}

watch(
  () => props.projectId,
  (pid) => {
    if (typeof pid === 'number' && pid > 0) {
      void refreshProjectModelRouting(pid);
    }
  },
  { immediate: true },
);

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
});

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <button
    type="button"
    class="pmp-trigger"
    :class="{ customized: Boolean(routing?.is_custom) }"
    :title="`当前项目模型搭配：${triggerLabel}（点击切换）`"
    data-testid="project-model-picker-btn"
    @click="openPicker"
  >
    <!-- Agent-style Brain Icon -->
    <svg
      class="pmp-brain-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.85"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
      <path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
      <path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4" />
      <path d="M17.599 6.5a3 3 0 0 0 .399-1.375" />
      <path d="M6.003 5.125A3 3 0 0 0 6.401 6.5" />
      <path d="M3.477 10.896a4 4 0 0 1 .585-.396" />
      <path d="M19.938 10.5a4 4 0 0 1 .585.396" />
      <path d="M6 18a4 4 0 0 1-1.967-.516" />
      <path d="M19.967 17.484A4 4 0 0 1 18 18" />
    </svg>
    <span class="pmp-trigger-label">{{ triggerLabel }}</span>
    <svg class="pmp-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
      <polyline points="6 9 12 15 18 9" />
    </svg>
  </button>

  <Teleport to="body" :disabled="!teleported">
    <div
      v-if="modalOpen"
      class="pmp-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pmp-modal-title"
      data-testid="project-model-modal"
      @click.self="closePicker"
    >
      <div class="pmp-dialog">
        <header class="pmp-header">
          <div class="pmp-header-left">
            <span class="pmp-header-icon">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.85"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
                <path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
                <path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4" />
              </svg>
            </span>
            <div>
              <h2 id="pmp-modal-title" class="pmp-title">当前项目模型搭配</h2>
              <p class="pmp-subtitle">仅作用于本项目对话与代码生成，可一键套用预设方案或按角色微调。</p>
            </div>
          </div>
          <button
            type="button"
            class="pmp-close-btn"
            aria-label="关闭项目模型搭配弹窗"
            data-testid="close-project-model-modal"
            @click="closePicker"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </header>

        <div v-if="errorMessage" class="pmp-error-wrap">
          <el-alert :title="errorMessage" type="error" :closable="false" show-icon />
        </div>

        <div class="pmp-body af-scroll">
          <!-- Section 1: Quick Bundle Switch -->
          <section class="pmp-section" data-testid="project-bundle-selector">
            <div class="pmp-section-head">
              <span class="pmp-section-title">快速切换整套搭配方案</span>
              <button type="button" class="pmp-link-btn" @click="openGlobalModelLibrary">
                管理自定义模型与方案 →
              </button>
            </div>
            <div class="pmp-bundle-list">
              <button
                type="button"
                class="pmp-bundle-btn"
                :class="{ active: !routing?.bundle_id && !routing?.override_count }"
                :disabled="saving"
                data-testid="project-bundle-opt-default"
                @click="onSelectBundle(null)"
              >
                沿用全局默认
              </button>
              <button
                v-for="bundle in bundles"
                :key="bundle.id"
                type="button"
                class="pmp-bundle-btn"
                :class="{ active: routing?.bundle_id === bundle.id }"
                :disabled="saving"
                :data-testid="`project-bundle-opt-${bundle.id}`"
                @click="onSelectBundle(bundle.id)"
              >
                {{ bundle.name }}
              </button>
              <span v-if="!bundles.length" class="pmp-empty-inline">
                暂无预设搭配方案，可在下方微调后「另存为搭配方案」或前往「工具配置 → 模型配置」创建
              </span>
            </div>
          </section>

          <div class="pmp-divider" />

          <!-- Section 2: Per-Role Override for This Project -->
          <section class="pmp-section" data-testid="project-role-overrides">
            <div class="pmp-section-head">
              <span class="pmp-section-title">按角色微调（仅本项目生效）</span>
              <span class="pmp-section-hint">仅可选择模型库中已配置的模型</span>
            </div>

            <div v-if="!effectiveRoles.length" class="pmp-empty">暂无角色信息</div>
            <div v-else class="pmp-role-grid">
              <div
                v-for="role in effectiveRoles"
                :key="role.role"
                class="pmp-role-card"
                :class="{ overridden: role.source === 'project' }"
                :data-testid="`project-role-card-${role.role}`"
              >
                <div class="pmp-role-top">
                  <span class="pmp-role-label">{{ role.label }}</span>
                  <span v-if="role.source === 'project'" class="pmp-src-pill src-project">项目专属</span>
                  <span v-else-if="role.source === 'bundle'" class="pmp-src-pill src-bundle">方案</span>
                  <span v-else class="pmp-src-pill src-global">全局</span>
                </div>

                <select
                  class="pmp-role-select af-mono"
                  :value="selectedValueForRole(role)"
                  :disabled="saving || !customModels.length"
                  :aria-label="`为本项目 ${role.label} 选择模型`"
                  :data-testid="`project-role-select-${role.role}`"
                  @change="onChangeRoleModel(role, ($event.target as HTMLSelectElement).value)"
                >
                  <option :value="INHERIT_VALUE">
                    沿用{{ routing?.bundle_name ? `方案「${routing.bundle_name}」` : '全局默认' }} ({{ inheritedModelName(role.role) }})
                  </option>
                  <option
                    v-if="selectedValueForRole(role) === ''"
                    value=""
                    disabled
                  >
                    {{ role.model }}（当前专属）
                  </option>
                  <option
                    v-for="preset in customModels"
                    :key="preset.id"
                    :value="preset.id"
                    :disabled="isPresetIncompatibleForRole(role, preset)"
                  >
                    {{ preset.name }} ({{ preset.model }}){{ isPresetIncompatibleForRole(role, preset) ? ' [需工具调用]' : '' }}
                  </option>
                </select>
              </div>
            </div>
          </section>

          <!-- Inline Save Project Pairing as Reusable Global Bundle -->
          <div v-if="showSaveBundle" class="pmp-save-bundle-bar" data-testid="project-save-bundle-form">
            <input
              v-model="bundleNameInput"
              type="text"
              maxlength="60"
              class="pmp-input"
              placeholder="输入新方案名称（保存后其他项目也可一键套用）"
              data-testid="project-bundle-name-input"
              @keydown.enter.prevent="onSaveAsBundle"
            />
            <button
              type="button"
              class="pmp-btn-primary"
              :disabled="savingBundle"
              data-testid="project-submit-bundle-btn"
              @click="onSaveAsBundle"
            >
              {{ savingBundle ? '保存中...' : '确认另存' }}
            </button>
          </div>
        </div>

        <footer class="pmp-footer">
          <div class="pmp-footer-left">
            <button
              v-if="routing?.is_custom"
              type="button"
              class="pmp-btn-ghost"
              :disabled="saving"
              data-testid="project-reset-routing-btn"
              @click="onSelectBundle(null)"
            >
              恢复全局默认
            </button>
            <button
              type="button"
              class="pmp-btn-ghost"
              data-testid="project-save-as-bundle-btn"
              @click="showSaveBundle = !showSaveBundle; errorMessage = ''"
            >
              {{ showSaveBundle ? '取消另存' : '另存为搭配方案' }}
            </button>
          </div>
          <button type="button" class="pmp-btn-primary" @click="closePicker">完成</button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.pmp-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface-2);
  color: var(--af-fg-secondary);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  max-width: 190px;
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
}

.pmp-trigger:hover {
  background: var(--af-surface-hover);
  color: var(--af-fg);
}

.pmp-trigger.customized {
  border-color: var(--af-accent-border);
  background: var(--af-accent-soft);
  color: var(--af-fg);
}

.pmp-brain-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--af-accent);
}

.pmp-trigger-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pmp-chevron {
  width: 11px;
  height: 11px;
  flex-shrink: 0;
  opacity: 0.7;
}

.pmp-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--el-mask-color);
  backdrop-filter: blur(4px);
}

.pmp-dialog {
  width: min(760px, 92vw);
  max-height: 84vh;
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface);
  color: var(--af-fg);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.36);
  overflow: hidden;
}

.pmp-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  padding: 16px 20px 12px;
  border-bottom: 1px solid var(--af-border);
  flex-shrink: 0;
}

.pmp-header-left {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}

.pmp-header-icon {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  border: 1px solid var(--af-accent-border);
  background: var(--af-accent-soft);
  color: var(--af-accent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.pmp-header-icon svg {
  width: 17px;
  height: 17px;
}

.pmp-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--af-fg);
}

.pmp-subtitle {
  margin: 3px 0 0;
  font-size: 11.5px;
  color: var(--af-muted);
}

.pmp-close-btn {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  border: none;
  background: transparent;
  color: var(--af-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.pmp-close-btn:hover {
  background: var(--af-btn-ghost-hover);
  color: var(--af-fg);
}

.pmp-close-btn svg {
  width: 15px;
  height: 15px;
}

.pmp-error-wrap {
  padding: 10px 20px 0;
  flex-shrink: 0;
}

.pmp-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.pmp-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.pmp-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.pmp-section-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--af-fg);
}

.pmp-section-hint {
  font-size: 11px;
  color: var(--af-muted);
}

.pmp-link-btn {
  border: none;
  background: transparent;
  color: var(--af-accent);
  font-size: 11.5px;
  cursor: pointer;
  padding: 0;
}

.pmp-link-btn:hover {
  text-decoration: underline;
}

.pmp-bundle-list {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.pmp-bundle-btn {
  height: 30px;
  padding: 0 12px;
  border-radius: 99px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface-2);
  color: var(--af-fg-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 140ms ease, background 140ms ease, color 140ms ease;
}

.pmp-bundle-btn:hover:not(:disabled) {
  background: var(--af-surface-hover);
  color: var(--af-fg);
}

.pmp-bundle-btn.active {
  border-color: var(--af-accent);
  background: var(--af-accent-soft);
  color: var(--af-fg);
}

.pmp-empty-inline {
  font-size: 11.5px;
  color: var(--af-muted);
}

.pmp-divider {
  height: 1px;
  background: var(--af-border);
}

.pmp-role-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 12px;
}

.pmp-role-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--af-border);
  background: var(--af-surface-2);
}

.pmp-role-card.overridden {
  border-color: var(--af-accent-border);
}

.pmp-role-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.pmp-role-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--af-fg);
}

.pmp-src-pill {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 99px;
}

.src-project {
  background: var(--af-accent-soft);
  color: var(--af-accent);
}

.src-bundle {
  background: var(--af-ok-soft);
  color: var(--af-ok);
}

.src-global {
  background: var(--af-surface);
  color: var(--af-muted);
}

.pmp-role-select {
  width: 100%;
  height: 32px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface);
  color: var(--af-fg);
  font-size: 11.5px;
  outline: none;
  cursor: pointer;
}

.pmp-role-select:focus {
  border-color: var(--af-accent);
}

.pmp-save-bundle-bar {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 10px;
  align-items: center;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--af-accent-border);
  background: var(--af-surface-2);
}

.pmp-input {
  height: 32px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface);
  color: var(--af-fg);
  font-size: 12px;
  outline: none;
}

.pmp-input:focus {
  border-color: var(--af-accent);
}

.pmp-empty {
  padding: 16px;
  text-align: center;
  font-size: 12px;
  color: var(--af-muted);
}

.pmp-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 20px;
  border-top: 1px solid var(--af-border);
  background: var(--af-sidebar);
  flex-shrink: 0;
}

.pmp-footer-left {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.pmp-btn-ghost,
.pmp-btn-primary {
  height: 30px;
  padding: 0 13px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.pmp-btn-ghost {
  border: 1px solid var(--af-border-strong);
  background: transparent;
  color: var(--af-fg-secondary);
}

.pmp-btn-ghost:hover:not(:disabled) {
  background: var(--af-btn-ghost-hover);
  color: var(--af-fg);
}

.pmp-btn-primary {
  border: 1px solid var(--af-btn-primary-bg);
  background: var(--af-btn-primary-bg);
  color: var(--af-btn-primary-fg);
}

.pmp-btn-primary:hover:not(:disabled) {
  background: var(--af-btn-primary-hover);
}

.pmp-btn-primary:disabled,
.pmp-btn-ghost:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

@media (max-width: 720px) {
  .pmp-role-grid {
    grid-template-columns: 1fr;
  }
}
</style>
