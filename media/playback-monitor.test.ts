import { afterEach, beforeEach, expect, test, jest } from 'bun:test'
import { monitorPlayback } from '../src/lib/playback-monitor'

beforeEach(() => { jest.useFakeTimers() })
afterEach(() => { jest.useRealTimers() })

function setup() {
  const player = Object.assign(new EventTarget(), { paused: true, ended: false, currentTime: 0, error: null })
  const reports: string[] = []
  const dispose = monitorPlayback(player, reason => reports.push(reason))
  const emit = (name: string) => player.dispatchEvent(new Event(name))
  function play() {
    player.paused = false
    emit('play')
  }
  return { player, reports, emit, play, dispose }
}

test('unchanged time updates and waiting events cannot hide a playback stall', () => {
  const { reports, emit, play } = setup()
  play()
  jest.advanceTimersByTime(14_999)
  emit('waiting')
  emit('timeupdate')
  expect(reports).toEqual([])
  jest.advanceTimersByTime(1)
  emit('error')
  expect(reports).toEqual(['stalled'])
})

test('normal progress, pause, end and unmount keep the monitor quiet', () => {
  const { player, reports, emit, play, dispose } = setup()
  jest.advanceTimersByTime(20_000)
  play()
  for (let i = 0; i < 4; i++) {
    jest.advanceTimersByTime(8_000)
    player.currentTime += 8
    emit('timeupdate')
  }
  player.paused = true
  emit('pause')
  jest.advanceTimersByTime(20_000)
  play()
  player.ended = true
  emit('ended')
  jest.advanceTimersByTime(20_000)
  player.ended = false
  play()
  dispose()
  jest.advanceTimersByTime(20_000)
  emit('error')
  expect(reports).toEqual([])
})

test('a fatal error reports once and cancels the stall timer', () => {
  const { reports, emit, play } = setup()
  play()
  emit('error')
  emit('error')
  jest.advanceTimersByTime(20_000)
  expect(reports).toEqual(['player'])
})
