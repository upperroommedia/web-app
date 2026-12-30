# Guides and release notes

**Guides & updates** lives in the navigation menu. Accounts awaiting access can open it beside Log Out. Walkthroughs are optional and can be closed with the close button, Escape or a click outside. Replaying a guide never submits forms or navigates away from a draft.

## Check each role

1. In an admin account, open **Advanced → Admin settings** and enable **Debug mode**.
2. Open **Guides & updates**. Use **Preview as** to select Awaiting access, Uploader, Publisher or Admin.
3. Read **What’s new** or run a walkthrough. These previews use illustrated cards without highlighting the administrator’s real controls. They never change permissions or record a dismissal for the selected role.
4. Choose **My view** to see the live highlights on the current page. Disable Debug mode to hide the selector again.

## Ship a new announcement

Update [the guide catalog](../apps/web/guides/catalog.ts) in the same change as the feature. Prepend a release to the affected audience’s list. Assign a larger integer version, retain the earlier entries and write each release’s short notes and tour. Use static product copy only. Driver.js accepts rich content, so never pass user input, sermon metadata or remote text to its popovers.

Use a stable `data-guide` attribute on each relevant control. When a target is missing or hidden, the same step appears as an illustrated explanation. Keep role-sensitive content out of every other audience’s release and walkthrough. Extend [the catalog tests](../apps/web/utils/guides.test.ts) and [browser checks](../apps/web/tests/guides.spec.ts) when adding a role or behavior.

## When an invitation appears

An account in its first seven days sees the getting-started guide first. Accounts awaiting access see the request guide. Other returning accounts see the latest changes for their role. A single optional invitation appears on the uploader and sermon library, or on the access request screen. The library remains available after dismissal.

Starting a tour, opening the notes or dismissing the invitation records only the latest acknowledged version in `walkthroughPreferences/{uid}/roles/{role}`. Firestore rules restrict reads and writes to the signed-in account and its current role. The browser caches a dismissal locally and avoids another read while the saved version is current. If cloud sync is unavailable, that browser can still dismiss the invitation. Clearing local storage can bring it back if the cloud write also failed.

Deploy these Firestore rules with the app. Tours use the self-hosted [Driver.js](https://driverjs.com/) package loaded on demand. No analytics service, provider credentials or background worker is required.
