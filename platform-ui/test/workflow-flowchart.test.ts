import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ElementPlus from 'element-plus';

import type { FactoryRunView, RunDetail } from '@/api/types';
import FactoryFlowchart from '@/components/FactoryFlowchart.vue';
import StandardAssemblyTodo from '@/components/StandardAssemblyTodo.vue';
import { buildWorkflowGraph } from '@/utils/workflowLayout';

function makeRun(overrides: Partial<RunDetail> = {}): RunDetail {
  return {
    id: 42,
    project_id: 7,
    spec_id: 3,
    status: 'GENERATING',
    phase: 'assemble',
    error_code: null,
    created_at: '2026-12-04T12:00:00Z',
    updated_at: '2026-12-04T12:01:00Z',
    tasks: { total: 8, done: 4 },
    cost: { currency_unit: 'CNY', settled_micro: 1200000, reserved_micro: 0, unknown_calls: 0 },
    artifacts: [],
    verification: null,
    cancellation: null,
    code_delivery_status: 'PENDING',
    external_readiness: 'MOCK_ONLY',
    external_notice: null,
    external_services: [],
    ...overrides,
  };
}

function makeFactory(overrides: Partial<FactoryRunView> = {}): FactoryRunView {
  return {
    run_id: 42,
    project_id: 7,
    run_status: 'GENERATING',
    factory_active: true,
    current_phase: 'backend',
    integration_rounds: { backend: 1, frontend: 0 },
    blueprints: [
      {
        phase: 'backend',
        version: 1,
        status: 'APPROVED_FOR_BUILD',
        blueprint_hash: 'abcdef1234567890',
        module_count: 2,
        module_ids: ['orders', 'inventory'],
        sandbox_integrations: [],
      },
    ],
    backend_departments: [
      {
        phase: 'backend',
        dept_id: 'orders',
        status: 'PASSED',
        current_round: 1,
        max_rounds: 3,
        duration_ms: 4200,
        test_status: 'PASS',
        test_executed: true,
        test_exit_code: 0,
        verifier_kind: 'docker',
        error_code: null,
        cost_micro: 500000,
        calls: 4,
        input_tokens: 1200,
        output_tokens: 800,
      },
      {
        phase: 'backend',
        dept_id: 'inventory',
        status: 'CODING',
        current_round: 1,
        max_rounds: 3,
        duration_ms: 2100,
        test_status: null,
        test_executed: false,
        test_exit_code: null,
        verifier_kind: null,
        error_code: null,
        cost_micro: 300000,
        calls: 2,
        input_tokens: 900,
        output_tokens: 500,
      },
    ],
    frontend_departments: [],
    open_defects: [],
    resolved_defects: [],
    cost_by_department: {},
    model_routing_snapshot: [],
    ...overrides,
  };
}

