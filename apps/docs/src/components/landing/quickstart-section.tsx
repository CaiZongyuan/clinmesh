import type { KubaiIconComponent } from 'kubai-icons-react'
import BookOpen from 'kubai-icons-react/duotone/icons/book-open'
import GitBranch from 'kubai-icons-react/duotone/icons/git-branch'
import Layers from 'kubai-icons-react/duotone/icons/layers'
import Monitor from 'kubai-icons-react/duotone/icons/monitor'
import Settings2 from 'kubai-icons-react/duotone/icons/sliders'
import Terminal from 'kubai-icons-react/duotone/icons/terminal'
import ArrowUpRight from 'kubai-icons-react/line/icons/arrow-up-right'
import Check from 'kubai-icons-react/line/icons/check'
import AlertCircle from 'kubai-icons-react/line/icons/circle-alert'
import Copy from 'kubai-icons-react/line/icons/copy'
import { useEffect, useId, useRef, useState } from 'react'
import { PortalLink } from '../portal/portal-link.tsx'
import type { PortalBuildMeta } from '../source-link.tsx'
import { LANDING_FIXTURES, handleRovingTabKeyDown } from './landing-fixtures.ts'

type QuickstartMode = 'web' | 'cli' | 'optional'

const MODE_IDS: readonly QuickstartMode[] = ['web', 'cli', 'optional']

interface QuickstartSpec {
  readonly id: QuickstartMode
  readonly tabLabel: string
  readonly icon: KubaiIconComponent
  readonly title: string
  readonly desc: string
  readonly codeLabel: string
  readonly command: string
  readonly steps: readonly string[]
  readonly primaryLink: { readonly label: string; readonly to: string }
}

const QUICKSTART_MODES: readonly QuickstartSpec[] = [
  {
    id: 'web',
    tabLabel: '启动 Web 仿真医院',
    icon: Monitor,
    title: '单进程本地启动完整 HIS',
    desc: 'Node.js >= 24.9 + pnpm；自动准备参考目录、离线指南与演示账号，访问 http://127.0.0.1:51868/。',
    codeLabel: 'shell · 启动开发服务端与工作台',
    command: `git clone https://github.com/CaiZongyuan/clinmesh.git
cd clinmesh
pnpm install && cp .env.example .env
pnpm dev:server`,
    steps: [
      '运行 pnpm dev:server 自动同步 ICD-10、药品、检验与 58 份离线指南',
      '使用合成岗位账号（如 doctor@demo.clinmesh.local，密码见 .env.example）登录',
      '以管理员在「模拟数据 → 数据与环境管理」准备 PCI 黄金病例或 5 例心肾专病包（PCI 住院流程须先设 CLINMESH_DEMO_PROFILE=full-hospital）',
    ],
    primaryLink: { label: '完整本地部署指南', to: '/docs/deployment' },
  },
  {
    id: 'cli',
    tabLabel: '接入任务 Agent CLI',
    icon: Terminal,
    title: '单岗位短期 Grant + Schema 驱动 CLI',
    desc: '任务 Agent 通过 clinmesh CLI 离线发现操作清单并执行单岗位受限写入，所有动作带幂等键与审计追踪。',
    codeLabel: 'shell · 查看 Agent 可调用操作与技能',
    command: `pnpm clinmesh operations list
pnpm clinmesh registration synthetic-case list
pnpm clinmesh doctor case get --case-id <caseId>`,
    steps: [
      '由管理员签发单岗位短期 Capability Grant，严格限定允许调用的 operation',
      '参考 apps/cli/skills/clinmesh-* 十个运行时技能获取意图路由与恢复规范',
      '遇到结果未知或并发冲突时按原幂等键查询回执，绝不盲目重复写入',
    ],
    primaryLink: { label: '查看 Agent 操作面与 CLI', to: '/agent/operations' },
  },
  {
    id: 'optional',
    tabLabel: '配置模型、语音与 DRG',
    icon: Settings2,
    title: '按需开启内置助手、百炼语音与 CHS-DRG 3.0',
    desc: '主干临床流程零外部模型即可运行；配置 .env 或前端「设置 → 模型与语音」即可激活实时语音与 DRG 预分组。',
    codeLabel: '.env · 可选模型、百炼语音与 DRG 规则',
    command: `# 可选：接入 OpenAI 兼容端点或本地 pi/claude/codex CLI
CLINMESH_AI_BASE_URL=https://provider.example/v1
# 可选：阿里云百炼实时听写与患者朗读（策略允许且未配置时回退浏览器语音，或接入院内 FunASR / CosyVoice）
BAILIAN_TOKEN=replace-with-local-key
# 可选：启用核验后的 CHS-DRG 3.0 运行时分组
CLINMESH_DRG_RULES_DIRECTORY=.data/drg-rules/clinmesh-chs-drg-30-2026-10-25.conditions-v2
CLINMESH_DRG_RULES_REVIEW_PATH=apps/server/config/drg/pci-demo-review.json`,
    steps: [
      '个人 API Key 支持在浏览器设置中直配，不落盘至医院数据库',
      '无需真实医疗影像像素即可演示门诊、住院、ECG、检验与 DRG 全流程',
      '需要胸片/CT 或病理切片阅片时可按文档运行 pnpm imaging:sync',
    ],
    primaryLink: { label: '模型、语音与 DRG 配置细则', to: '/docs/deployment' },
  },
]

