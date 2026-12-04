import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { flushPromises, mount } from '@vue/test-utils';
import ElementPlus, { ElMessageBox } from 'element-plus';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';

import { modelsApi, profilesApi, projectsApi, runsApi } from '@/api/client';
import type { SoftwareSpecification } from '@/api/types';
import App from '@/App.vue';
import DesignedApisPanel from '@/components/DesignedApisPanel.vue';
import WorkbenchSidebar from '@/components/WorkbenchSidebar.vue';
import { setTheme, toggleTheme, useTheme } from '@/stores/theme';
import {
  LEFT_SIDEBAR_DEFAULT,
  LEFT_SIDEBAR_MAX,
  LEFT_SIDEBAR_MIN,
  resetSidebarLayout,
  RIGHT_SIDEBAR_DEFAULT,
  RIGHT_SIDEBAR_MAX,
  RIGHT_SIDEBAR_MIN,
  useWorkspaceStore,
} from '@/stores/workspace';
import { synthesizeDesignedApis } from '@/utils/apiDesign';
import ProjectCreateView from '@/views/ProjectCreateView.vue';
import ProjectDetailView from '@/views/ProjectDetailView.vue';
import RunDetailView from '@/views/RunDetailView.vue';

import { makeTestRouter } from './helpers';

vi.mock('@/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/client')>();
  return {
    ...actual,
    projectsApi: {
      list: vi.fn(),
      create: vi.fn(),
      get: vi.fn(),
      remove: vi.fn(),
      getSpec: vi.fn(),
      extract: vi.fn(),
      saveSpec: vi.fn(),
      confirm: vi.fn(),
      discardDraft: vi.fn(),
    },
    runsApi: {
      start: vi.fn(),
      get: vi.fn(),
      listByProject: vi.fn(),
      factory: vi.fn(),
      events: vi.fn(),
      cancel: vi.fn(),
      remove: vi.fn(),
      resume: vi.fn(),
      artifactUrl: (id: number) => `/api/runs/${id}/artifact`,
    },
    profilesApi: {
      list: vi.fn(),
      explain: vi.fn(),
    },
    modelsApi: {
      getConfig: vi.fn(),
      updateConfig: vi.fn(),
      addPreset: vi.fn(),
      batchAddPresets: vi.fn(),
      deletePreset: vi.fn(),
      discoverModels: vi.fn(),
      probeModel: vi.fn(),
      saveBundle: vi.fn(),
      deleteBundle: vi.fn(),
      getProjectRouting: vi.fn(),
      updateProjectRouting: vi.fn(),
    },
  };
});

function sampleSpec(): SoftwareSpecification {
  return {
    schema_version: '0.1',
    project_type: 'crud_web',
    goal: '管理社区活动与报名',
    actors: ['ADMIN', 'MEMBER'],
    entities: [
      {
        name: 'Activity',
        source: 'user_confirmed',
        fields: [
          { name: 'id', type: 'long', required: true },
          { name: 'title', type: 'string', required: true },
          { name: 'capacity', type: 'int', required: true },
        ],
      },
      {
        name: 'Registration',
        source: 'user_confirmed',
        fields: [
          { name: 'id', type: 'long', required: true },
          { name: 'activityId', type: 'long', required: true },
        ],
      },
    ],
    relations: [],
    pages: [{ name: 'ActivitiesPage', entity: 'Activity', path: '/activities' }],
    permissions: [
      { role: 'ADMIN', actions: ['create', 'read', 'update', 'delete'], source: 'user_confirmed' },
      { role: 'MEMBER', actions: ['read', 'create'], source: 'user_confirmed' },
    ],
    business_rules: [
      { id: 'BR01', text: 'Activity 容量达到上限后禁止新 Registration', source: 'user_confirmed' },
    ],
    acceptance_cases: [],
    technical_profile: {
      profile_id: 'demo-ts-mp',
      profile_version: '0.3',
      template_version: 'demo-0.2',
    },
    constraints: [],
    exclusions: [],
    capability_requests: [],
    recipe_requests: [],
    integrations: [],
    external_requirements: [],
  };
}

