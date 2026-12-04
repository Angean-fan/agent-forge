<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';

import { ElMessage } from 'element-plus';

import { modelsApi } from '@/api/client';
import type {
  CustomModelPreset,
  DiscoveredModelItem,
  ModelBundleView,
  ModelProbeView,
  ModelRoleConfig,
  ModelRoleUpdateItem,
} from '@/api/types';
import {
  addCustomModelPreset,
  batchAddCustomModelPresets,
  deleteCustomModelPreset,
  deleteModelBundle,
  refreshModelConfig,
  saveModelBundle,
  saveModelConfig,
  useWorkspaceStore,
} from '@/stores/workspace';
import { describeError } from '@/utils/errors';

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    teleported?: boolean;
  }>(),
  {
    teleported: true,
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
}>();

const workspace = useWorkspaceStore();

const TOOL_REQUIRED_ROLES = new Set(['coding', 'complex_repair', 'dept_coder', 'dept_tester']);

const modelError = ref('');
const showApiKey = ref(false);
const showManualAdd = ref(false);
const showAdvanced = ref(false);

// 连接表单（CC Switch 风格：填 BASE_URL 与 API_KEY -> 自动拉取模型 -> 测活/批量添加）
const connectionForm = reactive({
  base_url: 'https://api.deepseek.com/v1',
  api_key: '',
  provider: 'openai_compatible',
  manual_model: '',
  manual_name: '',
  supports_tools: true,
  max_output_tokens: 8192,
  timeout_seconds: 180,
});

// 拉取可用模型状态
const discovering = ref(false);
const discoverLatencyMs = ref<number | null>(null);
const discoverEndpointUsed = ref('');
const discoveredModels = ref<DiscoveredModelItem[]>([]);
const discoverSearch = ref('');
const selectedDiscoveredIds = ref<string[]>([]);

// 增删与测活状态
const savingBatch = ref(false);
const savingManual = ref(false);
const deletingPresetId = ref<string | null>(null);
const updatingRole = ref<string | null>(null);
const probingKeys = reactive<Record<string, boolean>>({});
const probeResults = reactive<Record<string, ModelProbeView>>({});

const customModels = computed<CustomModelPreset[]>(() => {
  const fromApi = workspace.modelConfig?.custom_models;
  if (Array.isArray(fromApi)) {
    return fromApi;
  }
  // 兼容旧测试或未返回 custom_models 时的兜底
  const seen = new Set<string>();
  const derived: CustomModelPreset[] = [];
  for (const r of workspace.modelConfig?.roles ?? []) {
    const key = `${r.provider}|${r.model}|${normalizeUrl(r.base_url)}|${r.api_key_env}`;
    if (seen.has(key) || !r.model) continue;
    seen.add(key);
    derived.push({
      id: `${r.provider}-${r.model}`.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'),
      name: `${r.model} (${r.provider})`,
      provider: r.provider,
      model: r.model,
      base_url: r.base_url,
      base_url_host: r.base_url_host,
      api_key_env: r.api_key_env,
      api_key_present: r.api_key_present,
      supports_tools: r.supports_tools,
      max_output_tokens: r.max_output_tokens,
      timeout_seconds: r.timeout_seconds,
      removable: true,
    });
  }
  return derived;
});

const roles = computed<ModelRoleConfig[]>(() => workspace.modelConfig?.roles ?? []);
const bundles = computed<ModelBundleView[]>(() => workspace.modelConfig?.bundles ?? []);

// 整套模型搭配方案状态（null 表示编辑全局默认搭配，非空表示编辑指定自定义方案）
const activeBundleId = ref<string | null>(null);
const showCreateBundle = ref(false);
const newBundleName = ref('');
const savingBundle = ref(false);
const deletingBundleId = ref<string | null>(null);

const activeBundle = computed<ModelBundleView | null>(() => {
  if (!activeBundleId.value) return null;
  return bundles.value.find((b) => b.id === activeBundleId.value) ?? null;
});

const displayedRoles = computed<ModelRoleConfig[]>(() => {
  const bundle = activeBundle.value;
  if (!bundle) return roles.value;
  return roles.value.map((baseRole) => bundle.roles[baseRole.role] ?? baseRole);
});

