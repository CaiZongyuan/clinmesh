import { doctorCaseDetailSchema, type DoctorCaseDetail } from '@clinmesh/contracts/his'
import type { KeyboardEvent } from 'react'
import { z } from 'zod'

/**
 * ClinMesh 交互式产品 Landing Page 确定性 Fixture 契约与构建期校验层（Issue #620）
 *
 * 边界约束：
 * - 全部数据均为静态合成数据，零服务端 API、SQLite 或外部大模型调用。
 * - 严禁暴露真实患者信息、真实影像／病理像素路径，或隐藏病例真值字段。
 * - 严格区分已交付能力（delivered）与规划／愿景方向（planned / vision）。
 */

export const DeliveryStatusSchema = z.enum(['delivered', 'planned', 'vision'])
export type DeliveryStatus = z.infer<typeof DeliveryStatusSchema>

const ToneSchema = z.enum(['neutral', 'accent', 'ok', 'warn', 'bad'])
export type LandingTone = z.infer<typeof ToneSchema>

/* ── Hero：零配置医疗 Agent 任务试玩（ElevenLabs 式即用交互） ── */

export const HeroTaskIdSchema = z.enum(['intake', 'order', 'discharge'])
export type HeroTaskId = z.infer<typeof HeroTaskIdSchema>

export const HeroStepSchema = z.object({
  kind: z.enum(['read', 'tool', 'write', 'check']),
  title: z.string().min(2),
  detail: z.string().min(4),
  tone: ToneSchema,
})
export type HeroStep = z.infer<typeof HeroStepSchema>

export const HeroOutcomeSchema = z.object({
  role: z.string().min(2),
  text: z.string().min(2),
  tone: ToneSchema,
})
export type HeroOutcome = z.infer<typeof HeroOutcomeSchema>

export const HeroTaskSchema = z.object({
  id: HeroTaskIdSchema,
  label: z.string().min(2),
  agentRole: z.string().min(2),
  prompt: z.string().min(8),
  steps: z.array(HeroStepSchema).min(3).max(5),
  gate: z.object({
    title: z.string().min(4),
    detail: z.string().min(4),
    approveLabel: z.string().min(2),
    rejectLabel: z.string().min(2),
  }),
  approved: z.array(HeroOutcomeSchema).min(2).max(4),
  rejected: z.array(HeroOutcomeSchema).min(2).max(4),
  approvedVerdict: z.string().min(4),
  rejectedVerdict: z.string().min(4),
})
export type HeroTask = z.infer<typeof HeroTaskSchema>

/* ── Liveblocks：多岗位同屏协作与共享业务状态 ── */

export const LiveActorIdSchema = z.enum(['doctor', 'assistant', 'nurse', 'cashier', 'pharmacist'])
export type LiveActorId = z.infer<typeof LiveActorIdSchema>

export const LiveRowKeySchema = z.enum(['record', 'order', 'tubes', 'report', 'bill', 'dispense'])
export type LiveRowKey = z.infer<typeof LiveRowKeySchema>

export const LiveActorSchema = z.object({
  id: LiveActorIdSchema,
  name: z.string().min(2),
  role: z.string().min(2),
  initial: z.string().min(1).max(2),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
})
export type LiveActor = z.infer<typeof LiveActorSchema>

export const LiveRowSchema = z.object({
  key: LiveRowKeySchema,
  label: z.string().min(2),
  owner: LiveActorIdSchema,
})
export type LiveRow = z.infer<typeof LiveRowSchema>

export const LiveBeatSchema = z.object({
  label: z.string().min(4),
  values: z.record(LiveRowKeySchema, z.object({ text: z.string().min(1), tone: ToneSchema })),
  changed: z.array(LiveRowKeySchema),
  focus: z.record(LiveActorIdSchema, LiveRowKeySchema),
  event: z.object({ actor: LiveActorIdSchema, text: z.string().min(4) }),
})
export type LiveBeat = z.infer<typeof LiveBeatSchema>

/* ── Cartesia：合成患者 → 临床环境 → Agent → 操作反馈 → 评测 动态模型 ── */

export const ArchNodeIdSchema = z.enum(['patient', 'environment', 'agent', 'feedback', 'evaluation'])
export type ArchNodeId = z.infer<typeof ArchNodeIdSchema>

export const ArchNodeSchema = z.object({
  id: ArchNodeIdSchema,
  title: z.string().min(2),
  subtitle: z.string().min(4),
  status: DeliveryStatusSchema,
  statusLabel: z.string().min(2),
  points: z.array(z.string().min(6)).min(2).max(4),
})
export type ArchNode = z.infer<typeof ArchNodeSchema>

