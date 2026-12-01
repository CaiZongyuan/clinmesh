import type { KubaiIconComponent } from 'kubai-icons-react'
import ActivityIcon from 'kubai-icons-react/icons/activity'
import BedIcon from 'kubai-icons-react/icons/bed'
import BotIcon from 'kubai-icons-react/icons/bot'
import CalculatorIcon from 'kubai-icons-react/icons/calculator'
import ClipboardCheckIcon from 'kubai-icons-react/icons/clipboard-check'
import CreditCardIcon from 'kubai-icons-react/icons/credit-card'
import FileCheckIcon from 'kubai-icons-react/icons/file-check'
import FlaskIcon from 'kubai-icons-react/icons/flask'
import FolderCheckIcon from 'kubai-icons-react/icons/folder-check'
import HeartPulseIcon from 'kubai-icons-react/icons/heart-pulse'
import LayoutDashboardIcon from 'kubai-icons-react/icons/layout-dashboard'
import MessagesSquareIcon from 'kubai-icons-react/icons/messages-square'
import MicVocalIcon from 'kubai-icons-react/icons/mic-vocal'
import MicroscopeIcon from 'kubai-icons-react/icons/microscope'
import PaletteIcon from 'kubai-icons-react/icons/palette'
import PillIcon from 'kubai-icons-react/icons/pill'
import ShieldCheckIcon from 'kubai-icons-react/icons/shield-check'
import SparklesIcon from 'kubai-icons-react/icons/sparkles'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import { useState } from 'react'
import { PortalLink } from '../portal/portal-link.tsx'

type HubCategory = 'all' | 'spaces' | 'outpatient' | 'inpatient' | 'agent'

interface CapabilityTile {
  readonly id: string
  readonly name: string
  readonly category: Exclude<HubCategory, 'all'>
  readonly color: string
  readonly icon: KubaiIconComponent
  readonly roleTag: string
  readonly prompt: string
  readonly surfaceBadge: string
  readonly docTo: string
  readonly docLabel: string
}

const HUB_CATEGORIES: readonly { readonly id: HubCategory; readonly label: string }[] = [
  { id: 'all', label: '全部能力' },
  { id: 'spaces', label: '5 大应用空间' },
  { id: 'outpatient', label: '门诊与医技' },
  { id: 'inpatient', label: '住院、手术与医保' },
  { id: 'agent', label: '助手与 CLI Skills' },
]

