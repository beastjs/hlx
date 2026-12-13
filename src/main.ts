declare const __HLX_PRODUCTION_BUILD__: boolean
declare const __HLX_PRODUCTION_APP__: string

// Check the host before loading Firebase, Convex or a downloadable example.
if ((location.origin === __HLX_PRODUCTION_APP__) !== __HLX_PRODUCTION_BUILD__) {
  throw new Error('The HLX dashboard build does not match this host.')
}

// Documentation is public and doesn't load Firebase, Convex or the player.
if (/^\/docs(?:\/|$)/.test(location.pathname)) void import('./docs/start')
else void import('./library')