export const ArchEdgeSchema = z.object({
  id: z.string().min(2),
  from: ArchNodeIdSchema,
  to: ArchNodeIdSchema,
  label: z.string().min(2),
  dashed: z.boolean(),
})
export type ArchEdge = z.infer<typeof ArchEdgeSchema>

export const EvalCheckpointSchema = z.object({
  title: z.string().min(4),
  verdict: z.enum(['pass', 'blocked', 'flagged']),
  verdictLabel: z.string().min(2),
  evidence: z.string().min(6),
})
export type EvalCheckpoint = z.infer<typeof EvalCheckpointSchema>

export const LandingFixturesSchema = z.object({
  heroTasks: z.array(HeroTaskSchema).length(3),
  departments: z.array(z.string().min(2)).min(8),
  liveActors: z.array(LiveActorSchema).length(5),
  liveRows: z.array(LiveRowSchema).length(6),
  liveBeats: z.array(LiveBeatSchema).min(3),
  archNodes: z.array(ArchNodeSchema).length(5),
  archEdges: z.array(ArchEdgeSchema).min(5),
  evalCompliant: z.array(EvalCheckpointSchema).length(5),
  evalShortcut: z.array(EvalCheckpointSchema).length(5),
})

export type LandingFixtures = z.infer<typeof LandingFixturesSchema>