const CAPABILITY_TILES: readonly CapabilityTile[] = [
  {
    id: 'space-clinical',
    name: '临床工作台',
    category: 'spaces',
    color: '#2563eb',
    icon: LayoutDashboardIcon,
    roleTag: '10 类岗位共享主空间',
    prompt: '按当前登录岗位展示候诊/在院队列、诊疗表单与右侧内置临床助手抽屉，跨岗事实实时同步。',
    surfaceBadge: 'apps/web · 默认落点 /',
    docTo: '/architecture/frontend-architecture',
    docLabel: '前端架构',
  },
  {
    id: 'space-chat',
    name: '全屏聊天',
    category: 'spaces',
    color: '#7c3aed',
    icon: MessagesSquareIcon,
    roleTag: 'pi-durable 持久会话',
    prompt: '支持 @ 引用临床实体、流式过程折叠、轻量 GenUI 图表与右侧 Artifact 分屏审阅。',
    surfaceBadge: '全屏空间 · /chat',
    docTo: '/agent/capabilities',
    docLabel: '助手能力指南',
  },
  {
    id: 'space-agents',
    name: '个人智能体',
    category: 'spaces',
    color: '#4f46e5',
    icon: BotIcon,
    roleTag: '临床助手编排台',
    prompt: '管理岗位能力边界、查看上下文检查器与工具调用轨迹，按需接入本地 CLI 模型源。',
    surfaceBadge: '智能体空间 · /agents',
    docTo: '/agent/',
    docLabel: 'Agent 操作面',
  },
  {
    id: 'space-research',
    name: '临床科研',
    category: 'spaces',
    color: '#0891b2',
    icon: FlaskIcon,
    roleTag: '合成患者队列探索',
    prompt: '在合成病例队列与脱敏结构化指标上验证临床分析流程，与真实患者信息彻底隔离。',
    surfaceBadge: '科研空间 · /research',
    docTo: '/docs/data',
    docLabel: '数据边界',
  },
  {
    id: 'space-settings',
    name: '主题与设置',
    category: 'spaces',
    color: '#475569',
    icon: PaletteIcon,
    roleTag: '多主题引擎 · 模型与语音',
    prompt: '零 JS 本地外观主题与亮/暗切换，直连多模型 Provider、本地 CLI 与百炼语音密钥。',
    surfaceBadge: '设置中心 · /settings',
    docTo: '/ui/',
    docLabel: '组件工作台',
  },
  {
    id: 'op-registration',
    name: '挂号建档',
    category: 'outpatient',
    color: '#0284c7',
    icon: ClipboardCheckIcon,
    roleTag: '挂号员 · clinmesh-registration',
    prompt: '从就绪合成病例发起现场挂号，原子分配不可重号门诊号并物化分诊任务与挂号费用。',
    surfaceBadge: 'registration.synthetic-case.start',
    docTo: '/workflows/',
    docLabel: '门诊服务蓝图',
  },
  {
    id: 'op-triage',
    name: '预检分诊',
    category: 'outpatient',
    color: '#0d9488',
    icon: ActivityIcon,
    roleTag: '分诊护士 · clinmesh-triage',
    prompt: '批量录入急症分级、主诉与生命体征（体温/脉搏/呼吸/血压/血氧），交接医生候诊队列。',
    surfaceBadge: 'triage.record · FHIR Observation',
    docTo: '/workflows/',
    docLabel: '门诊服务蓝图',
  },
  {
    id: 'op-voice',
    name: '语音自由问诊',
    category: 'outpatient',
    color: '#db2777',
    icon: MicVocalIcon,
    roleTag: '门诊医生 · 阿里云百炼语音',
    prompt: 'Paraformer 实时听写与 Sambert 患者语音朗读，受控 Persona 严格执行隐藏诊断防泄露出口。',
    surfaceBadge: 'consultation.ask · 语音/文字双轨',
    docTo: '/docs/deployment',
    docLabel: '语音配置',
  },
  {
    id: 'op-record',
    name: '12 字段病历',
    category: 'outpatient',
    color: '#2563eb',
    icon: FileCheckIcon,
    roleTag: '门诊医生 · 开单前置门禁',
    prompt: '起草并电子签署十二字段结构化病历，未签病历或未确认主诊断时由内核硬阻断越级开单。',
    surfaceBadge: 'clinical-document.sign · FHIR Bundle',
    docTo: '/architecture/decisions/outpatient-order-gate',
    docLabel: '开单门禁决策',
  },
  {
    id: 'op-lab',
    name: '检验合管送检',
    category: 'outpatient',
    color: '#0d9488',
    icon: FlaskIcon,
    roleTag: '医技与病区 · 紫/黄/蓝采血管',
    prompt: '按 15 类常用检验组合快捷开立，护士按采血管规格合管送检，Outbox 驱动 LIS 自动签发报告。',
    surfaceBadge: 'laboratory-request.issue · Outbox LIS',
    docTo: '/architecture/examinations-and-reports',
    docLabel: '检验检查合同',
  },
  {
    id: 'op-imaging',
    name: '心电影像病理',
    category: 'outpatient',
    color: '#0891b2',
    icon: MicroscopeIcon,
    roleTag: '多模态检查阅片',
    prompt: '支持无像素 ECG/TTE 功能检查、DICOM 胸片/CT 阅片与 TCGA 乳腺病理切片会诊（素材本地隔离）。',
    surfaceBadge: 'ECG / DICOM / WSI 本地阅片',
    docTo: '/docs/imaging',
    docLabel: '影像使用指南',
  },
  {
    id: 'op-billing',
    name: '收费与退费',
    category: 'outpatient',
    color: '#d97706',
    icon: CreditCardIcon,
    roleTag: '收费员 · clinmesh-billing',
    prompt: '支持合并收款、逐分配原路退款与「支付结果未知」原幂等键回执恢复，杜绝重复扣款。',
    surfaceBadge: 'payment.confirm / payment.recover',
    docTo: '/architecture/billing-and-insurance',
    docLabel: '收费与医保',
  },
  {
    id: 'op-pharmacy',
    name: '药房审方发药',
    category: 'outpatient',
    color: '#e11d48',
    icon: PillIcon,
    roleTag: '药师 · clinmesh-pharmacy',
    prompt: '校核本院/外延分轨处方与过敏、途径等药事安全红线，按版本化批次库存（FEFO）原子发药。',
    surfaceBadge: 'prescription.dispense · FEFO 批次',
    docTo: '/architecture/orders-and-pharmacy',
    docLabel: '处方与药事',
  },
  {
    id: 'ip-ward',
    name: '住院医嘱护理',
    category: 'inpatient',
    color: '#2563eb',
    icon: BedIcon,
    roleTag: '住院医生 & 病区护士',
    prompt: '入科分床、三方转科、长临/PRN 医嘱校对与给药执行，严格分离医嘱、校对与发药职责。',
    surfaceBadge: 'clinmesh-inpatient · 116 项住院操作',
    docTo: '/architecture/inpatient-workflows',
    docLabel: '住院流程',
  },
  {
    id: 'ip-pci',
    name: '同台造影转 PCI',
    category: 'inpatient',
    color: '#dc2626',
    icon: HeartPulseIcon,
    roleTag: '导管室手术 · Ad-hoc PCI',
    prompt: '六要素手术通知单与联合知情同意，支持造影同台转支架、台内基数药记账与术后成套重整。',
    surfaceBadge: 'inpatient.surgery.* · 黄金闭环',
    docTo: '/docs/pci-demo',
    docLabel: 'PCI 黄金病例',
  },
  {
    id: 'ip-drg',
    name: 'CHS-DRG 3.0',
    category: 'inpatient',
    color: '#d97706',
    icon: CalculatorIcon,
    roleTag: '病案人员 & 医保办',
    prompt: '基于核验离线规则包执行预分组、病案首页归档冻结（如 FM59→FM39）与医保办模拟核定。',
    surfaceBadge: 'drg-rules-v2 · 离线核验分组',
    docTo: '/architecture/drg-grouping',
    docLabel: 'DRG 分组规则',
  },
  {
    id: 'ip-records',
    name: '四关口质控与病案',
    category: 'inpatient',
    color: '#059669',
    icon: FolderCheckIcon,
    roleTag: '58 份指南 + 6 项临床评分',
    prompt: '贯穿开单、术前、出院与归档的四关口双层质控，附带离线指南依据与不可绕过安全红线。',
    surfaceBadge: 'clinical-quality · 指南溯源',
    docTo: '/architecture/clinical-decision-support',
    docLabel: '临床决策支持',
  },
  {
    id: 'ag-cli',
    name: '9 个岗位 CLI Skills',
    category: 'agent',
    color: '#7c3aed',
    icon: ShieldCheckIcon,
    roleTag: '单岗位短期 Grant + QuickJS 编排',
    prompt: '任务 Agent 通过单岗位 Grant 调起 clinmesh CLI，或由内置助手经 tool_search 与 UI-SDK 协同。',
    surfaceBadge: 'apps/cli/skills/clinmesh-*',
    docTo: '/agent/operations',
    docLabel: '全部操作契约',
  },
]

