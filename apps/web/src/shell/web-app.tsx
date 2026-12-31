import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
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
import { Toaster } from '@clinmesh/ui/components/toast'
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
  useMatches,
  useNavigate,
} from '@tanstack/react-router'
import { CircleAlertIcon, KeyRoundIcon, LogInIcon } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import clinmeshMarkUrl from '../assets/clinmesh-mark.webp'
import clinmeshWordmarkUrl from '../assets/clinmesh-wordmark.webp'
import {
  ApiClientError,
  configureApiBasePath,
  getRuntimeBootedModules,
  getSession,
  onAuthenticationFailure,
  runtimeBootedModulesQueryKey,
  selectRole,
  sessionQueryKey,
  signIn,
  signOut,
} from './api-client.ts'
import { useInpatientReceiptRecoveryPending } from './receipt-recovery.ts'
import './inpatient-review-draft.ts'
import './inpatient-review-queue.ts'
import { useActiveEncounterStore } from './active-encounter-context.tsx'
import { AppearanceProvider } from './appearance-context.tsx'
import { resetFloatingConsultationSession } from '../features/outpatient/index.ts'
import { loadDevComponentCatalog, loadSettingsWorkspace } from '../features/settings/index.ts'
import {
  clearPendingMedicalSpatialHandoff,
  getMedicalSpatialSessionScopeKey,
  syncMedicalSpatialHandoffHost,
} from './medical-spatial-handoff.ts'
import { isAppSectionEnabled, useModuleAvailabilityStore } from './module-availability.ts'
import {
  clearPagePractitionerRole,
  consumeLaunchPractitionerRole,
} from './page-practitioner-role.ts'
import {
  ClinicalResearchSpaceSlot,
  MedicalSpatialWorkbenchSlot,
  PluginRegistryProvider,
} from './plugin-registry.tsx'
import { WebPreferencesProvider, useWebPreferences } from './preferences-context.tsx'
import { readWebPreferences, writeWebPreferences } from './preferences.ts'
import { RoleWorkspace } from './role-workspaces.tsx'
import { RuntimeErrorBoundary } from './runtime-error-boundary.tsx'
import { lazyWorkspace } from './lazy-workspace.tsx'
import { clinmeshUiAgentBridge } from './ui-agent-bridge.ts'
import { WebRuntimeProvider, type WebRuntimeOptions } from './web-runtime.tsx'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from './workspace-error.ts'
import { getWorkspaceMessages, hasEnglishMessages } from './workspace-i18n.ts'
import {
  type AppSection,
  isPlatformSpaceSection,
  isSettingsSection,
  isWorkspaceSectionAllowedForRole,
  platformSpaceRoutes,
  resolveRoleHomePath,
  roleSections,
  settingsRoutes,
  WorkspaceShell,
  workspaceRoutes,
} from './workspace-shell.tsx'

const loadStaffActivationPage = () => import('./staff-activation-page.tsx').then(mod => ({ default: mod.StaffActivationPage }))
const loadChatSpace = () => import('./spaces/chat-space.tsx').then(mod => ({ default: mod.ChatSpace }))
const loadPersonalAgentSpace = () => import('./spaces/personal-agent-space.tsx').then(mod => ({ default: mod.PersonalAgentSpace }))
const StaffActivationPage = lazyWorkspace(loadStaffActivationPage)
const ChatSpace = lazyWorkspace(loadChatSpace)
const PersonalAgentSpace = lazyWorkspace(loadPersonalAgentSpace)
const SettingsWorkspace = lazyWorkspace(loadSettingsWorkspace)

function getSessionScopeKey(data: SessionContext | undefined): string | null {
  return getMedicalSpatialSessionScopeKey(data)
}

// 壳层只随身份重挂；开启新 Epoch 由 resetWorkspaceSessionScope 清理会话级状态，不卸载设置页以保留操作回执。
function getWorkspaceShellKey(data: SessionContext): string {
  return [
    data.user.id,
    data.actor.workspaceId,
    data.actor.actorId,
    data.actor.practitionerRoleId ?? data.actor.roleCode,
  ].join('::')
}

