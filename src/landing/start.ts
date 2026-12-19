import { createRoot } from 'octane'
import { createRootRoute, createRouter, RouterProvider } from '@octanejs/tanstack-router'
import Landing from './Landing.btsx'
import './style.css'

document.title = 'HLX — Video infrastructure for developers'
document.querySelector('meta[name="description"]')?.setAttribute('content',
  'Upload, encode and stream video in your app with the HLX API and embeddable player.')

// Docs and the dashboard have separate entry points, so their links reload the document.
const router = createRouter({ routeTree: createRootRoute({ component: Landing }) })
createRoot(document.getElementById('app')!).render(RouterProvider, { router })
