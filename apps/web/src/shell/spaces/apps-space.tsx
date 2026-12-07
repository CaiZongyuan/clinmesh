import type { SessionContext } from '@clinmesh/contracts/his'
import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import {
  AppGalleryView,
  AppHostView,
  AppStudioView,
  listClinicalApps,
} from '../../features/applications/index.ts'
import { useSpaceNavigationStore } from '../space-navigation-store.ts'
import type { WorkspaceLocale } from '../workspace-i18n.ts'
import { useChatHandoffStore } from './chat-handoff.ts'

export interface AppsSpaceProps {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
  readonly currentPath: string
  readonly onNavigate: (path: string) => void
}

function parseAppsSubroute(pathname: string): { mode: 'gallery' } | { mode: 'host'; appId: string } | { mode: 'studio'; appId: string } {
  const clean = pathname.replace(/\/+$/, '')
  const studioMatch = clean.match(/^\/apps\/([^/]+)\/studio$/)
  if (studioMatch?.[1]) {
    return { mode: 'studio', appId: decodeURIComponent(studioMatch[1]) }
  }
  const appMatch = clean.match(/^\/apps\/([^/]+)$/)
  if (appMatch?.[1]) {
    return { mode: 'host', appId: decodeURIComponent(appMatch[1]) }
  }
  return { mode: 'gallery' }
}

export function AppsSpace({
  locale,
  session,
  currentPath,
  onNavigate,
}: AppsSpaceProps): React.JSX.Element {
  const setChatHandoff = useChatHandoffStore(s => s.setHandoff)
  const reportSpaceView = useSpaceNavigationStore(s => s.reportSpaceView)
  const route = parseAppsSubroute(currentPath)

  useEffect(() => {
    reportSpaceView('apps', {
      ...(route.mode === 'gallery' ? { activeTab: 'gallery', availableTabs: [] } : {}),
      entities: {
        appRouteMode: route.mode,
        appId: route.mode === 'gallery' ? null : route.appId,
        ...(route.mode === 'gallery' ? { appPageId: null, studioTab: null } : {}),
      },
    })
  }, [reportSpaceView, route.mode, route.mode === 'gallery' ? '' : route.appId])

  const listQuery = useQuery({
    queryKey: ['clinical-apps-list', session.actor.workspaceId, session.actor.epoch],
    queryFn: ({ signal }) => listClinicalApps(signal),
  })

  const handleOpenAssistantWithPrompt = (prompt: string) => {
    setChatHandoff({
      draft: prompt,
      presentationEnabled: true,
    })
    onNavigate('/chat')
  }

  if (route.mode === 'studio') {
    return (
      <AppStudioView
        appId={route.appId}
        locale={locale}
        onBackToApp={id => onNavigate(`/apps/${encodeURIComponent(id)}`)}
        onBackToGallery={() => onNavigate('/apps')}
        onNavigateWorkspace={onNavigate}
        onOpenAssistantWithPrompt={handleOpenAssistantWithPrompt}
        session={session}
      />
    )
  }

  if (route.mode === 'host') {
    return (
      <AppHostView
        appId={route.appId}
        locale={locale}
        onBackToGallery={() => onNavigate('/apps')}
        onNavigateWorkspace={onNavigate}
        onOpenApp={id => onNavigate(`/apps/${encodeURIComponent(id)}`)}
        onOpenAssistantWithPrompt={handleOpenAssistantWithPrompt}
        onOpenStudio={id => onNavigate(`/apps/${encodeURIComponent(id)}/studio`)}
        playbooks={listQuery.data?.playbooks ?? []}
        session={session}
      />
    )
  }

  return (
    <AppGalleryView
      apps={listQuery.data?.apps ?? []}
      loading={listQuery.isLoading}
      locale={locale}
      models={listQuery.data?.models ?? []}
      onOpenApp={id => onNavigate(`/apps/${encodeURIComponent(id)}`)}
      onOpenStudio={id => onNavigate(`/apps/${encodeURIComponent(id)}/studio`)}
      playbooks={listQuery.data?.playbooks ?? []}
      session={session}
    />
  )
}
