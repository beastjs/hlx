import { createRoot } from 'octane'
import App from './App.btsx'
import PilotDashboard from './PilotDashboard.btsx'
import PilotEmbed from './PilotEmbed.btsx'
import PilotInvite from './PilotInvite.btsx'
import './style.css'

document.title = 'HLX video library'

const container = document.getElementById('app')
if (container === null) throw new Error('Missing #app container.')

const root = createRoot(container)
const path = window.location.pathname
const embed = /^\/embed\/([a-f0-9-]+)\/?$/i.exec(path)
const project = /^\/projects\/([a-z0-9]+)\/?$/i.exec(path)

if (embed) root.render(PilotEmbed, { playbackId: embed[1] })
else if (path === '/invite' || path === '/invite/') {
  const renderInvite = () => root.render(PilotInvite, { token: window.location.hash.slice(1) })
  renderInvite()
  window.addEventListener('hashchange', renderInvite)
}
else if (import.meta.env.DEV && (path === '/spike' || (/^\/dashboard\/?$/.test(path) && !import.meta.env.PUBLIC_HLX_MEDIA_ORIGIN))) {
  root.render(App, {})
} else root.render(PilotDashboard, { projectId: project?.[1] ?? null })
