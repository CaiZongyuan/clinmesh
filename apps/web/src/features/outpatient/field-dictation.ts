export function bindFocusedField(caseId: string, cancel: () => void) {
  const field = document.activeElement
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)
    || field.dataset.dictationCase !== caseId || field.disabled || field.readOnly) return
  const { value, selectionStart, selectionEnd } = field
  if (selectionStart === null || selectionEnd === null) return
  let live = true
  const dispose = () => {
    live = false
    field.removeEventListener('blur', blur)
    field.removeEventListener('input', blur)
  }
  const blur = () => { dispose(); cancel() }
  field.addEventListener('blur', blur)
  field.addEventListener('input', blur)
  return {
    dispose,
    commit(text: string) {
      if (!live) return
      dispose()
      if (document.activeElement !== field || field.dataset.dictationCase !== caseId || field.disabled || field.readOnly || field.value !== value) return
      if (field.maxLength >= 0 && value.length + text.length - (selectionEnd - selectionStart) > field.maxLength) return
      field.setRangeText(text, selectionStart, selectionEnd, 'end')
      field.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }))
    },
  }
}
