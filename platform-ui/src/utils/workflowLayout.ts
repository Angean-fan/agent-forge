import type {
  FactoryBlueprintSummary,
  FactoryDepartmentLane,
  FactoryRunView,
  RunDetail,
  RunMode,
  SpecView,
} from '@/api/types';

export type WorkflowNodeState = 'done' | 'active' | 'warn' | 'idle';

export type WorkflowNodeKind = 'stage' | 'department' | 'placeholder';

export interface DeptStepStateItem {
  key: string;
  label: string;
  state: WorkflowNodeState;
}

export interface WorkflowNode {
  id: string;
  column: number;
  stepIndex: number;
  kind: WorkflowNodeKind;
  title: string;
  subtitle: string;
  badgeText: string;
  state: WorkflowNodeState;
  x: number;
  y: number;
  width: number;
  height: number;
  hasInputPort: boolean;
  hasOutputPort: boolean;
  moduleHint?: string;
  testId?: string;
  lane?: FactoryDepartmentLane;
  phase?: 'backend' | 'frontend';
  deptSteps?: DeptStepStateItem[];
}

export interface WorkflowEdge {
  id: string;
  from: string;
  to: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  path: string;
  state: WorkflowNodeState;
  animated: boolean;
}

export interface WorkflowGroupBox {
  id: string;
  testId: string;
  title: string;
  subtitle: string;
  stepIndex: number;
  state: WorkflowNodeState;
  x: number;
  y: number;
  width: number;
  height: number;
  count: number;
}

export interface WorkflowGraph {
  mode: 'factory' | 'standard';
  width: number;
  height: number;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  groups: WorkflowGroupBox[];
  activeNodeId: string | null;
  progressPercent: number;
  activeStepLabel: string;
  stageStates: Record<string, WorkflowNodeState>;
}

export interface WorkflowLayoutInput {
  run?: RunDetail | null;
  factoryData?: FactoryRunView | null;
  spec?: SpecView | null;
  runMode?: RunMode;
  previewOnly?: boolean;
}

export const DEPT_STATUS_LABELS: Record<string, string> = {
  QUEUED: '排队中',
  PLANNING: '规划中',
  CODING: '编码中',
  TESTING: '测试中',
  REWORK: '返工中',
  PASSED: '已通过',
  FAILED: '失败',
  CANCELLED: '已取消',
};

export const FACTORY_PHASE_LABELS: Record<string, string> = {
  backend: '后端并行阶段',
  frontend: '前端并行阶段',
  idle: '等待调度',
};

export const DEPT_PIPELINE_STEPS = [
  { key: 'PLANNING', label: '规划' },
  { key: 'CODING', label: '编码' },
  { key: 'TESTING', label: '测试' },
  { key: 'RESULT', label: '通过/返工' },
] as const;

export const STANDARD_STAGES = [
  {
    key: 'load_confirmed_spec',
    idx: 1,
    title: '载入已确认规格',
    short: '载入规格',
    desc: '锁定冻结版本与 SHA-256 哈希',
  },
  {
    key: 'resolve_assets',
    idx: 2,
    title: '解析能力包与资产',
    short: '解析资产',
    desc: '匹配已认证模板与集成契约',
  },
  {
    key: 'assemble',
    idx: 3,
    title: '装配前后端源码',
    short: '源码装配',
    desc: '按选定技术栈确定性生成代码树',
  },
  {
    key: 'verify',
    idx: 4,
    title: 'Docker Runner 构建验收',
    short: '构建验收',
    desc: '编译、测试与验收用例全量校验',
  },
  {
    key: 'package',
    idx: 5,
    title: '交付产物打包',
    short: '产物打包',
    desc: '产出 ZIP 源码包与验证报告',
  },
] as const;