function roleConfigToUpdateItem(role: ModelRoleConfig): ModelRoleUpdateItem {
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

async function onCreateBundle(): Promise<void> {
  const name = newBundleName.value.trim();
  if (!name) {
    modelError.value = '请输入搭配方案名称（例如：旗舰编码 / 极速省钱）。';
    return;
  }
  const sourceRoles = displayedRoles.value;
  if (!sourceRoles.length) {
    modelError.value = '当前暂无角色配置可保存为方案。';
    return;
  }
  savingBundle.value = true;
  modelError.value = '';
  try {
    const prevIds = new Set(bundles.value.map((b) => b.id));
    const updated = await saveModelBundle({
      name,
      roles: sourceRoles.map(roleConfigToUpdateItem),
    });
    const created = (updated.bundles ?? []).find((b) => !prevIds.has(b.id) && b.name === name)
      ?? (updated.bundles ?? []).find((b) => b.name === name);
    if (created) {
      activeBundleId.value = created.id;
    }
    newBundleName.value = '';
    showCreateBundle.value = false;
    ElMessage.success(`已保存搭配方案「${name}」`);
  } catch (error) {
    modelError.value = describeError(error).message;
  } finally {
    savingBundle.value = false;
  }
}

async function onDeleteBundle(bundle: ModelBundleView): Promise<void> {
  if (deletingBundleId.value) return;
  deletingBundleId.value = bundle.id;
  modelError.value = '';
  try {
    await deleteModelBundle(bundle.id);
    if (activeBundleId.value === bundle.id) {
      activeBundleId.value = null;
    }
    ElMessage.success(`已删除搭配方案「${bundle.name}」`);
  } catch (error) {
    modelError.value = describeError(error).message;
  } finally {
    deletingBundleId.value = null;
  }
}

const filteredDiscoveredModels = computed(() => {
  const q = discoverSearch.value.trim().toLowerCase();
  if (!q) return discoveredModels.value;
  return discoveredModels.value.filter(
    (m) => m.id.toLowerCase().includes(q) || m.owned_by.toLowerCase().includes(q),
  );
});

const selectableDiscoveredCount = computed(
  () => discoveredModels.value.filter((m) => !m.already_added).length,
);

function normalizeUrl(url: string): string {
  return (url || '').trim().replace(/\/+$/, '');
}

function closeModal(): void {
  emit('update:modelValue', false);
}

function resetDiscoveryState(): void {
  discoveredModels.value = [];
  discoverSearch.value = '';
  selectedDiscoveredIds.value = [];
  discoverLatencyMs.value = null;
  discoverEndpointUsed.value = '';
}

function matchedPresetIdForRole(role: ModelRoleConfig): string {
  const roleUrl = normalizeUrl(role.base_url);
  const found = customModels.value.find(
    (p) =>
      p.provider === role.provider &&
      p.model === role.model &&
      normalizeUrl(p.base_url) === roleUrl &&
      p.api_key_env === role.api_key_env,
  );
  return found?.id ?? '';
}

function isPresetIncompatibleForRole(role: ModelRoleConfig, preset: CustomModelPreset): boolean {
  return TOOL_REQUIRED_ROLES.has(role.role) && !preset.supports_tools;
}

function keyDisplayText(preset: CustomModelPreset): string {
  if (preset.key_source === 'vault' && preset.api_key_masked) {
    return preset.api_key_masked;
  }
  if (preset.api_key_present) {
    return `${preset.api_key_env}`;
  }
  return `${preset.api_key_env}（未注入）`;
}

function isDiscoveredSelected(modelId: string): boolean {
  return selectedDiscoveredIds.value.includes(modelId);
}

function toggleDiscoveredSelection(item: DiscoveredModelItem): void {
  if (item.already_added) return;
  if (isDiscoveredSelected(item.id)) {
    selectedDiscoveredIds.value = selectedDiscoveredIds.value.filter((id) => id !== item.id);
  } else {
    selectedDiscoveredIds.value = [...selectedDiscoveredIds.value, item.id];
  }
}

function selectAllDiscovered(): void {
  const visibleSelectable = filteredDiscoveredModels.value
    .filter((m) => !m.already_added)
    .map((m) => m.id);
  const merged = new Set([...selectedDiscoveredIds.value, ...visibleSelectable]);
  selectedDiscoveredIds.value = Array.from(merged);
}

function clearDiscoveredSelection(): void {
  selectedDiscoveredIds.value = [];
}

async function onDiscoverModels(): Promise<void> {
  const baseUrl = connectionForm.base_url.trim();
  const apiKey = connectionForm.api_key.trim();
  if (!baseUrl || !apiKey) {
    modelError.value = '请先填写 BASE_URL 和 API_KEY，再拉取可用模型。';
    return;
  }
  discovering.value = true;
  modelError.value = '';
  try {
    const res = await modelsApi.discoverModels({
      base_url: baseUrl,
      api_key: apiKey,
    });
    discoveredModels.value = res.models;
    discoverLatencyMs.value = res.latency_ms;
    discoverEndpointUsed.value = res.endpoint_used;
    discoverSearch.value = '';
    selectedDiscoveredIds.value = [];
    if (!res.models.length) {
      modelError.value = '接口连接成功，但未返回可用模型列表，可点击「手动添加」直接填写模型名。';
      showManualAdd.value = true;
    } else {
      ElMessage.success(`拉取成功，共发现 ${res.models.length} 个模型（${res.latency_ms} ms）`);
    }
  } catch (error) {
    const msg = describeError(error).message;
    modelError.value = msg;
    if (msg.includes('404')) {
      showManualAdd.value = true;
    }
  } finally {
    discovering.value = false;
  }
}

async function onBatchAddSelected(): Promise<void> {
  const baseUrl = connectionForm.base_url.trim();
  const apiKey = connectionForm.api_key.trim();
  if (!baseUrl || !apiKey) {
    modelError.value = '请填写 BASE_URL 与 API_KEY。';
    return;
  }
  if (!selectedDiscoveredIds.value.length) {
    modelError.value = '请先勾选至少一个要添加的模型。';
    return;
  }
  savingBatch.value = true;
  modelError.value = '';
  try {
    const count = selectedDiscoveredIds.value.length;
    await batchAddCustomModelPresets({
      provider: connectionForm.provider.trim() || 'openai_compatible',
      base_url: baseUrl,
      api_key: apiKey,
      models: selectedDiscoveredIds.value.map((modelId) => ({
        model: modelId,
        name: modelId,
        supports_tools: connectionForm.supports_tools,
        max_output_tokens: connectionForm.max_output_tokens || 8192,
        timeout_seconds: connectionForm.timeout_seconds || 180,
      })),
    });
    const addedSet = new Set(selectedDiscoveredIds.value);
    discoveredModels.value = discoveredModels.value.map((item) =>
      addedSet.has(item.id) ? { ...item, already_added: true } : item,
    );
    selectedDiscoveredIds.value = [];
    ElMessage.success(`已添加 ${count} 个自定义模型`);
  } catch (error) {
    modelError.value = describeError(error).message;
  } finally {
    savingBatch.value = false;
  }
}

async function onAddManualModel(): Promise<void> {
  const baseUrl = connectionForm.base_url.trim();
  const apiKey = connectionForm.api_key.trim();
  const model = connectionForm.manual_model.trim();
  if (!baseUrl || !apiKey || !model) {
    modelError.value = '请完整填写 BASE_URL、API_KEY 与模型名称。';
    return;
  }
  savingManual.value = true;
  modelError.value = '';
  try {
    const displayName = connectionForm.manual_name.trim() || model;
    await addCustomModelPreset({
      name: displayName,
      provider: connectionForm.provider.trim() || 'openai_compatible',
      model,
      base_url: baseUrl,
      api_key: apiKey,
      supports_tools: connectionForm.supports_tools,
      max_output_tokens: connectionForm.max_output_tokens || 8192,
      timeout_seconds: connectionForm.timeout_seconds || 180,
    });
    ElMessage.success(`已添加自定义模型「${displayName}」`);
    connectionForm.manual_model = '';
    connectionForm.manual_name = '';
  } catch (error) {
    modelError.value = describeError(error).message;
  } finally {
    savingManual.value = false;
  }
}

async function onProbePreset(preset: CustomModelPreset): Promise<void> {
  const key = `preset:${preset.id}`;
  if (probingKeys[key]) return;
  probingKeys[key] = true;
  modelError.value = '';
  try {
    const result = await modelsApi.probeModel({ preset_id: preset.id });
    probeResults[key] = result;
    if (result.ok) {
      ElMessage.success(`${preset.name} 连通正常（${result.latency_ms} ms）`);
    } else {
      ElMessage.warning(`${preset.name}：${result.message}`);
    }
  } catch (error) {
    const msg = describeError(error).message;
    probeResults[key] = {
      ok: false,
      model: preset.model,
      base_url_host: preset.base_url_host,
      latency_ms: 0,
      http_status: null,
      message: msg,
      response_model: null,
    };
    modelError.value = msg;
  } finally {
    probingKeys[key] = false;
  }
}

async function onProbeCandidateModel(modelId: string): Promise<void> {
  const baseUrl = connectionForm.base_url.trim();
  const apiKey = connectionForm.api_key.trim();
  const targetModel = modelId.trim();
  if (!baseUrl || !apiKey || !targetModel) {
    modelError.value = '请先填写 BASE_URL、API_KEY 与模型名称后再测试连接。';
    return;
  }
  const key = `draft:${targetModel}`;
  if (probingKeys[key]) return;
  probingKeys[key] = true;
  modelError.value = '';
  try {
    const result = await modelsApi.probeModel({
      base_url: baseUrl,
      api_key: apiKey,
      model: targetModel,
    });
    probeResults[key] = result;
    if (result.ok) {
      ElMessage.success(`${targetModel} 连通正常（${result.latency_ms} ms）`);
    } else {
      ElMessage.warning(`${targetModel}：${result.message}`);
    }
  } catch (error) {
    const msg = describeError(error).message;
    probeResults[key] = {
      ok: false,
      model: targetModel,
      base_url_host: '',
      latency_ms: 0,
      http_status: null,
      message: msg,
      response_model: null,
    };
    modelError.value = msg;
  } finally {
    probingKeys[key] = false;
  }
}

async function onDeletePreset(preset: CustomModelPreset): Promise<void> {
  if (deletingPresetId.value) return;
  const boundRoles = roles.value.filter((r) => matchedPresetIdForRole(r) === preset.id);
  deletingPresetId.value = preset.id;
  modelError.value = '';
  try {
    await deleteCustomModelPreset(preset.id);
    delete probeResults[`preset:${preset.id}`];
    // 同步刷新拉取列表中的「已添加」状态
    discoveredModels.value = discoveredModels.value.map((item) =>
      item.id === preset.model && normalizeUrl(connectionForm.base_url) === normalizeUrl(preset.base_url)
        ? { ...item, already_added: false }
        : item,
    );
    if (boundRoles.length > 0) {
      ElMessage.warning(
        `已删除「${preset.name}」，请为原绑定的 ${boundRoles.length} 个角色重新选择模型`,
      );
    } else {
      ElMessage.success(`已删除模型「${preset.name}」`);
    }
  } catch (error) {
    modelError.value = describeError(error).message;
  } finally {
    deletingPresetId.value = null;
  }
}

async function onSelectPresetForRole(role: ModelRoleConfig, presetId: string): Promise<void> {
  const preset = customModels.value.find((p) => p.id === presetId);
  if (!preset) return;
  if (isPresetIncompatibleForRole(role, preset)) {
    modelError.value = `角色「${role.label}」必须使用支持工具调用（supports_tools=true）的模型。`;
    return;
  }
  updatingRole.value = role.role;
  modelError.value = '';
  const nextRoleItem: ModelRoleUpdateItem = {
    role: role.role,
    provider: preset.provider,
    model: preset.model,
    base_url: preset.base_url,
    api_key_env: preset.api_key_env,
    // 角色默认启用，不向用户展示启用/停用开关
    enabled: true,
    supports_tools: preset.supports_tools,
    max_output_tokens: preset.max_output_tokens ?? role.max_output_tokens ?? 8192,
    timeout_seconds: preset.timeout_seconds ?? role.timeout_seconds ?? 180,
  };
  try {
    const bundle = activeBundle.value;
    if (bundle) {
      const nextBundleRoles = displayedRoles.value.map((r) =>
        r.role === role.role ? nextRoleItem : roleConfigToUpdateItem(r),
      );
      await saveModelBundle({
        id: bundle.id,
        name: bundle.name,
        description: bundle.description,
        roles: nextBundleRoles,
      });
      ElMessage.success(`已更新方案「${bundle.name}」中「${role.label}」为 ${preset.name}`);
    } else {
      await saveModelConfig([nextRoleItem]);
      ElMessage.success(`已为「${role.label}」切换为 ${preset.name}`);
    }
  } catch (error) {
    modelError.value = describeError(error).message;
  } finally {
    updatingRole.value = null;
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && props.modelValue) {
    closeModal();
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      modelError.value = '';
      if (!workspace.modelConfig) {
        void refreshModelConfig();
      }
    } else {
      resetDiscoveryState();
      showApiKey.value = false;
      showAdvanced.value = false;
    }
  },
);

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
});

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <Teleport to="body" :disabled="!teleported">
    <div
      v-if="modelValue"
      class="mm-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="mm-dialog-title"
      data-testid="model-config-modal"
      @click.self="closeModal"
    >
      <div class="mm-dialog">
        <!-- Modal Header -->
        <header class="mm-header">
          <div class="mm-header-text">
            <h2 id="mm-dialog-title" class="mm-title">模型配置管理</h2>
            <p class="mm-subtitle">
              上方填写 BASE_URL 与 API_KEY 自动拉取可用模型并测速，下方为每个角色选择已添加的模型。
            </p>
          </div>
          <button
            type="button"
            class="mm-close-btn"
            aria-label="关闭模型配置弹窗"
            data-testid="close-model-config-modal"
            @click="closeModal"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </header>

        <!-- Error Banner -->
        <div v-if="modelError" class="mm-error-wrap">
          <el-alert :title="modelError" type="error" :closable="false" show-icon />
        </div>

        <!-- Modal Body -->
        <div class="mm-body af-scroll">
          <!-- UPPER HALF: BASE_URL + API_KEY + Auto Discover + Tiny Probe + Delete -->
          <section class="mm-section" data-testid="custom-models-section">
            <div class="mm-section-head">
              <div class="mm-section-title-group">
                <h3 class="mm-section-title">自定义模型配置</h3>
                <span class="mm-count-pill af-mono">{{ customModels.length }}</span>
              </div>
              <div class="mm-head-links">
                <button
                  type="button"
                  class="mm-text-btn"
                  data-testid="toggle-manual-add-btn"
                  @click="showManualAdd = !showManualAdd"
                >
                  {{ showManualAdd ? '收起手动添加' : '手动输入模型' }}
                </button>
                <button
                  type="button"
                  class="mm-text-btn"
                  @click="showAdvanced = !showAdvanced"
                >
                  {{ showAdvanced ? '收起高级参数' : '高级参数' }}
                </button>
              </div>
            </div>

            <!-- BASE_URL & API_KEY Connection Card -->
            <div class="mm-form-card" data-testid="custom-model-form">
              <div class="mm-connect-grid">
                <label class="mm-field">
                  <span class="mm-field-label">BASE_URL <em class="mm-req">*</em></span>
                  <input
                    v-model="connectionForm.base_url"
                    type="text"
                    class="mm-input af-mono"
                    placeholder="https://api.deepseek.com/v1"
                    data-testid="preset-baseurl-input"
                  />
                </label>

                <label class="mm-field">
                  <span class="mm-field-label">API_KEY <em class="mm-req">*</em></span>
                  <div class="mm-secret-wrap">
                    <input
                      v-model="connectionForm.api_key"
                      :type="showApiKey ? 'text' : 'password'"
                      class="mm-input mm-secret-input af-mono"
                      placeholder="sk-..."
                      autocomplete="off"
                      data-testid="preset-apikey-input"
                    />
                    <button
                      type="button"
                      class="mm-eye-btn"
                      :aria-label="showApiKey ? '隐藏 API_KEY' : '显示 API_KEY'"
                      @click="showApiKey = !showApiKey"
                    >
                      {{ showApiKey ? '隐藏' : '显示' }}
                    </button>
                  </div>
                </label>

                <div class="mm-connect-action">
                  <button
                    type="button"
                    class="mm-btn-primary mm-discover-btn"
                    :disabled="discovering"
                    data-testid="discover-models-btn"
                    @click="onDiscoverModels"
                  >
                    {{ discovering ? '拉取中...' : '拉取可用模型' }}
                  </button>
                </div>
              </div>

              <!-- Optional Manual Model Input (Fallback when /models is disabled) -->
              <div v-if="showManualAdd" class="mm-manual-bar" data-testid="manual-model-form">
                <label class="mm-field">
                  <span class="mm-field-label">模型名称 <em class="mm-req">*</em></span>
                  <input
                    v-model="connectionForm.manual_model"
                    type="text"
                    class="mm-input af-mono"
                    placeholder="例如 deepseek-chat / qwen3-coder-plus"
                    data-testid="preset-model-input"
                  />
                </label>
                <label class="mm-field">
                  <span class="mm-field-label">显示名称（可选）</span>
                  <input
                    v-model="connectionForm.manual_name"
                    type="text"
                    class="mm-input"
                    placeholder="默认同模型名称"
                    data-testid="preset-name-input"
                  />
                </label>
                <div class="mm-manual-ops">
                  <button
                    type="button"
                    class="mm-btn-ghost"
                    :disabled="Boolean(probingKeys[`draft:${connectionForm.manual_model.trim()}`])"
                    data-testid="probe-manual-btn"
                    @click="onProbeCandidateModel(connectionForm.manual_model)"
                  >
                    {{ probingKeys[`draft:${connectionForm.manual_model.trim()}`] ? '测试中...' : '测试连接' }}
                  </button>
                  <button
                    type="button"
                    class="mm-btn-primary"
                    :disabled="savingManual"
                    data-testid="submit-custom-model-btn"
                    @click="onAddManualModel"
                  >
                    {{ savingManual ? '添加中...' : '添加模型' }}
                  </button>
                </div>
                <div
                  v-if="connectionForm.manual_model.trim() && probeResults[`draft:${connectionForm.manual_model.trim()}`]"
                  class="mm-manual-probe-row"
                >
                  <span
                    class="mm-probe-pill"
                    :class="probeResults[`draft:${connectionForm.manual_model.trim()}`].ok ? 'pill-ok' : 'pill-err'"
                  >
                    {{ probeResults[`draft:${connectionForm.manual_model.trim()}`].message }}
                  </span>
                </div>
              </div>

              <!-- Optional Advanced Parameters -->
              <div v-if="showAdvanced" class="mm-advanced-grid">
                <label class="mm-field">
                  <span class="mm-field-label">提供方 (provider)</span>
                  <input
                    v-model="connectionForm.provider"
                    type="text"
                    class="mm-input af-mono"
                    placeholder="openai_compatible"
                    data-testid="preset-provider-input"
                  />
                </label>
                <label class="mm-field">
                  <span class="mm-field-label">最大输出 Token</span>
                  <input
                    v-model.number="connectionForm.max_output_tokens"
                    type="number"
                    min="256"
                    class="mm-input af-mono"
                  />
                </label>
                <label class="mm-field">
                  <span class="mm-field-label">超时（秒）</span>
                  <input
                    v-model.number="connectionForm.timeout_seconds"
                    type="number"
                    min="10"
                    class="mm-input af-mono"
                  />
                </label>
                <label class="mm-check">
                  <input v-model="connectionForm.supports_tools" type="checkbox" />
                  <span>支持工具调用 (supports_tools)</span>
                </label>
              </div>

              <div class="mm-security-hint">
                API_KEY 由后端本地隔离保存（0600 权限，不写入 models.json、不回传明文），仅用于服务端拉取与调用。
              </div>

              <!-- Discovered Models Picker (CC Switch style) -->
              <div
                v-if="discoveredModels.length"
                class="mm-discover-panel"
                data-testid="discovered-models-panel"
              >
                <div class="mm-discover-bar">
                  <div class="mm-discover-meta">
                    <span class="mm-discover-title">已拉取可用模型 ({{ discoveredModels.length }})</span>
                    <span v-if="discoverLatencyMs !== null" class="mm-latency-tag af-mono">
                      {{ discoverLatencyMs }} ms
                    </span>
                  </div>
                  <div class="mm-discover-controls">
                    <input
                      v-model="discoverSearch"
                      type="text"
                      class="mm-search-mini"
                      placeholder="筛选模型..."
                      aria-label="筛选拉取的模型"
                    />
                    <button
                      v-if="selectableDiscoveredCount > 0"
                      type="button"
                      class="mm-text-btn"
                      @click="selectAllDiscovered"
                    >
                      全选
                    </button>
                    <button
                      v-if="selectedDiscoveredIds.length > 0"
                      type="button"
                      class="mm-text-btn"
                      @click="clearDiscoveredSelection"
                    >
                      清空
                    </button>
                    <button
                      type="button"
                      class="mm-btn-primary mm-btn-sm"
                      :disabled="savingBatch || !selectedDiscoveredIds.length"
                      data-testid="batch-add-models-btn"
                      @click="onBatchAddSelected"
                    >
                      {{ savingBatch ? '添加中...' : `添加已选 (${selectedDiscoveredIds.length})` }}
                    </button>
                  </div>
                </div>

                <div class="mm-discover-list af-scroll">
                  <div
                    v-for="item in filteredDiscoveredModels"
                    :key="item.id"
                    class="mm-discover-item"
                    :class="{ selected: isDiscoveredSelected(item.id), added: item.already_added }"
                    :data-testid="`discovered-model-${item.id}`"
                  >
                    <label class="mm-discover-check">
                      <input
                        type="checkbox"
                        :checked="item.already_added || isDiscoveredSelected(item.id)"
                        :disabled="item.already_added"
                        :data-testid="`select-discovered-${item.id}`"
                        @change="toggleDiscoveredSelection(item)"
                      />
                      <span class="af-mono mm-discover-id">{{ item.id }}</span>
                      <span v-if="item.owned_by" class="mm-owner-tag">{{ item.owned_by }}</span>
                      <span v-if="item.already_added" class="mm-added-pill">已添加</span>
                    </label>

                    <div class="mm-discover-item-right">
                      <span
                        v-if="probeResults[`draft:${item.id}`]"
                        class="mm-probe-pill"
                        :class="probeResults[`draft:${item.id}`].ok ? 'pill-ok' : 'pill-err'"
                        :title="probeResults[`draft:${item.id}`].message"
                      >
                        {{
                          probeResults[`draft:${item.id}`].ok
                            ? `连通 ${probeResults[`draft:${item.id}`].latency_ms}ms`
                            : probeResults[`draft:${item.id}`].message
                        }}
                      </span>
                      <button
                        type="button"
                        class="mm-row-btn"
                        :disabled="Boolean(probingKeys[`draft:${item.id}`])"
                        :data-testid="`probe-discovered-${item.id}`"
                        @click="onProbeCandidateModel(item.id)"
                      >
                        {{ probingKeys[`draft:${item.id}`] ? '测试中...' : '测试' }}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- Configured Custom Models List (with Probe & Delete) -->
            <div v-if="customModels.length" class="mm-preset-table" data-testid="configured-models-list">
              <div
                v-for="preset in customModels"
                :key="preset.id"
                class="mm-preset-row"
                :data-testid="`custom-model-item-${preset.id}`"
              >
                <div class="mm-preset-main">
                  <span
                    class="mm-status-dot"
                    :class="preset.api_key_present ? 'dot-ok' : 'dot-warn'"
                    :title="preset.api_key_present ? '密钥就绪' : '密钥未配置'"
                  />
                  <div class="mm-preset-identity">
                    <span class="mm-preset-name">{{ preset.name }}</span>
                    <span class="mm-preset-model af-mono">{{ preset.model }}</span>
                  </div>
                </div>

                <div class="mm-preset-kv af-mono" :title="preset.base_url">
                  <span class="mm-kv-tag">BASE_URL</span>
                  <span class="mm-kv-val">{{ preset.base_url }}</span>
                </div>

                <div class="mm-preset-kv af-mono" :title="keyDisplayText(preset)">
                  <span class="mm-kv-tag">API_KEY</span>
                  <span class="mm-kv-val">{{ keyDisplayText(preset) }}</span>
                </div>

                <div class="mm-preset-ops">
                  <span
                    v-if="probeResults[`preset:${preset.id}`]"
                    class="mm-probe-pill"
                    :class="probeResults[`preset:${preset.id}`].ok ? 'pill-ok' : 'pill-err'"
                    :data-testid="`probe-result-${preset.id}`"
                    :title="probeResults[`preset:${preset.id}`].message"
                  >
                    {{
                      probeResults[`preset:${preset.id}`].ok
                        ? `连通 ${probeResults[`preset:${preset.id}`].latency_ms}ms`
                        : probeResults[`preset:${preset.id}`].message
                    }}
                  </span>
                  <button
                    type="button"
                    class="mm-row-btn"
                    :disabled="Boolean(probingKeys[`preset:${preset.id}`])"
                    :data-testid="`probe-preset-${preset.id}`"
                    @click="onProbePreset(preset)"
                  >
                    {{ probingKeys[`preset:${preset.id}`] ? '测试中...' : '测试' }}
                  </button>
                  <button
                    type="button"
                    class="mm-row-btn mm-row-btn-danger"
                    :disabled="deletingPresetId === preset.id"
                    :data-testid="`delete-preset-${preset.id}`"
                    @click="onDeletePreset(preset)"
                  >
                    {{ deletingPresetId === preset.id ? '删除中...' : '删除' }}
                  </button>
                </div>
              </div>
            </div>
            <div v-else class="mm-empty">
              暂无已添加模型，请在上方填写 BASE_URL 与 API_KEY 后点击「拉取可用模型」或「手动输入模型」。
            </div>
          </section>

          <div class="mm-divider" />

          <!-- LOWER HALF: Model Bundles + Per-Role Model Selection (Select Only from Configured Models, No Enabled Display) -->
          <section class="mm-section" data-testid="role-model-allocation-section">
            <div class="mm-section-head">
              <div class="mm-section-title-group">
                <h3 class="mm-section-title">角色模型搭配</h3>
                <span class="mm-count-pill af-mono">{{ displayedRoles.length }}</span>
              </div>
              <button
                type="button"
                class="mm-text-btn"
                data-testid="open-create-bundle-btn"
                @click="showCreateBundle = !showCreateBundle; modelError = ''"
              >
                {{ showCreateBundle ? '取消保存方案' : '+ 另存为搭配方案' }}
              </button>
            </div>

            <!-- Global Bundle Switcher Bar -->
            <div class="mm-bundle-bar" data-testid="model-bundles-bar">
              <button
                type="button"
                class="mm-bundle-pill"
                :class="{ active: activeBundleId === null }"
                data-testid="bundle-tab-default"
                @click="activeBundleId = null"
              >
                全局默认搭配
              </button>
              <div
                v-for="bundle in bundles"
                :key="bundle.id"
                class="mm-bundle-chip"
                :class="{ active: activeBundleId === bundle.id }"
              >
                <button
                  type="button"
                  class="mm-bundle-chip-main"
                  :data-testid="`bundle-tab-${bundle.id}`"
                  @click="activeBundleId = bundle.id"
                >
                  {{ bundle.name }}
                </button>
                <button
                  type="button"
                  class="mm-bundle-chip-del"
                  :disabled="deletingBundleId === bundle.id"
                  :aria-label="`删除搭配方案 ${bundle.name}`"
                  :data-testid="`delete-bundle-${bundle.id}`"
                  @click.stop="onDeleteBundle(bundle)"
                >
                  ×
                </button>
              </div>
            </div>

            <!-- Inline Save-as-Bundle Form -->
            <div v-if="showCreateBundle" class="mm-bundle-create" data-testid="create-bundle-form">
              <input
                v-model="newBundleName"
                type="text"
                maxlength="60"
                class="mm-input"
                placeholder="输入搭配方案名称（如：旗舰编码方案 / 极速省钱方案）"
                data-testid="bundle-name-input"
                @keydown.enter.prevent="onCreateBundle"
              />
              <button
                type="button"
                class="mm-btn-primary mm-discover-btn"
                :disabled="savingBundle"
                data-testid="submit-bundle-btn"
                @click="onCreateBundle"
              >
                {{ savingBundle ? '保存中...' : '保存方案' }}
              </button>
            </div>

            <div class="mm-section-note">
              <template v-if="activeBundle">
                当前编辑方案「{{ activeBundle.name }}」：各角色仅可从上方自定义模型中选择，可在单个项目对话框内一键切换。
              </template>
              <template v-else>
                当前编辑「全局默认搭配」：各角色仅可从上方自定义模型中选择，也可将当前搭配另存为多套方案供不同项目切换。
              </template>
            </div>

            <div v-if="workspace.modelConfigLoading && !workspace.modelConfig" class="mm-empty">
              读取模型配置中...
            </div>
            <div v-else-if="!displayedRoles.length" class="mm-empty">
              暂无可配置的角色信息
            </div>
            <div v-else class="mm-role-grid">
              <div
                v-for="role in displayedRoles"
                :key="`${activeBundleId ?? 'default'}-${role.role}`"
                class="mm-role-row"
                :data-testid="`model-role-${role.role}`"
              >
                <div class="mm-role-meta">
                  <span class="mm-role-label">{{ role.label }}</span>
                  <span class="mm-role-code af-mono">{{ role.role }}</span>
                </div>

                <select
                  class="mm-role-select af-mono"
                  :value="matchedPresetIdForRole(role)"
                  :disabled="updatingRole === role.role || !customModels.length"
                  :aria-label="`为 ${role.label} 选择模型`"
                  :data-testid="`role-model-select-${role.role}`"
                  @change="onSelectPresetForRole(role, ($event.target as HTMLSelectElement).value)"
                >
                  <option v-if="!matchedPresetIdForRole(role)" value="" disabled>
                    请选择上方已配置的自定义模型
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
        </div>

        <!-- Modal Footer -->
        <footer class="mm-footer">
          <span class="mm-footer-hint">选择角色模型后会自动保存并即时生效</span>
          <button type="button" class="mm-btn-primary" @click="closeModal">完成</button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.mm-backdrop {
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

.mm-dialog {
  width: min(940px, 92vw);
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface);
  color: var(--af-fg);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.38);
  overflow: hidden;
}

