type SignOutCleanupFn = () => void

const beforeCleanups = new Set<SignOutCleanupFn>()
const draftCleanups = new Set<SignOutCleanupFn>()

/**
 * Registers a client-side draft or state cleanup handler invoked on `signOut()`.
 * Keeps `shell/api-client.ts` free of imports into `features/*`.
 */
export function registerSignOutCleanup(
  fn: SignOutCleanupFn,
  options?: { readonly priority?: 'before' | 'normal' },
): void {
  if (options?.priority === 'before') {
    beforeCleanups.add(fn)
  } else {
    draftCleanups.add(fn)
  }
}

export function runSignOutCleanups(): void {
  for (const fn of beforeCleanups) {
    try {
      fn()
    } catch {
      /* 服务端退出已生效，单个前置清理失败不能阻止后续清理。 */
    }
  }
  for (const fn of draftCleanups) {
    try {
      fn()
    } catch {
      /* 服务端退出已生效，单个草稿清理失败不能阻止其他独立草稿清理。 */
    }
  }
}
