import { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// React 19 warns unless the test environment opts in; every mount here is wrapped in `act`.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

export interface MountedDom {
  container: HTMLDivElement
  rerender: (ui: ReactElement) => Promise<void>
  unmount: () => Promise<void>
}

/** Mount `ui` into a real DOM container (happy-dom) so clicks, effects and scrolling can be tested. */
export async function mountDom(ui: ReactElement): Promise<MountedDom> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  await act(async () => {
    root.render(ui)
  })
  return {
    container,
    rerender: async (next) => {
      await act(async () => {
        root.render(next)
      })
    },
    unmount: async () => {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  }
}

/** Let queued promises (IPC mocks, effects) settle inside an `act` flush. */
export async function flushDom(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

/** Set a controlled input's value the way a user would, firing the React `input` event. */
export function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

/** Click inside `act` so React processes the resulting state updates before the test continues. */
export async function clickDom(el: Element): Promise<void> {
  await act(async () => {
    ;(el as HTMLElement).click()
  })
}

/** Type into a controlled field inside `act`, mirroring a user's input event. */
export async function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    setInputValue(el, value)
  })
}