.mm-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 18px 22px 14px;
  border-bottom: 1px solid var(--af-border);
  flex-shrink: 0;
}

.mm-header-text {
  min-width: 0;
}

.mm-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--af-fg);
}

.mm-subtitle {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--af-muted);
  line-height: 1.5;
}

.mm-close-btn {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--af-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 140ms ease, color 140ms ease;
}

.mm-close-btn:hover {
  background: var(--af-btn-ghost-hover);
  color: var(--af-fg);
}

.mm-close-btn svg {
  width: 16px;
  height: 16px;
}

.mm-error-wrap {
  padding: 10px 22px 0;
  flex-shrink: 0;
}

.mm-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 18px 22px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.mm-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mm-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.mm-section-title-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.mm-head-links {
  display: inline-flex;
  align-items: center;
  gap: 12px;
}

.mm-section-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--af-fg);
}

.mm-count-pill {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 99px;
  background: var(--af-surface-2);
  border: 1px solid var(--af-border);
  color: var(--af-muted);
}

.mm-section-note {
  font-size: 11.5px;
  color: var(--af-muted);
}

.mm-text-btn {
  border: none;
  background: transparent;
  color: var(--af-accent);
  font-size: 12px;
  cursor: pointer;
  padding: 2px 4px;
}

.mm-text-btn:hover {
  text-decoration: underline;
}

