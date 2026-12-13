// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { createDraftDiscard } from './draft-discard.ts'
import { runSignOutCleanups } from './sign-out-cleanup.ts'

it('discards stale diagnostic drafts before a late reader can expose them and retains unresolved writes', () => {
  const prefix = 'clinmesh.outpatient-report-reader:v1:'
  const draft = `${prefix}draft`
  const unresolved = `${prefix}unresolved`
  sessionStorage.setItem(draft, 'stale')
  sessionStorage.setItem(unresolved, 'pending')
  runSignOutCleanups()
  const reader = createDraftDiscard(prefix, undefined, (_key, raw) => raw === 'pending' ? raw : null)
  expect(reader.read(draft)).toBeNull()
  expect(reader.read(unresolved)).toBe('pending')
  sessionStorage.setItem(draft, 'new')
  expect(reader.read(draft)).toBe('new')
})
