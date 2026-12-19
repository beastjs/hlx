export const stages = [
  {
    name: 'Upload your video',
    detail: 'Send your MP4 in chunks with the Bun uploader. It retries interrupted transfers and waits for encoding to finish.',
    link: '/docs/uploader', guide: 'Uploader guide', file: 'upload.ts', language: 'javascript',
    code: `import { upload } from './hlx-upload.mjs'

// Use the project key on your server.
const file = Bun.file('./clip.mp4')
const video = await upload(file)

console.log(video.id, video.state)`,
  },
  {
    name: 'Track processing',
    detail: 'HLX generates adaptive HLS renditions and a poster. Listen for the ready event to update your app.',
    link: '/docs/webhooks', guide: 'Webhook guide', file: 'asset.ready.json', language: 'json',
    code: `{
  "id": "cb619bf2-b0c9-4564-acc5-eaf2d8b2d7d0",
  "type": "asset.ready",
  "createdAt": "2026-12-13T02:00:00.000Z",
  "data": {
    "assetId": "26b37cf4-8402-46c6-8f54-fab34d2677a2"
  }
}`,
  },
  {
    name: 'Embed the player',
    detail: 'Publish your video and pass the returned embed URL to an iframe. Unpublish to end public access.',
    link: '/docs/embeds', guide: 'Embed guide', file: 'player.html', language: 'html',
    code: `<iframe
  src="{{embedUrl}}"
  title="Video"
  style="width:100%;aspect-ratio:16/9;border:0"
  allowfullscreen
></iframe>`,
  },
]
