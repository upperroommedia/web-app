# Undo a change on staging

Staging always runs the newest commit of `main`. Revert the change on `main`; the merge deploys it. [Releases](RELEASES.md) also covers failed deployments and going back in production.

If staging must change before the revert is merged, restore the previous web version in the Firebase Hosting console. The next push to `main` replaces it.

Afterwards, check that the site serves the expected build and that function calls and Firestore requests go to `urm-app-staging`.
