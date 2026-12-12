// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { bindFocusedField } from './field-dictation.ts'

afterEach(() => document.body.replaceChildren())
it('submits one personal edit at the original selection, never after a focus round trip or cancellation', () => {
  const field = document.createElement('textarea')
  field.dataset.dictationCase = 'case-a'
  field.value = '查体：待填'
  document.body.append(field)
  const change = vi.fn()
  const cancel = vi.fn()
  field.addEventListener('input',change)
  field.focus()
  field.setSelectionRange(3,5)
  expect(bindFocusedField('case-b',cancel)).toBeUndefined()
  const edit = bindFocusedField('case-a',cancel)!
  edit.commit('心律齐')
  edit.commit('重复')
  expect(field.value).toBe('查体：心律齐')
  expect(change).toHaveBeenCalledOnce()
  const late = bindFocusedField('case-a',cancel)!
  field.blur(); field.focus()
  late.commit('迟到')
  expect(cancel).toHaveBeenCalledOnce()
  const aborted = bindFocusedField('case-a',cancel)!
  aborted.dispose(); aborted.commit('取消')
  expect(change).toHaveBeenCalledOnce()
})