const PAD_X = 36;
const PAD_Y = 38;
const STAGE_W = 216;
const STAGE_H = 112;
const DEPT_W = 256;
const DEPT_H = 152;
const DEPT_ERR_H = 172;
const PLACEHOLDER_H = 122;
const COL_GAP = 76;
const ROW_GAP = 16;
const GROUP_PAD_X = 14;
const GROUP_PAD_TOP = 40;
const GROUP_PAD_BOTTOM = 14;
const MIN_FACTORY_H = 330;
const MIN_STANDARD_H = 228;

export function deptStepState(
  lane: FactoryDepartmentLane,
  stepKey: string,
): WorkflowNodeState {
  const order = ['PLANNING', 'CODING', 'TESTING'];
  if (stepKey === 'RESULT') {
    if (lane.status === 'PASSED') return 'done';
    if (lane.status === 'REWORK' || lane.status === 'FAILED') return 'warn';
    return 'idle';
  }
  const currentIdx = order.indexOf(lane.status);
  const stepIdx = order.indexOf(stepKey);
  if (lane.status === 'PASSED') return 'done';
  if (lane.status === 'REWORK') return stepIdx === 0 ? 'warn' : 'idle';
  if (currentIdx === -1) return 'idle';
  if (stepIdx < currentIdx) return 'done';
  if (stepIdx === currentIdx) return 'active';
  return 'idle';
}

export function laneToNodeState(lane: FactoryDepartmentLane): WorkflowNodeState {
  if (lane.status === 'PASSED') return 'done';
  if (lane.status === 'REWORK' || lane.status === 'FAILED') return 'warn';
  if (
    lane.status === 'PLANNING' ||
    lane.status === 'CODING' ||
    lane.status === 'TESTING'
  ) {
    return 'active';
  }
  return 'idle';
}

export function computeFactoryStageStates(
  input: WorkflowLayoutInput,
): Record<string, WorkflowNodeState> {
  if (!input.run && input.previewOnly) {
    return {
      spec: input.spec?.confirmed ? 'done' : 'idle',
      beBlueprint: 'idle',
      beWorkshop: 'idle',
      beVerify: 'idle',
      feWorkshop: 'idle',
      e2e: 'idle',
      delivery: 'idle',
    };
  }
  const runStatus = input.run?.status ?? '';
  const fd = input.factoryData;
  const beList = fd?.backend_departments ?? [];
  const feList = fd?.frontend_departments ?? [];
  const beHas = beList.length > 0;
  const beDone = beHas && beList.every((l) => l.status === 'PASSED');
  const feHas = feList.length > 0;
  const feDone = feHas && feList.every((l) => l.status === 'PASSED');
  const isErrorRun = runStatus === 'FAILED' || runStatus === 'PAUSED_BUDGET';

  if (runStatus === 'SUCCEEDED') {
    return {
      spec: 'done',
      beBlueprint: 'done',
      beWorkshop: 'done',
      beVerify: 'done',
      feWorkshop: 'done',
      e2e: 'done',
      delivery: 'done',
    };
  }

  if (fd?.current_phase === 'frontend' || feHas) {
    const feWarn = feList.some((l) => l.status === 'REWORK' || l.status === 'FAILED');
    return {
      spec: 'done',
      beBlueprint: 'done',
      beWorkshop: 'done',
      beVerify: 'done',
      feWorkshop: feDone ? 'done' : feWarn || isErrorRun ? 'warn' : 'active',
      e2e: feDone ? (isErrorRun ? 'warn' : 'active') : 'idle',
      delivery: 'idle',
    };
  }

  if (fd?.current_phase === 'backend' || beHas) {
    const beWarn = beList.some((l) => l.status === 'REWORK' || l.status === 'FAILED');
    return {
      spec: 'done',
      beBlueprint: 'done',
      beWorkshop: beDone ? 'done' : beWarn || isErrorRun ? 'warn' : 'active',
      beVerify: beDone ? (isErrorRun ? 'warn' : 'active') : 'idle',
      feWorkshop: 'idle',
      e2e: 'idle',
      delivery: 'idle',
    };
  }

  if (fd?.blueprints.length) {
    return {
      spec: 'done',
      beBlueprint: 'done',
      beWorkshop: isErrorRun ? 'warn' : 'active',
      beVerify: 'idle',
      feWorkshop: 'idle',
      e2e: 'idle',
      delivery: 'idle',
    };
  }

  return {
    spec: 'done',
    beBlueprint: runStatus === 'QUEUED' ? 'idle' : isErrorRun ? 'warn' : 'active',
    beWorkshop: 'idle',
    beVerify: 'idle',
    feWorkshop: 'idle',
    e2e: 'idle',
    delivery: 'idle',
  };
}

