#!/bin/bash
# Usage: setup.sh urm-app|urm-app-staging      (repeat it after changing renew.cjs)
# Creates, in one project: an identity that can read and extend only the two Temporal
# key secrets and read the Sentry address, the job that renews them, and its monthly
# schedule. It gets no role on the project itself.
set -euo pipefail
P=${1:?project}; case $P in urm-app|urm-app-staging) ;; *) echo 'Unknown project' >&2; exit 1;; esac
cd "$(dirname "$0")"
R=us-central1; NAME=temporal-key-renewal; SA=$NAME@$P.iam.gserviceaccount.com
IMAGE=mirror.gcr.io/library/node@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
quiet=(--project="$P" --quiet --format=none)
gcloud iam service-accounts describe "$SA" "${quiet[@]}" 2>/dev/null ||
  { gcloud iam service-accounts create $NAME --display-name='Renews the Temporal keys once a month' "${quiet[@]}"; sleep 15; }
grant() { gcloud secrets add-iam-policy-binding "$1" --member="serviceAccount:$SA" --role="$2" "${quiet[@]}"; }
for secret in TEMPORAL_WORKER_API_KEY TEMPORAL_OPERATOR_API_KEY; do
  grant $secret roles/secretmanager.secretAccessor
  grant $secret roles/secretmanager.secretVersionAdder
done
grant FUNCTIONS_SENTRY_DSN roles/secretmanager.secretAccessor
spec=$(mktemp); trap 'rm -f "$spec"' EXIT
P=$P SA=$SA IMAGE=$IMAGE NAME=$NAME python3 - > "$spec" <<'PY'
import json, os
e = os.environ
print(json.dumps({
    'apiVersion': 'run.googleapis.com/v1', 'kind': 'Job', 'metadata': {'name': e['NAME']},
    'spec': {'template': {'spec': {'taskCount': 1, 'template': {'spec': {
        'serviceAccountName': e['SA'], 'maxRetries': 0, 'timeoutSeconds': '1800',
        'containers': [{
            'image': e['IMAGE'], 'command': ['node'], 'args': ['-e', open('renew.cjs').read()],
            'resources': {'limits': {'cpu': '1', 'memory': '512Mi'}},
            'env': [
                {'name': 'RENEWAL_PROJECT', 'value': e['P']},
                # With one-year keys this leaves several monthly attempts before the end.
                {'name': 'RENEW_BELOW_DAYS', 'value': '120'},
                {'name': 'SENTRY_DSN', 'valueFrom': {'secretKeyRef': {'name': 'FUNCTIONS_SENTRY_DSN', 'key': 'latest'}}},
            ],
        }],
    }}}}},
}))
PY
gcloud run jobs replace "$spec" --region=$R "${quiet[@]}"
gcloud run jobs add-iam-policy-binding $NAME --region=$R --member="serviceAccount:$SA" --role=roles/run.invoker "${quiet[@]}"
verb=create; gcloud scheduler jobs describe $NAME --location=$R "${quiet[@]}" 2>/dev/null && verb=update
gcloud scheduler jobs $verb http $NAME --location=$R --schedule='0 15 3 * *' --time-zone=Etc/UTC --http-method=POST \
  --uri="https://run.googleapis.com/v2/projects/$P/locations/$R/jobs/$NAME:run" --oauth-service-account-email="$SA" "${quiet[@]}"
echo "$P: the key renewal job and its monthly schedule are in place"
