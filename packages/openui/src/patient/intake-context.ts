import { createContext, useContext } from 'react'

export type PrevisitIntakeAction =
  | { readonly kind: 'message'; readonly text: string }
  | { readonly kind: 'upload' }
  | { readonly kind: 'confirm' }
  | { readonly kind: 'edit' }

export type PrevisitIntakeActionHandler = (action: PrevisitIntakeAction) => void

export const PrevisitIntakeActionContext = createContext<PrevisitIntakeActionHandler | undefined>(undefined)
export const PrevisitHidePromptContext = createContext(false)

export function usePrevisitIntakeAction() {
  return useContext(PrevisitIntakeActionContext)
}

export function usePrevisitHidePrompt() {
  return useContext(PrevisitHidePromptContext)
}
