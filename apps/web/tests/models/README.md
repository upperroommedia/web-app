# Staging Tear checks

Use Node 22, pnpm and Bun on PATH with the workspace packages built. Run `pnpm run test:tear` from the repository root. It uses real selectors, the registry and upload planning. It injects snapshot deliveries locally and never executes a Firestore reservation or submits a workflow.

- **handoff** delivers a server window containing a running publish and then a cache window containing only the prior upload. The registry must keep the confirmed publication visible until the next server window.
- **publication** delivers the new running unpublish before the sermon listener advances its reference. The newer generation must remain visible.
- **upload** supplies a 201-character series ID with automatic publishing enabled. Admission must reject unsupported IDs or retain the entire selection. This case exercises the planner directly, without creating such a series in staging.

Replay each fixed regression twice with the following commands.

```sh
pnpm exec tear test apps/web/tests/models/handoff.tear.ts --test handoff --replay tpbt1_VFBCVAEBu-meVC72uuQCAAADAAAAAAACAwAAAAAEb9Ad --twice
pnpm exec tear test apps/web/tests/models/publication.tear.ts --test publication --replay tpbt1_VFBCVAEBIXEeiEMEHTwBAAACAAAAAJo36Lw --twice
pnpm exec tear test functions/tests/models/upload.tear.ts --test upload --replay tpbt1_VFBCVAEBu-meVC72uuQBAAEEAAAAAEulOHg --twice
```
