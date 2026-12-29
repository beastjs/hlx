import { createRoot } from 'octane'
import { createRootRoute, createRouter, RouterProvider } from '@octanejs/tanstack-router'
import Landing from './Landing.btsx'
import './style.css'

// Docs and the dashboard have separate entry points, so their links reload the document.
const router = createRouter({ routeTree: createRootRoute({ component: Landing }) })
createRoot(document.getElementById('app')!).render(RouterProvider, { router })
