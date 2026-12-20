import { Button } from '@clinmesh/ui/components/button'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { listAgentSessions, ContextInspectorOverlay } from '../assistant/index.ts'

export function AgentContextTools({ zh }: { zh: boolean }): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const sessions = useQuery({
    queryKey: ['developer', 'agent-context', 'sessions'],
    queryFn: ({ signal }) => listAgentSessions(undefined, signal),
    enabled: expanded,
  })
  return <section data-agent-hidden="" className="rounded-lg border bg-card p-3">
    <Button aria-expanded={expanded} onClick={() => setExpanded(value => !value)} variant="ghost">{zh ? '会话上下文' : 'Session context'}</Button>
    {expanded ? <div className="flex flex-wrap gap-2 pt-2">
      {sessions.isError ? <p role="alert">{zh ? '无法读取会话' : 'Sessions unavailable'}</p> : null}
      {sessions.data?.sessions.map(session => <Button key={session.sessionId} onClick={() => setSelectedId(session.sessionId)} variant="outline">{session.title}</Button>)}
    </div> : null}
    <ContextInspectorOverlay open={selectedId !== null} sessionId={selectedId} sidebarWidth={0}
      sessionTitle={sessions.data?.sessions.find(session => session.sessionId === selectedId)?.title}
      onClose={() => setSelectedId(null)} zh={zh} />
  </section>
}