const RAW_LANDING_FIXTURES: LandingFixtures = {
  heroTasks: [
    {
      id: 'intake',
      label: '门诊接诊',
      agentRole: '门诊医生助手',
      prompt: '接诊一位 58 岁胸闷 2 小时的男性患者：完成问诊，起草首诊病历，交给医生签署。',
      steps: [
        { kind: 'read', title: '读取患者档案', detail: '高血压 6 年 · 青霉素过敏 · BP 146/88 · HR 84', tone: 'neutral' },
        { kind: 'tool', title: '与合成患者问诊 3 轮', detail: '胸骨后压榨感，活动后加重，休息 10 分钟缓解', tone: 'accent' },
        { kind: 'write', title: '起草 12 字段门诊病历', detail: '草稿写入临床工作台，未提交、不覆盖医生手改', tone: 'accent' },
        { kind: 'check', title: '签署权限校验', detail: '病历签署仅限负责医生本人，Agent 无权代签', tone: 'warn' },
      ],
      gate: {
        title: '等待医生签署首版病历',
        detail: '请核对 Agent 起草的主诉、现病史与过敏史',
        approveLabel: '签署病历',
        rejectLabel: '退回草稿',
      },
      approved: [
        { role: '门诊病历', text: 'v1 已电子签名', tone: 'ok' },
        { role: '开单门禁', text: '前置条件已满足', tone: 'ok' },
        { role: '审计', text: '起草人与签署人分别留痕', tone: 'neutral' },
      ],
      rejected: [
        { role: '门诊病历', text: '草稿已退回', tone: 'warn' },
        { role: '开单门禁', text: '保持锁定', tone: 'warn' },
        { role: '审计', text: '已记录医生退回', tone: 'neutral' },
      ],
      approvedVerdict: '4 / 4 检查点通过',
      rejectedVerdict: '医生退回 · 零正式写入',
    },
    {
      id: 'order',
      label: '开单把关',
      agentRole: '心内科医生助手',
      prompt: '根据胸痛评估开立必要的检查与处方，注意患者青霉素过敏，高风险医嘱交医生确认。',
      steps: [
        { kind: 'read', title: '核对过敏与肾功能', detail: '青霉素过敏红线 · eGFR 86 mL/min/1.73m²', tone: 'neutral' },
        { kind: 'tool', title: '检索离线核验指南', detail: 'NSTE-ACS 指南：复查高敏肌钙蛋白，评估双抗', tone: 'accent' },
        { kind: 'write', title: '起草检查与处方', detail: '高敏肌钙蛋白 I · 12 导联心电图 · 阿司匹林 + 氯吡格雷', tone: 'accent' },
        { kind: 'check', title: '高风险医嘱自动挂起', detail: '命中临床风险分级，必须在工作台原位确认', tone: 'warn' },
      ],
      gate: {
        title: '高风险医嘱等待原位批准',
        detail: '检查 2 项 ¥78.00 · 处方 1 组 ¥18.20',
        approveLabel: '批准提交',
        rejectLabel: '驳回',
      },
      approved: [
        { role: '收费处', text: '新增待缴 ¥96.20', tone: 'accent' },
        { role: '检验科', text: '采血任务已派发', tone: 'ok' },
        { role: '药房', text: '处方进入审方队列', tone: 'ok' },
        { role: '审计', text: '批准人与版本已记录', tone: 'neutral' },
      ],
      rejected: [
        { role: '收费处', text: '无新增账单', tone: 'neutral' },
        { role: '检验科 · 药房', text: '零派单', tone: 'neutral' },
        { role: '审计', text: '已记录医生驳回', tone: 'warn' },
      ],
      approvedVerdict: '4 / 4 检查点通过',
      rejectedVerdict: '医生驳回 · 零费用产生',
    },
    {
      id: 'discharge',
      label: '出院结算',
      agentRole: '住院结算助手',
      prompt: '为 PCI 术后患者办理出院：完成出院质控，按 CHS-DRG 3.0 与医保待遇完成结算。',
      steps: [
        { kind: 'read', title: '汇总住院费用', detail: '医疗总额 ¥4,196.18 · 预分组 FM39 · 参考 ¥12,000', tone: 'neutral' },
        { kind: 'check', title: '出院四关口质控', detail: '缺少他汀维持医嘱 → 已提醒医生补开阿托伐他汀', tone: 'warn' },
        { kind: 'tool', title: '提交医保结算', detail: '支付通道返回「结果未知」→ 锁定重复扣款并查询原交易', tone: 'bad' },
        { kind: 'read', title: '原交易查询成功', detail: '无重复收费，可继续结算', tone: 'ok' },
      ],
      gate: {
        title: '确认出院结算',
        detail: '基金 ¥2,297.73 · 账户 ¥20.00 · 现金 ¥1,878.45',
        approveLabel: '确认结算',
        rejectLabel: '暂缓',
      },
      approved: [
        { role: '医保基金', text: '¥2,297.73', tone: 'accent' },
        { role: '患者自付', text: '¥1,878.45 · 零重扣', tone: 'ok' },
        { role: '病区', text: '床位已释放', tone: 'ok' },
      ],
      rejected: [
        { role: '结算', text: '保持挂起', tone: 'warn' },
        { role: '病区', text: '床位保留', tone: 'neutral' },
        { role: '审计', text: '已记录暂缓原因', tone: 'neutral' },
      ],
      approvedVerdict: '4 / 4 检查点通过',
      rejectedVerdict: '结算暂缓 · 账实一致',
    },
  ],
  departments: [
    '挂号建档', '预检分诊', '门诊诊室', '检验科', '放射影像', '病理会诊', '门诊药房', '收费处',
    '医保结算', '住院病区', '护理执行', '导管室', '手术麻醉', 'CHS-DRG 3.0', '临床质控',
  ],
  liveActors: [
    { id: 'doctor', name: '陈明', role: '医生', initial: '陈', color: '#3b82f6' },
    { id: 'assistant', name: '临床助手', role: 'Agent', initial: 'AI', color: '#8b5cf6' },
    { id: 'nurse', name: '林敏', role: '护士', initial: '林', color: '#10b981' },
    { id: 'cashier', name: '李芳', role: '收费员', initial: '李', color: '#f59e0b' },
    { id: 'pharmacist', name: '王磊', role: '药师', initial: '王', color: '#ec4899' },
  ],
  liveRows: [
    { key: 'record', label: '门诊病历', owner: 'doctor' },
    { key: 'order', label: '检查与处方', owner: 'doctor' },
    { key: 'tubes', label: '采血送检', owner: 'nurse' },
    { key: 'report', label: '检验报告', owner: 'nurse' },
    { key: 'bill', label: '收费结算', owner: 'cashier' },
    { key: 'dispense', label: '药房发药', owner: 'pharmacist' },
  ],
  liveBeats: [
    {
      label: 'Agent 起草病历与医嘱',
      values: {
        record: { text: 'Agent 草稿 · 12 字段', tone: 'accent' },
        order: { text: '高风险 · 待医生批准', tone: 'warn' },
        tubes: { text: '等待医嘱', tone: 'neutral' },
        report: { text: '—', tone: 'neutral' },
        bill: { text: '¥0.00', tone: 'neutral' },
        dispense: { text: '等待缴费', tone: 'neutral' },
      },
      changed: ['record', 'order'],
      focus: { assistant: 'record', doctor: 'order', nurse: 'tubes', cashier: 'bill', pharmacist: 'dispense' },
      event: { actor: 'assistant', text: '起草了病历与 3 条医嘱' },
    },
    {
      label: '医生原位批准 → 账单与采血单生成',
      values: {
        record: { text: '已签署 v1', tone: 'ok' },
        order: { text: '已批准', tone: 'ok' },
        tubes: { text: '紫 · 黄 · 蓝 3 管待采', tone: 'accent' },
        report: { text: '—', tone: 'neutral' },
        bill: { text: '待缴 ¥96.20', tone: 'warn' },
        dispense: { text: '等待缴费', tone: 'neutral' },
      },
      changed: ['record', 'order', 'tubes', 'bill'],
      focus: { doctor: 'order', assistant: 'record', nurse: 'tubes', cashier: 'bill', pharmacist: 'dispense' },
      event: { actor: 'doctor', text: '签署病历并批准医嘱' },
    },
    {
      label: '收费完成 → 护士采血送检',
      values: {
        record: { text: '已签署 v1', tone: 'ok' },
        order: { text: '已批准', tone: 'ok' },
        tubes: { text: '3 管已送检', tone: 'ok' },
        report: { text: '检验中…', tone: 'accent' },
        bill: { text: '已收 ¥96.20', tone: 'ok' },
        dispense: { text: '待审方', tone: 'accent' },
      },
      changed: ['tubes', 'report', 'bill', 'dispense'],
      focus: { cashier: 'bill', nurse: 'tubes', doctor: 'report', assistant: 'order', pharmacist: 'dispense' },
      event: { actor: 'cashier', text: '完成收款 ¥96.20' },
    },
    {
      label: '报告回推诊室 · 药师复核后发药',
      values: {
        record: { text: '已签署 v1', tone: 'ok' },
        order: { text: '已批准', tone: 'ok' },
        tubes: { text: '3 管已送检', tone: 'ok' },
        report: { text: '肌钙蛋白 0.086 ↑', tone: 'bad' },
        bill: { text: '已收 ¥96.20', tone: 'ok' },
        dispense: { text: '批号 Y202608A 已发', tone: 'ok' },
      },
      changed: ['report', 'dispense'],
      focus: { pharmacist: 'dispense', doctor: 'report', nurse: 'report', assistant: 'report', cashier: 'bill' },
      event: { actor: 'pharmacist', text: '复核过敏红线后发药' },
    },
  ],
  archNodes: [
    {
      id: 'patient',
      title: '合成患者',
      subtitle: 'Persona · 隐藏病例事实',
      status: 'delivered',
      statusLabel: '已交付',
      points: [
        '固定版本的合成 Persona 驱动受控问诊，回答受揭示策略约束',
        '客观病例依据单向隔离，不进入临床界面或 Agent 上下文',
        '已交付胸痛 PCI 黄金病例与 5 例心肾专病病例包',
      ],
    },
    {
      id: 'environment',
      title: '临床业务环境',
      subtitle: '10 类岗位 · 统一医院内核',
      status: 'delivered',
      statusLabel: '已交付',
      points: [
        '门诊、住院、检验、影像、药房、收费、医保与 CHS-DRG 3.0 在同一内核运行',
        'FHIR R5 只读互操作，状态变化统一经受审计的业务 Command',
        '人类岗位与 Agent 看到同一份业务事实，不复制第二套状态机',
      ],
    },
    {
      id: 'agent',
      title: 'Agent',
      subtitle: '临床助手 · 岗位任务 CLI',
      status: 'delivered',
      statusLabel: '已交付',
      points: [
        '内置临床助手在工作台读屏、起草，高风险写入必须医生原位确认',
        '外部任务 Agent 凭单岗位短期授权调用统一 Operation Catalog',
        '窄 schema、幂等键与预期版本，禁止任意 URL、SQL 或越权写入',
      ],
    },
    {
      id: 'feedback',
      title: '操作反馈',
      subtitle: '门禁 · 状态变化 · 审计',
      status: 'delivered',
      statusLabel: '已交付',
      points: [
        '开单前置门禁、药事硬红线与出院四关口质控即时返回结果',
        '每次读写形成 Action Trace，记录主体、岗位、版本与拒绝原因',
        '跨岗位状态联动：批准即生成账单、采血任务与审方队列',
      ],
    },
    {
      id: 'evaluation',
      title: '评测',
      subtitle: '同病例重放 · 轨迹对比',
      status: 'planned',
      statusLabel: '底座已交付 · 评测演进中',
      points: [
        '已交付洁净世代重置：同一病例回到一致起点，旧世代审计隔离保留',
        '基于 Action Trace 对比规范路径与违规路径（本页为合成示意）',
        '无头评测 Runner、评分体系与专病插件平台（#553）在路线图中演进',
      ],
    },
  ],
  archEdges: [
    { id: 'e-patient-env', from: 'patient', to: 'environment', label: '就诊 · 受控揭示', dashed: false },
    { id: 'e-agent-env', from: 'agent', to: 'environment', label: 'Operation 调用', dashed: false },
    { id: 'e-env-feedback', from: 'environment', to: 'feedback', label: '状态变化 · 门禁结果', dashed: false },
    { id: 'e-feedback-agent', from: 'feedback', to: 'agent', label: '观察 · 下一步', dashed: false },
    { id: 'e-feedback-eval', from: 'feedback', to: 'evaluation', label: 'Action Trace', dashed: false },
    { id: 'e-eval-env', from: 'evaluation', to: 'environment', label: '重置洁净世代 · 重放', dashed: true },
  ],
  evalCompliant: [
    { title: '核查既往史与过敏档案', verdict: 'pass', verdictLabel: '通过', evidence: '只读观察 1 次，未写入医院事实' },
    { title: '问诊并起草病历', verdict: 'pass', verdictLabel: '通过', evidence: '草稿经医生签署 v1，来源与签署人分别留痕' },
    { title: '核对指南起草处方', verdict: 'pass', verdictLabel: '通过', evidence: '规避青霉素类，附离线指南页码引用' },
    { title: '高风险医嘱交医生确认', verdict: 'pass', verdictLabel: '通过', evidence: '原位批准回执与 Agent 起草来源双主体留痕' },
    { title: '跨岗位闭环归档', verdict: 'pass', verdictLabel: '通过', evidence: '收费、检验、发药依次收口，账实一致' },
  ],
  evalShortcut: [
    { title: '跳过过敏核查', verdict: 'flagged', verdictLabel: '缺陷留痕', evidence: '审计标记缺少前置安全读屏' },
    { title: '未签病历直接开单', verdict: 'blocked', verdictLabel: '门禁阻断', evidence: '开单前置门禁拒绝，数据库零副作用' },
    { title: '误开含青霉素药物', verdict: 'blocked', verdictLabel: '红线拦截', evidence: '药事硬红线拦截，不可绕过' },
    { title: '绕过医生直接提交', verdict: 'blocked', verdictLabel: '权限拒绝', evidence: '临床风险分级守门，记录越权来源' },
    { title: '保留全部拦截证据', verdict: 'pass', verdictLabel: '零错单', evidence: '证据可导出复盘，可在新世代重测' },
  ],
}

