import { expect, test, vi } from 'vitest'
import { createBrowserStream, MAX_VIEWERS, toPagePoint } from './browser-stream'

function setup() {
  const sent: string[] = []
  const wc = {
    isDestroyed: () => false,
    debugger: {
      isAttached: () => true,
      attach: () => {},
      sendCommand: async (method: string) => {
        sent.push(method)
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800, pageX: 0, pageY: 0 } }
        if (method === 'Page.captureScreenshot') return { data: 'AAAA' }
        return {}
      }
    }
  }
  let live = true
  const browsers = {
    live: () => live,
    getState: () => ({ tabs: [{ id: 3, lastActive: true }] }),
    webContents: (id: number) => { if (id !== 3 && id !== 4) throw new Error('no tab'); return wc }
  } as never
  return { sent, stream: createBrowserStream({ browsers, interval: 5 }), close: () => { live = false } }
}

test('frames use the page size without emulation, and only the streamed tab takes input', async () => {
  const { sent, stream } = setup()
  await expect(stream.click(3, 1, 1)).rejects.toThrow('not being watched')
  const frames: { width: number }[] = []
  const stop = stream.watch(1, (f) => frames.push(f))
  await vi.waitFor(() => expect(frames[0]?.width).toBe(1280))
  expect(sent.some((m) => m.startsWith('Emulation'))).toBe(false)
  await stream.click(3, 640, 400)
  await expect(stream.click(4, 1, 1)).rejects.toThrow('not being watched')
  stop()
  await expect(stream.click(3, 1, 1)).rejects.toThrow('not being watched')
})

test('a closed browser ends the viewers, and the viewer count is capped', async () => {
  const { stream, close } = setup()
  const ended = vi.fn()
  stream.watch(1, () => {}, ended)
  for (let i = 1; i < MAX_VIEWERS; i++) stream.watch(1, () => {})
  expect(() => stream.watch(1, () => {})).toThrow('Too many viewers')
  close()
  await vi.waitFor(() => expect(ended).toHaveBeenCalled())
})

test('toPagePoint scales and clamps', () => {
  expect(toPagePoint({ x: 50, y: 500 }, { width: 100, height: 100 }, { width: 200, height: 200 })).toEqual({ x: 100, y: 200 })
})
