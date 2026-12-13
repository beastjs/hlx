import { cronJobs } from 'convex/server'
import { internal } from './_generated/api'

const crons = cronJobs()
crons.interval('Expire inactive uploads', { minutes: 5 }, internal.mediaUploads.expireInactive, {})
crons.interval('Scan for media alerts', { minutes: 1 }, internal.mediaAlerts.scan, {})
crons.interval('Verify staging uptime', { minutes: 5 }, internal.mediaUptime.check, {})

crons.interval('Verify staging playback, backup and cleanup', { minutes: 5 }, internal.mediaUptime.checkService, {})
crons.hourly('Verify staging upload to ready', { minuteUTC: 37 }, internal.mediaUptime.checkUpload, {})

export default crons