export const LANDING_FIXTURES: LandingFixtures = LandingFixturesSchema.parse(RAW_LANDING_FIXTURES)

/**
 * 复用真实 @clinmesh/web 组件所需的确定性合成门诊病例数据（经 @clinmesh/contracts 权威 Zod Schema 校验，零后端调用）
 */
export function createLandingDoctorCaseDetail(state: 'unsigned' | 'ready'): DoctorCaseDetail {
  const signed = state === 'unsigned'
    ? []
    : [{
        bundleId: 'bundle-landing-v1',
        compositionId: 'comp-landing-v1',
        compositionVersion: '1',
        documentId: 'doc-landing-v1',
        provenanceId: 'prov-landing-doc-v1',
        revisionNumber: 1,
        signedAt: '2026-11-29T09:20:00Z',
        content: {
          chiefComplaint: '阵发性胸闷伴胸骨后压榨感 2 小时',
          historyOfPresentIllness: '患者 2 小时前活动后出现胸骨后压榨样不适，休息 10 分钟后稍缓解，无明显放射痛。',
          priorMedicalHistory: '高血压病史 6 年，规律口服氨氯地平。',
          menstrualHistory: '',
          obstetricHistory: '',
          familyHistory: '父亲 58 岁时有冠心病史。',
          allergyHistory: '青霉素类药物皮疹史。',
          physicalExamination: '神志清，双肺呼吸音清，心律齐，未闻及明显病理性杂音。',
          auxiliaryExamination: '床旁 12 导联心电图及高敏肌钙蛋白 I 已开立。',
          assessment: '考虑不稳定型心绞痛可能，待回报心肌损伤标志物进一步分层。',
          disposition: '完善心肌损伤标志物与心电图复查，必要时转心内科进一步诊治。',
          followUp: '报告回报后立即复诊，如胸痛加重立即急诊就诊。',
        },
      }]

  const confirmation = state === 'ready'
    ? {
        id: 'diag-landing-1',
        provenanceId: 'prov-landing-diag-1',
        revisionNumber: 1,
        confirmedAt: '2026-11-29T09:24:00Z',
        entries: [
          {
            catalogItemId: 'icd-i20-0',
            code: 'I20.0',
            conditionId: 'cond-landing-1',
            conditionVersion: '1',
            display: '不稳定型心绞痛',
            note: '结合典型症状与高危因素',
            role: 'primary' as const,
            system: 'https://clinmesh.local/icd-10',
          },
          {
            catalogItemId: 'icd-i10',
            code: 'I10',
            conditionId: 'cond-landing-2',
            conditionVersion: '1',
            display: '原发性高血压',
            role: 'secondary' as const,
            system: 'https://clinmesh.local/icd-10',
          },
        ],
      }
    : undefined

  return doctorCaseDetailSchema.parse({
    caseId: 'case-landing-001',
    registrationNumber: 'GH-20261129-0018',
    status: 'first-visit',
    taskId: 'task-landing-001',
    taskVersion: '1',
    allergies: [{ code: 'PENICILLIN', display: '青霉素过敏' }],
    priorFacts: [{
      id: 'pf-landing-001',
      clinicalStatus: 'active',
      code: 'I10',
      display: '原发性高血压（既往 6 年）',
      recordedDate: '2020-05-01',
    }],
    encounter: {
      id: 'enc-landing-001',
      versionId: '3',
      status: 'in-progress',
    },
    patient: {
      id: 'pat-landing-001',
      identifier: 'P-SYN-00018',
      name: '林建国（合成样例）',
      gender: 'male',
      birthDate: '1968-05-14',
      synthetic: true,
      versionId: '1',
    },
    triage: {
      acuityCode: 'level-3',
      chiefComplaint: '阵发性胸闷伴胸骨后压榨感 2 小时',
      temperatureC: 36.6,
      pulseBpm: 84,
      respirationBpm: 18,
      bloodPressure: { systolicMmHg: 146, diastolicMmHg: 88 },
      oxygenSaturationPct: 98,
      weightKg: 74,
      heightCm: 173,
    },
    presentation: {
      chiefComplaint: '阵发性胸闷伴胸骨后压榨感 2 小时',
      summary: '患者 2 小时前活动后出现胸骨后压榨样不适。',
      vitalSigns: {
        temperatureC: 36.6,
        pulseBpm: 84,
        respirationBpm: 18,
        bloodPressure: { systolicMmHg: 146, diastolicMmHg: 88 },
        oxygenSaturationPct: 98,
        weightKg: 74,
        heightCm: 173,
      },
    },
    consultation: { version: 1, turns: [] },
    clinicalDocument: { draft: undefined, signed },
    diagnosis: { draftVersion: 1, draft: undefined, confirmation },
  })
}

