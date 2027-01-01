#!/usr/bin/env python3
"""Give the YouTube computer the newest Temporal key before each start.

It signs in as the identity that the worker itself uses. When anything fails, the
key that is already here stays, so a short network problem never stops a download.
The key is never printed. Usage: newest-key.py urm-app|urm-app-staging
"""
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.request

PROJECTS = ("urm-app", "urm-app-staging")
FOLDER = Path(__file__).resolve().parent
WARN_SECONDS = 30 * 86400


def expiry(key):
    """Temporal keys are JWTs. This only reads the date; Temporal checks the key."""
    body = key.split(".")[1]
    return int(json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))["exp"])


def call(url, body=None, token=None):
    headers = {"Content-Type": "application/json", **({"Authorization": "Bearer " + token} if token else {})}
    request = urllib.request.Request(url, json.dumps(body).encode() if body is not None else None, headers)
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


def newest(project):
    adc = json.loads((FOLDER / "adc.json").read_text())
    subject = (FOLDER / "federation" / "subject.jwt").read_text().strip()
    scope = "https://www.googleapis.com/auth/cloud-platform"
    federated = call("https://sts.googleapis.com/v1/token", {
        "audience": adc["audience"],
        "grantType": "urn:ietf:params:oauth:grant-type:token-exchange",
        "requestedTokenType": "urn:ietf:params:oauth:token-type:access_token",
        "scope": scope,
        "subjectToken": subject,
        "subjectTokenType": adc["subject_token_type"],
    })["access_token"]
    account = adc["service_account_impersonation_url"]
    if not account.startswith("https://iamcredentials.googleapis.com/") or "@" + project + "." not in account:
        raise ValueError("The credential belongs to another project")
    token = call(account, {"scope": [scope], "lifetime": "300s"}, federated)["accessToken"]
    url = "https://secretmanager.googleapis.com/v1/projects/" + project + "/secrets/TEMPORAL_WORKER_API_KEY/versions/latest:access"
    return base64.b64decode(call(url, token=token)["payload"]["data"]).decode("ascii").strip()


def replace(path, key):
    handle, temporary = tempfile.mkstemp(prefix=".key-", dir=path.parent)
    try:
        with os.fdopen(handle, "w") as file:
            file.write(key)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
    except BaseException:
        os.unlink(temporary)
        raise


def ends(key):
    """When a key ends; 0 for one that is missing or damaged."""
    try:
        return expiry(key)
    except (IndexError, KeyError, TypeError, ValueError):
        return 0


def update(path, fetch, now):
    """Returns what happened. The stored key wins, also when it ends sooner: that is how a bad key is undone."""
    try:
        current = path.read_text().strip()
    except (OSError, ValueError):
        current = ""
    try:
        found = fetch()
        if found == current:
            return "current", ends(current) - now
        if expiry(found) <= now:
            raise ValueError("The stored key has ended")
        replace(path, found)
        return "replaced", expiry(found) - now
    except Exception as error:  # Every failure means: keep working with the key that is here.
        print("could not fetch the newest key: " + type(error).__name__, file=sys.stderr)
        return "kept", max(0, ends(current) - now)


def main():
    project = sys.argv[1]
    if project not in PROJECTS:
        raise SystemExit("Unknown project")
    result, left = update(FOLDER / "key", lambda: newest(project), int(time.time()))
    print("temporal key " + result + ", " + str(left // 86400) + " days left")
    if result == "kept" and left < WARN_SECONDS:
        text = "The Temporal key on this computer ends in " + str(left // 86400) + " days and could not be renewed."
        subprocess.run(["notify-send", "--urgency=critical", "YouTube downloads", text], check=False)


if __name__ == "__main__":
    main()
