import { Badge } from '@clinmesh/ui/components/badge'
import { Building2Icon, KeyRoundIcon, LaptopIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import type { WebPluginId } from './plugin-contracts.ts'
import type { WorkspaceLocale } from './workspace-i18n.ts'

export type SettingsScope = 'device' | 'device-secret' | 'workspace'

export interface SettingsSearchItem {
  id: string
  path: string
  anchor?: string
  requiredPlugin?: WebPluginId
  titleZh: string
  titleEn: string
  sectionZh: string
  sectionEn: string
  keywords: readonly string[]
}

export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchItem[] = [
  {
    id: 'color-mode',
    path: '/settings',
    anchor: 'color-mode',
    titleZh: '色彩模式（亮色 / 暗色 / 跟随系统）',
    titleEn: 'Color Mode (Light / Dark / System)',
    sectionZh: '外观与主题',
    sectionEn: 'Appearance & Themes',
    keywords: ['mode', 'light', 'dark', 'system', '亮色', '暗色', '深色', '浅色', '色彩'],
  },
  {
    id: 'theme-picker',
    path: '/settings',
    anchor: 'theme',
    titleZh: '主题皮肤与主题库（6 套原创主题）',
    titleEn: 'Theme & Theme Library (6 Built-in Themes)',
    sectionZh: '外观与主题',
    sectionEn: 'Appearance & Themes',
    keywords: ['theme', 'skin', 'default', 'warm', 'scrub', 'ward', 'ink', '主题', '皮肤', '护眼', '查房'],
  },
  {
    id: 'custom-theme',
    path: '/settings',
    anchor: 'custom-theme',
    titleZh: '导入自定义主题包 (.zip) 与导出模板',
    titleEn: 'Import Custom Theme (.zip) & Export Template',
    sectionZh: '外观与主题',
    sectionEn: 'Appearance & Themes',
    keywords: ['zip', 'import', 'export', 'custom', 'safe mode', '导入', '导出', '自定义'],
  },
  {
    id: 'rail-mode',
    path: '/settings',
    anchor: 'rail-mode',
    titleZh: '左侧主导航轨形态（图标轨 / 展开 / 隐藏）',
    titleEn: 'Left Navigation Rail Mode (Rail / Expanded / Hidden)',
    sectionZh: '外观与主题',
    sectionEn: 'Appearance & Themes',
    keywords: ['rail', 'sidebar', 'layout', '导航轨', '侧边栏', '布局', '专注'],
  },
  {
    id: 'font-size',
    path: '/settings',
    anchor: 'font-size',
    titleZh: '界面字号与缩放（12–18px / 三档快捷）',
    titleEn: 'Interface Font Size (12–18px)',
    sectionZh: '外观与主题',
    sectionEn: 'Appearance & Themes',
    keywords: ['font', 'size', 'scale', '字号', '字体', '大', '较大', '标准'],
  },
  {
    id: 'density',
    path: '/settings',
    anchor: 'density',
    titleZh: '信息密度与无障碍（高对比度 / 减弱动效）',
    titleEn: 'Density & Accessibility (High Contrast / Reduce Motion)',
    sectionZh: '外观与主题',
    sectionEn: 'Appearance & Themes',
    keywords: ['density', 'compact', 'contrast', 'motion', '密度', '紧凑', '高对比度', '动效'],
  },
  {
    id: 'consultation-default-snap',
    path: '/settings',
    anchor: 'consultation-default-snap',
    titleZh: '诊室悬浮问诊窗默认贴边位置（左下 / 中下 / 右下）',
    titleEn: 'Floating Consultation Default Edge Snap (Bottom Left / Center / Right)',
    sectionZh: '外观与主题',
    sectionEn: 'Appearance & Themes',
    keywords: ['consultation', 'floating', 'pip', 'snap', 'dock', '悬浮窗', '问诊', '贴边', '吸附', '位置'],
  },
  {
    id: 'consultation-peek-opacity',
    path: '/settings',
    anchor: 'consultation-peek-opacity',
    titleZh: '诊室悬浮问诊窗轻透不透明度（15%–85%）',
    titleEn: 'Floating Consultation Peek Opacity (15%–85%)',
    sectionZh: '外观与主题',
    sectionEn: 'Appearance & Themes',
    keywords: ['consultation', 'floating', 'pip', 'peek', 'opacity', 'transparent', '轻透', '不透明度', '透明度', '悬浮窗', '问诊'],
  },
  {
    id: 'shortcuts',
    path: '/settings/shortcuts',
    titleZh: '快捷键与临床确认安全边界',
    titleEn: 'Keyboard Shortcuts & Safety Guardrails',
    sectionZh: '快捷键',
    sectionEn: 'Keyboard Shortcuts',
    keywords: ['shortcut', 'hotkey', 'ctrl', 'cmd', 'command', '快捷键', '命令面板'],
  },
  {
    id: 'models',
    path: '/settings/models',
    titleZh: '模型连接、BYOK 与本机 CLI 发现',
    titleEn: 'Models, BYOK & Local CLI Discovery',
    sectionZh: '模型与服务商',
    sectionEn: 'Models & Providers',
    keywords: ['model', 'provider', 'api', 'key', 'byok', 'mock', 'cli', '模型', '密钥'],
  },
  {
    id: 'usage',
    path: '/settings/model-usage',
    titleZh: '当前 Workspace 模型 Token 用量',
    titleEn: 'Workspace Model Token Usage',
    sectionZh: '模型用量',
    sectionEn: 'Model Usage',
    keywords: ['usage', 'token', 'cost', '用量', '消耗'],
  },
  {
    id: 'modules-and-packs',
    path: '/settings/modules',
    titleZh: '代码模块装配、安全重启与分层数据包',
    titleEn: 'Code Modules Assembly, Safe Restart & Layered Data Packs',
    sectionZh: '模块与数据包',
    sectionEn: 'Modules & Data Packs',
    keywords: ['module', 'assembly', 'restart', 'safe mode', 'pack', 'epoch', 'drg', 'lakehouse', 'voice', '模块', '重启', '数据包', '安全模式'],
  },
  {
    id: 'agent-write-approval',
    path: '/settings/agent-write-approval',
    titleZh: '第 ② 档审批设置与待批准提议列表',
    titleEn: 'Tier-2 Approval Settings & Pending Action Proposals',
    sectionZh: '第 ② 档审批设置',
    sectionEn: 'Tier-2 Approvals',
    keywords: ['approval', 'proposal', 'batch', 'per-item', 'auto', 'tier', 'agent', '审批', '提议', '批量确认', '逐条审批', '免审批', '待批准'],
  },
  {
    id: 'staff-accounts',
    path: '/settings/staff',
    titleZh: '职工账号、科室病区与一次性激活码',
    titleEn: 'Staff Accounts, Department/Ward & One-Time Activation',
    sectionZh: '职工账号',
    sectionEn: 'Staff Accounts',
    keywords: ['staff', 'account', 'activation', 'department', 'ward', 'role', '职工', '账号', '激活', '科室', '病区', '全院出诊'],
  },
  {
    id: 'artifact-remotes',
    path: '/settings/remotes',
    requiredPlugin: 'remote-distribution',
    titleZh: '远端分发仓库（Local / S3 / R2 / Hugging Face Hub）',
    titleEn: 'Artifact Remotes (Local / S3 / R2 / Hugging Face Hub)',
    sectionZh: '远端分发仓库',
    sectionEn: 'Artifact Remotes',
    keywords: ['remote', 's3', 'r2', 'rustfs', 'huggingface', 'hf', 'push', 'pull', 'discover', '远端', '仓库', '推送', '拉取'],
  },
  ...(import.meta.env.DEV
    ? [
        {
          id: 'components',
          path: '/settings/developer/components',
          titleZh: '开发者 UI 组件目录',
          titleEn: 'Developer UI Component Catalog',
          sectionZh: '开发者',
          sectionEn: 'Developer',
          keywords: ['component', 'catalog', 'ui', '组件', '目录'],
        },
        {
          id: 'dev-reflections',
          path: '/settings/developer/reflections',
          titleZh: '工具调用反思与摩擦探针参数',
          titleEn: 'Tool Call Reflections & Watchdog Thresholds',
          sectionZh: '开发者',
          sectionEn: 'Developer',
          keywords: ['reflection', 'watchdog', 'friction', 'tool', 'threshold', 'cooldown', '反思', '探针', '工具', '阈值', '冷却'],
        },
      ]
    : []),
  {
    id: 'open-artifact-studio',
    path: '/settings/developer/canvas',
    requiredPlugin: 'collaboration-canvas',
    titleZh: '协作画布（演示文稿 / 表格 / 文档 / 白板）',
    titleEn: 'Canvas (Slides / Sheets / Docs / Whiteboard)',
    sectionZh: '开发者',
    sectionEn: 'Developer',
    keywords: ['canvas', 'slides', 'sheets', 'docs', 'whiteboard', 'motion', 'pptx', 'xlsx', '协作画布', '画布', '幻灯片', '演示文稿', '表格', '白板'],
  },
]

export function SettingsScopeBadge({
  scope,
  locale,
}: {
  scope: SettingsScope
  locale: WorkspaceLocale
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  if (scope === 'device-secret') {
    return (
      <Badge variant="secondary">
        <KeyRoundIcon aria-hidden="true" className="size-3" />
        <span>{zh ? '本设备私密 (BYOK)' : 'Device secret (BYOK)'}</span>
      </Badge>
    )
  }
  if (scope === 'workspace') {
    return (
      <Badge variant="secondary">
        <Building2Icon aria-hidden="true" className="size-3" />
        <span>{zh ? '当前 Workspace' : 'Current Workspace'}</span>
      </Badge>
    )
  }
  return (
    <Badge variant="secondary">
      <LaptopIcon aria-hidden="true" className="size-3" />
      <span>{zh ? '仅作用于本设备' : 'This device only'}</span>
    </Badge>
  )
}

export function SettingsSection({
  title,
  description,
  action,
  ariaLabelledBy,
  children,
}: {
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  ariaLabelledBy?: string
  children: ReactNode
}): React.JSX.Element {
  return (
    <section aria-labelledby={ariaLabelledBy} className="flex flex-col gap-2.5" data-cm="settings-section">
      <div className="flex items-end justify-between gap-4 px-0.5">
        <div className="min-w-0">
          {title}
          {description ? (
            <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
          ) : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      {children}
    </section>
  )
}

export function SettingsCard({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <div
      className="divide-y divide-border rounded-lg border bg-card text-card-foreground"
      data-cm="settings-card"
    >
      {children}
    </div>
  )
}

export function SettingsRow({
  label,
  description,
  anchor,
  flashing = false,
  children,
}: {
  label: ReactNode
  description?: ReactNode
  anchor?: string
  flashing?: boolean
  children: ReactNode
}): React.JSX.Element {
  return (
    <div
      className={flashing
        ? 'flex flex-col gap-3 px-4 py-3.5 transition-colors duration-500 sm:flex-row sm:items-center sm:justify-between bg-accent/60'
        : 'flex flex-col gap-3 px-4 py-3.5 transition-colors duration-500 sm:flex-row sm:items-center sm:justify-between'}
      data-cm="settings-row"
      data-flash={flashing ? 'true' : undefined}
      data-settings-anchor={anchor}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
          {label}
        </div>
        {description ? (
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">{children}</div>
    </div>
  )
}