.mm-form-card {
  border-radius: 10px;
  border: 1px solid var(--af-border);
  background: var(--af-surface-2);
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mm-connect-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(0, 1.15fr) auto;
  gap: 10px 12px;
  align-items: end;
}

.mm-connect-action {
  display: flex;
  align-items: flex-end;
}

.mm-discover-btn {
  height: 34px !important;
  white-space: nowrap;
}

.mm-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.mm-field-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--af-fg-secondary);
}

.mm-req {
  font-style: normal;
  color: var(--af-err);
}

.mm-input {
  height: 34px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface);
  color: var(--af-fg);
  font-size: 12.5px;
  outline: none;
  width: 100%;
  transition: border-color 140ms ease;
}

.mm-input:focus {
  border-color: var(--af-accent);
}

.mm-secret-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.mm-secret-input {
  padding-right: 48px;
}

.mm-eye-btn {
  position: absolute;
  right: 6px;
  height: 24px;
  padding: 0 6px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--af-muted);
  font-size: 11px;
  cursor: pointer;
}

.mm-eye-btn:hover {
  background: var(--af-surface-hover);
  color: var(--af-fg);
}

.mm-manual-bar {
  display: grid;
  grid-template-columns: minmax(0, 1.1fr) minmax(0, 0.9fr) auto;
  gap: 10px 12px;
  align-items: end;
  padding-top: 10px;
  border-top: 1px dashed var(--af-border);
}

