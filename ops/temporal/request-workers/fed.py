"""Use an independent subject and signing key for the staging media worker."""
import federation

federation.ISSUER = "https://yt-moses-staging.upperroommedia.org/desktop-identity"
federation.AUDIENCE = "https://iam.googleapis.com/projects/251680231116/locations/global/workloadIdentityPools/urm-moses-staging/providers/desktop-media"
federation.SUBJECT = "moses-staging-media"

if __name__ == "__main__":
    federation.main()