let lastCopyAnnouncement = ''

/**
 * PenguinHarness 式「两步交互式安装/上手向导 + 开源社区入口卡」。
 * 复制按钮严格遵循 modern-web-guidance copy-button 规范：
 * 永不 disabled、状态提示 live region 位于按钮外部并通过 opacity 显隐、支持失败提示与 VoiceOver 重复播报。
 */
export function QuickstartSection({
  meta,
  catalogOperationCount,
}: {
  readonly meta: PortalBuildMeta
  readonly catalogOperationCount: number
}): React.JSX.Element {
  const [mode, setMode] = useState<QuickstartMode>('web')
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [statusMessage, setStatusMessage] = useState('')
  const timerRef = useRef<number | null>(null)
  const idPrefix = useId()

  const active = QUICKSTART_MODES.find(m => m.id === mode) ?? QUICKSTART_MODES[0]!

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
  }, [])

  const announceCopy = (ok: boolean): void => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    let message = ok ? '已复制到剪贴板' : '复制失败，请手动选中命令'
    if (message === lastCopyAnnouncement) message += '\u00A0'
    lastCopyAnnouncement = message
    setCopyState(ok ? 'copied' : 'failed')
    setStatusMessage(message)
    timerRef.current = window.setTimeout(() => {
      setCopyState('idle')
      setStatusMessage('')
    }, 2200)
  }

  const handleCopy = async (): Promise<void> => {
    try {
      if (typeof navigator === 'undefined' || navigator.clipboard === undefined) {
        announceCopy(false)
        return
      }
      await navigator.clipboard.writeText(active.command)
      announceCopy(true)
    } catch {
      announceCopy(false)
    }
  }

  const selectMode = (next: QuickstartMode): void => {
    setMode(next)
    setCopyState('idle')
    setStatusMessage('')
  }

  const repoUrl = meta.repositoryUrl.replace(/\/$/, '')

  return (
    <section className="cm-section cm-quickstart-section" id="quickstart">
      <div className="cm-quickstart-head">
        <div aria-hidden="true" className="cm-cta-orbs">
          {LANDING_FIXTURES.liveActors.map(actor => (
            <i key={actor.id} style={{ background: actor.color }} />
          ))}
        </div>
        <h2>在你的电脑上运行一座医院</h2>
        <p>
          一条命令启动完整的 ClinMesh：门诊、住院、药房、医保与 Agent 工作台，全部使用确定性合成数据。
        </p>
      </div>

      <div className="cm-qs-shell">
        <div
          aria-label="选择快速上手方式"
          className="cm-qs-tablist"
          onKeyDown={ev => { handleRovingTabKeyDown(ev, MODE_IDS, mode, selectMode) }}
          role="tablist"
        >
          {QUICKSTART_MODES.map((item) => {
            const Icon = item.icon
            const selected = item.id === active.id
            return (
              <button
                aria-selected={selected}
                className="cm-qs-tab"
                id={`${idPrefix}-qs-tab-${item.id}`}
                key={item.id}
                onClick={(ev) => {
                  selectMode(item.id)
                  ev.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })
                }}
                role="tab"
                tabIndex={selected ? 0 : -1}
                type="button"
              >
                <Icon aria-hidden="true" size={15} />
                <span>{item.tabLabel}</span>
              </button>
            )
          })}
        </div>

        <div
          aria-labelledby={`${idPrefix}-qs-tab-${active.id}`}
          className="cm-qs-panel"
          role="tabpanel"
        >
          <div className="cm-qs-left">
            <h3>{active.title}</h3>
            <p className="cm-qs-desc">{active.desc}</p>

            <div className="cm-code-block">
              <div className="cm-code-head">
                <span>{active.codeLabel}</span>
                <span className="cm-copy-wrap">
                  <button
                    className="cm-copy-btn"
                    data-copied={copyState === 'copied' ? '' : undefined}
                    data-failed={copyState === 'failed' ? '' : undefined}
                    onClick={() => { void handleCopy() }}
                    type="button"
                  >
                    {copyState === 'copied' ? (
                      <Check aria-hidden="true" size={14} />
                    ) : copyState === 'failed' ? (
                      <AlertCircle aria-hidden="true" size={14} />
                    ) : (
                      <Copy aria-hidden="true" size={14} />
                    )}
                    <span>{copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制命令'}</span>
                  </button>
                  <span
                    className="cm-copy-status"
                    data-visible={statusMessage !== ''}
                    role="status"
                  >
                    {statusMessage}
                  </span>
                </span>
              </div>
              <pre tabIndex={0}><code>{active.command}</code></pre>
            </div>
          </div>

          <div className="cm-qs-right">
            <ol className="cm-qs-steps">
              {active.steps.map((stepText, idx) => (
                <li key={stepText}>
                  <span aria-hidden="true" className="cm-qs-step-num">{idx + 1}</span>
                  <span>{stepText}</span>
                </li>
              ))}
            </ol>
            <div className="cm-qs-actions">
              <PortalLink className="cm-pill cm-pill--dark" to={active.primaryLink.to}>
                {active.primaryLink.label}
              </PortalLink>
              <PortalLink className="cm-pill" to="/agent/">
                Agent 操作面与 CLI
              </PortalLink>
            </div>
          </div>
        </div>
      </div>

      {/* 开源探索与文档入口（仅放仓库真实存在的公开入口） */}
      <div className="cm-community">
        <div className="cm-community-head">
          <h3>源码、规范与文档入口</h3>
          <p>欢迎查阅架构文档、提交 Issue 或基于合成医院扩展自己的医疗 Agent。</p>
        </div>
        <div className="cm-community-grid">
          <a className="cm-community-card" href={repoUrl} rel="noreferrer" target="_blank">
            <div className="cm-community-top">
              <GitBranch aria-hidden="true" size={16} />
              <strong>GitHub 仓库</strong>
              <ArrowUpRight aria-hidden="true" size={15} />
            </div>
            <p>完整 TypeScript Monorepo 源码、测试套件与本地部署脚本。</p>
          </a>
          <a className="cm-community-card" href={`${repoUrl}/issues`} rel="noreferrer" target="_blank">
            <div className="cm-community-top">
              <Layers aria-hidden="true" size={16} />
              <strong>Issues & 演进规格</strong>
              <ArrowUpRight aria-hidden="true" size={15} />
            </div>
            <p>查看正在推进的 Spec Issue、评测路线图与问题讨论。</p>
          </a>
          <PortalLink className="cm-community-card" to="/docs/">
            <div className="cm-community-top">
              <BookOpen aria-hidden="true" size={16} />
              <strong>系统地图与文档</strong>
              <ArrowUpRight aria-hidden="true" size={15} />
            </div>
            <p>按分层架构、业务本体与四上下文词汇表快速建立全局心智。</p>
          </PortalLink>
          <PortalLink className="cm-community-card" to="/agent/operations">
            <div className="cm-community-top">
              <Terminal aria-hidden="true" size={16} />
              <strong>{`${catalogOperationCount} 项操作与 Skills`}</strong>
              <ArrowUpRight aria-hidden="true" size={15} />
            </div>
            <p>离线浏览全部受控 HIS Operation 契约与 10 个 CLI Skills。</p>
          </PortalLink>
        </div>
      </div>
    </section>
  )
}
