import { ConvexHttpClient } from 'convex/browser'
import { initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { api } from '../convex/_generated/api'
import type { Id } from '../convex/_generated/dataModel'
import type { IdentifyDashboard } from './api'

const tokenErrors = new Set([
  'auth/argument-error',
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/invalid-id-token',
])

export function createDashboardIdentity(firebaseProjectId: string, convexUrl: string): IdentifyDashboard {
  if (process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    throw new Error('The media API and Convex require signed Firebase ID tokens.')
  }

  const firebase = getAuth(initializeApp({ projectId: firebaseProjectId }, 'hlx-media'))
  return async (token, projectId) => {
    try {
      await firebase.verifyIdToken(token)
    } catch (reason) {
      if (tokenErrors.has((reason as { code?: string })?.code ?? '')) return { kind: 'invalidToken' }
      throw reason
    }

    // Each request uses its own client so the caller's token cannot leak into another request.
    const convex = new ConvexHttpClient(convexUrl, { auth: token })
    try {
      const membership = await convex.query(api.projects.viewerMembership, { projectId: projectId as Id<'projects'> })
      return membership ? { kind: 'member', ...membership } : { kind: 'noMembership' }
    } catch (reason) {
      // IDs from the dashboard are strings until Convex validates their table and format.
      if (reason instanceof Error && reason.message.includes('ArgumentValidationError')) return { kind: 'noMembership' }
      throw reason
    }
  }
}