export function computeStandardStageStates(
  input: WorkflowLayoutInput,
): Record<string, WorkflowNodeState> {
  const states: Record<string, WorkflowNodeState> = {};
  const factoryStates = input.factoryData?.factory_active
    ? computeFactoryStageStates(input)
    : null;

  for (const stage of STANDARD_STAGES) {
    const stageKey = stage.key;
    if (!input.run) {
      states[stageKey] =
        stageKey === 'load_confirmed_spec' && input.spec?.confirmed ? 'done' : 'idle';
      continue;
    }
    const status = input.run.status;
    if (status === 'SUCCEEDED') {
      states[stageKey] = 'done';
      continue;
    }
    if (factoryStates) {
      if (stageKey === 'load_confirmed_spec') states[stageKey] = factoryStates.spec;
      else if (stageKey === 'resolve_assets') states[stageKey] = factoryStates.beBlueprint;
      else if (stageKey === 'assemble') {
        if (factoryStates.feWorkshop === 'done') states[stageKey] = 'done';
        else if (factoryStates.beWorkshop === 'warn' || factoryStates.feWorkshop === 'warn') {
          states[stageKey] = 'warn';
        } else if (factoryStates.beWorkshop !== 'idle' || factoryStates.feWorkshop !== 'idle') {
          states[stageKey] = 'active';
        } else {
          states[stageKey] = 'idle';
        }
      } else if (stageKey === 'verify') {
        states[stageKey] =
          factoryStates.e2e !== 'idle' ? factoryStates.e2e : factoryStates.beVerify;
      } else {
        states[stageKey] = factoryStates.delivery;
      }
      continue;
    }

    const order = ['load_confirmed_spec', 'resolve_assets', 'assemble', 'verify', 'package'];
    const currentIdx = order.indexOf(input.run.phase ?? '');
    const idx = order.indexOf(stageKey);
    if (currentIdx === -1) {
      if (idx === 0 && status !== 'QUEUED') {
        states[stageKey] = status === 'FAILED' || status === 'PAUSED_BUDGET' ? 'warn' : 'active';
      } else {
        states[stageKey] = 'idle';
      }
    } else if (idx < currentIdx) {
      states[stageKey] = 'done';
    } else if (idx === currentIdx) {
      states[stageKey] = status === 'FAILED' || status === 'PAUSED_BUDGET' ? 'warn' : 'active';
    } else {
      states[stageKey] = 'idle';
    }
  }

  return states;
}

function makeBezierPath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.max(30, (x2 - x1) * 0.52);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function createEdge(
  fromNode: WorkflowNode,
  toNode: WorkflowNode,
  state: WorkflowNodeState,
): WorkflowEdge {
  const fromX = fromNode.x + fromNode.width;
  const fromY = Math.round(fromNode.y + fromNode.height / 2);
  const toX = toNode.x;
  const toY = Math.round(toNode.y + toNode.height / 2);
  return {
    id: `${fromNode.id}->${toNode.id}`,
    from: fromNode.id,
    to: toNode.id,
    fromX,
    fromY,
    toX,
    toY,
    path: makeBezierPath(fromX, fromY, toX, toY),
    state,
    animated: state === 'active' || state === 'warn',
  };
}

function stageBadge(state: WorkflowNodeState, customDone?: string): string {
  if (state === 'done') return customDone ?? '已完成';
  if (state === 'active') return '进行中';
  if (state === 'warn') return '返工/异常';
  return '待执行';
}