function resetWorkspaceSessionScope(): void {
  useActiveEncounterStore.getState().clearActiveEncounter()
  resetFloatingConsultationSession()
  clearPendingMedicalSpatialHandoff()
  clinmeshUiAgentBridge.resetScope()
}

// Only re-read active handoff lists. Refetching the whole workspace here can
// overwrite in-progress edits when the presenter returns to the doctor window.
const handoffQueries = new Set([
  'registration-catalog', 'registration-queue', 'registration-synthetic-cases', 'triage-queue',
  'doctor-queue', 'personal-items', 'billing-queue', 'pharmacy-queue', 'golden-case-pack',
])

function WorkspacePage({ activeSection }: { activeSection: AppSection }): React.JSX.Element {
  const { preferences, setPreferences } = useWebPreferences()
  const messages = getWorkspaceMessages(preferences.locale)
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [highlightAnchor, setHighlightAnchor] = useState<string | null>(null)
  const [mountedImagingScopeKey, setMountedImagingScopeKey] = useState<string | null>(null)
  const runtimeDisabled = useModuleAvailabilityStore(state => state.disabledModules)

  const session = useQuery({
    queryFn: ({ signal }) => getSession(signal),
    queryKey: sessionQueryKey,
    retry: false,
  })
  const receiptRecoveryPending = useInpatientReceiptRecoveryPending(session.data)
  const bootedModulesQuery = useQuery({
    enabled: session.isSuccess,
    queryFn: ({ signal }) => getRuntimeBootedModules(signal),
    queryKey: runtimeBootedModulesQueryKey,
    retry: false,
    staleTime: 60_000,
  })
  const pluginEnabledModules = useMemo(() => {
    const source = bootedModulesQuery.data ?? session.data?.enabledModules ?? []
    if (runtimeDisabled.length === 0) return source
    const disabledSet = new Set<string>(runtimeDisabled)
    return source.filter(id => !disabledSet.has(id))
  }, [bootedModulesQuery.data, runtimeDisabled, session.data?.enabledModules])
  const roleChange = useMutation({
    mutationFn: selectRole,
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: sessionQueryKey, exact: true })
    },
    onSuccess: async nextSession => {
      resetWorkspaceSessionScope()
      queryClient.removeQueries({
        predicate: query => query.queryKey[0] !== sessionQueryKey[0],
      })
      queryClient.setQueryData(sessionQueryKey, nextSession)
      await navigate({ replace: true, to: resolveRoleHomePath(nextSession.actor.roleCode, nextSession.worldMode) })
    },
  })
  const signOutRequest = useMutation({
    mutationFn: signOut,
    onSuccess: async () => {
      resetWorkspaceSessionScope()
      queryClient.removeQueries({
        predicate: query => query.queryKey[0] !== sessionQueryKey[0],
      })
      await navigate({ replace: true, to: '/' })
      await session.refetch()
    },
  })
  const roleCode = session.data?.actor.roleCode
  const worldMode = session.data?.worldMode
  const enabledModules = session.data?.enabledModules
  const demoProfile = session.data?.demoProfile
  const sessionScopeKey = getSessionScopeKey(session.data)
  const medicalSpatialPluginEnabled = pluginEnabledModules.includes('medical-spatial')
  const imagingSectionVisible = session.data !== undefined
    && activeSection === 'imagingSpace'
    && isAppSectionEnabled('imagingSpace', session.data.enabledModules, runtimeDisabled, session.data.demoProfile)

  useEffect(() => {
    syncMedicalSpatialHandoffHost(
      sessionScopeKey,
      medicalSpatialPluginEnabled
        ? () => {
            void navigate({ to: '/imaging' })
          }
        : null,
    )
    return () => {
      syncMedicalSpatialHandoffHost(null, null)
    }
  }, [medicalSpatialPluginEnabled, navigate, sessionScopeKey])

  useEffect(() => {
    if (sessionScopeKey === null || !medicalSpatialPluginEnabled) {
      setMountedImagingScopeKey(null)
      return
    }
    if (imagingSectionVisible) {
      setMountedImagingScopeKey(sessionScopeKey)
      return
    }
    if (isSettingsSection(activeSection)) {
      setMountedImagingScopeKey(null)
      return
    }
    setMountedImagingScopeKey(current => (current === sessionScopeKey ? current : null))
  }, [activeSection, imagingSectionVisible, medicalSpatialPluginEnabled, sessionScopeKey])

  useEffect(() => {
    if (worldMode !== 'sandbox') return
    function refreshHandoffs() {
      void queryClient.refetchQueries({ type: 'active', predicate: ({ queryKey: [group, name] }) =>
        typeof group === 'string' && (handoffQueries.has(group) || (group === 'scenario' && name === 'virtual-time')),
      }, { cancelRefetch: false })
    }
    window.addEventListener('focus', refreshHandoffs)
    return () => window.removeEventListener('focus', refreshHandoffs)
  }, [worldMode, queryClient])

  useEffect(() => {
    if (roleCode === undefined) return
    if (isSettingsSection(activeSection) || isPlatformSpaceSection(activeSection)) return
    if (worldMode === 'live' && roleCode === 'administrator') {
      void navigate({ replace: true, to: '/settings/staff' })
      return
    }
    const roleSection = roleSections[roleCode]
    if (
      activeSection === roleSection
      || isWorkspaceSectionAllowedForRole(roleCode, activeSection, enabledModules, runtimeDisabled, demoProfile)
    ) {
      return
    }
    const roleRoute = workspaceRoutes.find(route => route.key === roleSection)
    void navigate({ replace: true, to: roleRoute?.path ?? '/' })
  }, [activeSection, demoProfile, enabledModules, navigate, roleCode, runtimeDisabled, worldMode])

  useEffect(() => {
    document.documentElement.lang = preferences.locale
  }, [preferences.locale])

  const previousSectionRef = useRef(activeSection)
  useEffect(() => {
    if (previousSectionRef.current === activeSection) return
    previousSectionRef.current = activeSection
    if (activeSection !== 'settingsGeneral') setHighlightAnchor(null)
    if (roleChange.isError) roleChange.reset()
    if (signOutRequest.isError) signOutRequest.reset()
  }, [activeSection, roleChange, signOutRequest])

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

  const roleSection = roleSections[session.data.actor.roleCode]
  const clinicalHomePath = resolveRoleHomePath(session.data.actor.roleCode, session.data.worldMode)
  const effectiveSection: AppSection = isSettingsSection(activeSection) || isPlatformSpaceSection(activeSection)
    ? activeSection
    : session.data.worldMode === 'live' && session.data.actor.roleCode === 'administrator'
      ? 'staffAccounts'
      : activeSection === roleSection
        || isWorkspaceSectionAllowedForRole(
          session.data.actor.roleCode,
          activeSection,
          session.data.enabledModules,
          runtimeDisabled,
          session.data.demoProfile,
        )
        ? activeSection
        : roleSection
  const sectionEnabled = isAppSectionEnabled(
    effectiveSection,
    session.data.enabledModules,
    runtimeDisabled,
    session.data.demoProfile,
  )
  const sectionDisabledByDemoProfile = !sectionEnabled
    && session.data.demoProfile === 'm1-outpatient'
    && (effectiveSection === 'careOperations' || effectiveSection === 'inpatient')
  const showImagingSpace = sectionEnabled && effectiveSection === 'imagingSpace'
  const keepImagingMounted = showImagingSpace || (
    !isSettingsSection(effectiveSection)
    && medicalSpatialPluginEnabled
    && sessionScopeKey !== null
    && mountedImagingScopeKey === sessionScopeKey
  )
  const zh = preferences.locale === 'zh-CN'

  return (
    <PluginRegistryProvider enabledModules={pluginEnabledModules}>
      <WorkspaceShell
        key={getWorkspaceShellKey(session.data)}
        activeSection={effectiveSection}
        locale={preferences.locale}
        onJumpToSettingsAnchor={handleJump}
        onLocaleChange={locale => setPreferences(current => ({ ...current, locale }))}
        onRoleChange={practitionerRoleId => { if (!receiptRecoveryPending) roleChange.mutate(practitionerRoleId) }}
        onSignOut={() => { if (!receiptRecoveryPending) signOutRequest.mutate() }}
        onThemeChange={theme => setPreferences(current => ({ ...current, theme }))}
        roleChangePending={roleChange.isPending}
        identityChangeBlocked={receiptRecoveryPending}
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
        {keepImagingMounted ? (
          <div
            aria-hidden={!showImagingSpace || undefined}
            className={showImagingSpace ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden' : 'hidden'}
            data-keepalive-hidden={showImagingSpace ? undefined : 'true'}
            data-testid="imaging-space-keepalive-host"
            inert={!showImagingSpace || undefined}
          >
            <MedicalSpatialWorkbenchSlot
              headerActive={showImagingSpace}
              key={sessionScopeKey ?? 'imaging-space'}
              locale={preferences.locale}
              session={session.data}
            />
          </div>
        ) : null}
        {showImagingSpace ? null : !sectionEnabled ? (
          <section className="mx-auto flex w-full max-w-lg flex-col justify-center gap-3 p-6">
            <Card>
              <CardHeader>
                <CardTitle>
                  {sectionDisabledByDemoProfile
                    ? (zh ? '该能力在首期演示配置中已关闭' : 'Disabled in M1 demo profile')
                    : (zh ? '所属模块当前未启用' : 'Module disabled')}
                </CardTitle>
                <CardDescription>
                  {sectionDisabledByDemoProfile
                    ? (zh
                        ? '当前运行在首期演示配置下，此工作台已关闭；如需使用完整医院能力，请切换至完整医院配置后重启服务。'
                        : 'This workspace is disabled in the M1 outpatient demo profile. Switch to the full-hospital profile to enable it.')
                    : (zh
                        ? '该工作空间或设置页所属模块在当前运行配置中未启用，可在「设置 → 模块与数据包」启用并重启生效。'
                        : 'The module backing this workspace or settings section is disabled in the active runtime profile.')}
                </CardDescription>
              </CardHeader>
              <CardFooter className="gap-2">
                <Button onClick={() => handleJump(clinicalHomePath)} size="sm" type="button" variant="outline">
                  {zh ? '返回临床工作台' : 'Back to clinical workbench'}
                </Button>
                {sectionDisabledByDemoProfile ? null : (
                  <Button onClick={() => handleJump('/settings/modules')} size="sm" type="button">
                    {zh ? '前往模块设置' : 'Open module settings'}
                  </Button>
                )}
              </CardFooter>
            </Card>
          </section>
        ) : isSettingsSection(effectiveSection) ? (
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
            session={session.data}
          />
        ) : effectiveSection === 'agentsSpace' ? (
          <PersonalAgentSpace
            clinicalHomePath={clinicalHomePath}
            locale={preferences.locale}
            onNavigate={path => handleJump(path)}
            session={session.data}
          />
        ) : effectiveSection === 'researchSpace' ? (
          <ClinicalResearchSpaceSlot
            locale={preferences.locale}
            onNavigate={path => handleJump(path)}
            session={session.data}
          />
        ) : effectiveSection === 'imagingSpace' ? null : (
          <RoleWorkspace
            activeSection={effectiveSection}
            locale={preferences.locale}
            onNavigate={path => handleJump(path)}
            session={session.data}
          />
        )}
      </WorkspaceShell>
    </PluginRegistryProvider>
  )
}

