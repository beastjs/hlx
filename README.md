# hlx

[Developer docs](https://hlx.phtn458.workers.dev/docs) · [Quick start](https://hlx.phtn458.workers.dev/docs/get-started) · [Operator setup](docs/pilot-quickstart.md)

A [Beast](https://www.npmjs.com/package/beast-tsrx) project powered by
[TSRX](https://tsrx.dev/) and [Octane](https://octanejs.dev/).

The [HLX build plan](docs/build-plan.md) describes the video hosting platform.
The [pilot acceptance checklist](docs/pilot-acceptance.md) breaks the pilot into
assignable tasks with dependencies and pass criteria.

## Live streaming

Run `bun install`, then `bun run live:setup` once. Start a test broadcast with
`bun run live:demo` and open [HLX Live](http://127.0.0.1:3080). To publish from
OBS, stop the demo and run `bun run live` for a temporary stream key.
Use [project mode](docs/live-streaming.md#run-project-channels) for persistent
channels, owner-managed keys and forced disconnects. For encrypted OBS publishing,
see the [RTMPS setup and staging checks](docs/rtmps-ingest.md). Run
`bun run live:smoke:rtmps` to rehearse with a disposable certificate and key.
Live playback remains local to the relay.

## Video on demand

```bash
bun install
bun run dev
```

The frontend opens at `http://127.0.0.1:3000`. Run the spike API alongside it
and open `/spike` in development to upload an MP4 and preview the HLS output. [P01 setup and API contracts](docs/p01-spike.md)

The pilot uses Firebase Auth, Convex, private R2 buckets, and a Linux runner for the media API and FFmpeg.
[Pilot quickstart](docs/pilot-quickstart.md) · [Media API reference](docs/p02-foundation.md)

The pilot dashboard and public player deploy as Cloudflare Workers Static Assets.
[P07 frontend and deployment](docs/p07-deployment.md)

The public landing page at `/` starts in `src/landing`.
The signed-in dashboard at `/dashboard` starts in `src/PilotDashboard.btsx`. It shares the
video library in `src/PilotProject.btsx` with the local upload spike in
`src/App.btsx`. Without `PUBLIC_HLX_MEDIA_ORIGIN`, the development server
also serves the spike at `/dashboard`. Its video list resets on reload.

## Developer documentation

Open [the local docs](http://127.0.0.1:3000/docs) with `bun run dev`. The public
docs use a separate Beast/Octane entry point in [src/docs](src/docs), adapted
from the [Beast developer docs](https://beast-docs-adv.beastjs.workers.dev/).
The dashboard and documentation share the HLX build and static hosting.

Edit [the article list](src/docs/lib/docs.ts) to update navigation, search and
previous/next links. The code samples import the downloadable files from
[public/examples](public/examples) as raw text. Run the example tests after
changing either file. Keep credentials and local SQLite files outside the public directory.

## Local verification

The starter pins the tested `octane@0.33.0` toolchain. Run the checks before shipping.

```bash
bun run check
bun run test:convex
bun run test:media
bun run test:docs
```

Use `scope` when setup belongs to an exact child position instead of the whole
component:

```btsx
scope
  setup const label = "Owned by this child";
  p #{label}
```

Octane signals need no build option. Import `octane/signals` in a module to
enable native signal reads there:

```btsx
import { createScope } from "octane/signals"
```

Record application changes in [CHANGELOG.md](CHANGELOG.md).

Node compiler builds require `@tsrx/oxc@0.24.0`, included explicitly in the
starter. The TSRX type-checking plugin is pinned to `0.7.28`.

## Selected stack

- Bundler: rsbuild
- UI: base-ui (@octanejs/base-ui)
- Styling: Tailwind CSS v4

```ts
import { Button } from "@octanejs/base-ui/button";
```

## Optional tools

- Beast Devtools: press **Alt+Shift+D** while the dev server runs. Octane profiling is enabled only in development.
- Beast Page Builder: press **⌘B / Ctrl+B** while the dev server runs. Creating routes requires a TanStack router and an app shell with an Outlet; this starter does not create those automatically.
- Beast UI: `bun run beast-ui add button` copies editable components into `src/components/ui`. Tailwind CSS v4 and the `@/*` alias are already configured.
- Beast icons: import `{ Icon }` from `@/lib/icons`. Add SVGs to `src/lib/icons/svg`, then run `bun run icons:build`. Check generated output with `bun run icons:check`.

Setup commands (the builder runs these after installation; run them yourself with `--no-install`):

```sh
bun install
bun run beast-ui init --package-manager bun
bun run beast-ui icons init --framework beast
```
