function normalizeFirebaseStorageUrl(src: string) {
  try {
    const url = new URL(src);

    // Download tokens authorize private objects and must survive image processing.
    if (url.hostname !== "firebasestorage.googleapis.com" || url.searchParams.has("token")) {
      return src;
    }

    const match = url.pathname.match(/^\/v0\/b\/([^/]+)\/o\/(.+)$/);
    if (!match) {
      return src;
    }

    const [, bucketName, encodedObjectPath] = match;
    const objectPath = decodeURIComponent(encodedObjectPath);

    return `https://storage.googleapis.com/${bucketName}/${encodeURIComponent(objectPath).replace(/%2F/g, "/")}`;
  } catch {
    return src;
  }
}

// Google sign-in already supplies a profile thumbnail. Avoid a cold resize
// request and keep the original URL intact, including its size parameters.
export function isGoogleProfileImage(src: string) {
  return /^https:\/\/lh[1-6]\.googleusercontent\.com\/(?:a|a-|photo|avatar)\//i.test(src);
}

export default function resizeImage({ src, width, quality }: { src: string; width: number; quality?: number }) {
  if (process.env.NODE_ENV === "development") {
    return src;
  }

  // Files in public/ are already served as static assets. Sending them through
  // App Hosting's image processor adds a separate cold request for tiny assets
  // such as the site logo, and can even make the response larger.
  if (
    src.startsWith("/") &&
    !src.startsWith("//") &&
    /\.(?:avif|gif|ico|jpe?g|png|svg|webp)(?:[?#]|$)/i.test(src)
  ) {
    return src;
  }

  const normalizedSrc = normalizeFirebaseStorageUrl(src);
  const operations = [
    {
      operation: "input",
      type: "url",
      url: normalizedSrc,
    },
    { operation: "resize", width },
    { operation: "output", format: "webp", quality: quality || 75 },
  ];

  // Use only the two first-party public endpoints. Never interpolate a
  // configurable origin into a URL that can carry a Storage download token.
  const project = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  const base = project === "urm-app" || project === "urm-app-staging"
    ? `https://us-central1-${project}.cloudfunctions.net/kit-image-processing-api-handler`
    : "/_fah/image";
  return `${base}/process?operations=${encodeURIComponent(JSON.stringify(operations))}`;
}