function SignInScreen({ locale }: { locale: 'en-US' | 'zh-CN' }): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const navigate = useNavigate()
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
        <CardFooter className="flex items-center justify-between gap-2">
          <Button
            onClick={() => void navigate({ to: '/activate' })}
            size="sm"
            type="button"
            variant="ghost"
          >
            <KeyRoundIcon data-icon="inline-start" />
            {locale === 'zh-CN' ? '使用激活码激活' : 'Activate account'}
          </Button>
          <Button disabled={mutation.isPending} form="clinmesh-sign-in" type="submit">
            <LogInIcon data-icon="inline-start" />
            {mutation.isPending ? messages.signingIn : messages.signIn}
          </Button>
        </CardFooter>
      </Card>
    </main>
  )
}

const workspaceSectionByPath = new Map<string, AppSection>([
  ...workspaceRoutes.map(({ key, path }) => [path, key] as const),
  ...platformSpaceRoutes.map(({ key, path }) => [path, key] as const),
  ...settingsRoutes.map(({ key, path }) => [path, key] as const),
  ['/settings/developer/open-artifact', 'openArtifactStudio'],
])

function WorkspaceLayout(): React.JSX.Element {
  const matches = useMatches()
  const activeSection = matches.reduce<AppSection>(
    (current, match) => workspaceSectionByPath.get(match.fullPath) ?? current,
    'overview',
  )
  return <WorkspacePage activeSection={activeSection} />
}

