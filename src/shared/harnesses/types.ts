export type Permission = 'read' | 'full'

export interface HarnessInfo {
  id: string
  name: string
  bin: string
  path: string | null
  version: string | null
  loggedIn: boolean
  authDetail: string
  models: string[]
}
