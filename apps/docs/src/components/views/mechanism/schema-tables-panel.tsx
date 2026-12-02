import { useMemo, useState } from 'react'
import AlertTriangleIcon from 'kubai-icons-react/line/icons/triangle-alert'
import InfoIcon from 'kubai-icons-react/line/icons/info'
import SearchIcon from 'kubai-icons-react/line/icons/search'
import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger } from '@clinmesh/ui/components/accordion'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import type {
  MechanismTableGroup,
  MechanismTableSchema,
} from '../../../../scripts/extractors/extract-mechanisms.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'

const TABLE_GROUPS: readonly { readonly id: MechanismTableGroup; readonly label: string }[] = [
  { id: 'fhir', label: 'FHIR Store' },
  { id: 'command', label: 'Command 回执与效应' },
  { id: 'audit', label: '审计链与 Trace' },
  { id: 'outbox', label: 'Outbox 异步队列' },
]

export function SchemaTablesPanel({
  tables,
  meta,
}: {
  readonly tables: readonly MechanismTableSchema[]
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  const [tableGroup, setTableGroup] = useState<'all' | MechanismTableGroup>('all')
  const [tableQuery, setTableQuery] = useState<string>('')

  const countByGroup = useMemo(() => {
    const counts: Record<MechanismTableGroup, number> = {
      fhir: 0,
      command: 0,
      audit: 0,
      outbox: 0,
    }
    for (const table of tables) {
      counts[table.group] += 1
    }
    return counts
  }, [tables])

  const filteredTables = useMemo(() => {
    const query = tableQuery.trim().toLowerCase()
    return tables.filter(table => {
      if (tableGroup !== 'all' && table.group !== tableGroup) return false
      if (query === '') return true
      return (
        table.name.toLowerCase().includes(query)
        || table.summary.toLowerCase().includes(query)
        || table.primaryKey.toLowerCase().includes(query)
        || table.uniqueConstraints.some(item => item.toLowerCase().includes(query))
        || table.foreignKeys.some(item => item.toLowerCase().includes(query))
        || table.columns.some(col => (
          col.name.toLowerCase().includes(query)
          || col.sqlType.toLowerCase().includes(query)
          || col.constraints.toLowerCase().includes(query)
        ))
      )
    })
  }, [tables, tableGroup, tableQuery])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            aria-pressed={tableGroup === 'all'}
            onClick={() => { setTableGroup('all') }}
            size="xs"
            type="button"
            variant={tableGroup === 'all' ? 'default' : 'outline'}
          >
            全部 ({tables.length})
          </Button>
          {TABLE_GROUPS.map(group => (
            <Button
              aria-pressed={tableGroup === group.id}
              key={group.id}
              onClick={() => { setTableGroup(group.id) }}
              size="xs"
              type="button"
              variant={tableGroup === group.id ? 'default' : 'outline'}
            >
              {group.label} ({countByGroup[group.id]})
            </Button>
          ))}
        </div>
        <div className="relative w-full sm:w-64">
          <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
          <Input
            aria-label="搜索表名或字段名"
            className="h-8 pl-8 text-xs"
            onChange={event => { setTableQuery(event.currentTarget.value) }}
            placeholder="筛选表名、字段或约束…"
            value={tableQuery}
          />
        </div>
      </div>

      <Alert>
        <InfoIcon aria-hidden="true" />
        <AlertTitle>全部表结构由构建期直接解析自真实 SQLite 迁移文件</AlertTitle>
        <AlertDescription>
          解析来源：<code className="font-mono text-xs">0000_foundation.sql</code> +{' '}
          <code className="font-mono text-xs">0042_command-receipt-role.sql</code> +{' '}
          <code className="font-mono text-xs">0043_dsh-agent-integration.sql</code>。
          所有表启用 <code className="font-mono text-xs">STRICT</code> 模式、以{' '}
          <code className="font-mono text-xs">(workspace_id, epoch, ...)</code> 复合主键开头并默认{' '}
          <code className="font-mono text-xs">ON DELETE RESTRICT</code>。
        </AlertDescription>
      </Alert>

      {filteredTables.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card p-4 text-xs text-muted-foreground">
          <span>未找到匹配当前筛选条件的 SQLite 核心表。</span>
          <Button
            onClick={() => {
              setTableGroup('all')
              setTableQuery('')
            }}
            size="xs"
            type="button"
            variant="outline"
          >
            重置表筛选
          </Button>
        </div>
      ) : (
        <Accordion defaultValue={['command_receipt', 'outbox_event']}>
          {filteredTables.map(table => (
            <AccordionItem key={table.name} value={table.name}>
              <AccordionTrigger>
                <div className="flex flex-wrap items-center gap-2 text-left">
                  <code className="font-mono text-sm font-semibold text-foreground">{table.name}</code>
                  <Badge variant="outline">{table.columns.length} 列</Badge>
                  <span className="hidden font-mono text-[11px] text-muted-foreground md:inline">
                    PK {table.primaryKey}
                  </span>
                </div>
              </AccordionTrigger>
              <AccordionPanel className="space-y-3 pt-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs leading-relaxed text-foreground">{table.summary}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <PortalLink className="text-xs font-medium text-info hover:underline" to={table.docRoute}>
                      {table.docSection}
                    </PortalLink>
                    <SourceLink
                      anchor={`L${table.migrationLine}`}
                      label={`${table.migrationPath.split('/').pop() ?? table.migrationPath}#L${table.migrationLine}`}
                      meta={meta}
                      path={table.migrationPath}
                    />
                  </div>
                </div>

                {table.ddlNote !== undefined ? (
                  <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-xs text-foreground">
                    <AlertTriangleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-warning" />
                    <span>{table.ddlNote}</span>
                  </div>
                ) : null}

                <div className="rounded-lg border border-border bg-background">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>字段名</TableHead>
                        <TableHead>类型</TableHead>
                        <TableHead>约束 / CHECK</TableHead>
                        <TableHead>来源迁移</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {table.columns.map(col => (
                        <TableRow key={col.name}>
                          <TableCell className="font-mono text-xs font-medium text-foreground">{col.name}</TableCell>
                          <TableCell className="font-mono text-xs text-info">{col.sqlType}</TableCell>
                          <TableCell className="font-mono text-[11px] whitespace-normal text-muted-foreground">
                            {col.constraints}
                          </TableCell>
                          <TableCell>
                            <Badge variant={col.migration === '0000_foundation.sql' ? 'outline' : 'info'}>
                              {col.migration.slice(0, 4)}
                            </Badge>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>

                <div className="flex flex-wrap gap-2 text-[11px] text-muted-foreground">
                  <span>
                    <strong className="text-foreground">PRIMARY KEY:</strong>{' '}
                    <code className="font-mono">{table.primaryKey}</code>
                  </span>
                  {table.uniqueConstraints.map(constraint => (
                    <span key={constraint}>
                      <strong className="text-foreground">UNIQUE:</strong>{' '}
                      <code className="font-mono">{constraint}</code>
                    </span>
                  ))}
                  {table.foreignKeys.map(fk => (
                    <span className="break-all" key={fk}>
                      <strong className="text-foreground">FK:</strong>{' '}
                      <code className="font-mono">{fk}</code>
                    </span>
                  ))}
                </div>
              </AccordionPanel>
            </AccordionItem>
          ))}
        </Accordion>
      )}
    </div>
  )
}
