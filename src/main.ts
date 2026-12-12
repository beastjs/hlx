// Documentation is public and doesn't load Firebase, Convex or the player.
if (/^\/docs(?:\/|$)/.test(location.pathname)) void import('./docs/start')
else void import('./library')