function calcFactoryProgress(
  input: WorkflowLayoutInput,
  states: Record<string, WorkflowNodeState>,
): number {
  if (input.run?.status === 'SUCCEEDED') return 100;
  if (!input.run) return states.spec === 'done' ? 10 : 0;

  let pct = 0;
  if (states.spec === 'done') pct += 10;
  if (states.beBlueprint === 'done') pct += 10;
  else if (states.beBlueprint === 'active' || states.beBlueprint === 'warn') pct += 5;

  const beLanes = input.factoryData?.backend_departments ?? [];
  if (states.beWorkshop === 'done') {
    pct += 25;
  } else if (beLanes.length > 0) {
    const passed = beLanes.filter((l) => l.status === 'PASSED').length;
    const ratio = passed / beLanes.length;
    pct += Math.max(5, Math.round(ratio * 25));
  } else if (states.beWorkshop === 'active' || states.beWorkshop === 'warn') {
    pct += 5;
  }

  if (states.beVerify === 'done') pct += 10;
  else if (states.beVerify === 'active' || states.beVerify === 'warn') pct += 5;

  const feLanes = input.factoryData?.frontend_departments ?? [];
  if (states.feWorkshop === 'done') {
    pct += 25;
  } else if (feLanes.length > 0) {
    const passed = feLanes.filter((l) => l.status === 'PASSED').length;
    const ratio = passed / feLanes.length;
    pct += Math.max(5, Math.round(ratio * 25));
  } else if (states.feWorkshop === 'active' || states.feWorkshop === 'warn') {
    pct += 5;
  }

  if (states.e2e === 'done') pct += 10;
  else if (states.e2e === 'active' || states.e2e === 'warn') pct += 5;

  if (states.delivery === 'done') pct += 10;
  else if (states.delivery === 'active' || states.delivery === 'warn') pct += 5;

  return Math.min(99, pct);
}