.mm-manual-ops {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.mm-manual-probe-row {
  grid-column: 1 / -1;
}

.mm-advanced-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px 12px;
  padding-top: 8px;
  border-top: 1px dashed var(--af-border);
  align-items: end;
}

.mm-check {
  grid-column: 1 / -1;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--af-fg-secondary);
  cursor: pointer;
}

.mm-security-hint {
  font-size: 11px;
  color: var(--af-muted);
}

.mm-discover-panel {
  border-radius: 9px;
  border: 1px solid var(--af-accent-border);
  background: var(--af-surface);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.mm-discover-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--af-border);
  background: var(--af-surface-2);
  flex-wrap: wrap;
}

.mm-discover-meta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.mm-discover-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--af-fg);
}

.mm-latency-tag {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 99px;
  background: var(--af-ok-soft);
  color: var(--af-ok);
}

.mm-discover-controls {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.mm-search-mini {
  height: 28px;
  width: 160px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface);
  color: var(--af-fg);
  font-size: 11.5px;
  outline: none;
}

.mm-search-mini:focus {
  border-color: var(--af-accent);
}

.mm-discover-list {
  max-height: 210px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

.mm-discover-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--af-border);
  transition: background 120ms ease;
}

.mm-discover-item:last-child {
  border-bottom: none;
}

