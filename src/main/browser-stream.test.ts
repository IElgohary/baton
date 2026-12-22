import { expect, test, vi } from 'vitest'
import { createBrowserStream, MAX_VIEWERS, toPagePoint } from './browser-stream'

function setup(interval = 5) {
  const sent: string[] = []
  let jpeg = 'AAAA'
  const wc = {
    isDestroyed: () => false,
    debugger: {
      isAttached: () => true,
      attach: () => {},
      sendCommand: async (method: string) => {
        sent.push(method)
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800, pageX: 0, pageY: 0 } }
        if (method === 'Page.captureScreenshot') return { data: jpeg }
        return {}
      }
    }
  }
  let live = true
  let activeTab = 3
  const browsers = {
    live: () => live,
    getState: () => ({ tabs: [{ id: 3, lastActive: activeTab === 3 }, { id: 4, lastActive: activeTab === 4 }] }),
    webContents: (id: number) => { if (id !== 3 && id !== 4) throw new Error('no tab'); return wc }
  } as never
  return {
    sent,
    stream: createBrowserStream({ browsers, interval }),
    selectTab: (id: number) => { activeTab = id },
    setJpeg: (next: string) => { jpeg = next },
    close: () => { live = false }
  }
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

test('switching back to a previously viewed static tab re-sends its frame and switches input target', async () => {
  const { stream, selectTab } = setup()
  const seen: number[] = []
  const stop = stream.watch(1, (f) => seen.push(f.tabId))
  try {
    await vi.waitFor(() => expect(seen).toEqual([3]))
    selectTab(4)
    // Input to the deselected tab is rejected immediately, even before the next capture tick.
    await expect(stream.click(3, 10, 10)).rejects.toThrow('not being watched')
    await vi.waitFor(() => expect(seen).toEqual([3, 4]))
    await stream.click(4, 10, 10)

    selectTab(3)
    await expect(stream.click(4, 10, 10)).rejects.toThrow('not being watched')
    await vi.waitFor(() => expect(seen).toEqual([3, 4, 3]))
    await stream.click(3, 10, 10)
  } finally {
    stop()
  }
})

test('scroll nudges an immediate frame capture without waiting for the polling interval', async () => {
  const { stream, setJpeg } = setup(60_000)
  const jpegs: string[] = []
  const stop = stream.watch(1, (f) => jpegs.push(f.jpeg))
  try {
    await vi.waitFor(() => expect(jpegs).toEqual(['AAAA']))
    setJpeg('BBBB')
    await stream.scroll(3, 640, 400, 0, 240)
    await vi.waitFor(() => expect(jpegs).toEqual(['AAAA', 'BBBB']), { timeout: 200 })
  } finally {
    stop()
  }
})

test('toPagePoint scales, clamps, and handles zero-sized frames', () => {
  expect(toPagePoint({ x: 50, y: 500 }, { width: 100, height: 100 }, { width: 200, height: 200 })).toEqual({ x: 100, y: 200 })
  expect(toPagePoint({ x: 10, y: 20 }, { width: 0, height: 0 }, { width: 200, height: 200 })).toEqual({ x: 0, y: 0 })
})
