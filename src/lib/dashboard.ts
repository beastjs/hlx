import type { User } from 'firebase/auth'
import type { Project, projectClient } from './pilot-client'

export type Workspace = { user: User; project: Project; projects: Project[] }
type Client = ReturnType<typeof projectClient>

export type Library =
  | { workspace: Workspace; client: Client }
  | { workspace?: undefined; client: Pick<Client, 'list' | 'upload' | 'preview'> }

export type Screen = 'Overview' | 'Videos' | 'Streaming' | 'Alerts' | 'Webhooks' | 'Members' | 'Invites' | 'API keys'

export function preferredTheme() {
  try {
    const value = localStorage.getItem('hlx-theme')
    if (value === 'light' || value === 'dark') return value
  } catch {
    /* Storage may be disabled. */
  }
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}