function buildFactoryGraph(input: WorkflowLayoutInput): WorkflowGraph {
  const states = computeFactoryStageStates(input);
  const fd = input.factoryData;
  const beBlueprint: FactoryBlueprintSummary | null =
    fd?.blueprints.find((b) => b.phase === 'backend') ?? null;
  const feBlueprint: FactoryBlueprintSummary | null =
    fd?.blueprints.find((b) => b.phase === 'frontend') ?? null;

  const beLanes = fd?.backend_departments ?? [];
  const feLanes = fd?.frontend_departments ?? [];

  const beCardHeights = beLanes.length
    ? beLanes.map((l) => (l.error_code ? DEPT_ERR_H : DEPT_H))
    : [PLACEHOLDER_H];
  const feCardHeights = feLanes.length
    ? feLanes.map((l) => (l.error_code ? DEPT_ERR_H : DEPT_H))
    : [PLACEHOLDER_H];

  const sumHeights = (heights: number[]) =>
    heights.reduce((acc, h) => acc + h, 0) + Math.max(0, heights.length - 1) * ROW_GAP;

  const beStackH = sumHeights(beCardHeights);
  const feStackH = sumHeights(feCardHeights);
  const beGroupH = GROUP_PAD_TOP + beStackH + GROUP_PAD_BOTTOM;
  const feGroupH = GROUP_PAD_TOP + feStackH + GROUP_PAD_BOTTOM;
  const maxColH = Math.max(STAGE_H, beGroupH, feGroupH);

  const canvasH = Math.max(MIN_FACTORY_H, maxColH + PAD_Y * 2);
  const centerY = Math.round(canvasH / 2);

  // Horizontal X positions for the 7 columns
  const x0 = PAD_X; // 1. Spec
  const x1 = x0 + STAGE_W + COL_GAP; // 2. Blueprint
  const x2Group = x1 + STAGE_W + COL_GAP; // 3. Backend group box
  const x2 = x2Group + GROUP_PAD_X;
  const beGroupW = DEPT_W + GROUP_PAD_X * 2;
  const x3 = x2Group + beGroupW + COL_GAP; // 4. Backend verify
  const x4Group = x3 + STAGE_W + COL_GAP; // 5. Frontend group box
  const x4 = x4Group + GROUP_PAD_X;
  const feGroupW = DEPT_W + GROUP_PAD_X * 2;
  const x5 = x4Group + feGroupW + COL_GAP; // 6. E2E
  const x6 = x5 + STAGE_W + COL_GAP; // 7. Delivery
  const canvasW = x6 + STAGE_W + PAD_X;

  const nodes: WorkflowNode[] = [];
  const edges: WorkflowEdge[] = [];
  const groups: WorkflowGroupBox[] = [];

  const specSubtitle = input.spec
    ? `Spec v${input.spec.version} · ${input.spec.hash.slice(0, 8)} · ${input.spec.spec.entities.length} 实体`
    : input.run
      ? `Spec #${input.run.spec_id} · Run #${input.run.id}`
      : '已锁定需求规格快照';

  const specNode: WorkflowNode = {
    id: 'spec',
    column: 0,
    stepIndex: 1,
    kind: 'stage',
    title: '冻结规格载入',
    subtitle: specSubtitle,
    badgeText: stageBadge(states.spec),
    state: states.spec,
    x: x0,
    y: Math.round(centerY - STAGE_H / 2),
    width: STAGE_W,
    height: STAGE_H,
    hasInputPort: false,
    hasOutputPort: true,
  };
  nodes.push(specNode);

  const blueprintNode: WorkflowNode = {
    id: 'blueprint',
    column: 1,
    stepIndex: 2,
    kind: 'stage',
    title: '总管架构拆解 & 蓝图',
    subtitle: beBlueprint
      ? `蓝图 v${beBlueprint.version} · ${beBlueprint.module_count} 部门 · ${beBlueprint.blueprint_hash.slice(0, 8)}`
      : 'Chief Architect 拆解模块与契约',
    badgeText: beBlueprint ? beBlueprint.status : stageBadge(states.beBlueprint),
    state: states.beBlueprint,
    x: x1,
    y: Math.round(centerY - STAGE_H / 2),
    width: STAGE_W,
    height: STAGE_H,
    hasInputPort: true,
    hasOutputPort: true,
  };
  nodes.push(blueprintNode);

  // Edge 1 -> 2
  const e12State: WorkflowNodeState =
    states.beBlueprint === 'done'
      ? 'done'
      : states.beBlueprint === 'warn'
        ? 'warn'
        : states.beBlueprint === 'active'
          ? 'active'
          : 'idle';
  edges.push(createEdge(specNode, blueprintNode, e12State));

  // Column 3: Backend Parallel Workshop Group & Nodes
  const beGroupTop = Math.round(centerY - beGroupH / 2);
  groups.push({
    id: 'group-backend',
    testId: 'backend-swimlanes',
    title: '后端并行部门泳道',
    subtitle: 'staging/backend/<dept>/',
    stepIndex: 3,
    state: states.beWorkshop,
    x: x2Group,
    y: beGroupTop,
    width: beGroupW,
    height: beGroupH,
    count: beLanes.length || input.spec?.spec.entities.length || 1,
  });

  const beNodes: WorkflowNode[] = [];
  let cursorY = beGroupTop + GROUP_PAD_TOP;
  if (beLanes.length > 0) {
    for (let i = 0; i < beLanes.length; i++) {
      const lane = beLanes[i];
      const h = beCardHeights[i];
      const laneState = laneToNodeState(lane);
      const deptNode: WorkflowNode = {
        id: `be-${lane.dept_id}`,
        column: 2,
        stepIndex: 3,
        kind: 'department',
        title: lane.dept_id,
        subtitle: `轮次 ${lane.current_round}/${lane.max_rounds}`,
        badgeText: DEPT_STATUS_LABELS[lane.status] ?? lane.status,
        state: laneState,
        x: x2,
        y: cursorY,
        width: DEPT_W,
        height: h,
        hasInputPort: true,
        hasOutputPort: true,
        moduleHint: lane.dept_id,
        testId: `dept-lane-backend-${lane.dept_id}`,
        lane,
        phase: 'backend',
        deptSteps: DEPT_PIPELINE_STEPS.map((s) => ({
          key: s.key,
          label: s.label,
          state: deptStepState(lane, s.key),
        })),
      };
      beNodes.push(deptNode);
      nodes.push(deptNode);
      cursorY += h + ROW_GAP;
    }
  } else {
    const placeholder: WorkflowNode = {
      id: 'be-placeholder',
      column: 2,
      stepIndex: 3,
      kind: 'placeholder',
      title: '后端业务部门并行车间',
      subtitle: '启动后将按蓝图分叉并行执行「规划 → 编码 → 测试 → 返工」',
      badgeText: stageBadge(states.beWorkshop),
      state: states.beWorkshop,
      x: x2,
      y: cursorY,
      width: DEPT_W,
      height: PLACEHOLDER_H,
      hasInputPort: true,
      hasOutputPort: true,
      phase: 'backend',
    };
    beNodes.push(placeholder);
    nodes.push(placeholder);
  }

  // Column 4: Backend Integration & Docker Runner Verify
  const beVerifyNode: WorkflowNode = {
    id: 'be-verify',
    column: 3,
    stepIndex: 4,
    kind: 'stage',
    title: '后端合流 & Runner 验收',
    subtitle: `合流补丁并执行编译与 API 联调 · 第 ${fd?.integration_rounds.backend ?? 0} 轮`,
    badgeText: stageBadge(states.beVerify, `第 ${fd?.integration_rounds.backend ?? 0} 轮`),
    state: states.beVerify,
    x: x3,
    y: Math.round(centerY - STAGE_H / 2),
    width: STAGE_W,
    height: STAGE_H,
    hasInputPort: true,
    hasOutputPort: true,
  };
  nodes.push(beVerifyNode);

  const isRunSucceeded = input.run?.status === 'SUCCEEDED';

  // Fan-out edges: Blueprint -> each Backend Dept, and Fan-in: each Backend Dept -> BeVerify
  for (const bNode of beNodes) {
    const inState: WorkflowNodeState = isRunSucceeded
      ? 'done'
      : bNode.state === 'done'
        ? 'done'
        : bNode.state === 'warn'
          ? 'warn'
          : bNode.state === 'active'
            ? 'active'
            : states.beBlueprint === 'done' && states.beWorkshop === 'active'
              ? 'active'
              : 'idle';
    edges.push(createEdge(blueprintNode, bNode, inState));

    const outState: WorkflowNodeState = isRunSucceeded
      ? 'done'
      : states.beVerify === 'done'
        ? 'done'
        : states.beVerify === 'warn'
          ? 'warn'
          : states.beVerify === 'active'
            ? 'active'
            : bNode.state === 'done'
              ? 'done'
              : 'idle';
    edges.push(createEdge(bNode, beVerifyNode, outState));
  }

  // Column 5: Frontend Parallel Workshop Group & Nodes
  const feGroupTop = Math.round(centerY - feGroupH / 2);
  groups.push({
    id: 'group-frontend',
    testId: 'frontend-swimlanes',
    title: '前端并行部门泳道',
    subtitle: feBlueprint
      ? `前端蓝图 v${feBlueprint.version} · ${feBlueprint.blueprint_hash.slice(0, 8)}`
      : 'staging/frontend/<dept>/',
    stepIndex: 5,
    state: states.feWorkshop,
    x: x4Group,
    y: feGroupTop,
    width: feGroupW,
    height: feGroupH,
    count: feLanes.length,
  });

  const feNodes: WorkflowNode[] = [];
  cursorY = feGroupTop + GROUP_PAD_TOP;
  if (feLanes.length > 0) {
    for (let i = 0; i < feLanes.length; i++) {
      const lane = feLanes[i];
      const h = feCardHeights[i];
      const laneState = laneToNodeState(lane);
      const deptNode: WorkflowNode = {
        id: `fe-${lane.dept_id}`,
        column: 4,
        stepIndex: 5,
        kind: 'department',
        title: lane.dept_id,
        subtitle: `轮次 ${lane.current_round}/${lane.max_rounds}`,
        badgeText: DEPT_STATUS_LABELS[lane.status] ?? lane.status,
        state: laneState,
        x: x4,
        y: cursorY,
        width: DEPT_W,
        height: h,
        hasInputPort: true,
        hasOutputPort: true,
        moduleHint: lane.dept_id,
        testId: `dept-lane-frontend-${lane.dept_id}`,
        lane,
        phase: 'frontend',
        deptSteps: DEPT_PIPELINE_STEPS.map((s) => ({
          key: s.key,
          label: s.label,
          state: deptStepState(lane, s.key),
        })),
      };
      feNodes.push(deptNode);
      nodes.push(deptNode);
      cursorY += h + ROW_GAP;
    }
  } else {
    const placeholder: WorkflowNode = {
      id: 'fe-placeholder',
      column: 4,
      stepIndex: 5,
      kind: 'placeholder',
      title: '前端页面部门并行车间',
      subtitle: '后端验收通过后自动冻结 OpenAPI 并派发前端模块并行构建',
      badgeText: stageBadge(states.feWorkshop),
      state: states.feWorkshop,
      x: x4,
      y: cursorY,
      width: DEPT_W,
      height: PLACEHOLDER_H,
      hasInputPort: true,
      hasOutputPort: true,
      phase: 'frontend',
    };
    feNodes.push(placeholder);
    nodes.push(placeholder);
  }

  // Column 6: Fullstack E2E
  const e2eNode: WorkflowNode = {
    id: 'e2e',
    column: 5,
    stepIndex: 6,
    kind: 'stage',
    title: '全栈总装 & E2E',
    subtitle: 'Docker 全栈联调与外部服务就绪校验',
    badgeText: stageBadge(states.e2e),
    state: states.e2e,
    x: x5,
    y: Math.round(centerY - STAGE_H / 2),
    width: STAGE_W,
    height: STAGE_H,
    hasInputPort: true,
    hasOutputPort: true,
  };
  nodes.push(e2eNode);

  // Fan-out BeVerify -> Frontend Depts, Fan-in Frontend Depts -> E2E
  for (const fNode of feNodes) {
    const inState: WorkflowNodeState = isRunSucceeded
      ? 'done'
      : fNode.state === 'done'
        ? 'done'
        : fNode.state === 'warn'
          ? 'warn'
          : fNode.state === 'active'
            ? 'active'
            : states.beVerify === 'done' && states.feWorkshop === 'active'
              ? 'active'
              : 'idle';
    edges.push(createEdge(beVerifyNode, fNode, inState));

    const outState: WorkflowNodeState = isRunSucceeded
      ? 'done'
      : states.e2e === 'done'
        ? 'done'
        : states.e2e === 'warn'
          ? 'warn'
          : states.e2e === 'active'
            ? 'active'
            : fNode.state === 'done'
              ? 'done'
              : 'idle';
    edges.push(createEdge(fNode, e2eNode, outState));
  }

  // Column 7: Delivery
  const deliveryNode: WorkflowNode = {
    id: 'delivery',
    column: 6,
    stepIndex: 7,
    kind: 'stage',
    title: '交付产物打包',
    subtitle: 'ZIP 源码包 + SHA-256 验证报告',
    badgeText: stageBadge(states.delivery),
    state: states.delivery,
    x: x6,
    y: Math.round(centerY - STAGE_H / 2),
    width: STAGE_W,
    height: STAGE_H,
    hasInputPort: true,
    hasOutputPort: false,
  };
  nodes.push(deliveryNode);

  const e67State: WorkflowNodeState =
    states.delivery === 'done'
      ? 'done'
      : states.delivery === 'warn'
        ? 'warn'
        : states.delivery === 'active'
          ? 'active'
          : 'idle';
  edges.push(createEdge(e2eNode, deliveryNode, e67State));

  // Determine active focus node (SUCCEEDED always focuses delivery; otherwise prioritize rework/active department)
  const allDeptNodes = [...beNodes, ...feNodes].filter((n) => n.kind === 'department');
  const activeNode: WorkflowNode | undefined = isRunSucceeded
    ? deliveryNode
    : (allDeptNodes.find((n) => n.lane?.status === 'REWORK') ??
      allDeptNodes.find((n) => n.state === 'active') ??
      allDeptNodes.find((n) => n.state === 'warn') ??
      nodes.find((n) => n.state === 'active') ??
      nodes.find((n) => n.state === 'warn') ??
      specNode);

  const activeStepLabel = activeNode
    ? `Step ${activeNode.stepIndex}/7 · ${activeNode.title}`
    : '等待调度';

  return {
    mode: 'factory',
    width: canvasW,
    height: canvasH,
    nodes,
    edges,
    groups,
    activeNodeId: activeNode?.id ?? null,
    progressPercent: calcFactoryProgress(input, states),
    activeStepLabel,
    stageStates: states,
  };
}