describe('workflowLayout horizontal DAG engine', () => {
  it('lays out factory mode strictly left-to-right with parallel fan-out/fan-in edges', () => {
    const graph = buildWorkflowGraph({
      run: makeRun(),
      factoryData: makeFactory(),
    });

    expect(graph.mode).toBe('factory');

    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const spec = byId.get('spec')!;
    const blueprint = byId.get('blueprint')!;
    const beOrders = byId.get('be-orders')!;
    const beInventory = byId.get('be-inventory')!;
    const beVerify = byId.get('be-verify')!;
    const fePlaceholder = byId.get('fe-placeholder')!;
    const e2e = byId.get('e2e')!;
    const delivery = byId.get('delivery')!;

    // Strict horizontal left-to-right column progression
    expect(spec.x).toBeLessThan(blueprint.x);
    expect(blueprint.x).toBeLessThan(beOrders.x);
    expect(beOrders.x).toBe(beInventory.x);
    expect(beOrders.y).toBeLessThan(beInventory.y);
    expect(beOrders.x).toBeLessThan(beVerify.x);
    expect(beVerify.x).toBeLessThan(fePlaceholder.x);
    expect(fePlaceholder.x).toBeLessThan(e2e.x);
    expect(e2e.x).toBeLessThan(delivery.x);

    // Cubic Bezier fan-out and fan-in edges
    const fanOutToInventory = graph.edges.find((e) => e.id === 'blueprint->be-inventory');
    expect(fanOutToInventory).toBeDefined();
    expect(fanOutToInventory!.path).toMatch(/^M \d+ \d+ C /);
    expect(fanOutToInventory!.state).toBe('active');
    expect(fanOutToInventory!.animated).toBe(true);

    const fanOutToOrders = graph.edges.find((e) => e.id === 'blueprint->be-orders');
    expect(fanOutToOrders?.state).toBe('done');
    expect(fanOutToOrders?.animated).toBe(false);

    // Active focus targets the currently coding department
    expect(graph.activeNodeId).toBe('be-inventory');
    expect(graph.progressPercent).toBeGreaterThan(20);
    expect(graph.progressPercent).toBeLessThan(100);
  });

  it('prioritizes reworking frontend department as active focus and marks warn edge animated', () => {
    const graph = buildWorkflowGraph({
      run: makeRun(),
      factoryData: makeFactory({
        current_phase: 'frontend',
        backend_departments: makeFactory().backend_departments.map((d) => ({
          ...d,
          status: 'PASSED',
        })),
        frontend_departments: [
          {
            phase: 'frontend',
            dept_id: 'orders-ui',
            status: 'REWORK',
            current_round: 2,
            max_rounds: 3,
            duration_ms: 5100,
            test_status: 'FAIL',
            test_executed: true,
            test_exit_code: 2,
            verifier_kind: 'docker',
            error_code: 'TS_TYPE_ERROR',
            cost_micro: 410000,
            calls: 3,
            input_tokens: 1500,
            output_tokens: 900,
          },
        ],
      }),
    });

    expect(graph.activeNodeId).toBe('fe-orders-ui');
    const feEdge = graph.edges.find((e) => e.id === 'be-verify->fe-orders-ui');
    expect(feEdge?.state).toBe('warn');
    expect(feEdge?.animated).toBe(true);
  });

  it('computes 100% progress and delivery focus when run succeeds', () => {
    const graph = buildWorkflowGraph({
      run: makeRun({ status: 'SUCCEEDED' }),
      factoryData: makeFactory({ run_status: 'SUCCEEDED' }),
    });
    expect(graph.progressPercent).toBe(100);
    expect(graph.activeNodeId).toBe('delivery');
    expect(graph.edges.every((e) => e.state === 'done' && !e.animated)).toBe(true);
  });

  it('builds 5-stage horizontal standard workflow with animated incoming edge to active phase', () => {
    const graph = buildWorkflowGraph({
      run: makeRun({ phase: 'assemble', status: 'GENERATING' }),
      factoryData: null,
      runMode: 'standard',
    });

    expect(graph.mode).toBe('standard');
    expect(graph.nodes).toHaveLength(5);
    expect(graph.edges).toHaveLength(4);
    expect(graph.activeNodeId).toBe('assemble');
    expect(graph.progressPercent).toBe(50);

    const activeEdge = graph.edges.find((e) => e.id === 'resolve_assets->assemble');
    expect(activeEdge?.state).toBe('active');
    expect(activeEdge?.animated).toBe(true);
  });
});

