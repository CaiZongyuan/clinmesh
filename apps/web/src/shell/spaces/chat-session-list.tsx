import {
  deriveAgentSessionCareSetting,
  type AgentSessionCareSetting,
  type AgentSessionSummary,
  type PrevisitChatRow,
} from '@clinmesh/contracts/agent-sessions'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import {
  BedDoubleIcon,
  CheckIcon,
  DownloadIcon,
  GitForkIcon,
  PencilIcon,
  SearchIcon,
  SquarePenIcon,
  StethoscopeIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import type { AssistantOngoingIndicator } from '../../features/assistant/index.ts'

export type ChatThreadFilter = 'all' | 'general' | 'outpatient' | 'inpatient' | 'previsit'

export function previsitStatus(status: PrevisitChatRow['status'], zh: boolean) {
  return zh ? { active: '进行中', submitted: '已提交', bound: '已接诊', expired: '已过期' }[status] : status
}

export interface ChatSessionRowItem {
  session: AgentSessionSummary
  snippet: string | null
}

export interface ChatTabStats {
  count: number
  runningCount: number
}

type DateGroupKey = 'today' | 'yesterday' | 'week' | 'older'

interface GroupedThreadRow extends ChatSessionRowItem {
  depth: number
}

const OUTPATIENT_ROLE_CODES = new Set([
  'outpatient-doctor',
  'triage-nurse',
  'registrar',
  'pharmacist',
  'cashier',
])

const INPATIENT_ROLE_CODES = new Set([
  'inpatient-doctor',
  'ward-nurse',
  'medical-records',
  'medical-insurance',
])

export function resolveSessionCareSetting(session: AgentSessionSummary): AgentSessionCareSetting {
  return session.careSetting ?? deriveAgentSessionCareSetting(session.scope)
}

/**
 * Computes which care-setting tabs should appear in `/chat` for the current authenticated user.
 * When any clinical setting (`outpatient` or `inpatient`) is available, leads with `'all'` (default)
 * followed by `'general'` and the permitted clinical tabs; otherwise collapses to `['all']` so the
 * tab bar stays hidden for single-scope roles.
 */
export function resolveVisibleChatTabs(input: {
  actorRoleCode: string
  availableRoleCodes: readonly string[]
  hasOutpatientSessions: boolean
  hasInpatientSessions: boolean
}): readonly ChatThreadFilter[] {
  const isDoctor = input.actorRoleCode === 'outpatient-doctor' || input.actorRoleCode === 'inpatient-doctor'
  const effectiveRoles = isDoctor
    ? [
        input.actorRoleCode,
        ...input.availableRoleCodes.filter(c => c === 'outpatient-doctor' || c === 'inpatient-doctor'),
      ]
    : [input.actorRoleCode]

  const canSeeOutpatient = input.hasOutpatientSessions
    || effectiveRoles.some(code => OUTPATIENT_ROLE_CODES.has(code))
  const canSeeInpatient = input.hasInpatientSessions
    || effectiveRoles.some(code => INPATIENT_ROLE_CODES.has(code))

  const canMonitor = input.actorRoleCode === 'outpatient-doctor' || input.actorRoleCode === 'administrator'
  if (!canSeeOutpatient && !canSeeInpatient && !canMonitor) {
    return ['all']
  }

  const tabs: ChatThreadFilter[] = ['all', 'general']
  if (canSeeOutpatient) tabs.push('outpatient')
  if (canSeeInpatient) tabs.push('inpatient')
  if (canMonitor) tabs.push('previsit')
  return tabs
}

function resolveDateGroup(iso: string, nowMs: number): DateGroupKey {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return 'older'
  const startOfToday = new Date(nowMs)
  startOfToday.setHours(0, 0, 0, 0)
  const todayMs = startOfToday.getTime()
  const dayMs = 86_400_000
  if (ts >= todayMs) return 'today'
  if (ts >= todayMs - dayMs) return 'yesterday'
  if (ts >= todayMs - 7 * dayMs) return 'week'
  return 'older'
}

const DATE_GROUP_LABELS: Readonly<Record<DateGroupKey, { zh: string; en: string }>> = {
  today: { zh: '今天', en: 'Today' },
  yesterday: { zh: '昨天', en: 'Yesterday' },
  week: { zh: '近 7 天', en: 'Past 7 days' },
  older: { zh: '更早', en: 'Earlier' },
}

const TAB_LABELS: Readonly<Record<ChatThreadFilter, { zh: string; en: string }>> = {
  all: { zh: '全部', en: 'All' },
  general: { zh: '通用', en: 'General' },
  outpatient: { zh: '门诊', en: 'Outpatient' },
  previsit: { zh: '预问诊', en: 'Intake' },
  inpatient: { zh: '住院', en: 'Inpatient' },
}

/**
 * Orders sessions into parent -> forked-child tree clusters within date buckets
 * so branched conversations read clearly without cluttering the rail.
 */
export function buildGroupedSessionSections(
  rows: readonly ChatSessionRowItem[],
  nowMs: number = Date.now(),
): ReadonlyArray<{ key: DateGroupKey; items: readonly GroupedThreadRow[] }> {
  const byId = new Map(rows.map(r => [r.session.sessionId, r]))
  const childrenMap = new Map<string, ChatSessionRowItem[]>()
  const roots: ChatSessionRowItem[] = []

  for (const row of rows) {
    const parentId = row.session.forkedFromSessionId
    if (parentId && parentId !== row.session.sessionId && byId.has(parentId)) {
      const list = childrenMap.get(parentId) ?? []
      list.push(row)
      childrenMap.set(parentId, list)
    } else {
      roots.push(row)
    }
  }

  const buckets: Record<DateGroupKey, GroupedThreadRow[]> = {
    today: [],
    yesterday: [],
    week: [],
    older: [],
  }

  const appendSubtree = (bucket: GroupedThreadRow[], row: ChatSessionRowItem, depth: number, visited: Set<string>) => {
    if (visited.has(row.session.sessionId)) return
    visited.add(row.session.sessionId)
    bucket.push({ ...row, depth: Math.min(depth, 2) })
    const kids = childrenMap.get(row.session.sessionId)
    if (!kids) return
    for (const child of kids) {
      appendSubtree(bucket, child, depth + 1, visited)
    }
  }

  const visited = new Set<string>()
  for (const root of roots) {
    const groupKey = resolveDateGroup(root.session.updatedAt || root.session.createdAt, nowMs)
    appendSubtree(buckets[groupKey], root, 0, visited)
  }

  const order: readonly DateGroupKey[] = ['today', 'yesterday', 'week', 'older']
  return order
    .filter(key => buckets[key].length > 0)
    .map(key => ({ key, items: buckets[key] }))
}

export interface ChatSessionListProps {
  previsitRows?: readonly PrevisitChatRow[]
  onPrevisit?: (id: string) => void
  previsitError?: boolean
  rows: readonly ChatSessionRowItem[]
  visibleTabs: readonly ChatThreadFilter[]
  tabStats: Readonly<Record<ChatThreadFilter, ChatTabStats>>
  selectedSessionId: string | null
  searchText: string
  filter: ChatThreadFilter
  ongoingIndicator: AssistantOngoingIndicator
  deletePending: boolean
  renamePending: boolean
  onSearchTextChange: (value: string) => void
  onFilterChange: (value: ChatThreadFilter) => void
  onCreateNew: () => void
  onSelectSession: (sessionId: string) => void
  onRenameSession: (sessionId: string, title: string) => void
  onDeleteSession: (sessionId: string) => void
  onExportSession: (sessionId: string) => void
  zh: boolean
}

export function ChatSessionList({
  previsitRows = [],
  onPrevisit,
  previsitError,
  rows,
  visibleTabs,
  tabStats,
  selectedSessionId,
  searchText,
  filter,
  ongoingIndicator,
  deletePending,
  renamePending,
  onSearchTextChange,
  onFilterChange,
  onCreateNew,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onExportSession,
  zh,
}: ChatSessionListProps): React.JSX.Element {
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const deleteTriggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  const sections = useMemo(() => {
    const ordinary = buildGroupedSessionSections(rows)
    const order: DateGroupKey[] = ['today', 'yesterday', 'week', 'older']
    return order.map(key => {
      const items: (GroupedThreadRow | PrevisitChatRow)[] = [...(ordinary.find(group => group.key === key)?.items ?? [])]
      for (const visit of previsitRows) {
        if (resolveDateGroup(visit.updatedAt, Date.now()) !== key) continue
        const index = items.findIndex(item => 'session' in item && item.depth === 0 && item.session.updatedAt < visit.updatedAt)
        items.splice(index < 0 ? items.length : index, 0, visit)
      }
      return { key, items }
    }).filter(group => group.items.length)
  }, [rows, previsitRows])

  const cancelDeleteConfirm = (sessionId: string) => {
    setConfirmDeleteId(null)
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => {
        deleteTriggerRefs.current.get(sessionId)?.focus()
      })
    }
  }

  const commitRename = (sessionId: string) => {
    const trimmed = renameDraft.trim()
    setRenamingId(null)
    if (trimmed.length > 0) {
      onRenameSession(sessionId, trimmed)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* Quiet Claude-style new chat row */}
      <Button
        className="h-8 w-full justify-start gap-2 rounded-lg px-2.5 text-xs font-medium text-foreground hover:bg-muted/80"
        onClick={onCreateNew}
        size="sm"
        type="button"
        variant="ghost"
      >
        <SquarePenIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
        <span>{zh ? '新建对话' : 'New chat'}</span>
      </Button>

      {/* Low-chrome tinted search input */}
      <div className="relative">
        <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground/80" />
        <Input
          aria-label={zh ? '全文搜索历史会话' : 'Search chat history'}
          className="h-8 rounded-lg border-transparent bg-muted/55 pl-8 text-xs shadow-none placeholder:text-muted-foreground/75 focus-visible:border-border focus-visible:bg-background"
          onChange={event => onSearchTextChange(event.currentTarget.value)}
          placeholder={zh ? '搜索标题、患者或对话…' : 'Search chats or patients…'}
          value={searchText}
        />
      </div>

      {/* Identity-scoped care-setting tabs: default is All; Outpatient/Inpatient appear only for matching roles */}
      {visibleTabs.length > 1 ? (
        <ToggleGroup
          aria-label={zh ? '切换对话分类' : 'Switch conversation scope'}
          className="flex w-full flex-wrap rounded-lg bg-muted/45 p-0.5"
          data-testid="chat-care-filter"
          onValueChange={values => {
            const next = (values as ChatThreadFilter[])[0]
            if (next) onFilterChange(next)
          }}
          size="sm"
          spacing={0}
          value={[filter]}
        >
          {visibleTabs.map(tab => {
            const stats = tabStats[tab]
            const hasRunning = stats.runningCount > 0
            return (
              <ToggleGroupItem
                className="h-6 min-w-0 flex-1 gap-0.5 rounded-md border-0 px-0.5 text-[0.75rem] font-normal text-muted-foreground shadow-none data-[pressed]:bg-background data-[pressed]:font-medium data-[pressed]:text-foreground"
                data-has-running={hasRunning ? 'true' : undefined}
                data-testid={`chat-care-tab-${tab}`}
                key={tab}
                value={tab}
              >
                {hasRunning ? (
                  <span
                    aria-label={zh ? `${stats.runningCount} 个进行中` : `${stats.runningCount} running`}
                    className="cm-assistant-running-dot"
                    data-indicator={ongoingIndicator}
                    data-testid={`chat-care-tab-running-${tab}`}
                  />
                ) : null}
                <span>{zh ? TAB_LABELS[tab].zh : TAB_LABELS[tab].en}</span>
                {visibleTabs.length < 5 && tab !== 'all' && tab !== 'general' && stats.count > 0 ? (
                  <span className="text-[0.6875rem] text-muted-foreground tabular-nums">{stats.count}</span>
                ) : null}
              </ToggleGroupItem>
            )
          })}
        </ToggleGroup>
      ) : null}

      <div className="cm-assistant-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pt-0.5 pr-0.5">
        {previsitError ? <div role="alert">{zh ? '预问诊列表暂不可用' : 'Intake list unavailable'}</div> : null}
        {sections.length === 0 && filter === 'previsit' && !previsitError ? (
          <div className="p-3 text-xs text-muted-foreground">{zh ? '暂无匹配的预问诊会话' : 'No matching intake sessions'}</div>
        ) : sections.length === 0 ? (
          <div className="px-2.5 py-6 text-center text-xs text-muted-foreground">
            {searchText.trim().length > 0
              ? (zh ? '未找到匹配的对话' : 'No matching chats')
              : filter === 'outpatient'
                ? (zh ? '暂无门诊病例对话' : 'No outpatient case chats yet')
                : filter === 'inpatient'
                  ? (zh ? '暂无住院病例对话' : 'No inpatient case chats yet')
                  : filter === 'general'
                    ? (zh ? '暂无通用对话，发消息即可创建。' : 'No general chats yet. Send a message to start.')
                    : (zh ? '暂无历史对话，发消息即可创建。' : 'No chats yet. Send a message to start.')}
          </div>
        ) : (
          sections.map(section => (
            <div className="flex flex-col gap-0.5" key={section.key}>
              <div className="px-2 pb-0.5 text-[0.6875rem] font-medium text-muted-foreground/85">
                {zh ? DATE_GROUP_LABELS[section.key].zh : DATE_GROUP_LABELS[section.key].en}
              </div>
              {section.items.map(row => {
                if (!('session' in row)) {
                  return (
                    <Button
                      aria-pressed={selectedSessionId === row.sessionId}
                      className="h-auto w-full min-w-0 flex-col items-start gap-1 px-2 py-2 text-xs aria-pressed:bg-accent"
                      data-testid="previsit-session-row"
                      key={row.sessionId}
                      onClick={() => onPrevisit?.(row.sessionId)}
                      variant="ghost"
                    >
                      <span className="max-w-full truncate">{row.title}</span>
                      <span className="flex w-full justify-between text-[0.6875rem] font-normal text-muted-foreground">
                        <span>{zh ? '预问诊' : 'Intake'} · {previsitStatus(row.status, zh)}</span>
                        <time dateTime={row.updatedAt}>{new Date(row.updatedAt).toLocaleTimeString(zh ? 'zh-CN' : 'en', { hour: '2-digit', minute: '2-digit' })}</time>
                      </span>
                    </Button>
                  )
                }
                const { session: item, snippet, depth } = row
                const active = item.sessionId === selectedSessionId
                const itemRunning = item.status === 'running'
                const isRenaming = renamingId === item.sessionId
                const isConfirmingDelete = confirmDeleteId === item.sessionId
                const careSetting = resolveSessionCareSetting(item)
                const isClinical = careSetting !== 'general'
                const careLabel = careSetting === 'inpatient'
                  ? (zh ? '住院' : 'Inpatient')
                  : (zh ? '门诊' : 'Outpatient')
                const clinicalSubtitle = isClinical
                  ? (item.patientName ? `${careLabel} · ${item.patientName}` : careLabel)
                  : null
                const rowTooltip = clinicalSubtitle
                  ? `${item.title} · ${clinicalSubtitle}（${item.messageCount}${zh ? ' 轮' : ' msgs'}）`
                  : `${item.title}（${item.messageCount}${zh ? ' 轮' : ' msgs'}）`

                return (
                  <div
                    className={depth > 0 ? 'border-s border-border/70 ps-1.5' : undefined}
                    key={item.sessionId}
                    style={depth > 0 ? { marginInlineStart: `${depth * 10}px` } : undefined}
                  >
                    <div
                      className={active
                        ? 'cm-session-row group flex items-center gap-1 rounded-lg bg-accent/75 px-2 py-1.5 text-xs text-foreground transition-colors'
                        : 'cm-session-row group flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-foreground/90 transition-colors hover:bg-muted/70'}
                      data-care-setting={careSetting}
                      data-running={itemRunning ? 'true' : undefined}
                      data-testid="chat-session-row"
                    >
                      {isRenaming ? (
                        <div className="flex min-w-0 flex-1 items-center gap-1">
                          <Input
                            aria-label={zh ? '重命名会话标题' : 'Rename session title'}
                            autoFocus
                            className="h-6 flex-1 px-1.5 text-xs"
                            disabled={renamePending}
                            onChange={e => setRenameDraft(e.target.value)}
                            onKeyDown={e => {
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                commitRename(item.sessionId)
                              } else if (e.key === 'Escape') {
                                e.preventDefault()
                                setRenamingId(null)
                              }
                            }}
                            value={renameDraft}
                          />
                          <Button
                            aria-label={zh ? '保存会话名称' : 'Save title'}
                            onClick={() => commitRename(item.sessionId)}
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                          >
                            <CheckIcon aria-hidden="true" className="size-3 text-success" />
                          </Button>
                          <Button
                            aria-label={zh ? '取消重命名' : 'Cancel rename'}
                            onClick={() => setRenamingId(null)}
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                          >
                            <XIcon aria-hidden="true" className="size-3" />
                          </Button>
                        </div>
                      ) : isConfirmingDelete ? (
                        <div className="flex min-w-0 flex-1 items-center justify-between gap-1.5 py-0.5">
                          <span className="truncate text-[0.6875rem] text-destructive">
                            {zh ? '确认删除？' : 'Delete?'}
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            <Button
                              disabled={deletePending}
                              onClick={() => {
                                setConfirmDeleteId(null)
                                onDeleteSession(item.sessionId)
                              }}
                              size="xs"
                              type="button"
                              variant="destructive"
                            >
                              {zh ? '删除' : 'Delete'}
                            </Button>
                            <Button
                              onClick={() => cancelDeleteConfirm(item.sessionId)}
                              size="xs"
                              type="button"
                              variant="ghost"
                            >
                              {zh ? '取消' : 'Cancel'}
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <Button
                            className="h-auto min-w-0 flex-1 flex-col items-start gap-0.5 p-0 text-left font-normal hover:bg-transparent"
                            onClick={() => onSelectSession(item.sessionId)}
                            size="sm"
                            title={rowTooltip}
                            type="button"
                            variant="ghost"
                          >
                            <span className="flex w-full items-center gap-1.5">
                              {depth > 0 ? (
                                <GitForkIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground/80" />
                              ) : null}
                              {itemRunning ? (
                                <span
                                  aria-hidden="true"
                                  className="cm-assistant-running-dot"
                                  data-indicator={ongoingIndicator}
                                  data-testid="chat-session-running-dot"
                                />
                              ) : null}
                              <span
                                className={itemRunning && ongoingIndicator === 'shimmer'
                                  ? 'cm-ongoing-title-shimmer truncate text-[0.8125rem] leading-snug font-medium'
                                  : active || itemRunning
                                    ? 'truncate text-[0.8125rem] leading-snug font-medium text-foreground'
                                    : 'truncate text-[0.8125rem] leading-snug text-foreground/90'}
                              >
                                {item.title}
                              </span>
                            </span>
                            {clinicalSubtitle ? (
                              <span
                                className="inline-flex max-w-full items-center gap-1 text-[0.6875rem] leading-tight text-muted-foreground"
                                data-testid="chat-session-care-meta"
                              >
                                {careSetting === 'inpatient' ? (
                                  <BedDoubleIcon aria-hidden="true" className="size-3 shrink-0 text-warning" />
                                ) : (
                                  <StethoscopeIcon aria-hidden="true" className="size-3 shrink-0 text-info" />
                                )}
                                <span className="truncate">{clinicalSubtitle}</span>
                              </span>
                            ) : null}
                            {snippet ? (
                              <span className="line-clamp-1 w-full text-[0.6875rem] text-muted-foreground/85">
                                {snippet}
                              </span>
                            ) : null}
                          </Button>
                          {itemRunning ? (
                            <span
                              className="cm-session-running-pill shrink-0 text-[0.6875rem] font-medium text-info"
                              data-testid="chat-session-running-pill"
                            >
                              {zh ? '生成中' : 'Running'}
                            </span>
                          ) : null}
                          <div className="cm-session-row-actions">
                            <Button
                              aria-label={zh ? `重命名会话 ${item.title}` : `Rename ${item.title}`}
                              onClick={() => {
                                setConfirmDeleteId(null)
                                setRenameDraft(item.title)
                                setRenamingId(item.sessionId)
                              }}
                              size="icon-xs"
                              title={zh ? '重命名' : 'Rename'}
                              type="button"
                              variant="ghost"
                            >
                              <PencilIcon aria-hidden="true" className="size-3" />
                            </Button>
                            <Button
                              aria-label={zh ? `导出会话 ${item.title}` : `Export ${item.title}`}
                              onClick={() => onExportSession(item.sessionId)}
                              size="icon-xs"
                              title={zh ? '导出 Markdown' : 'Export Markdown'}
                              type="button"
                              variant="ghost"
                            >
                              <DownloadIcon aria-hidden="true" className="size-3" />
                            </Button>
                            <Button
                              aria-label={zh ? `删除会话 ${item.title}` : `Delete ${item.title}`}
                              onClick={() => {
                                setRenamingId(null)
                                setConfirmDeleteId(item.sessionId)
                              }}
                              ref={(el) => {
                                if (el) deleteTriggerRefs.current.set(item.sessionId, el)
                                else deleteTriggerRefs.current.delete(item.sessionId)
                              }}
                              size="icon-xs"
                              title={zh ? '删除' : 'Delete'}
                              type="button"
                              variant="ghost"
                            >
                              <Trash2Icon aria-hidden="true" className="size-3" />
                            </Button>
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          ))
        )}
      </div>
    </div>
  )
}
