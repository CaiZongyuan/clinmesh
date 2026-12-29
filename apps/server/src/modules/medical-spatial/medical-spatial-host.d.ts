declare module '@medical-spatial/host/runtime' {
  export type SeedFixtureMode = 'none' | 'synthetic-phantom'

  export interface StudioSession {
    origin: string
    workspaceId: string
    projectId: string
    sessionToken: string
    volumeRef?: string
    segmentationRef?: string
  }

  export interface StudioLease extends StudioSession {
    leaseId: string
    leaseExpiresAt: string
  }

  export interface RuntimeOptions {
    serverEntry?: string
    webDir?: string
    workerCommand?: string
    workerArgs?: readonly string[]
    root?: string
    maxSessions?: number
    projectId?: string
    leaseTtlMs?: number
    idleGraceMs?: number
    maxLifetimeMs?: number
  }

  export interface OpenOptions {
    workspaceDir: string
    parentOrigin: string
    readOnly?: boolean
    headless?: boolean
    seedFixture?: SeedFixtureMode
  }

  export interface StudioRuntime {
    open(options: OpenOptions): Promise<StudioSession>
    acquire(options: OpenOptions): Promise<StudioLease>
    renewLease(workspaceDir: string, leaseId: string): boolean
    release(workspaceDir: string, leaseId: string): void
    close(workspaceDir: string): Promise<void>
    shutdown(): Promise<void>
  }

  export function createStudioRuntime(options: RuntimeOptions): StudioRuntime
}
