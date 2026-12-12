import { cronJobs } from 'convex/server'
import { internal } from './_generated/api'

const crons = cronJobs()
crons.interval('Scan for media alerts', { minutes: 1 }, internal.mediaAlerts.scan, {})
crons.interval('Verify staging uptime', { minutes: 5 }, internal.mediaUptime.check, {})

export default crons