describe('FactoryFlowchart interactive horizontal workflow canvas', () => {
  it('renders animated SVG edges, live step badge, zoom controls, and emits select-node', async () => {
    const wrapper = mount(FactoryFlowchart, {
      props: {
        run: makeRun(),
        factoryData: makeFactory(),
        events: [
          {
            sequence: 12,
            type: 'dept_coding_started',
            payload: { dept_id: 'inventory' },
            created_at: '2026-12-04T12:01:00Z',
          },
        ],
      },
      global: { plugins: [ElementPlus] },
    });

    // Live active step & progress percentage in top banner
    expect(wrapper.get('[data-testid="workflow-active-step"]').text()).toContain('inventory');
    expect(wrapper.get('[data-testid="workflow-progress-pct"]').text()).toMatch(/\d+%/);

    // SVG Bezier edge layer contains active animated edge + traveling particles
    const svg = wrapper.get('[data-testid="workflow-edges-svg"]');
    expect(svg.findAll('path.wf-edge-flow').length).toBeGreaterThan(0);
    expect(svg.findAll('circle.wf-particle').length).toBeGreaterThan(0);

    // Clicking a department card emits select-node with dept_id moduleHint
    await wrapper.get('[data-testid="dept-lane-backend-inventory"]').trigger('click');
    const emitted = wrapper.emitted('select-node');
    expect(emitted).toBeTruthy();
    expect(emitted![0]).toEqual(['be-inventory', 'inventory']);

    // Zoom controls update zoom readout
    const zoomResetBtn = wrapper.get('[data-testid="workflow-zoom-reset"]');
    const beforePct = zoomResetBtn.text();
    await wrapper.get('[data-testid="workflow-zoom-in"]').trigger('click');
    expect(zoomResetBtn.text()).not.toBe(beforePct);
    await zoomResetBtn.trigger('click');
    expect(zoomResetBtn.text()).toBe('100%');

    // Plain mouse wheel directly zooms the flowchart (no Ctrl required)
    const viewport = wrapper.get('[data-testid="factory-swimlanes"]');
    const zoomInEv = new WheelEvent('wheel', { deltaY: -120, clientX: 400, clientY: 200, cancelable: true });
    viewport.element.dispatchEvent(zoomInEv);
    await wrapper.vm.$nextTick();
    expect(zoomInEv.defaultPrevented).toBe(true);
    expect(Number(zoomResetBtn.text().replace('%', ''))).toBeGreaterThan(100);

    const zoomOutEv = new WheelEvent('wheel', { deltaY: 240, clientX: 400, clientY: 200, cancelable: true });
    viewport.element.dispatchEvent(zoomOutEv);
    await wrapper.vm.$nextTick();
    expect(zoomOutEv.defaultPrevented).toBe(true);
    expect(Number(zoomResetBtn.text().replace('%', ''))).toBeLessThan(100);
  });

  it('renders empty state when mounted for an unconfirmed draft without any run', () => {
    const wrapper = mount(FactoryFlowchart, {
      props: {
        run: null,
        factoryData: null,
        spec: null,
        runMode: 'factory',
        previewOnly: true,
      },
      global: { plugins: [ElementPlus] },
    });

    expect(wrapper.find('[data-testid="workflow-empty-draft"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="factory-preview-flow"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="factory-swimlanes"]').exists()).toBe(false);
  });

  it('removes overlapping top-right stepper from canvas and merges rich 7-stage factory checklist into StandardAssemblyTodo', async () => {
    const flowWrapper = mount(FactoryFlowchart, {
      props: {
        run: makeRun(),
        factoryData: makeFactory(),
      },
      global: { plugins: [ElementPlus] },
    });
    expect(flowWrapper.find('.wf-hud-top-right').exists()).toBe(false);

    const todoWrapper = mount(StandardAssemblyTodo, {
      props: {
        run: makeRun(),
        factoryData: makeFactory(),
        runMode: 'factory',
      },
      global: { plugins: [ElementPlus] },
    });

    await todoWrapper.get('[data-testid="standard-todo-toggle"]').trigger('click');
    const popover = todoWrapper.get('[data-testid="standard-todo-popover"]');
    expect(popover.text()).toContain('异步工厂装配清单');
    expect(popover.text()).toContain('1. 冻结规格载入');
    expect(popover.text()).toContain('3. 后端并行部门泳道');
    expect(popover.text()).toContain('7. 交付产物打包');
    expect(popover.find('[data-testid="todo-lane-backend-inventory"]').exists()).toBe(true);

    await popover.get('[data-testid="todo-lane-backend-inventory"]').trigger('click');
    expect(todoWrapper.emitted('select-node')?.[0]).toEqual(['be-inventory', 'inventory']);
  });
});
