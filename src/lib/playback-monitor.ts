type Player = EventTarget & Pick<HTMLMediaElement, 'paused' | 'ended' | 'currentTime'> & { readonly error: { message: string } | null }
export type PlaybackFailure = 'player' | 'stalled'

// A stalled stream can leave the player waiting forever without firing error.
// Only measure time while the viewer is trying to play.
export function monitorPlayback(player: Player, report: (reason: PlaybackFailure) => void) {
  const events = new AbortController()
  const options = { signal: events.signal }
  let timeout: ReturnType<typeof setTimeout> | undefined
  let position = player.currentTime

  function stop() {
    clearTimeout(timeout)
    timeout = undefined
  }

  function dispose() {
    stop()
    events.abort()
  }

  function fail(reason: PlaybackFailure) {
    dispose()
    report(reason)
  }

  function check() {
    stop()
    if (player.paused || player.ended) return
    if (player.currentTime === position) fail('stalled')
    else arm()
  }

  function arm() {
    if (timeout !== undefined || player.paused || player.ended) return
    position = player.currentTime
    timeout = setTimeout(check, 15_000)
  }

  player.addEventListener('error', () => fail('player'), options)
  for (const event of ['play', 'playing', 'waiting']) player.addEventListener(event, arm, options)
  for (const event of ['pause', 'ended', 'emptied']) player.addEventListener(event, stop, options)
  player.addEventListener('timeupdate', () => {
    if (position !== player.currentTime) {
      stop()
      arm()
    }
  }, options)
  if (player.error) fail('player')
  else arm()
  return dispose
}