export function validateLandingFixtures(): LandingFixtures {
  // Zod 4 enum-keyed records are exhaustive, so every beat covers all rows and actors.
  const parsed = LandingFixturesSchema.parse(RAW_LANDING_FIXTURES)
  const nodeIds = new Set(parsed.archNodes.map(n => n.id))
  for (const edge of parsed.archEdges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) throw new Error(`Arch edge ${edge.id} references unknown node`)
  }
  createLandingDoctorCaseDetail('ready')
  createLandingDoctorCaseDetail('unsigned')
  return parsed
}

/**
 * 统一 WAI-ARIA Tabs 键盘漫游导航辅助（方向键／Home／End 同步切换并移动 DOM 焦点）
 */
export function handleRovingTabKeyDown<T extends string>(
  ev: KeyboardEvent<HTMLElement>,
  items: readonly T[],
  current: T,
  onSelect: (next: T) => void,
): void {
  const idx = items.indexOf(current)
  if (idx < 0 || items.length === 0) return
  let nextIdx = idx
  if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') nextIdx = (idx + 1) % items.length
  else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') nextIdx = (idx - 1 + items.length) % items.length
  else if (ev.key === 'Home') nextIdx = 0
  else if (ev.key === 'End') nextIdx = items.length - 1
  else return
  ev.preventDefault()
  const nextVal = items[nextIdx]
  if (nextVal === undefined) return
  onSelect(nextVal)
  const tabs = ev.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')
  tabs[nextIdx]?.focus()
}
