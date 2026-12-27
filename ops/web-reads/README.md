# Staging account and provider reads

The classic staging site sends six same-origin POSTs to one Cloud Run service. Each operation still uses its existing Firebase callable HTTP handler, including token validation and application permissions. The browser can retry these reads through their original callable when the rewrite is missing or unavailable. Production and emulator builds retain Firebase callable discovery. Never route writes or workflow admission through this service.

The bundle uses one Firebase Admin instance. It bundles the Firestore SDK with the handlers and defers its initialization until a database read and the shared Sentry bootstrap until an error. The process suppresses debug logging before importing Firebase Functions because the legacy Users handler logs full account records at debug level. Timing logs contain the operation name, status and elapsed time. Responses are private and never cached by Hosting.

## Verification

After the repository install and shared package build, run these commands from the root. Run emulator tests serially.

```sh
npm ci --prefix ops/web-reads --ignore-scripts
node ops/web-reads/build.mjs
node --test ops/web-reads/startup.test.cjs
pnpm --dir functions exec firebase emulators:exec --only auth,firestore,database,storage \
  --config ../firebase.test.json --project demo-temporal-ci 'node --test ../ops/web-reads/test.cjs'
```

## Deployment and rollback

The staging Hosting workflow checks the bundle before deploying the site. It publishes changed builds by image digest through the Temporal deployment guard. The runtime account web-reads in urm-app-staging uses the project role webReads with firebaseauth.users.get, datastore.entities.get and datastore.entities.list, plus secret accessor only on FUNCTIONS_SENTRY_DSN. It has no keys and no write role. The regional web-reads Docker repository uses cleanup.json. The staging GitHub deployer needs Artifact Registry Writer scoped to this repository. The first deployment starts private. Validate the 401 and 404 responses before granting Cloud Run invoker to allUsers for Firebase Hosting. Firebase authentication remains mandatory inside the service.

Keep both minimums at zero and CPU throttling enabled. No timer or traffic is needed. For a service regression route traffic back to the previous verified revision through the deployment guard. For a client rollback restore the preceding Hosting version and revert the routing change. Keep the standalone functions available for older clients. Check Cloud Run request logs and web_reads_ready events on the same instance before labeling a measurement cold.
