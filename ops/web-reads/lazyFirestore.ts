// The Admin SDK registers one Firestore client per app and reuses it on subsequent reads.
export const getFirestore = (app = require('firebase-admin/app').getApp()) =>
  require('firebase-admin/firestore').initializeFirestore(app, { preferRest: true });