function buildStandardGraph(input: WorkflowLayoutInput): WorkflowGraph {
  const states = computeStandardStageStates(input);
  const canvasH = MIN_STANDARD_H;
  const centerY = Math.round(canvasH / 2);

  const nodes: WorkflowNode[] = [];
  const edges: WorkflowEdge[] = [];

  for (let i = 0; i < STANDARD_STAGES.length; i++) {
    const stage = STANDARD_STAGES[i];
    const st = states[stage.key];
    const x = PAD_X + i * (STAGE_W + COL_GAP);
    const node: WorkflowNode = {
      id: stage.key,
      column: i,
      stepIndex: stage.idx,
      kind: 'stage',
      title: stage.title,
      subtitle: stage.desc,
      badgeText: stageBadge(st),
      state: st,
      x,
      y: Math.round(centerY - STAGE_H / 2),
      width: STAGE_W,
      height: STAGE_H,
      hasInputPort: i > 0,
      hasOutputPort: i < STANDARD_STAGES.length - 1,
    };
    nodes.push(node);
    if (i > 0) {
      const prev = nodes[i - 1];
      const edgeState: WorkflowNodeState =
        st === 'done'
          ? 'done'
          : st === 'warn'
            ? 'warn'
            : st === 'active'
              ? 'active'
              : 'idle';
      edges.push(createEdge(prev, node, edgeState));
    }
  }

  const canvasW = PAD_X * 2 + STANDARD_STAGES.length * STAGE_W + (STANDARD_STAGES.length - 1) * COL_GAP;

  let pct = 0;
  if (input.run?.status === 'SUCCEEDED') {
    pct = 100;
  } else {
    for (const s of STANDARD_STAGES) {
      if (states[s.key] === 'done') pct += 20;
      else if (states[s.key] === 'active' || states[s.key] === 'warn') pct += 10;
    }
  }

  const activeNode =
    nodes.find((n) => n.state === 'active') ??
    nodes.find((n) => n.state === 'warn') ??
    (input.run?.status === 'SUCCEEDED' ? nodes[nodes.length - 1] : nodes[0]);

  return {
    mode: 'standard',
    width: canvasW,
    height: canvasH,
    nodes,
    edges,
    groups: [],
    activeNodeId: activeNode?.id ?? null,
    progressPercent: pct,
    activeStepLabel: activeNode ? `Step ${activeNode.stepIndex}/5 · ${activeNode.title}` : '待启动',
    stageStates: states,
  };
}

export function buildWorkflowGraph(input: WorkflowLayoutInput): WorkflowGraph {
  const isFactory =
    Boolean(input.factoryData?.factory_active) ||
    (!input.run && Boolean(input.previewOnly) && input.runMode === 'factory');
  return isFactory ? buildFactoryGraph(input) : buildStandardGraph(input);
}