.mm-discover-item:hover {
  background: var(--af-surface-hover);
}

.mm-discover-item.selected {
  background: var(--af-accent-soft);
}

.mm-discover-check {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
  cursor: pointer;
}

.mm-discover-id {
  font-size: 12px;
  color: var(--af-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mm-owner-tag {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--af-surface-2);
  color: var(--af-muted);
  flex-shrink: 0;
}

.mm-added-pill {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 99px;
  background: var(--af-ok-soft);
  color: var(--af-ok);
  flex-shrink: 0;
}

.mm-discover-item-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.mm-preset-table {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.mm-preset-row {
  display: grid;
  grid-template-columns: minmax(150px, 1fr) minmax(180px, 1.35fr) minmax(130px, 0.95fr) auto;
  align-items: center;
  gap: 10px 12px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--af-border);
  background: var(--af-surface-2);
}

.mm-preset-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.mm-status-dot {
  width: 8px;
  height: 8px;
  border-radius: 99px;
  flex-shrink: 0;
}

.dot-ok {
  background: var(--af-ok);
}

.dot-warn {
  background: var(--af-warn);
}

.mm-preset-identity {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.mm-preset-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--af-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mm-preset-model {
  font-size: 11px;
  color: var(--af-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mm-preset-kv {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 11.5px;
}

.mm-kv-tag {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--af-surface);
  border: 1px solid var(--af-border);
  color: var(--af-muted);
  flex-shrink: 0;
}

.mm-kv-val {
  color: var(--af-fg-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mm-probe-pill {
  font-size: 10.5px;
  padding: 2px 7px;
  border-radius: 99px;
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pill-ok {
  background: var(--af-ok-soft);
  color: var(--af-ok);
}

.pill-err {
  background: var(--af-err-soft);
  color: var(--af-err);
}

.mm-preset-ops {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-shrink: 0;
}

.mm-row-btn {
  height: 26px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface);
  color: var(--af-fg-secondary);
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
}

.mm-row-btn:hover:not(:disabled) {
  background: var(--af-surface-hover);
  color: var(--af-fg);
}

.mm-row-btn-danger:hover:not(:disabled) {
  background: var(--af-err-soft);
  border-color: var(--af-err-border);
  color: var(--af-err);
}

.mm-row-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.mm-divider {
  height: 1px;
  background: var(--af-border);
  flex-shrink: 0;
}

.mm-bundle-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.mm-bundle-pill {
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

.mm-bundle-pill.active {
  border-color: var(--af-accent);
  background: var(--af-accent-soft);
  color: var(--af-fg);
}

.mm-bundle-chip {
  display: inline-flex;
  align-items: center;
  height: 30px;
  border-radius: 99px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface-2);
  overflow: hidden;
}

.mm-bundle-chip.active {
  border-color: var(--af-accent);
  background: var(--af-accent-soft);
}

.mm-bundle-chip-main {
  height: 100%;
  padding: 0 8px 0 12px;
  border: none;
  background: transparent;
  color: var(--af-fg);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.mm-bundle-chip-del {
  width: 24px;
  height: 100%;
  border: none;
  background: transparent;
  color: var(--af-muted);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}

.mm-bundle-chip-del:hover:not(:disabled) {
  background: var(--af-err-soft);
  color: var(--af-err);
}

.mm-bundle-create {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 10px;
  align-items: center;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--af-accent-border);
  background: var(--af-surface-2);
}

.mm-role-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
}

.mm-role-row {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 11px 13px;
  border-radius: 9px;
  border: 1px solid var(--af-border);
  background: var(--af-surface-2);
}

.mm-role-meta {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.mm-role-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--af-fg);
}

.mm-role-code {
  font-size: 11px;
  color: var(--af-muted);
}

.mm-role-select {
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--af-border-strong);
  background: var(--af-surface);
  color: var(--af-fg);
  font-size: 12px;
  outline: none;
  cursor: pointer;
}

.mm-role-select:focus {
  border-color: var(--af-accent);
}

.mm-role-select:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.mm-empty {
  padding: 18px 12px;
  border-radius: 9px;
  border: 1px dashed var(--af-border-strong);
  text-align: center;
  font-size: 12.5px;
  color: var(--af-muted);
}

.mm-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 22px;
  border-top: 1px solid var(--af-border);
  background: var(--af-sidebar);
  flex-shrink: 0;
}

.mm-footer-hint {
  font-size: 11.5px;
  color: var(--af-muted);
}

.mm-btn-ghost,
.mm-btn-primary {
  height: 32px;
  padding: 0 14px;
  border-radius: 7px;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 140ms ease;
}

.mm-btn-sm {
  height: 28px;
  padding: 0 10px;
  font-size: 11.5px;
}

.mm-btn-ghost {
  border: 1px solid var(--af-border-strong);
  background: transparent;
  color: var(--af-fg-secondary);
}

.mm-btn-ghost:hover:not(:disabled) {
  background: var(--af-btn-ghost-hover);
  color: var(--af-fg);
}

.mm-btn-primary {
  border: 1px solid var(--af-btn-primary-bg);
  background: var(--af-btn-primary-bg);
  color: var(--af-btn-primary-fg);
}

.mm-btn-primary:hover:not(:disabled) {
  background: var(--af-btn-primary-hover);
}

.mm-btn-primary:disabled,
.mm-btn-ghost:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

@media (max-width: 820px) {
  .mm-connect-grid,
  .mm-manual-bar,
  .mm-advanced-grid,
  .mm-role-grid {
    grid-template-columns: 1fr;
  }

  .mm-preset-row {
    grid-template-columns: 1fr;
    gap: 6px;
  }

  .mm-preset-ops {
    justify-content: flex-start;
  }
}
</style>