describe('Workbench redesign: theme, API synthesis, sidebar model config & XSS safety', () => {
  beforeEach(() => {
    setTheme('dark');
    vi.mocked(projectsApi.list).mockReset();
    vi.mocked(runsApi.listByProject).mockReset();
    vi.mocked(profilesApi.list).mockReset();
    vi.mocked(modelsApi.getConfig).mockReset();
    vi.mocked(modelsApi.updateConfig).mockReset();
    vi.mocked(modelsApi.addPreset).mockReset();
    vi.mocked(modelsApi.batchAddPresets).mockReset();
    vi.mocked(modelsApi.deletePreset).mockReset();
    vi.mocked(modelsApi.discoverModels).mockReset();
    vi.mocked(modelsApi.probeModel).mockReset();
    vi.mocked(modelsApi.saveBundle).mockReset();
    vi.mocked(modelsApi.deleteBundle).mockReset();
    vi.mocked(modelsApi.getProjectRouting).mockReset();
    vi.mocked(modelsApi.updateProjectRouting).mockReset();
  });

  it('toggles theme between dark and light and updates documentElement data-theme', async () => {
    const { theme } = useTheme();
    expect(theme.value).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

    toggleTheme();
    expect(theme.value).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');

    toggleTheme();
    expect(theme.value).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

    // 当浏览器支持 View Transitions API 且由点击事件触发时，从点击坐标展开圆形水波纹遮罩
    const animateSpy = vi.fn();
    const startTransitionSpy = vi.fn((cb: () => void) => {
      cb();
      return { ready: Promise.resolve(), finished: Promise.resolve() };
    });
    const origStart = (document as unknown as Record<string, unknown>).startViewTransition;
    const origAnimate = document.documentElement.animate;
    (document as unknown as Record<string, unknown>).startViewTransition = startTransitionSpy;
    document.documentElement.animate = animateSpy;

    try {
      const clickEv = new MouseEvent('click', { clientX: 980, clientY: 28 });
      toggleTheme(clickEv);
      expect(startTransitionSpy).toHaveBeenCalledTimes(1);
      expect(theme.value).toBe('light');
      await Promise.resolve();
      expect(animateSpy).toHaveBeenCalledTimes(1);
      const [keyframes, options] = animateSpy.mock.calls[0];
      expect(keyframes.clipPath[0]).toBe('circle(0px at 980px 28px)');
      expect(keyframes.clipPath[1]).toMatch(/^circle\(\d+(\.\d+)?px at 980px 28px\)$/);
      expect(options.pseudoElement).toBe('::view-transition-new(root)');
    } finally {
      (document as unknown as Record<string, unknown>).startViewTransition = origStart;
      document.documentElement.animate = origAnimate;
      setTheme('dark');
    }
  });

  it('synthesizes REST API endpoints from SoftwareSpecification and overlays blueprint modules', () => {
    const apis = synthesizeDesignedApis(sampleSpec(), [
      {
        phase: 'backend',
        version: 1,
        status: 'APPROVED_FOR_BUILD',
        blueprint_hash: 'abc123456789',
        module_count: 2,
        module_ids: ['activity-core', 'registration-svc'],
        sandbox_integrations: [],
      },
    ]);

    expect(apis.length).toBeGreaterThanOrEqual(12);
    const listActivity = apis.find((e) => e.method === 'GET' && e.path === '/api/v1/activities');
    expect(listActivity).toBeDefined();
    expect(listActivity?.moduleId).toBe('activity-core');
    expect(listActivity?.roles).toEqual(['ADMIN', 'MEMBER']);
    expect(listActivity?.ruleIds).toContain('BR01');

    const createReg = apis.find((e) => e.method === 'POST' && e.path === '/api/v1/registrations');
    expect(createReg).toBeDefined();
    expect(createReg?.moduleId).toBe('registration-svc');
    expect(createReg?.source).toBe('blueprint');
  });

  it('shows 工具配置 with tech profiles and opens centered ModelConfigModal without inline role list', async () => {
    vi.mocked(projectsApi.list).mockResolvedValue({
      items: [{ id: 1, name: '社区活动报名', active_spec_id: 3, created_at: '2026-11-25T10:00:00' }],
    });
    vi.mocked(profilesApi.list).mockResolvedValue([
      {
        profile_id: 'demo-ts-mp',
        profile_version: '0.3',
        template_version: 'demo-0.2',
        frontend_language: 'TS',
        orm: 'MyBatis-Plus',
        recommended: true,
        notes: ['TypeScript 强类型前后端联调'],
      },
    ]);
    vi.mocked(modelsApi.getConfig).mockResolvedValue({
      config_source: 'custom',
      writable: true,
      roles: [
        {
          role: 'dept_coder',
          label: '部门编码引擎',
          provider: 'deepseek_official',
          model: 'deepseek-flash',
          base_url: 'https://api.deepseek.com/v1',
          base_url_host: 'api.deepseek.com',
          api_key_env: 'DEEPSEEK_API_KEY',
          api_key_present: true,
          enabled: true,
          supports_tools: true,
          max_output_tokens: 8192,
          timeout_seconds: 180,
          source: 'custom',
        },
      ],
      custom_models: [
        {
          id: 'deepseek-official-deepseek-flash',
          name: 'DeepSeek Flash',
          provider: 'deepseek_official',
          model: 'deepseek-flash',
          base_url: 'https://api.deepseek.com/v1',
          base_url_host: 'api.deepseek.com',
          api_key_env: 'DEEPSEEK_API_KEY',
          api_key_present: true,
          supports_tools: true,
          max_output_tokens: 8192,
          timeout_seconds: 180,
          removable: false,
        },
      ],
    });

    const router = makeTestRouter();
    await router.push('/');
    await router.isReady();

    const wrapper = mount(WorkbenchSidebar, {
      global: { plugins: [ElementPlus, router], stubs: { Teleport: true } },
    });
    await flushPromises();
    await nextTick();

    expect(wrapper.text()).toContain('社区活动报名');
    const toolsTab = wrapper.get('[data-testid="sidebar-tab-models"]');
    expect(toolsTab.text().trim()).toBe('工具配置');

    await toolsTab.trigger('click');
    await nextTick();

    // 侧边栏「工具配置」顶部优先展示「模型配置」卡片，其次才是「已有技术选型」，且不直接展开角色列表/下拉框/启用开关
    const toolsPanel = wrapper.get('[data-testid="sidebar-model-config"]');
    const panelChildren = toolsPanel.findAll(':scope > .sb-card');
    expect(panelChildren[0].attributes('data-testid')).toBe('sidebar-model-entry-card');
    expect(toolsPanel.find('[data-testid="sidebar-tech-profiles"]').exists()).toBe(true);
    expect(toolsPanel.text()).toContain('demo-ts-mp@0.3');
    expect(toolsPanel.text()).toContain('TypeScript 强类型前端 + MyBatis-Plus');
    expect(toolsPanel.text()).not.toContain('AI 通俗解释');
    expect(toolsPanel.find('[data-testid="open-model-config-btn"]').text()).toContain('模型配置');
    expect(toolsPanel.find('[data-testid="model-role-dept_coder"]').exists()).toBe(false);
    expect(toolsPanel.find('[data-testid="role-model-select-dept_coder"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="model-config-modal"]').exists()).toBe(false);

    // 点击「模型配置」按钮在中间弹出大模型管理框
    await toolsPanel.get('[data-testid="open-model-config-btn"]').trigger('click');
    await nextTick();

    const modal = wrapper.get('[data-testid="model-config-modal"]');
    expect(modal.find('[data-testid="custom-models-section"]').exists()).toBe(true);
    expect(modal.find('[data-testid="toggle-manual-add-btn"]').exists()).toBe(false);
    expect(modal.find('[data-testid="manual-model-form"]').exists()).toBe(false);
    expect(modal.find('[data-testid="advanced-params-dropdown"]').exists()).toBe(true);
    expect(modal.find('[data-testid="advanced-params-body"]').exists()).toBe(false);
    await wrapper.get('[data-testid="toggle-advanced-params-btn"]').trigger('click');
    await nextTick();
    expect(wrapper.find('[data-testid="advanced-params-body"]').exists()).toBe(true);
    expect(modal.find('[data-testid="role-model-allocation-section"]').exists()).toBe(true);
    // 角色区域仅保留下拉选择，不展示启用/停用标签或角色高级编辑器
    const roleSection = modal.get('[data-testid="role-model-allocation-section"]');
    expect(roleSection.find('[data-testid="role-model-select-dept_coder"]').exists()).toBe(true);
    expect(roleSection.find('[data-testid="edit-role-model"]').exists()).toBe(false);
    expect(roleSection.text()).not.toContain('启用');
    expect(roleSection.text()).not.toContain('停用');

    // 点击遮罩层或按 Esc 不会意外关闭弹窗，必须点击右上角叉号
    await modal.trigger('click');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(wrapper.find('[data-testid="model-config-modal"]').exists()).toBe(true);

    await modal.get('[data-testid="close-model-config-modal"]').trigger('click');
    await nextTick();
    expect(wrapper.find('[data-testid="model-config-modal"]').exists()).toBe(false);
  });

  it('renders 2:5:3 workbench layout with one-click theme toggle on authenticated routes', async () => {
    vi.mocked(projectsApi.list).mockResolvedValue({ items: [] });
    vi.mocked(profilesApi.list).mockResolvedValue([]);
    vi.mocked(modelsApi.getConfig).mockResolvedValue({
      config_source: 'default',
      writable: true,
      roles: [],
    });

    const router = makeTestRouter();
    await router.push('/');
    await router.isReady();

    const wrapper = mount(App, {
      global: { plugins: [ElementPlus, router] },
    });
    await flushPromises();
    await nextTick();

    expect(wrapper.find('[data-testid="workbench-grid"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="workbench-sidebar"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="workbench-inspector"]').exists()).toBe(true);

    await wrapper.get('[data-testid="theme-toggle"]').trigger('click');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it('contains zero v-html across all redesigned Vue files', () => {
    const files = [
      '../src/App.vue',
      '../src/components/ModelConfigModal.vue',
      '../src/components/ProjectModelPicker.vue',
      '../src/components/WorkbenchSidebar.vue',
      '../src/components/DesignedApisPanel.vue',
      '../src/components/FactoryFlowchart.vue',
      '../src/components/RunEventsPanel.vue',
      '../src/components/RunVerificationPanel.vue',
      '../src/components/StandardAssemblyTodo.vue',
      '../src/views/ProjectCreateView.vue',
      '../src/views/ProjectDetailView.vue',
      '../src/views/ProjectListView.vue',
      '../src/views/RunDetailView.vue',
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(__dirname, rel), 'utf-8');
      expect(src).not.toContain('v-html');
    }
  });

  it('hides right inspector by default, toggles it, and resizes both sidebars via drag handles', async () => {
    resetSidebarLayout();
    vi.mocked(projectsApi.list).mockResolvedValue({ items: [] });
    vi.mocked(profilesApi.list).mockResolvedValue([]);
    vi.mocked(modelsApi.getConfig).mockResolvedValue({
      config_source: 'default',
      writable: true,
      roles: [],
    });

    const router = makeTestRouter();
    await router.push('/projects/new');
    await router.isReady();

    const wrapper = mount(App, {
      global: { plugins: [ElementPlus, router] },
    });
    await flushPromises();
    await nextTick();

    const workspace = useWorkspaceStore();
    const inspector = wrapper.get('[data-testid="workbench-inspector"]');
    // 右侧边栏默认不显示
    expect(workspace.rightPanelOpen).toBe(false);
    expect((inspector.element as HTMLElement).style.display).toBe('none');

    // 点击顶栏按钮展开右侧边栏
    await wrapper.get('[data-testid="toggle-right-panel"]').trigger('click');
    await nextTick();
    expect(workspace.rightPanelOpen).toBe(true);
    expect((inspector.element as HTMLElement).style.display).not.toBe('none');

    // 拖拽左侧分割线调整左侧栏宽度（并验证上限 clamp）
    const leftResizer = wrapper.get('[data-testid="resize-left"]');
    await leftResizer.trigger('mousedown', { clientX: 264 });
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 344 }));
    window.dispatchEvent(new MouseEvent('mouseup'));
    await nextTick();
    expect(workspace.leftSidebarWidth).toBe(LEFT_SIDEBAR_DEFAULT + 80);

    await leftResizer.trigger('mousedown', { clientX: 344 });
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1200 }));
    window.dispatchEvent(new MouseEvent('mouseup'));
    await nextTick();
    expect(workspace.leftSidebarWidth).toBe(LEFT_SIDEBAR_MAX);

    await leftResizer.trigger('dblclick');
    await nextTick();
    expect(workspace.leftSidebarWidth).toBe(LEFT_SIDEBAR_DEFAULT);

    // 拖拽右侧分割线调整右侧栏宽度（向左拖增宽，向右拖变窄并 clamp）
    const rightResizer = wrapper.get('[data-testid="resize-right"]');
    await rightResizer.trigger('mousedown', { clientX: 900 });
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 820 }));
    window.dispatchEvent(new MouseEvent('mouseup'));
    await nextTick();
    expect(workspace.rightSidebarWidth).toBe(RIGHT_SIDEBAR_DEFAULT + 80);

    await rightResizer.trigger('mousedown', { clientX: 820 });
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1600 }));
    window.dispatchEvent(new MouseEvent('mouseup'));
    await nextTick();
    expect(workspace.rightSidebarWidth).toBe(RIGHT_SIDEBAR_MIN);

    // 验证左右边界常量合理
    expect(LEFT_SIDEBAR_MIN).toBeLessThan(LEFT_SIDEBAR_DEFAULT);
    expect(RIGHT_SIDEBAR_MAX).toBeGreaterThan(RIGHT_SIDEBAR_DEFAULT);

    // 再次点击顶栏按钮收起右侧边栏
    await wrapper.get('[data-testid="toggle-right-panel"]').trigger('click');
    await nextTick();
    expect(workspace.rightPanelOpen).toBe(false);
  });

  it('creates a project conversationally from the bottom composer in ProjectCreateView', async () => {
    vi.mocked(projectsApi.create).mockResolvedValue({
      id: 21,
      name: '社区活动报名系统',
      active_spec_id: null,
      created_at: '2026-11-25T14:00:00',
      requirement: '我想做一个社区活动报名系统，支持管理员发布活动和居民在线报名。',
    });
    vi.mocked(projectsApi.list).mockResolvedValue({ items: [] });

    const router = makeTestRouter();
    await router.push('/projects/new');
    await router.isReady();

    const wrapper = mount(ProjectCreateView, {
      attachTo: document.body,
      global: { plugins: [ElementPlus, router] },
    });
    await flushPromises();
    await nextTick();

    expect(wrapper.find('[data-testid="chat-composer"]').exists()).toBe(true);
    // 新建项目输入框内也提供带大脑图标的项目模型搭配切换按钮
    const createBrainBtn = wrapper.get('[data-testid="chat-composer"] [data-testid="project-model-picker-btn"]');
    expect(createBrainBtn.find('.pmp-brain-icon').exists()).toBe(true);
    const input = wrapper.get('[data-testid="create-requirement-input"]');
    await input.setValue('我想做一个社区活动报名系统，支持管理员发布活动、设置人数上限，居民可以在线报名。');
    await wrapper.get('[data-testid="create-send-btn"]').trigger('click');
    await flushPromises();

    expect(projectsApi.create).toHaveBeenCalledTimes(1);
    const [nameArg, reqArg] = vi.mocked(projectsApi.create).mock.calls[0];
    expect(nameArg).toBe('社区活动报名系统');
    expect(reqArg).toContain('管理员发布活动');
    expect(router.currentRoute.value.name).toBe('project-detail');
    expect(router.currentRoute.value.params.id).toBe('21');
    wrapper.unmount();
  });

  it('sends follow-up requirements from ProjectDetailView bottom composer and opens right panel on demand', async () => {
    resetSidebarLayout();
    const baseSpec = sampleSpec();
    vi.mocked(projectsApi.get).mockResolvedValue({
      id: 9,
      name: '社区活动报名系统',
      active_spec_id: null,
      created_at: '2026-11-25T14:00:00',
      requirement: '社区活动报名系统',
    });
    vi.mocked(projectsApi.getSpec).mockResolvedValue({
      spec_id: 3,
      version: 1,
      draft_revision: 1,
      confirmed: false,
      confirmed_at: null,
      hash: 'a'.repeat(64),
      spec: baseSpec,
      pending: [],
      issues: [],
      summary: '社区活动摘要',
      missing_fields: [],
      questions: [],
    });
    vi.mocked(projectsApi.saveSpec).mockImplementation(async (_pid, _v, _r, body) => ({
      spec_id: 3,
      version: 1,
      draft_revision: 2,
      confirmed: false,
      confirmed_at: null,
      hash: 'b'.repeat(64),
      spec: JSON.parse(JSON.stringify(body)) as SoftwareSpecification,
      pending: [],
      issues: [],
      summary: '社区活动摘要',
      missing_fields: [],
      questions: [],
    }));
    vi.mocked(runsApi.listByProject).mockResolvedValue({ items: [] });

    const router = makeTestRouter();
    await router.push('/projects/9');
    await router.isReady();

    const wrapper = mount(ProjectDetailView, {
      props: { id: '9' },
      global: { plugins: [ElementPlus, router] },
    });
    await flushPromises();
    await nextTick();

    const workspace = useWorkspaceStore();
    expect(workspace.rightPanelOpen).toBe(false);

    // 通过底部对话框追加业务规则并自动保存
    await wrapper.get('[data-testid="chat-composer-input"]').setValue('活动开始前 2 小时禁止取消报名');
    await wrapper.get('[data-testid="chat-composer-send"]').trigger('click');
    await flushPromises();
    await nextTick();

    expect(projectsApi.saveSpec).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('活动开始前 2 小时禁止取消报名');

    // 中间栏右上角已不再显示「定位右侧规格 / 定位接口与验收」按钮
    expect(wrapper.find('[data-testid="open-right-inspector"]').exists()).toBe(false);
    // 点击对话流中的内联链接可按需展开右侧面板
    const inlineLink = wrapper.findAll('button.inline-link')[0];
    await inlineLink.trigger('click');
    expect(workspace.rightPanelOpen).toBe(true);
  });

  it('unifies right inspector tabs to [设计接口, 验收交付] across flowchart views and puts routing in left project dropdown', async () => {
    resetSidebarLayout();
    const baseSpec = sampleSpec();
    vi.mocked(projectsApi.list).mockResolvedValue({
      items: [{ id: 8, name: '民宿预订系统', active_spec_id: 3, created_at: '2026-11-25T10:00:00' }],
    });
    vi.mocked(projectsApi.get).mockResolvedValue({
      id: 8,
      name: '民宿预订系统',
      active_spec_id: 3,
      created_at: '2026-11-25T10:00:00',
      requirement: '民宿预订系统',
    });
    vi.mocked(projectsApi.getSpec).mockResolvedValue({
      spec_id: 3,
      version: 1,
      draft_revision: 1,
      confirmed: true,
      confirmed_at: '2026-11-25T10:05:00',
      hash: 'a'.repeat(64),
      spec: baseSpec,
      pending: [],
      issues: [],
      summary: '民宿摘要',
      missing_fields: [],
      questions: [],
    });
    vi.mocked(runsApi.listByProject).mockResolvedValue({
      items: [
        {
          id: 10,
          project_id: 8,
          spec_id: 3,
          status: 'SUCCEEDED',
          error_code: null,
          cancel_requested: false,
          lease_owner: null,
          created_at: '2026-11-25T10:10:00',
          updated_at: '2026-11-25T10:12:00',
        },
      ],
    });
    vi.mocked(runsApi.get).mockResolvedValue({
      id: 10,
      project_id: 8,
      spec_id: 3,
      status: 'SUCCEEDED',
      phase: 'verify',
      error_code: null,
      created_at: '2026-11-25T10:10:00',
      updated_at: '2026-11-25T10:12:00',
      tasks: { total: 4, done: 4 },
      cost: { currency_unit: 'micro_yuan', settled_micro: 1_000_000, reserved_micro: 0, unknown_calls: 0 },
      artifacts: [],
      verification: null,
      cancellation: null,
      code_delivery_status: 'PASS',
      external_readiness: 'NOT_REQUIRED',
      external_notice: null,
      external_services: [],
    });
    vi.mocked(runsApi.events).mockResolvedValue({ run_id: 10, items: [], latest_sequence: 0 });
    vi.mocked(runsApi.factory).mockResolvedValue({
      run_id: 10,
      project_id: 8,
      run_status: 'SUCCEEDED',
      factory_active: false,
      current_phase: 'idle',
      integration_rounds: {},
      blueprints: [],
      backend_departments: [],
      frontend_departments: [],
      open_defects: [],
      resolved_defects: [],
      cost_by_department: {},
      model_routing_snapshot: [
        {
          role: 'chief_architect',
          provider: 'deepseek_official',
          model: 'deepseek-reasoner',
          base_url_host: 'api.deepseek.com',
          api_key_env: 'DEEPSEEK_API_KEY',
          api_key_present: true,
          enabled: true,
          supports_tools: false,
        },
      ],
    });
    vi.mocked(profilesApi.list).mockResolvedValue([]);
    vi.mocked(modelsApi.getConfig).mockResolvedValue({
      config_source: 'custom',
      writable: true,
      roles: [],
    });

    // 1) ProjectDetailView 冻结态默认进入工厂组装流程图：右上角紧凑 TodoList + 主体实时运行流程图 + 右栏仅 2 Tab（设计接口 / 验收交付）
    const router = makeTestRouter();
    await router.push('/projects/8');
    await router.isReady();
    const projectWrapper = mount(ProjectDetailView, {
      props: { id: '8' },
      global: { plugins: [ElementPlus, router] },
    });
    await flushPromises();
    await nextTick();

    // TodoList 放在中间栏顶栏右侧（.stage-bar 内），不在页面正文 .stage-scroll 内
    expect(projectWrapper.find('.stage-bar [data-testid="standard-todo-widget"]').exists()).toBe(true);
    expect(projectWrapper.find('.stage-scroll [data-testid="standard-todo-widget"]').exists()).toBe(false);
    // 右侧边栏 4 个选项放在固定顶部边栏（.inspector-header），不在滚动内容区 .inspector-body 内
    expect(projectWrapper.find('.inspector-header [data-testid="inspector-tabs"]').exists()).toBe(true);
    expect(projectWrapper.find('.inspector-body [data-testid="inspector-tabs"]').exists()).toBe(false);
    expect(projectWrapper.find('[data-testid="live-run-flowchart"]').exists()).toBe(true);
    // 工厂组装流程图界面全屏仅放工作流画布，不渲染底部运行模式 / 开始生成操作栏
    expect(projectWrapper.find('[data-testid="chat-composer"]').exists()).toBe(false);
    expect(projectWrapper.find('[data-testid="run-mode-selector"]').exists()).toBe(false);
    // 已移除底部「当前实时运行 / 独立全屏运行视图」栏与中间右上角定位按钮
    expect(projectWrapper.find('.latest-run-banner').exists()).toBe(false);
    expect(projectWrapper.find('[data-testid="open-right-inspector"]').exists()).toBe(false);
    expect(projectWrapper.text()).not.toContain('独立全屏运行视图');
    const flowchartTabs = projectWrapper
      .findAll('[data-testid="inspector-tabs"] button')
      .map((b) => b.text().trim());
    expect(flowchartTabs).toEqual(['设计接口', '需求规格', '验收交付', '事件流 (0)']);

    // 切换中间到「对话反问流」，TodoList 依然在顶栏右侧可见，右侧边栏 Tab 列表完全不变（不增不减）
    await projectWrapper.get('[data-testid="center-tab-chat"]').trigger('click');
    await nextTick();
    expect(projectWrapper.find('.stage-bar [data-testid="standard-todo-widget"]').exists()).toBe(true);
    // 已冻结历史会话不再展示禁用对话框与冗余的「重新提取 / 重新生成草稿」按钮
    expect(projectWrapper.find('[data-testid="chat-composer-box"]').exists()).toBe(false);
    expect(projectWrapper.find('[data-testid="chat-composer-input"]').exists()).toBe(false);
    // 切回对话反问流后，运行模式与开始生成操作栏在此展示
    expect(projectWrapper.find('[data-testid="run-mode-selector"]').exists()).toBe(true);
    expect(projectWrapper.find('[data-testid="extract-spec-btn"]').exists()).toBe(false);
    expect(projectWrapper.text()).not.toContain('重新提取');
    expect(projectWrapper.text()).toContain('创建新版本草稿以修改');
    const chatTabs = projectWrapper
      .findAll('[data-testid="inspector-tabs"] button')
      .map((b) => b.text().trim());
    expect(chatTabs).toEqual(flowchartTabs);

    // 点击「创建新版本草稿以修改」后，重新展示可用对话框与「取消修改」按钮
    const reopenBtn = projectWrapper.findAll('button').find((b) => b.text().includes('创建新版本草稿以修改'));
    expect(reopenBtn).toBeDefined();
    await reopenBtn!.trigger('click');
    await nextTick();
    expect(projectWrapper.find('[data-testid="chat-composer-box"]').exists()).toBe(true);
    expect((projectWrapper.get('[data-testid="chat-composer-input"]').element as HTMLTextAreaElement).disabled).toBe(false);
    expect(projectWrapper.find('[data-testid="cancel-reopen-btn"]').exists()).toBe(true);

    // 点击「取消修改」可退回只读冻结态
    await projectWrapper.get('[data-testid="cancel-reopen-btn"]').trigger('click');
    await nextTick();
    expect(projectWrapper.find('[data-testid="chat-composer-box"]').exists()).toBe(false);

    // 2) RunDetailView 右栏同样严格统一为 4 Tab（顶部边栏固定不随滚动消失），TodoList 在顶栏右侧
    const runWrapper = mount(RunDetailView, {
      props: { id: '10' },
      global: { plugins: [ElementPlus, router] },
    });
    await flushPromises();
    await nextTick();

    const rdTabs = runWrapper.findAll('[data-testid="inspector-tabs"] button').map((b) => b.text().trim());
    expect(rdTabs).toEqual(['设计接口', '需求规格', '验收交付', '事件流 (0)']);
    expect(runWrapper.find('.run-head [data-testid="standard-todo-widget"]').exists()).toBe(true);
    expect(runWrapper.find('.rd-scroll [data-testid="standard-todo-widget"]').exists()).toBe(false);
    expect(runWrapper.find('.inspector-header [data-testid="inspector-tabs"]').exists()).toBe(true);
    expect(runWrapper.find('.inspector-body [data-testid="inspector-tabs"]').exists()).toBe(false);

    // 3) 左侧边栏对应项目的下拉框支持切换查看「历史进程」与「模型路由」
    const sidebarWrapper = mount(WorkbenchSidebar, {
      global: { plugins: [ElementPlus, router] },
    });
    await flushPromises();
    await nextTick();

    // 点击左侧历史运行 #10 直接在项目页工厂流程图内展示，不跳独立全屏运行页
    await sidebarWrapper.get('[data-testid="project-run-entry-10"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('project-detail');
    expect(router.currentRoute.value.query.run).toBe('10');
    expect(router.currentRoute.value.query.view).toBe('flowchart');

    await sidebarWrapper.get('[data-testid="project-subtab-routing-8"]').trigger('click');
    await flushPromises();
    await nextTick();

    const routingPanel = sidebarWrapper.get('[data-testid="project-routing-panel-8"]');
    expect(routingPanel.text()).toContain('deepseek-reasoner');
  });

  it('groups designed APIs by feature dropdowns and keeps all outer & inner dropdowns collapsed by default', async () => {
    const wrapper = mount(DesignedApisPanel, {
      props: {
        spec: sampleSpec(),
      },
    });

    // 初始仅显示功能大下拉框（activity / registration / auth），内部 GET/POST/PUT/DELETE 均未渲染展开
    const groups = wrapper.findAll('.api-group');
    expect(groups.length).toBe(3);
    expect(wrapper.findAll('.api-item').length).toBe(0);

    // 点击 activity 大下拉框后，才显示其内部 5 个接口，且单条接口详情默认仍关闭
    await wrapper.get('[data-testid="api-group-toggle-activity"]').trigger('click');
    await nextTick();
    expect(wrapper.findAll('.api-item').length).toBe(5);
    expect(wrapper.findAll('.api-detail').length).toBe(0);

    // 再点击其中一条接口后，展开该条接口的入参/出参详情
    await wrapper.get('[data-testid="designed-api-toggle-activity-create"]').trigger('click');
    await nextTick();
    expect(wrapper.find('[data-testid="designed-api-detail-activity-create"]').exists()).toBe(true);
  });

  it('discovers models by BASE_URL + API_KEY, batch adds, probes connectivity, assigns role, and deletes model', async () => {
    vi.mocked(projectsApi.list).mockResolvedValue({ items: [] });
    vi.mocked(profilesApi.list).mockResolvedValue([]);
    vi.mocked(modelsApi.getConfig).mockResolvedValue({
      config_source: 'custom',
      writable: true,
      roles: [
        {
          role: 'dept_coder',
          label: '部门编码引擎',
          provider: 'deepseek_official',
          model: 'deepseek-flash',
          base_url: 'https://api.deepseek.com/v1',
          base_url_host: 'api.deepseek.com',
          api_key_env: 'DEEPSEEK_API_KEY',
          api_key_present: true,
          enabled: true,
          supports_tools: true,
          max_output_tokens: 8192,
          timeout_seconds: 180,
          source: 'custom',
        },
      ],
      custom_models: [
        {
          id: 'deepseek-official-deepseek-flash',
          name: 'DeepSeek Flash',
          provider: 'deepseek_official',
          model: 'deepseek-flash',
          base_url: 'https://api.deepseek.com/v1',
          base_url_host: 'api.deepseek.com',
          api_key_env: 'DEEPSEEK_API_KEY',
          api_key_present: true,
          key_source: 'env',
          supports_tools: true,
          max_output_tokens: 8192,
          timeout_seconds: 180,
          removable: true,
        },
      ],
    });
    vi.mocked(modelsApi.discoverModels).mockResolvedValue({
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      endpoint_used: 'https://dashscope.aliyuncs.com/compatible-mode/v1/models',
      latency_ms: 142,
      models: [
        { id: 'qwen3-coder-plus', owned_by: 'alibaba', already_added: false },
        { id: 'qwen-max', owned_by: 'alibaba', already_added: false },
      ],
    });
    vi.mocked(modelsApi.batchAddPresets).mockResolvedValue({
      config_source: 'custom',
      writable: true,
      roles: [
        {
          role: 'dept_coder',
          label: '部门编码引擎',
          provider: 'deepseek_official',
          model: 'deepseek-flash',
          base_url: 'https://api.deepseek.com/v1',
          base_url_host: 'api.deepseek.com',
          api_key_env: 'DEEPSEEK_API_KEY',
          api_key_present: true,
          enabled: true,
          supports_tools: true,
          max_output_tokens: 8192,
          timeout_seconds: 180,
          source: 'custom',
        },
      ],
      custom_models: [
        {
          id: 'deepseek-official-deepseek-flash',
          name: 'DeepSeek Flash',
          provider: 'deepseek_official',
          model: 'deepseek-flash',
          base_url: 'https://api.deepseek.com/v1',
          base_url_host: 'api.deepseek.com',
          api_key_env: 'DEEPSEEK_API_KEY',
          api_key_present: true,
          key_source: 'env',
          supports_tools: true,
          max_output_tokens: 8192,
          timeout_seconds: 180,
          removable: true,
        },
        {
          id: 'openai-compatible-qwen3-coder-plus',
          name: 'qwen3-coder-plus',
          provider: 'openai_compatible',
          model: 'qwen3-coder-plus',
          base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          base_url_host: 'dashscope.aliyuncs.com',
          api_key_env: 'AF_CUSTOM_KEY_AABBCC112233',
          api_key_present: true,
          api_key_masked: 'sk-••••9999',
          key_source: 'vault',
          supports_tools: true,
          max_output_tokens: 8192,
          timeout_seconds: 180,
          removable: true,
        },
      ],
    });
    vi.mocked(modelsApi.probeModel).mockResolvedValue({
      ok: true,
      model: 'qwen3-coder-plus',
      base_url_host: 'dashscope.aliyuncs.com',
      latency_ms: 268,
      http_status: 200,
      message: '连接成功（268 ms）',
      response_model: 'qwen3-coder-plus',
    });
    vi.mocked(modelsApi.updateConfig).mockResolvedValue({
      config_source: 'custom',
      writable: true,
      roles: [
        {
          role: 'dept_coder',
          label: '部门编码引擎',
          provider: 'openai_compatible',
          model: 'qwen3-coder-plus',
          base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          base_url_host: 'dashscope.aliyuncs.com',
          api_key_env: 'AF_CUSTOM_KEY_AABBCC112233',
          api_key_present: true,
          enabled: true,
          supports_tools: true,
          max_output_tokens: 8192,
          timeout_seconds: 180,
          source: 'custom',
        },
      ],
      custom_models: [
        {
          id: 'openai-compatible-qwen3-coder-plus',
          name: 'qwen3-coder-plus',
          provider: 'openai_compatible',
          model: 'qwen3-coder-plus',
          base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          base_url_host: 'dashscope.aliyuncs.com',
          api_key_env: 'AF_CUSTOM_KEY_AABBCC112233',
          api_key_present: true,
          api_key_masked: 'sk-••••9999',
          key_source: 'vault',
          supports_tools: true,
          max_output_tokens: 8192,
          timeout_seconds: 180,
          removable: true,
        },
      ],
    });
    vi.mocked(modelsApi.deletePreset).mockResolvedValue({
      config_source: 'custom',
      writable: true,
      roles: [
        {
          role: 'dept_coder',
          label: '部门编码引擎',
          provider: 'openai_compatible',
          model: 'qwen3-coder-plus',
          base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          base_url_host: 'dashscope.aliyuncs.com',
          api_key_env: 'AF_CUSTOM_KEY_AABBCC112233',
          api_key_present: true,
          enabled: true,
          supports_tools: true,
          max_output_tokens: 8192,
          timeout_seconds: 180,
          source: 'custom',
        },
      ],
      custom_models: [],
    });

    const router = makeTestRouter();
    await router.push('/');
    await router.isReady();

    const wrapper = mount(WorkbenchSidebar, {
      global: { plugins: [ElementPlus, router], stubs: { Teleport: true } },
    });
    await flushPromises();
    await nextTick();

    await wrapper.get('[data-testid="sidebar-tab-models"]').trigger('click');
    await nextTick();
    await wrapper.get('[data-testid="open-model-config-btn"]').trigger('click');
    await nextTick();

    // 1) 输入 BASE_URL + API_KEY 自动拉取可用模型
    await wrapper
      .get('[data-testid="preset-baseurl-input"]')
      .setValue('https://dashscope.aliyuncs.com/compatible-mode/v1');
    await wrapper.get('[data-testid="preset-apikey-input"]').setValue('sk-live-demo-key-9999');
    await wrapper.get('[data-testid="discover-models-btn"]').trigger('click');
    await flushPromises();
    await nextTick();

    expect(modelsApi.discoverModels).toHaveBeenCalledWith({
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      api_key: 'sk-live-demo-key-9999',
    });
    expect(wrapper.find('[data-testid="discovered-models-panel"]').exists()).toBe(true);

    // 2) 勾选拉取到的模型并一键批量添加
    await wrapper.get('[data-testid="select-discovered-qwen3-coder-plus"]').setValue(true);
    await wrapper.get('[data-testid="batch-add-models-btn"]').trigger('click');
    await flushPromises();
    await nextTick();

    expect(modelsApi.batchAddPresets).toHaveBeenCalledTimes(1);
    expect(
      wrapper.find('[data-testid="custom-model-item-openai-compatible-qwen3-coder-plus"]').exists(),
    ).toBe(true);
    expect(wrapper.text()).toContain('sk-••••9999');

    // 3) 点击已添加模型的「测试」发送极小探活请求并展示延迟
    await wrapper
      .get('[data-testid="probe-preset-openai-compatible-qwen3-coder-plus"]')
      .trigger('click');
    await flushPromises();
    await nextTick();

    expect(modelsApi.probeModel).toHaveBeenCalledWith({
      preset_id: 'openai-compatible-qwen3-coder-plus',
    });
    expect(
      wrapper.get('[data-testid="probe-result-openai-compatible-qwen3-coder-plus"]').text(),
    ).toContain('268ms');

    // 4) 在弹窗下半部分为 dept_coder 角色选择该模型
    const select = wrapper.get('[data-testid="role-model-select-dept_coder"]');
    await select.setValue('openai-compatible-qwen3-coder-plus');
    await flushPromises();

    expect(modelsApi.updateConfig).toHaveBeenCalledTimes(1);
    expect(vi.mocked(modelsApi.updateConfig).mock.calls[0][0][0].model).toBe('qwen3-coder-plus');
    expect(vi.mocked(modelsApi.updateConfig).mock.calls[0][0][0].api_key_env).toBe(
      'AF_CUSTOM_KEY_AABBCC112233',
    );
    expect(vi.mocked(modelsApi.updateConfig).mock.calls[0][0][0].enabled).toBe(true);

    // 5) 删除已添加的模型
    await wrapper
      .get('[data-testid="delete-preset-openai-compatible-qwen3-coder-plus"]')
      .trigger('click');
    await flushPromises();
    await nextTick();

    expect(modelsApi.deletePreset).toHaveBeenCalledWith('openai-compatible-qwen3-coder-plus');
    expect(
      wrapper.find('[data-testid="custom-model-item-openai-compatible-qwen3-coder-plus"]').exists(),
    ).toBe(false);
  });

  it('toggles project dropdown without navigating, navigates only on child history click, and deletes project after confirm', async () => {
    resetSidebarLayout();
    const workspace = useWorkspaceStore();
    workspace.activeProjectId = null;
    workspace.expandedProjectIds = {};
    workspace.projectRuns = {};

    vi.mocked(projectsApi.list).mockResolvedValue({
      items: [
        { id: 31, name: '活动报名项目', active_spec_id: 5, created_at: '2026-11-25T10:00:00' },
      ],
    });
    vi.mocked(runsApi.listByProject).mockResolvedValue({
      items: [
        {
          id: 99,
          project_id: 31,
          spec_id: 5,
          status: 'SUCCEEDED',
          error_code: null,
          cancel_requested: false,
          lease_owner: null,
          created_at: '2026-11-25T10:05:00',
          updated_at: '2026-11-25T10:08:00',
        },
      ],
    });
    vi.mocked(projectsApi.remove).mockResolvedValue({ deleted: true, project_id: 31 });
    vi.mocked(profilesApi.list).mockResolvedValue([]);
    vi.mocked(modelsApi.getConfig).mockResolvedValue({
      config_source: 'default',
      writable: true,
      roles: [],
    });

    const router = makeTestRouter();
    await router.push('/');
    await router.isReady();

    const wrapper = mount(WorkbenchSidebar, {
      global: { plugins: [ElementPlus, router] },
    });
    await flushPromises();
    await nextTick();

    // 1) 点击项目名称只展开下拉框，中间路由保持在 '/' 不跳转
    expect(wrapper.find('[data-testid="project-dropdown-31"]').exists()).toBe(false);
    await wrapper.get('[data-testid="project-toggle-31"]').trigger('click');
    await flushPromises();
    await nextTick();
    expect(wrapper.find('[data-testid="project-dropdown-31"]').exists()).toBe(true);
    expect(router.currentRoute.value.name).toBe('projects');

    // 2) 点击下拉框内的「需求对话与规格」才跳转
    await wrapper.get('[data-testid="project-chat-entry-31"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('project-detail');
    expect(router.currentRoute.value.params.id).toBe('31');
    expect(router.currentRoute.value.query.view).toBe('chat');

    // 3) 点击垃圾桶按钮：先测试取消删除（不调用 remove），再测试确认删除
    const confirmSpy = vi.spyOn(ElMessageBox, 'confirm');
    confirmSpy.mockRejectedValueOnce('cancel');
    await wrapper.get('[data-testid="delete-project-31"]').trigger('click');
    await flushPromises();
    expect(projectsApi.remove).not.toHaveBeenCalled();

    confirmSpy.mockResolvedValueOnce('confirm' as never);
    await wrapper.get('[data-testid="delete-project-31"]').trigger('click');
    await flushPromises();
    await nextTick();

    expect(projectsApi.remove).toHaveBeenCalledWith(31);
    expect(wrapper.find('[data-testid="project-row-31"]').exists()).toBe(false);
    expect(router.currentRoute.value.name).toBe('projects');
    confirmSpy.mockRestore();
  });

  it('supports one-click confirm all pending items, hides run-mode during draft, and translates roles cleanly', async () => {
    resetSidebarLayout();
    const pendingSpec = sampleSpec();
    pendingSpec.entities[0].source = 'pending';
    pendingSpec.permissions[0].source = 'pending';
    pendingSpec.business_rules[0].source = 'pending';

    vi.mocked(projectsApi.get).mockResolvedValue({
      id: 40,
      name: '宠物寄养小店',
      active_spec_id: null,
      created_at: '2026-11-25T16:00:00',
      requirement: '我想做一个宠物寄养预约的小网站',
    });
    vi.mocked(projectsApi.getSpec).mockResolvedValue({
      spec_id: 9,
      version: 1,
      draft_revision: 1,
      confirmed: false,
      confirmed_at: null,
      hash: 'e'.repeat(64),
      spec: pendingSpec,
      pending: ['entity:Activity', 'permission:ADMIN', 'business_rule:BR01'],
      issues: ['存在未确认的 pending 项：entity:Activity、permission:ADMIN、business_rule:BR01'],
      summary: '宠物寄养预约网站方案',
      missing_fields: ['actors'],
      questions: [],
    });
    vi.mocked(projectsApi.saveSpec).mockImplementation(async (_pid, _v, _r, body) => ({
      spec_id: 9,
      version: 1,
      draft_revision: 2,
      confirmed: false,
      confirmed_at: null,
      hash: 'f'.repeat(64),
      spec: JSON.parse(JSON.stringify(body)) as SoftwareSpecification,
      pending: [],
      issues: [],
      summary: '宠物寄养预约网站方案',
      missing_fields: [],
      questions: [],
    }));
    vi.mocked(runsApi.listByProject).mockResolvedValue({ items: [] });

    const router = makeTestRouter();
    await router.push('/projects/40');
    await router.isReady();

    const wrapper = mount(ProjectDetailView, {
      props: { id: '40' },
      global: { plugins: [ElementPlus, router] },
    });
    await flushPromises();
    await nextTick();

    // 草稿态隐藏运行模式大卡片、不平铺原始 entity: 标签、英文 missing_field 翻译为中文
    expect(wrapper.find('[data-testid="run-mode-selector"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('entity:Activity');
    expect(wrapper.text()).toContain('管理员');
    expect(wrapper.text()).toContain('使用角色与身份');
    expect(wrapper.find('[data-testid="confirm-all-pending-btn"]').exists()).toBe(true);

    // 点击「一键确认全部推断」后将所有 pending 置为 user_confirmed 并自动保存
    await wrapper.get('[data-testid="confirm-all-pending-btn"]').trigger('click');
    await flushPromises();
    await nextTick();

    expect(projectsApi.saveSpec).toHaveBeenCalledTimes(1);
    const savedBody = vi.mocked(projectsApi.saveSpec).mock.calls[0][3];
    expect(savedBody.entities.every((e) => e.source !== 'pending')).toBe(true);
    expect(savedBody.permissions.every((p) => p.source !== 'pending')).toBe(true);
    expect(savedBody.business_rules.every((r) => r.source !== 'pending')).toBe(true);
    expect(wrapper.find('[data-testid="pending-confirm-card"]').exists()).toBe(false);
  });

  it('places Brain-icon model pairing switcher inside project chat composer and switches project bundle/role', async () => {
    resetSidebarLayout();
    const workspace = useWorkspaceStore();
    workspace.modelConfig = {
      config_source: 'custom',
      writable: true,
      roles: [
        {
          role: 'user_interaction',
          label: '需求访谈与澄清',
          provider: 'deepseek_official',
          model: 'deepseek-flash',
          base_url: 'https://api.deepseek.com/v1',
          base_url_host: 'api.deepseek.com',
          api_key_env: 'DEEPSEEK_API_KEY',
          api_key_present: true,
          enabled: true,
          supports_tools: true,
          max_output_tokens: 4096,
          timeout_seconds: 120,
          source: 'custom',
        },
        {
          role: 'dept_coder',
          label: '部门编码引擎',
          provider: 'deepseek_official',
          model: 'deepseek-flash',
          base_url: 'https://api.deepseek.com/v1',
          base_url_host: 'api.deepseek.com',
          api_key_env: 'DEEPSEEK_API_KEY',
          api_key_present: true,
          enabled: true,
          supports_tools: true,
          max_output_tokens: 8192,
          timeout_seconds: 180,
          source: 'custom',
        },
      ],
      custom_models: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek Flash',
          provider: 'deepseek_official',
          model: 'deepseek-flash',
          base_url: 'https://api.deepseek.com/v1',
          base_url_host: 'api.deepseek.com',
          api_key_env: 'DEEPSEEK_API_KEY',
          api_key_present: true,
          key_source: 'env',
          supports_tools: true,
          max_output_tokens: 8192,
          timeout_seconds: 180,
          removable: true,
        },
        {
          id: 'qwen3-coder',
          name: 'Qwen3 Coder',
          provider: 'openai_compatible',
          model: 'qwen3-coder-plus',
          base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          base_url_host: 'dashscope.aliyuncs.com',
          api_key_env: 'AF_CUSTOM_KEY_112233',
          api_key_present: true,
          api_key_masked: 'sk-••••8888',
          key_source: 'vault',
          supports_tools: true,
          max_output_tokens: 8192,
          timeout_seconds: 180,
          removable: true,
        },
      ],
      bundles: [
        {
          id: 'flagship',
          name: '旗舰编码方案',
          description: '',
          roles: {
            dept_coder: {
              role: 'dept_coder',
              label: '部门编码引擎',
              provider: 'openai_compatible',
              model: 'qwen3-coder-plus',
              base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              base_url_host: 'dashscope.aliyuncs.com',
              api_key_env: 'AF_CUSTOM_KEY_112233',
              api_key_present: true,
              enabled: true,
              supports_tools: true,
              max_output_tokens: 8192,
              timeout_seconds: 180,
              source: 'bundle',
            },
          },
        },
      ],
    };

    const baseSpec = sampleSpec();
    vi.mocked(projectsApi.get).mockResolvedValue({
      id: 55,
      name: '校园社团系统',
      active_spec_id: null,
      created_at: '2026-11-28T10:00:00',
      requirement: '做一个校园社团管理系统',
    });
    vi.mocked(projectsApi.getSpec).mockResolvedValue({
      spec_id: 12,
      version: 1,
      draft_revision: 1,
      confirmed: false,
      confirmed_at: null,
      hash: 'a'.repeat(64),
      spec: baseSpec,
      pending: [],
      issues: [],
      summary: '校园社团摘要',
      missing_fields: [],
      questions: [],
    });
    vi.mocked(runsApi.listByProject).mockResolvedValue({ items: [] });
    vi.mocked(modelsApi.getProjectRouting).mockResolvedValue({
      project_id: 55,
      bundle_id: null,
      bundle_name: null,
      is_custom: false,
      override_count: 0,
      role_overrides: {},
      effective_roles: workspace.modelConfig.roles,
    });
    vi.mocked(modelsApi.updateProjectRouting).mockResolvedValue({
      project_id: 55,
      bundle_id: 'flagship',
      bundle_name: '旗舰编码方案',
      is_custom: true,
      override_count: 0,
      role_overrides: {},
      effective_roles: [
        workspace.modelConfig.roles[0],
        workspace.modelConfig.bundles![0].roles.dept_coder,
      ],
    });

    const router = makeTestRouter();
    await router.push('/projects/55');
    await router.isReady();

    const wrapper = mount(ProjectDetailView, {
      props: { id: '55' },
      attachTo: document.body,
      global: { plugins: [ElementPlus, router] },
    });
    await flushPromises();
    await nextTick();

    // 大脑图标的模型搭配切换按钮位于对话框内
    const brainBtn = wrapper.get('[data-testid="chat-composer-box"] [data-testid="project-model-picker-btn"]');
    expect(brainBtn.find('.pmp-brain-icon').exists()).toBe(true);
    expect(brainBtn.text()).toContain('全局默认');

    // 点击打开项目专用模型搭配框（Teleport 到 body 居中弹出），并一键切换整套「旗舰编码方案」
    await brainBtn.trigger('click');
    await flushPromises();
    await nextTick();

    const modalEl = document.body.querySelector('[data-testid="project-model-modal"]');
    expect(modalEl).not.toBeNull();
    const bundleBtn = document.body.querySelector(
      '[data-testid="project-bundle-opt-flagship"]',
    ) as HTMLButtonElement | null;
    expect(bundleBtn).not.toBeNull();
    bundleBtn!.click();
    await flushPromises();
    await nextTick();

    expect(modelsApi.updateProjectRouting).toHaveBeenCalledWith(55, {
      bundle_id: 'flagship',
      role_overrides: [],
    });
    expect(brainBtn.text()).toContain('旗舰编码方案');
    wrapper.unmount();
  });

  it('clears previous project factory run and hides flowchart tab when switching to a draft-only project', async () => {
    vi.mocked(projectsApi.get).mockImplementation(async (pid) => {
      if (pid === 80) {
        return {
          id: 80,
          name: '已完成工厂项目',
          requirement: '电商订单系统',
          active_spec_id: 12,
          created_at: '2026-12-04T10:00:00',
        };
      }
      return {
        id: 81,
        name: '纯草稿项目',
        requirement: '做一个极简待办清单',
        active_spec_id: null,
        created_at: '2026-12-04T11:00:00',
      };
    });
    vi.mocked(projectsApi.getSpec).mockImplementation(async (pid) => {
      if (pid === 80) {
        return {
          spec_id: 12,
          version: 1,
          draft_revision: 1,
          confirmed: true,
          confirmed_at: '2026-12-04T10:05:00',
          hash: 'a'.repeat(64),
          spec: {
            schema_version: '1.0.0',
            project_type: 'web_admin',
            goal: '电商订单系统',
            actors: ['ADMIN'],
            entities: [],
            relations: [],
            pages: [],
            permissions: [],
            business_rules: [],
            acceptance_cases: [],
            technical_profile: {
              profile_id: 'java-springboot-vue3-v1',
              profile_version: '1.0.0',
              template_version: '1.0.0',
            },
            constraints: [],
            exclusions: [],
            capability_requests: [],
            recipe_requests: [],
            integrations: [],
            external_requirements: [],
          },
          pending: [],
          issues: [],
          summary: null,
          missing_fields: [],
          questions: [],
        };
      }
      return {
        spec_id: 13,
        version: 1,
        draft_revision: 1,
        confirmed: false,
        confirmed_at: null,
        hash: 'b'.repeat(64),
        spec: {
          schema_version: '1.0.0',
          project_type: 'web_admin',
          goal: '极简待办清单',
          actors: ['USER'],
          entities: [],
          relations: [],
          pages: [],
          permissions: [],
          business_rules: [],
          acceptance_cases: [],
          technical_profile: {
            profile_id: 'java-springboot-vue3-v1',
            profile_version: '1.0.0',
            template_version: '1.0.0',
          },
          constraints: [],
          exclusions: [],
          capability_requests: [],
          recipe_requests: [],
          integrations: [],
          external_requirements: [],
        },
        pending: ['entities'],
        issues: [],
        summary: null,
        missing_fields: [],
        questions: [],
      };
    });
    vi.mocked(runsApi.listByProject).mockImplementation(async (pid) => {
      if (pid === 80) {
        return {
          items: [
            {
              id: 800,
              project_id: 80,
              spec_id: 12,
              status: 'SUCCEEDED',
              error_code: null,
              cancel_requested: false,
              lease_owner: null,
              created_at: '2026-12-04T10:06:00',
              updated_at: '2026-12-04T10:12:00',
            },
          ],
        };
      }
      return { items: [] };
    });
    vi.mocked(runsApi.get).mockResolvedValue({
      id: 800,
      project_id: 80,
      spec_id: 12,
      status: 'SUCCEEDED',
      phase: 'verify',
      error_code: null,
      created_at: '2026-12-04T10:06:00',
      updated_at: '2026-12-04T10:12:00',
      tasks: { total: 4, done: 4 },
      cost: { currency_unit: 'micro_yuan', settled_micro: 1_000_000, reserved_micro: 0, unknown_calls: 0 },
      artifacts: [],
      verification: null,
      cancellation: null,
      code_delivery_status: 'PASS',
      external_readiness: 'NOT_REQUIRED',
      external_notice: null,
      external_services: [],
    });
    vi.mocked(runsApi.events).mockResolvedValue({ run_id: 800, items: [], latest_sequence: 0 });
    vi.mocked(runsApi.factory).mockResolvedValue({
      run_id: 800,
      project_id: 80,
      run_status: 'SUCCEEDED',
      factory_active: true,
      current_phase: 'frontend',
      integration_rounds: { backend: 1, frontend: 1 },
      blueprints: [],
      backend_departments: [
        {
          phase: 'backend',
          dept_id: 'orders-dept',
          status: 'PASSED',
          current_round: 1,
          max_rounds: 3,
          duration_ms: 1200,
          test_status: 'PASS',
          test_executed: true,
          test_exit_code: 0,
          verifier_kind: 'docker',
          error_code: null,
          cost_micro: 100_000,
          calls: 2,
          input_tokens: 100,
          output_tokens: 100,
        },
      ],
      frontend_departments: [],
      open_defects: [],
      resolved_defects: [],
      cost_by_department: {},
      model_routing_snapshot: [],
    });

    const router = makeTestRouter();
    await router.push('/projects/80');
    await router.isReady();

    const wrapper = mount(ProjectDetailView, {
      props: { id: '80' },
      global: { plugins: [ElementPlus, router] },
    });
    await flushPromises();
    await nextTick();

    // 项目 80（已有工厂运行）显示工厂组装流程图标签页与订单部门泳道
    expect(wrapper.find('[data-testid="center-tab-flowchart"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="dept-lane-backend-orders-dept"]').exists()).toBe(true);

    // 切换到纯草稿项目 81：工厂组装流程图按钮完全隐藏，且绝不残留项目 80 的部门泳道
    await router.push('/projects/81');
    await wrapper.setProps({ id: '81' });
    await flushPromises();
    await nextTick();

    expect(wrapper.find('[data-testid="center-tab-flowchart"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="frozen-assembly-stage"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="factory-swimlanes"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="dept-lane-backend-orders-dept"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('orders-dept');
  });

  it('shows hover delete trigger on sidebar run status and deletes run after centered modal confirmation', async () => {
    const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never);
    vi.mocked(projectsApi.list).mockResolvedValue({
      items: [
        {
          id: 90,
          name: '测试删除历史进程项目',
          active_spec_id: 20,
          created_at: '2026-12-04T12:00:00',
        },
      ],
    });
    vi.mocked(runsApi.listByProject).mockResolvedValue({
      items: [
        {
          id: 901,
          project_id: 90,
          spec_id: 20,
          status: 'SUCCEEDED',
          error_code: null,
          cancel_requested: false,
          lease_owner: null,
          created_at: '2026-12-04T12:01:00',
          updated_at: '2026-12-04T12:05:00',
        },
      ],
    });
    vi.mocked(runsApi.remove).mockResolvedValue({ deleted: true, run_id: 901, project_id: 90 });
    vi.mocked(profilesApi.list).mockResolvedValue([]);
    vi.mocked(modelsApi.getConfig).mockResolvedValue({
      config_source: 'default',
      writable: true,
      roles: [],
    });

    const router = makeTestRouter();
    await router.push('/projects/90?run=901&view=flowchart');
    await router.isReady();

    const sidebar = mount(WorkbenchSidebar, {
      global: { plugins: [ElementPlus, router] },
    });
    await flushPromises();
    await nextTick();

    // 展开项目历史进程
    await sidebar.get('[data-testid="project-toggle-90"]').trigger('click');
    await flushPromises();
    await nextTick();

    expect(sidebar.find('[data-testid="project-run-entry-901"]').exists()).toBe(true);
    const deleteRunBtn = sidebar.get('[data-testid="delete-run-901"]');
    await deleteRunBtn.trigger('click');
    await flushPromises();
    await nextTick();

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const [, titleArg, optsArg] = confirmSpy.mock.calls[0];
    expect(titleArg).toBe('删除历史进程');
    expect((optsArg as { center?: boolean }).center).toBe(true);
    expect(runsApi.remove).toHaveBeenCalledWith(901);
    expect(sidebar.find('[data-testid="project-run-entry-901"]').exists()).toBe(false);

    confirmSpy.mockRestore();
  });
});
