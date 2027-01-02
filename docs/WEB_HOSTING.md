# Web builds and Hosting

The React app uses Vite. One static shell serves all 24 routes. React Router loads each page on demand and keeps the audio player and authenticated providers mounted during navigation. Hashed files under `/assets/` are immutable for a year. Browsers revalidate the shell on each navigation to a new document.

The public shell contains no user data. Firebase rules and backend handlers enforce access. The YouTube status route forwards the caller's bearer token to `youtubeauthstatus` in `us-central1`. The function rejects revoked tokens and checks the current admin role. The trimmer debug handler exists only in local development.

## Staging delivery

The staging site is `urm-app-staging`. The [release pipeline](RELEASES.md) builds from a clean
commit on `main` and runs the Hosting emulator before taking the existing
deployment lock. Production stays on its own App Hosting backend. Keep
automatic staging App Hosting builds disabled once DNS points to classic
Hosting. Verify the same shell and compressed hashed scripts on both the
custom domain and the staging web.app origin. Only the protected status
endpoint should require a server process.

At release time, generate small WebP covers for the latest 60 staging sermons.
Only anonymous, cacheable public originals from the two known speaker image
buckets are eligible. No signed source URL, user data or private image enters
the shell. A newly uploaded image or an unavailable thumbnail uses its
original source. The Latin font subset loads first. Other scripts keep the
original variable font. Sentry error capture starts immediately and the
masked replay recorder starts on interaction or after five seconds.

## Artwork delivery

Covers, thumbnails and avatars load files that already exist. They never call
an image-resizing function.

- **Public artwork** (originals under `speaker-images/`, or on Subsplash's CDN)
  has four WebP copies at
  `image-variants/v1/{imageId}/{dateAddedMillis}/{width}.webp` in the images
  bucket.
- **Uploads made in the app** are private (`durable-image-sources/`) and stay
  private after approval and publishing. They get no public copy. Signed-in
  users see one small preview stored at `images/{id}/previews/card`. The page
  reads it when the cover is within about one screen of view.
- **If a copy is missing**, the browser shows the original file and doesn't ask
  for the copy again for two minutes.

The `storeimagevariants` function makes the public copies. It runs when an
`images` record is created, gets a new picture or date, or is deleted. It has no
minimum instances, handles one image at a time in at most five instances, and
ignores other edits to a record, so a script that writes many records only
queues work. It has no retry policy: it tries a failed image three times and
then logs `Smaller image copies need the image variant batch or manual cleanup`.

Copies are cached for 30 days and never change, so **give a replaced picture a
new `dateAddedMillis`**. Deleting an image deletes its copies under every date.
**A browser or shared cache that already holds one can still show it for up to
30 days.** If you delete an `images` record by hand, the function deletes the
copies, but you must delete the original yourself.

Fill in any copies the function missed with the batch. It is a dry run unless `--apply` repeats
the project ID. It changes only files under `image-variants/v1/`, and it can be
stopped and rerun safely. Each copy records which picture it was made from. The
batch keeps copies of the image's present picture and replaces any others. Copies
made before that was recorded are kept if they name the original's current upload. Run `pnpm run build:packages` first.

```sh
pnpm run batch:image-variants --project urm-app --out /tmp/image-variants
pnpm run batch:image-variants --project urm-app --out /tmp/image-variants --apply urm-app
```

## Development and verification

Run `pnpm dev` from the repository root. The frontend listens on port 3000. The local proxy uses the Functions emulator. Existing `NEXT_PUBLIC_*` configuration names are retained for shared Firebase code. The Vite configuration compiles only explicitly listed values.

After installing the pinned dependencies and Chromium, run the following checks in order. Use the dedicated test emulators for media tests.

```sh
pnpm run build:packages
pnpm --dir apps/web run test:media:types
node scripts/tests/authenticated-player-browser.mjs --build-production
node scripts/tests/authenticated-player-browser.mjs --cold-navigation
node scripts/tests/authenticated-player-browser.mjs
pnpm exec firebase emulators:exec --only hosting --project demo-temporal-ci --config firebase.web.json 'node scripts/tests/static-web-smoke.mjs --hosting-emulator'
```

The test build uses a synthetic project and rejects live origins. Never deploy it. The manifest and test receipt live outside `apps/web/dist`. Production and staging builds use `pnpm --dir apps/web run build:prod` and `pnpm --dir apps/web run build:staging` respectively.

## Release sequence

1. Check the active Temporal release before changing either backend. Leave automatic rollouts paused while the controller owns the release. Keep unfinished work behind a flag.
2. Deploy the compatible core functions through the existing release process. Confirm that unauthenticated access to `youtubeauthstatus` returns 401. Keep minimum instances at zero.
3. Verify the destination site, connected domains, Firebase Auth authorized domains and OAuth callbacks. Record the current Hosting version for rollback. The production default site already has a legacy release. Publishing to that site replaces its current content.
4. The release pipeline runs `scripts/deploy-static-web.sh` for both environments. To run it by hand, use a clean checkout of a commit on `main`, Firebase CLI credentials, Application Default Credentials for the deployment guard and Secret Manager access. Run `bash scripts/deploy-static-web.sh staging` for staging. For an approved production release, run `bash scripts/deploy-static-web.sh prod`. Each command builds a fresh artifact, verifies static routes and runs the deployment through the existing release guard.
5. Check login, a direct sermon URL, uploader navigation, playback and the admin status page on the target site before moving custom domains. Verify Sentry source maps and CDN headers. Use the Firebase Hosting release history to roll back the site if required.

The existing App Hosting domains can serve the same static artifact using `apps/web/serve.mjs` while domains move. This compatibility server has zero minimum instances. Classic Hosting serves static files directly and requires no web process. Only the authenticated status endpoint is rewritten to a function. Keep both web hosting configurations separate from backend and rules deployments.