const rootRoute = createRootRoute({
  component: Outlet,
  notFoundComponent: () => <WorkspacePage activeSection="overview" />,
})

const workspaceLayoutRoute = createRoute({
  component: WorkspaceLayout,
  getParentRoute: () => rootRoute,
  id: '_workspace',
})

const routes = workspaceRoutes.map(({ path }) => createRoute({
  getParentRoute: () => workspaceLayoutRoute,
  path,
}))

const platformSpaceRouteTree = platformSpaceRoutes.map(({ path }) => createRoute({
  getParentRoute: () => workspaceLayoutRoute,
  path,
}))

const settingsRouteTree = settingsRoutes.map(({ path }) => createRoute({
  getParentRoute: () => workspaceLayoutRoute,
  path,
}))

const legacyCanvasSettingsRoute = createRoute({
  getParentRoute: () => workspaceLayoutRoute,
  path: '/settings/developer/open-artifact',
})

const staffActivationRoute = createRoute({
  component: () => <StaffActivationPage />,
  getParentRoute: () => rootRoute,
  path: '/activate',
})

const LazyDevComponentCatalog = import.meta.env.DEV && loadDevComponentCatalog !== null
  ? lazy(loadDevComponentCatalog)
  : null

function DevComponentCatalogRoute(): React.JSX.Element | null {
  if (!import.meta.env.DEV || LazyDevComponentCatalog === null) return null
  return (
    <Suspense fallback={null}>
      <LazyDevComponentCatalog />
    </Suspense>
  )
}

