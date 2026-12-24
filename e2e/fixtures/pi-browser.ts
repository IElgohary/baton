import { app, session, WebContentsView } from 'electron'
import { join } from 'node:path'
import { createBrowsers } from '../../src/main/app/browser'
import { createBrowserMcp } from '../../src/main/app/browser-mcp'
import { createBrowserTools } from '../../src/main/app/browser-tools'
import { createDb } from '../../src/main/app/db'

const profile = process.argv[2]
app.setPath('userData', profile)

async function main() {
  await app.whenReady()
  const db = createDb(':memory:')
  const boardId = db.createBoard('e2e', profile, 'main', 'pi')
  const browsers = createBrowsers({
    db, push: () => {},
    engine: {
      sessionFor: partition => session.fromPartition(partition),
      createView: preferences => {
        const view = new WebContentsView({ webPreferences: preferences })
        view.setBounds({ x: 0, y: 0, width: 800, height: 600 })
        return view
      },
      partitionsPath: join(profile, 'Partitions'),
      listPartitionDirs: async () => [],
      removeDir: async () => {}
    }
  })
  const { callTool, dispose } = createBrowserTools({ browsers })
  const mcp = createBrowserMcp({ callTool })
  const { url } = await mcp.start()
  const tokens = Object.fromEntries((['read', 'full'] as const).map(permission => {
    const taskId = db.createTask(boardId, db.getBoard(boardId).columns[0].id, permission)
    browsers.assignTab(taskId, permission)
    return [permission, mcp.issueToken({ taskId, permission, sessionKey: permission })]
  }))
  process.stdout.write(JSON.stringify({ url, tokens }) + '\n')
  process.stdin.resume()
  process.stdin.once('end', async () => {
    await mcp.close()
    dispose()
    browsers.closeAll()
    db.close()
    app.quit()
  })
}

main().catch(error => {
  console.error(error)
  app.exit(1)
})
