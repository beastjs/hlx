import { backendMatches } from '../media/deployment'
import type { AuthConfig } from 'convex/server'
import { firebaseIssuer } from './identity'

const projectId = process.env.FIREBASE_PROJECT_ID?.trim()

if (!backendMatches(process.env)) throw new Error('Firebase and Convex must match the approved deployment.')

export default {
  providers: projectId
    ? [{
      type: 'customJwt',
      algorithm: 'RS256',
      applicationID: projectId,
      issuer: firebaseIssuer(projectId),
      jwks: 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken%40system.gserviceaccount.com',
    }]
    : [],
} satisfies AuthConfig