const devOnlyRoutes = import.meta.env.DEV
  ? [
      createRoute({
        component: DevComponentCatalogRoute,
        getParentRoute: () => rootRoute,
        path: '/components',
      }),
    ]
  : []

const routeTree = rootRoute.addChildren([
  workspaceLayoutRoute.addChildren([
    ...routes,
    ...platformSpaceRouteTree,
    ...settingsRouteTree,
    legacyCanvasSettingsRoute,
  ]),
  staffActivationRoute,
  ...devOnlyRoutes,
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
  const [router] = useState(() => {
    consumeLaunchPractitionerRole(history)
    return createWebRouter(history)
  })
  const [queryClient] = useState(createWebQueryClient)
  useEffect(() => onAuthenticationFailure(error => {
    clearPagePractitionerRole()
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
  const [requested, setPreferences] = useState(readWebPreferences)
  const [englishReady, setEnglishReady] = useState(hasEnglishMessages)
  const [initialEnglish, setInitialEnglish] = useState(requested.locale === 'en-US' && !englishReady)
  const [languageFailed, setLanguageFailed] = useState(false)
  useEffect(() => {
    if (requested.locale !== 'en-US' || englishReady || languageFailed) return
    let current = true
    void import('./workspace-en-US.ts').then(
      () => {
        if (!current) return
        setEnglishReady(true)
        setInitialEnglish(false)
      },
      () => { if (current) setLanguageFailed(true) },
    )
    return () => { current = false }
  }, [requested.locale, englishReady, languageFailed])
  const preferences = useMemo(() => requested.locale === 'en-US' && !englishReady
    ? { ...requested, locale: 'zh-CN' as const } : requested, [requested, englishReady])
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
  useEffect(() => writeWebPreferences(requested), [requested])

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
              {languageFailed && requested.locale === 'en-US' ? <Alert role="alert">
                <AlertTitle>English language pack unavailable</AlertTitle>
                <Button onClick={() => setLanguageFailed(false)} type="button">Retry</Button>
                <Button onClick={() => {
                  setLanguageFailed(false)
                  setInitialEnglish(false)
                  setPreferences(current => ({ ...current, locale: 'zh-CN' }))
                }} type="button">使用中文</Button>
              </Alert> : null}
              <QueryClientProvider client={queryClient}>
                <Toaster>
                  {initialEnglish ? (languageFailed ? null : <p lang="en-US" role="status">Loading English…</p>) : <RouterProvider router={router} />}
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