/**
 * PenguinHarness「应用中心宫格 + 底部指令条」风格的全院能力矩阵：
 * 直观呈现 ClinMesh 的 5 大应用空间、10 类医院岗位能力与 Agent Skills 覆盖面。
 */
export function HospitalOsHubSection(): React.JSX.Element {
  const [category, setCategory] = useState<HubCategory>('all')
  const [selectedId, setSelectedId] = useState<string>('ip-pci')

  const visibleTiles = category === 'all'
    ? CAPABILITY_TILES
    : CAPABILITY_TILES.filter(tile => tile.category === category)

  const activeTile = visibleTiles.find(t => t.id === selectedId)
    ?? CAPABILITY_TILES.find(t => t.id === selectedId)
    ?? visibleTiles[0]
    ?? CAPABILITY_TILES[0]!
  const ActiveIcon = activeTile.icon

  return (
    <section className="cm-section" id="capabilities">
      <header className="cm-section-head">
        <span className="cm-eyebrow">全院能力中心</span>
        <h2>5 个应用空间，10 类医院岗位，<br />开箱即用的临床 OS</h2>
        <p>
          从挂号分诊、语音问诊到同台 PCI 手术与 CHS-DRG 3.0 医保核定——所有岗位共享同一业务内核，点击任意能力查看对应的操作入口与合同文档。
        </p>
      </header>

      <div className="cm-hub-shell">
        <div className="cm-hub-topbar">
          <div className="cm-hub-title">
            <SparklesIcon aria-hidden="true" color="#2563eb" size={20} variant="soft" />
            <span className="cm-hub-title-main">临床与智能体能力中心</span>
            <span className="cm-hub-count">{visibleTiles.length}</span>
          </div>
          <div aria-label="按业务域筛选能力" className="cm-hub-filters" role="group">
            {HUB_CATEGORIES.map(item => (
              <button
                aria-pressed={category === item.id}
                className="cm-chip-btn"
                key={item.id}
                onClick={() => {
                  setCategory(item.id)
                  const nextList = item.id === 'all'
                    ? CAPABILITY_TILES
                    : CAPABILITY_TILES.filter(t => t.category === item.id)
                  if (nextList.length > 0 && !nextList.some(t => t.id === selectedId)) {
                    setSelectedId(nextList[0]!.id)
                  }
                }}
                type="button"
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div aria-label="选择临床或智能体能力" className="cm-hub-grid" role="group">
          {visibleTiles.map((tile) => {
            const Icon = tile.icon
            const isSelected = activeTile.id === tile.id
            return (
              <button
                aria-pressed={isSelected}
                className="cm-hub-tile"
                data-kubai-trigger=""
                key={tile.id}
                onClick={() => { setSelectedId(tile.id) }}
                type="button"
              >
                <span aria-hidden="true" className="cm-hub-icon">
                  <Icon color={tile.color} size={28} trigger="parent" variant="soft" />
                </span>
                <span className="cm-hub-tile-meta">
                  <span className="cm-hub-name">{tile.name}</span>
                  <span className="cm-hub-role">{tile.roleTag}</span>
                </span>
              </button>
            )
          })}
        </div>

        <div className="cm-hub-prompt-bar" aria-live="polite">
          <div className="cm-hub-prompt-top">
            <span className="cm-hub-prompt-role">
              <ActiveIcon aria-hidden="true" color={activeTile.color} size={22} variant="soft" />
              <strong>{activeTile.name}</strong>
              <span>{activeTile.roleTag}</span>
            </span>
            <code className="cm-hub-prompt-surface">{activeTile.surfaceBadge}</code>
          </div>
          <p className="cm-hub-prompt-text">{activeTile.prompt}</p>
          <div className="cm-hub-prompt-foot">
            <span className="cm-hub-prompt-pill">共享业务内核 · 零双套状态机</span>
            <PortalLink className="cm-hub-prompt-link" to={activeTile.docTo}>
              查看{activeTile.docLabel}
              <ArrowRightIcon aria-hidden="true" size={14} />
            </PortalLink>
          </div>
        </div>
      </div>
    </section>
  )
}
