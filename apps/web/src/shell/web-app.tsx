import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@clinmesh/ui/components/alert-dialog'
import { Button } from '@clinmesh/ui/components/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@clinmesh/ui/components/card'
import { Field, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { PortalContainerProvider } from '@clinmesh/ui/components/portal-context'
import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { Toaster, toast } from '@clinmesh/ui/components/toast'
import {
  QueryClient,
  QueryClientProvider,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  type RouterHistory,
  useNavigate,
} from '@tanstack/react-router'
import { CircleAlertIcon, LogInIcon, RotateCcwIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import clinmeshMarkUrl from '../assets/clinmesh-mark.webp'
import clinmeshWordmarkUrl from '../assets/clinmesh-wordmark.webp'
import {
  ApiClientError,
  configureApiBasePath,
  getSession,
  newIdempotencyKey,
  onAuthenticationFailure,
  resetPreviewDemo,
  selectRole,
  sessionQueryKey,
  signIn,
  signOut,
} from './api-client.ts'
import { useActiveEncounterStore } from './active-encounter-context.tsx'
import { AppearanceProvider } from './appearance-context.tsx'
import { ComponentCatalog } from '../features/settings/index.ts'
import {
  DepartmentPortal,
  hasGovernancePrivilege,
  isClinicalGovernanceChief,
  shouldShowDepartmentPortal,
} from './department-portal.tsx'
import { WebPreferencesProvider, useWebPreferences } from './preferences-context.tsx'
import { readWebPreferences, writeWebPreferences } from './preferences.ts'
import { RoleWorkspace } from './role-workspaces.tsx'
import { RuntimeErrorBoundary } from './runtime-error-boundary.tsx'
import { SettingsWorkspace } from '../features/settings/index.ts'
import { useSpaceNavigationStore } from './space-navigation-store.ts'
import { ChatSpace } from './spaces/chat-space.tsx'
import { PersonalAgentSpace } from './spaces/personal-agent-space.tsx'
import { ResearchSpace } from './spaces/research-space.tsx'
import { clinmeshUiAgentBridge } from './ui-agent-bridge.ts'
import { WebRuntimeProvider, type WebRuntimeOptions } from './web-runtime.tsx'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from './workspace-error.ts'
import { getWorkspaceMessages } from './workspace-i18n.ts'
import {
  type AppSection,
  type WorkspaceSection,
  isPlatformSpaceSection,
  isSettingsSection,
  platformSpaceRoutes,
  roleSections,
  settingsRoutes,
  WorkspaceShell,
  workspaceRoutes,
} from './workspace-shell.tsx'

const GOVERNANCE_CATALOG_COMPATIBLE_ROLES = new Set<SessionContext['actor']['roleCode']>([
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'ward-nurse',
  'medical-records',
])

function getSessionScopeKey(data: SessionContext | undefined): string | null {
  if (data === undefined) return null
  return [
    data.user.id,
    data.actor.workspaceId,
    data.actor.epoch,
    data.actor.actorId,
    data.actor.practitionerRoleId ?? data.actor.roleCode,
  ].join('::')
}

function resetWorkspaceSessionScope(): void {
  useActiveEncounterStore.getState().clearActiveEncounter()
  clinmeshUiAgentBridge.resetScope()
}

async function detectFrontendEntryDrift(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof fetch !== 'function') {
    return false
  }
  const currentEntrySrc = Array.from(document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]'))
    .map(el => el.getAttribute('src') ?? '')
    .find(src => src.includes('/assets/'))
  if (!currentEntrySrc) return false
  try {
    const response = await fetch('/index.html', { cache: 'no-store' })
    if (!response.ok) return false
    const html = await response.text()
    const match = html.match(/<script[^>]*type=["']module["'][^>]*src=["']([^"']*\/assets\/[^"']+)["']/i)
    const serverEntrySrc = match?.[1]
    return serverEntrySrc !== undefined && serverEntrySrc !== currentEntrySrc
  } catch {
    return false
  }
}

function WorkspacePage({ activeSection }: { activeSection: AppSection }): React.JSX.Element {
  const { preferences, setPreferences } = useWebPreferences()
  const messages = getWorkspaceMessages(preferences.locale)
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [highlightAnchor, setHighlightAnchor] = useState<string | null>(null)
  const [departmentPortalOpen, setDepartmentPortalOpen] = useState(false)
  const [departmentPortalDismissed, setDepartmentPortalDismissed] = useState(false)
  const assistantOpen = useSpaceNavigationStore(s => s.assistantOpen)
  const setAssistantOpen = useSpaceNavigationStore(s => s.setAssistantOpen)
  const pendingPostRolePath = useSpaceNavigationStore(s => s.pendingPostRolePath)
  const setPendingPostRolePath = useSpaceNavigationStore(s => s.setPendingPostRolePath)
  const [resetDemoDialogOpen, setResetDemoDialogOpen] = useState(false)
  const previewResetMutation = useMutation({
    mutationFn: () => resetPreviewDemo(newIdempotencyKey()),
    onSuccess: async () => {
      setResetDemoDialogOpen(false)
      resetWorkspaceSessionScope()
      queryClient.removeQueries({
        predicate: query => query.queryKey[0] !== sessionQueryKey[0],
      })
      await queryClient.invalidateQueries({ queryKey: sessionQueryKey })
      const drifted = await detectFrontendEntryDrift()
      if (drifted && typeof window !== 'undefined') {
        window.location.reload()
        return
      }
      toast.success(
        preferences.locale === 'zh-CN'
          ? '演示环境已重置，4 个专病演示剧本已恢复初始状态。'
          : 'Preview demo reset: all 4 specialty demo scripts restored.',
      )
    },
  })

  const session = useQuery({
    queryFn: ({ signal }) => getSession(signal),
    queryKey: sessionQueryKey,
    retry: false,
  })
  const roleChange = useMutation({
    mutationFn: selectRole,
    onError: () => {
      setPendingPostRolePath(null)
    },
    onSuccess: async nextSession => {
      resetWorkspaceSessionScope()
      queryClient.removeQueries({
        predicate: query => query.queryKey[0] !== sessionQueryKey[0],
      })
      queryClient.setQueryData(sessionQueryKey, nextSession)
      setDepartmentPortalOpen(false)
      setDepartmentPortalDismissed(true)
      const explicitTarget = useSpaceNavigationStore.getState().pendingPostRolePath
      if (explicitTarget !== null) {
        try {
          await navigate({ replace: true, to: explicitTarget })
        } finally {
          setPendingPostRolePath(null)
        }
        return
      }
      const nextSection: WorkspaceSection = (
        isClinicalGovernanceChief(nextSession) && nextSession.actor.roleCode === 'administrator'
      )
        ? 'diseaseGovernance'
        : roleSections[nextSession.actor.roleCode]
      const nextRoute = workspaceRoutes.find(route => route.key === nextSection)
      await navigate({ replace: true, to: nextRoute?.path ?? '/' })
    },
  })
  const signOutRequest = useMutation({
    mutationFn: signOut,
    onSuccess: async () => {
      resetWorkspaceSessionScope()
      queryClient.removeQueries({
        predicate: query => query.queryKey[0] !== sessionQueryKey[0],
      })
      setDepartmentPortalOpen(false)
      setDepartmentPortalDismissed(false)
      setAssistantOpen(false)
      setPendingPostRolePath(null)
      await navigate({ replace: true, to: '/' })
      await session.refetch()
    },
  })
  const sessionData = session.data
  const roleCode = sessionData?.actor.roleCode
  const canViewGovernance = sessionData !== undefined && hasGovernancePrivilege(sessionData)
  const chiefGovernance = sessionData !== undefined && isClinicalGovernanceChief(sessionData)
  const chiefInAdminRole = chiefGovernance && roleCode === 'administrator'

  useEffect(() => {
    if (roleCode === undefined) return
    if (pendingPostRolePath !== null) return
    if (isSettingsSection(activeSection) || isPlatformSpaceSection(activeSection)) return
    if (canViewGovernance && activeSection === 'diseaseGovernance') return
    const roleSection: WorkspaceSection = chiefInAdminRole
      ? 'diseaseGovernance'
      : roleSections[roleCode]
    if (activeSection === roleSection) return
    const roleRoute = workspaceRoutes.find(route => route.key === roleSection)
    void navigate({ replace: true, to: roleRoute?.path ?? '/' })
  }, [activeSection, canViewGovernance, chiefInAdminRole, navigate, pendingPostRolePath, roleCode])

  useEffect(() => {
    document.documentElement.lang = preferences.locale
  }, [preferences.locale])

  const handleJump = useCallback((path: string, anchor?: string) => {
    setHighlightAnchor(anchor ?? null)
    void navigate({ to: path })
  }, [navigate])

  if (session.isPending) {
    return (
      <main aria-label={messages.loading} className="mx-auto flex min-h-svh w-full max-w-lg flex-col justify-center gap-3 p-6">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-24 w-full" />
      </main>
    )
  }

  if (session.error instanceof ApiClientError && session.error.status === 401) {
    return <SignInScreen locale={preferences.locale} />
  }

  if (session.isError) {
    return (
      <main className="mx-auto flex min-h-svh w-full max-w-lg flex-col justify-center gap-3 p-6">
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{getWorkspaceErrorTitle(session.error, messages, messages.serviceError)}</AlertTitle>
          <AlertDescription>{getWorkspaceErrorMessage(session.error, messages)}</AlertDescription>
        </Alert>
      </main>
    )
  }

  const adminRole = session.data.availableRoles.find(role => role.code === 'administrator')
  const canOpenGovernance = hasGovernancePrivilege(session.data)
  const handleEnterGovernance = () => {
    if (!canOpenGovernance) return
    if (GOVERNANCE_CATALOG_COMPATIBLE_ROLES.has(session.data.actor.roleCode)) {
      setDepartmentPortalOpen(false)
      setDepartmentPortalDismissed(true)
      void navigate({ to: '/governance/disease-packs' })
      return
    }
    if (adminRole !== undefined) {
      setPendingPostRolePath('/governance/disease-packs')
      roleChange.mutate(adminRole.id)
    }
  }

  const showDepartmentPortal = departmentPortalOpen
    || (
      !departmentPortalDismissed
      && activeSection !== 'diseaseGovernance'
      && shouldShowDepartmentPortal(session.data)
    )

  if (showDepartmentPortal) {
    return (
      <DepartmentPortal
        error={roleChange.error}
        locale={preferences.locale}
        onCancel={departmentPortalOpen ? () => setDepartmentPortalOpen(false) : undefined}
        onEnterGovernance={canOpenGovernance ? handleEnterGovernance : undefined}
        onSelectRole={practitionerRoleId => {
          setPendingPostRolePath(null)
          roleChange.mutate(practitionerRoleId)
        }}
        onSignOut={() => signOutRequest.mutate()}
        pending={roleChange.isPending}
        session={session.data}
        signOutPending={signOutRequest.isPending}
      />
    )
  }

  const roleSection: WorkspaceSection = chiefInAdminRole
    ? 'diseaseGovernance'
    : roleSections[session.data.actor.roleCode]
  const clinicalHomePath = workspaceRoutes.find(route => route.key === roleSection)?.path ?? '/'
  const needsDepartmentSelection = shouldShowDepartmentPortal(session.data) || chiefInAdminRole
  const handleOpenClinicalWorkbench = () => {
    if (needsDepartmentSelection) {
      setDepartmentPortalOpen(true)
      return
    }
    setDepartmentPortalOpen(false)
    void navigate({ to: clinicalHomePath })
  }
  const effectiveSection: AppSection = isSettingsSection(activeSection) || isPlatformSpaceSection(activeSection)
    ? activeSection
    : canOpenGovernance && activeSection === 'diseaseGovernance'
      ? 'diseaseGovernance'
      : activeSection === roleSection
        ? activeSection
        : roleSection

  const previewResetConfirmText = preferences.locale === 'zh-CN'
    ? '重置 Preview 演示环境并重建 4 个专病演示剧本'
    : 'Reset Preview demo workspace and restore 4 clinical demo scripts'
  const canResetPreviewDemo = session.data.previewMode === true && canOpenGovernance
  const previewHeaderActions = canResetPreviewDemo ? (
    <>
      <Button
        data-agent-confirm={previewResetConfirmText}
        data-testid="topbar-reset-preview-demo"
        disabled={previewResetMutation.isPending}
        onClick={() => setResetDemoDialogOpen(true)}
        size="sm"
        type="button"
        variant="outline"
      >
        <RotateCcwIcon aria-hidden="true" data-icon="inline-start" />
        {preferences.locale === 'zh-CN' ? '重置演示' : 'Reset demo'}
      </Button>
      <AlertDialog
        onOpenChange={setResetDemoDialogOpen}
        open={resetDemoDialogOpen}
        pending={previewResetMutation.isPending}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {preferences.locale === 'zh-CN' ? '重置演示环境' : 'Reset Preview Demo'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {preferences.locale === 'zh-CN'
                ? '将开启全新数据世代并重新灌入 4 个专病演示剧本（陈志远、王淑芬、周明远、周秀兰），同时恢复所有模拟治理状态。是否继续？'
                : 'This starts a fresh epoch, re-seeds all 4 specialty demo cases, and restores simulated governance overrides. Continue?'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {previewResetMutation.isError ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{getWorkspaceErrorTitle(previewResetMutation.error, messages, messages.operationFailed)}</AlertTitle>
              <AlertDescription>{getWorkspaceErrorMessage(previewResetMutation.error, messages)}</AlertDescription>
            </Alert>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={previewResetMutation.isPending}>
              {preferences.locale === 'zh-CN' ? '取消' : 'Cancel'}
            </AlertDialogCancel>
            <AlertDialogAction
              data-agent-confirm={previewResetConfirmText}
              data-testid="confirm-reset-preview-demo"
              disabled={previewResetMutation.isPending}
              onClick={() => previewResetMutation.mutate()}
            >
              {previewResetMutation.isPending
                ? (preferences.locale === 'zh-CN' ? '正在重置…' : 'Resetting…')
                : (preferences.locale === 'zh-CN' ? '确认重置' : 'Confirm reset')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  ) : undefined

  return (
    <WorkspaceShell
      activeSection={effectiveSection}
      assistantOpen={assistantOpen}
      headerExtraActions={previewHeaderActions}
      locale={preferences.locale}
      needsDepartmentSelection={needsDepartmentSelection}
      onAssistantOpenChange={setAssistantOpen}
      onJumpToSettingsAnchor={handleJump}
      onLocaleChange={locale => setPreferences(current => ({ ...current, locale }))}
      onOpenClinicalWorkbench={handleOpenClinicalWorkbench}
      onOpenDepartmentPortal={() => setDepartmentPortalOpen(true)}
      onOpenGovernance={canOpenGovernance ? handleEnterGovernance : undefined}
      onRoleChange={practitionerRoleId => {
        setPendingPostRolePath(null)
        roleChange.mutate(practitionerRoleId)
      }}
      onSignOut={() => signOutRequest.mutate()}
      onThemeChange={theme => setPreferences(current => ({ ...current, theme }))}
      roleChangePending={roleChange.isPending}
      session={session.data}
      signOutPending={signOutRequest.isPending}
      theme={preferences.theme}
    >
      {roleChange.isError ? (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{getWorkspaceErrorTitle(roleChange.error, messages, messages.operationFailed)}</AlertTitle>
          <AlertDescription>{getWorkspaceErrorMessage(roleChange.error, messages)}</AlertDescription>
        </Alert>
      ) : null}
      {signOutRequest.isError ? (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{getWorkspaceErrorTitle(signOutRequest.error, messages, messages.operationFailed)}</AlertTitle>
          <AlertDescription>{getWorkspaceErrorMessage(signOutRequest.error, messages)}</AlertDescription>
        </Alert>
      ) : null}
      {isSettingsSection(effectiveSection) ? (
        <SettingsWorkspace
          activeSection={effectiveSection}
          fontSize={preferences.fontSize}
          highlightAnchor={highlightAnchor}
          locale={preferences.locale}
          onFontSizeChange={fontSize => setPreferences(current => ({ ...current, fontSize }))}
          onLocaleChange={locale => setPreferences(current => ({ ...current, locale }))}
          onThemeChange={theme => setPreferences(current => ({ ...current, theme }))}
          session={session.data}
          theme={preferences.theme}
        />
      ) : effectiveSection === 'chatSpace' ? (
        <ChatSpace
          locale={preferences.locale}
          onNavigate={path => handleJump(path)}
          onOpenClinicalWorkbench={handleOpenClinicalWorkbench}
          session={session.data}
        />
      ) : effectiveSection === 'agentsSpace' ? (
        <PersonalAgentSpace
          clinicalHomePath={clinicalHomePath}
          locale={preferences.locale}
          onNavigate={path => handleJump(path)}
          onOpenClinicalWorkbench={handleOpenClinicalWorkbench}
          session={session.data}
        />
      ) : effectiveSection === 'researchSpace' ? (
        <ResearchSpace
          locale={preferences.locale}
          onNavigate={path => handleJump(path)}
          session={session.data}
        />
      ) : (
        <RoleWorkspace
          activeSection={effectiveSection}
          locale={preferences.locale}
          session={session.data}
        />
      )}
    </WorkspaceShell>
  )
}

function SignInScreen({ locale }: { locale: 'en-US' | 'zh-CN' }): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const queryClient = useQueryClient()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const mutation = useMutation({
    mutationFn: () => signIn(email, password),
    onSuccess: async () => {
      resetWorkspaceSessionScope()
      queryClient.removeQueries({
        predicate: query => query.queryKey[0] !== sessionQueryKey[0],
      })
      await queryClient.invalidateQueries({ queryKey: sessionQueryKey })
    },
  })

  return (
    <main className="flex min-h-svh items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="mb-3 flex min-w-0 flex-col items-center gap-2 text-center">
            <div className="flex w-full items-center justify-center gap-3 bg-white px-3 py-2">
              <img alt={messages.logoAlt} className="size-14 shrink-0" src={clinmeshMarkUrl} />
              <img alt="Clinmesh" className="h-auto max-h-9 min-w-0 max-w-44" src={clinmeshWordmarkUrl} />
            </div>
            <div>
              <div className="text-sm font-semibold">{messages.appName}</div>
              <div className="text-xs text-muted-foreground">{messages.productTagline}</div>
            </div>
          </div>
          <CardTitle aria-level={1} role="heading">{messages.loginTitle}</CardTitle>
          <CardDescription>{messages.loginDescription}</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            id="clinmesh-sign-in"
            onSubmit={event => {
              event.preventDefault()
              mutation.mutate()
            }}
          >
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="clinmesh-email">{messages.emailLabel}</FieldLabel>
                <Input
                  autoComplete="username"
                  id="clinmesh-email"
                  onChange={event => setEmail(event.currentTarget.value)}
                  required
                  type="email"
                  value={email}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="clinmesh-password">{messages.passwordLabel}</FieldLabel>
                <Input
                  autoComplete="current-password"
                  data-agent-secret=""
                  id="clinmesh-password"
                  onChange={event => setPassword(event.currentTarget.value)}
                  required
                  type="password"
                  value={password}
                />
              </Field>
              {mutation.isError ? (
                <Alert variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{messages.authenticationError}</AlertTitle>
                  <AlertDescription>{getWorkspaceErrorMessage(mutation.error, messages)}</AlertDescription>
                </Alert>
              ) : null}
            </FieldGroup>
          </form>
        </CardContent>
        <CardFooter>
          <Button className="ml-auto" disabled={mutation.isPending} form="clinmesh-sign-in" type="submit">
            <LogInIcon data-icon="inline-start" />
            {mutation.isPending ? messages.signingIn : messages.signIn}
          </Button>
        </CardFooter>
      </Card>
    </main>
  )
}

const rootRoute = createRootRoute({
  component: Outlet,
  notFoundComponent: () => <WorkspacePage activeSection="overview" />,
})

const routes = workspaceRoutes.map(({ key, path }) => createRoute({
  component: () => <WorkspacePage activeSection={key} />,
  getParentRoute: () => rootRoute,
  path,
}))

const platformSpaceRouteTree = platformSpaceRoutes.map(({ key, path }) => createRoute({
  component: () => <WorkspacePage activeSection={key} />,
  getParentRoute: () => rootRoute,
  path,
}))

const settingsRouteTree = settingsRoutes.map(({ key, path }) => createRoute({
  component: () => <WorkspacePage activeSection={key} />,
  getParentRoute: () => rootRoute,
  path,
}))

const legacyCanvasSettingsRoute = createRoute({
  component: () => <WorkspacePage activeSection="openArtifactStudio" />,
  getParentRoute: () => rootRoute,
  path: '/settings/developer/open-artifact',
})

const componentCatalogRoute = createRoute({
  component: ComponentCatalog,
  getParentRoute: () => rootRoute,
  path: '/components',
})

const routeTree = rootRoute.addChildren([
  ...routes,
  ...platformSpaceRouteTree,
  ...settingsRouteTree,
  legacyCanvasSettingsRoute,
  componentCatalogRoute,
])

export function createWebRouter(history?: RouterHistory): ReturnType<typeof createRouter<typeof routeTree>> {
  return createRouter({
    disableGlobalCatchBoundary: true,
    routeTree,
    ...(history === undefined ? {} : { history }),
  })
}

type WebRouter = ReturnType<typeof createWebRouter>

declare module '@tanstack/react-router' {
  interface Register {
    router: WebRouter
  }
}

export function createWebQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { refetchOnWindowFocus: false, retry: false },
      mutations: { retry: false },
    },
  })
}

interface WebAppProps {
  history?: RouterHistory
  runtime?: WebRuntimeOptions
}

function WebApplication({
  history,
  runtime: runtimeOptions = {},
}: WebAppProps = {}): React.JSX.Element {
  const [router] = useState(() => createWebRouter(history))
  const [queryClient] = useState(createWebQueryClient)
  useEffect(() => onAuthenticationFailure(error => {
    const sessionQuery = queryClient.getQueryCache().find({ queryKey: sessionQueryKey, exact: true })
    if (!sessionQuery?.state.data) return
    resetWorkspaceSessionScope()
    void queryClient.cancelQueries({ queryKey: sessionQueryKey, exact: true })
    sessionQuery.setState({ error, status: 'error', fetchStatus: 'idle' })
  }), [queryClient])
  useEffect(() => {
    const readCurrentScope = (): string | null => {
      const data = queryClient.getQueryData<SessionContext>(sessionQueryKey)
      return getSessionScopeKey(data)
    }
    let lastScopeKey: string | null = readCurrentScope()
    return queryClient.getQueryCache().subscribe(event => {
      if (event.query.queryKey[0] !== sessionQueryKey[0]) return
      const nextScopeKey = readCurrentScope()
      if (nextScopeKey === lastScopeKey) return
      lastScopeKey = nextScopeKey
      resetWorkspaceSessionScope()
    })
  }, [queryClient])
  const [preferences, setPreferences] = useState(readWebPreferences)
  const applicationRoot = useRef<HTMLDivElement>(null)
  const portalRoot = useRef<HTMLDivElement>(null)
  const [apiConfiguration] = useState(() => ({
    release: configureApiBasePath(runtimeOptions.apiBasePath ?? ''),
  }))
  useEffect(() => apiConfiguration.release, [apiConfiguration])
  const runtime = useMemo(() => ({
    appearanceRoot: applicationRoot,
    mode: 'standalone' as const,
  }), [])
  const preferencesContext = useMemo(() => ({
    preferences,
    setPreferences,
  }), [preferences])
  useEffect(() => writeWebPreferences(preferences), [preferences])

  const syncLegacyFromAppearance = useCallback((patch: {
    theme?: 'system' | 'light' | 'dark'
    fontSize?: 'standard' | 'larger' | 'large'
  }) => {
    setPreferences(current => {
      const nextTheme = patch.theme ?? current.theme
      const nextFontSize = patch.fontSize ?? current.fontSize
      if (nextTheme === current.theme && nextFontSize === current.fontSize) return current
      return { ...current, theme: nextTheme, fontSize: nextFontSize }
    })
  }, [])

  return (
    <WebPreferencesProvider value={preferencesContext}>
      <WebRuntimeProvider value={runtime}>
        <AppearanceProvider
          appRootRef={applicationRoot}
          legacyFontSize={preferences.fontSize}
          legacyTheme={preferences.theme}
          onSyncLegacyPreferences={syncLegacyFromAppearance}
        >
          <PortalContainerProvider container={portalRoot}>
            <div
              className="clinmesh-web-root"
              data-clinmesh-app="web"
              data-font-size={preferences.fontSize}
              lang={preferences.locale}
              ref={applicationRoot}
            >
              <div data-clinmesh-portal-root="" ref={portalRoot} />
              <QueryClientProvider client={queryClient}>
                <Toaster>
                  <RouterProvider router={router} />
                </Toaster>
              </QueryClientProvider>
            </div>
          </PortalContainerProvider>
        </AppearanceProvider>
      </WebRuntimeProvider>
    </WebPreferencesProvider>
  )
}

export function WebApp(props: WebAppProps = {}): React.JSX.Element {
  return <RuntimeErrorBoundary><WebApplication {...props} /></RuntimeErrorBoundary>
}

export type { WebRuntimeOptions } from './web-runtime.tsx'
