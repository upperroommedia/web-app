#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import {
  pinReleaseCheckouts,
  loadReleaseResourceBinding,
  loadVerifiedRuntimeApplication,
  artifactProof,
  assertSameArtifact,
  hash,
  proofDigest,
  verifyReleaseResourceIdentity,
  prepareLocalReleaseADC,
} from './temporal-release-runtime.mjs';
import { runWithCleanup } from './temporal-release-resources.mjs';

export const BUNDLE_TYPES = Object.freeze([
  'topics',
  'subtitles',
  'bible-chapters',
  'sunday-homilies',
  'holy-week',
  'latest-list',
]);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fail = (code) => Object.assign(new Error(code), { code });
export function validateBootstrapOptions(options) {
  if (
    !['urm-app', 'urm-app-staging'].includes(options.projectId) ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(options.releaseId ?? '') ||
    !Number.isSafeInteger(options.controlRevision) ||
    options.controlRevision < 1
  )
    throw fail('INVALID_BOOTSTRAP_ARGUMENTS');
}
export function assertBootstrapControl(control, options) {
  if (
    control?.schemaVersion !== 1 ||
    control.releaseId !== options.releaseId ||
    control.revision !== options.controlRevision ||
    control.admission !== 'paused' ||
    control.domains?.bundles?.owner !== 'temporal'
  )
    throw fail('BOOTSTRAP_CONTROL_MISMATCH');
}
export function bootstrapRequestId(releaseId, bundleType) {
  return `bundle-bootstrap-${createHash('sha256')
    .update(JSON.stringify([releaseId, bundleType]))
    .digest('hex')}`;
}
/** Latest desired generation may replace our bootstrap intent while the release is paused. */
export function validateBundleProof(proof, projectId, bundleType) {
  const { entity, job, pointer } = proof;
  if (!entity || !job || !pointer || job.state !== 'succeeded') return false;
  if (
    entity.projectId !== projectId ||
    entity.entity?.type !== 'bundle' ||
    entity.entity?.id !== bundleType ||
    !Number.isSafeInteger(entity.generation) ||
    entity.generation < 1 ||
    job.projectId !== projectId ||
    job.kind !== 'bundle.regenerate' ||
    job.entity?.type !== 'bundle' ||
    job.entity?.id !== bundleType ||
    job.generation !== entity.generation ||
    job.jobId !== entity.activeJobId ||
    pointer.projectId !== projectId ||
    pointer.jobId !== entity.activeJobId ||
    pointer.generation !== entity.generation ||
    !Number.isSafeInteger(pointer.count) ||
    pointer.count < 0 ||
    typeof pointer.storagePath !== 'string' ||
    !pointer.storagePath.startsWith(`bundles/durable/${bundleType}/${entity.activeJobId}/`) ||
    !/^bundles\/durable\/[a-z-]+\/job-[a-f0-9]+\/[a-f0-9-]+\.bin$/.test(pointer.storagePath)
  )
    throw fail('BOOTSTRAP_PROOF_INVALID');
  return true;
}
/** Dependencies make all race/timeout checks testable without Firebase or provider writes. */
// Invoked only after all six deterministic submissions. Wait for both services
// to drain before confirming the immutable pointers or releasing the lock.
export async function pulseRequestBootstrap(platform, options, ids, token, post = fetch) {
  if (
    platform.firebaseProjectId !== 'urm-app' ||
    options.projectId !== 'urm-app' ||
    platform.workerHosting !== 'cloud-run-request-services' ||
    platform.releaseId !== options.releaseId ||
    !/^[a-f0-9]{40}$/.test(platform.workerBuildId)
  )
    throw fail('BOOTSTRAP_PLATFORM_MISMATCH');
  const expected = BUNDLE_TYPES.map(
    (type) =>
      'job-' +
      hash(JSON.stringify(['urm-app', 'system:firebase-event', bootstrapRequestId(options.releaseId, type)])).slice(
        0,
        48
      )
  );
  if (JSON.stringify(ids) !== JSON.stringify(expected)) throw fail('BOOTSTRAP_JOB_ID_MISMATCH');
  const urls = ['controls', 'orchestration'].map((role) => {
    const uri = 'https://urm-http-' + role + '-' + platform.workerBuildId.slice(0, 12) + '-yshbijirxq-uc.a.run.app';
    const pins = platform.workers.filter((w) => w.role === role);
    if (pins.length !== 1 || pins[0].uri !== uri) throw fail('BOOTSTRAP_URI_MISMATCH');
    return uri + '/bootstrap';
  });
  const bearer = await token();
  const deadline = Date.now() + 480000;
  const result = await Promise.allSettled(
    urls.map(async (url) => {
      // An Eventarc wake can briefly own the batch before the release-only
      // request arrives. Retry just that endpoint, never admission or job creation.
      for (let attempt = 0; attempt < 3; attempt++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const response = await post(url, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + bearer },
          redirect: 'error',
          signal: AbortSignal.timeout(remaining),
        });
        if (response.status === 204) return;
        if (response.status !== 503 || attempt === 2) break;
        await new Promise(resolve => setTimeout(resolve, 1500 * (attempt + 1)));
      }
      throw fail('BOOTSTRAP_WAKE_FAILED');
    })
  );
  if (result.some((r) => r.status === 'rejected')) throw fail('BOOTSTRAP_WAKE_FAILED');
}

export async function runBundleBootstrap(options, deps) {
  validateBootstrapOptions(options);
  const now = deps.now ?? Date.now,
    sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const deadline = now() + (options.timeoutMs ?? 20 * 60 * 1000);
  const bootstrapJobIds = [],
    bootstrapGenerations = [];
  assertBootstrapControl(await deps.readControl(), options);
  for (const bundleType of BUNDLE_TYPES) {
    assertBootstrapControl(await deps.readControl(), options);
    const receipt = await deps.submit({
      kind: 'bundle.regenerate',
      entity: { type: 'bundle', id: bundleType },
      actorUid: 'system:firebase-event',
      requestId: bootstrapRequestId(options.releaseId, bundleType),
      payload: { bundleType },
      continuation: true,
      expectedReleaseControl: { releaseId: options.releaseId, revision: options.controlRevision },
    });
    if (
      receipt.projectId !== options.projectId ||
      typeof receipt.jobId !== 'string' ||
      !Number.isSafeInteger(receipt.generation) ||
      receipt.generation < 1
    )
      throw fail('BOOTSTRAP_RECEIPT_INVALID');
    bootstrapJobIds.push(receipt.jobId);
    bootstrapGenerations.push(receipt.generation);
  }
  if (deps.pulse) {
    assertBootstrapControl(await deps.readControl(), options);
    await deps.pulse(bootstrapJobIds);
  }
  while (now() < deadline) {
    assertBootstrapControl(await deps.readControl(), options);
    const proofs = await deps.readProofs(BUNDLE_TYPES);
    let converged = true;
    for (let i = 0; i < BUNDLE_TYPES.length; i++) {
      const proof = proofs[i];
      if (!validateBundleProof(proof, options.projectId, BUNDLE_TYPES[i])) {
        converged = false;
        break;
      }
      if (proof.entity.generation < bootstrapGenerations[i]) throw fail('BOOTSTRAP_PROOF_INVALID');
      const artifact = await deps.readArtifact(proof.pointer.storagePath);
      if (
        !artifact ||
        !artifact.exists ||
        artifact.contentType !== 'application/octet-stream' ||
        Number(artifact.metadata?.[`${BUNDLE_TYPES[i]}-count`]) !== proof.pointer.count ||
        !/^[0-9]+$/.test(String(artifact.metadata?.[`${BUNDLE_TYPES[i]}-count`] ?? '')) ||
        !(Number(artifact.size) > 0)
      )
        throw fail('BOOTSTRAP_ARTIFACT_INVALID');
    }
    if (converged && (await deps.confirmProofs(proofs, options))) {
      assertBootstrapControl(await deps.readControl(), options);
      return {
        projectId: options.projectId,
        releaseId: options.releaseId,
        controlRevision: options.controlRevision,
        result: 'passed',
        bundleTypes: [...BUNDLE_TYPES],
        jobIds: proofs.map((p) => p.entity.activeJobId),
        bootstrapJobIds,
        ...(deps.artifactProofs
          ? { artifactProofs: deps.artifactProofs(), operatorRuntime: deps.operatorRuntime }
          : {}),
      };
    }
    await sleep(options.pollMs ?? 2000);
  }
  throw fail('BOOTSTRAP_TIMEOUT');
}

export function isolateFirebaseEnvironment(projectId, env = process.env) {
  if (Object.keys(env).some((k) => /EMULATOR/.test(k) && env[k])) throw fail('BOOTSTRAP_EMULATOR_FORBIDDEN');
  for (const key of [
    'FIREBASE_CONFIG',
    'NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET',
    'FIREBASE_STORAGE_BUCKET',
    'NEXT_PUBLIC_FIREBASE_DATABASE_URL',
    'FIREBASE_DATABASE_URL',
    'NEXT_PUBLIC_FIREBASE_IMAGES_BUCKET',
    'FIREBASE_IMAGES_BUCKET',
  ])
    delete env[key];
  for (const key of [
    'NEXT_PUBLIC_FIREBASE_PROJECT_ID',
    'FIREBASE_PROJECT_ID',
    'GCLOUD_PROJECT',
    'GOOGLE_CLOUD_PROJECT',
  ])
    env[key] = projectId;
  env.NODE_ENV = 'production';
  env.TASK_ORCHESTRATOR_BUNDLES = 'temporal';
}
export async function firebaseDependencies(options) {
  isolateFirebaseEnvironment(options.projectId);
  if (!options.releasePath) throw fail('BOOTSTRAP_REVIEWED_RESOURCES_REQUIRED');
  const descriptorBytes = readFileSync(options.releasePath);
  const config = JSON.parse(descriptorBytes);
  if (config.projectId !== options.projectId || config.releaseId !== options.releaseId)
    throw fail('BOOTSTRAP_CONTROL_MISMATCH');
  const binding = pinReleaseCheckouts(root, options.runtimeRoot ?? root, config);
  const resourceBinding = loadReleaseResourceBinding(config);
  const runtimeRoot = binding.runtimeRoot;
  const identity = {
    descriptorSHA256: hash(descriptorBytes),
    operatorRoot: binding.operatorRoot,
    runtimeRoot: binding.runtimeRoot,
    operatorCommit: binding.operatorCommit,
    runtimeCommit: binding.runtimeCommit,
    operatorClosureDigest: binding.operatorClosureDigest,
    runtimePins: binding.runtimePins,
    resourceBinding,
  };
  if (options.operatorBindingDigest && options.operatorBindingDigest !== proofDigest(identity))
    throw fail('BOOTSTRAP_OPERATOR_BINDING_CHANGED');
  const require = createRequire(resolve(runtimeRoot, 'package.json'));
  const { initializeApp, getApps, deleteApp } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  const { getDatabase } = require('firebase-admin/database');
  if (getApps().length) throw fail('BOOTSTRAP_STANDALONE_SDK_REQUIRED');
  const adc = prepareLocalReleaseADC(runtimeRoot, config.projectId);
  let app;
  try {
    app = initializeApp({
      projectId: config.projectId,
      databaseURL: resourceBinding.resources.databaseUrl,
      storageBucket: resourceBinding.resources.storageBucket,
      credential: adc.credential,
    });
  } catch (error) {
    adc.close();
    throw error;
  }
  let admin, db, database;
  const close = async () => {
    const failures = [];
    for (const step of [() => database?.goOffline(), () => db?.terminate(), () => deleteApp(app), () => adc.close()])
      try {
        await step();
      } catch {
        failures.push(true);
      }
    if (failures.length) throw fail('BOOTSTRAP_SDK_CLEANUP_FAILED');
  };
  try {
    db = getFirestore(app);
    database = getDatabase(app);
    await loadVerifiedRuntimeApplication(binding, config, db, async () => {
      require('ts-node').register({ project: resolve(runtimeRoot, 'functions/tsconfig.json'), transpileOnly: true });
      require('tsconfig-paths').register({
        baseUrl: resolve(runtimeRoot, 'functions'),
        paths: {
          '@upperroom/contracts/*': ['../packages/contracts/*'],
          '@upperroom/shared/*': ['../packages/shared/*'],
          '@upperroom/orchestration/*': ['../packages/orchestration/src/*'],
        },
      });
      admin = require(resolve(runtimeRoot, 'packages/shared/firebase/firebaseAdmin.ts')).default;
      if (admin.app().options.projectId !== options.projectId || admin.app() !== app)
        throw fail('BOOTSTRAP_PROJECT_MISMATCH');
    });
    const resourceIdentity = await verifyReleaseResourceIdentity(resourceBinding, async (url) => {
      try {
        const access = await adc.credential.getAccessToken();
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${access.access_token}` },
          signal: AbortSignal.timeout(60_000),
        });
        if (!response.ok) throw fail('BOOTSTRAP_RESOURCE_IDENTITY_FAILED');
        return await response.json();
      } catch {
        throw fail('BOOTSTRAP_RESOURCE_IDENTITY_FAILED');
      }
    });
    const { submitServerDurableJob } = require(resolve(runtimeRoot, 'functions/src/temporal/bridge.ts'));
    const { durableEntityKey } = require(resolve(runtimeRoot, 'packages/orchestration/src/job-store.ts'));
    const controlRef = db.doc('_control/temporalRelease');
    const artifacts = new Map();
    async function readProofs(types, tx) {
      const get = (ref) => (tx ? tx.get(ref) : ref.get());
      const proofs = [];
      for (const type of types) {
        const entity = (
          await get(
            db
              .collection('durableJobEntities')
              .doc(durableEntityKey(options.projectId, { type: 'bundle', id: type }, 'bundle.regenerate'))
          )
        ).data();
        const job = entity?.activeJobId
          ? (await get(db.collection('durableJobs').doc(entity.activeJobId))).data()
          : undefined;
        const pointer = (await get(db.collection('_durableBundlePointers').doc(type))).data();
        proofs.push({ entity, job, pointer });
      }
      return proofs;
    }
    return {
      close,
      operatorRuntime: {
        operatorCommit: binding.operatorCommit,
        runtimeCommit: binding.runtimeCommit,
        operatorClosureDigest: binding.operatorClosureDigest,
        resourceBinding,
        resourceIdentity,
      },
      artifactProofs: () => BUNDLE_TYPES.map((type) => artifacts.get(type)),
      readControl: async () => (await controlRef.get()).data(),
      ...(resourceBinding.workerHosting === 'cloud-run-request-services'
        ? {
            async pulse(ids) {
              const bytes = readFileSync(config.platformConfig);
              if (hash(bytes) !== resourceBinding.platformConfigSHA256 || !options.operatorBindingDigest)
                throw fail('BOOTSTRAP_PLATFORM_MISMATCH');
              const lock = (await db.doc('_control/temporalReleaseOperation').get()).data();
              if (
                lock?.action !== 'bootstrap-bundles' ||
                lock.releaseId !== options.releaseId ||
                lock.bindingDigest !== options.operatorBindingDigest
              )
                throw fail('BOOTSTRAP_OPERATION_CHANGED');
              await pulseRequestBootstrap(JSON.parse(bytes), options, ids, () =>
                execFileSync('gcloud', ['auth', 'print-identity-token'], { encoding: 'utf8', timeout: 30000 }).trim()
              );
            },
          }
        : {}),
      submit: submitServerDurableJob,
      readProofs,
      async readArtifact(path) {
        const file = admin.storage().bucket().file(path);
        try {
          const [head] = await file.getMetadata();
          const [m] = await admin
            .storage()
            .bucket(resourceBinding.resources.storageBucket)
            .file(path, { generation: head.generation })
            .getMetadata();
          if (
            String(m.generation) !== String(head.generation) ||
            String(m.metageneration) !== String(head.metageneration)
          )
            throw fail('BOOTSTRAP_ARTIFACT_CHANGED');
          const type = path.split('/')[2];
          const pointer = (await db.collection('_durableBundlePointers').doc(type).get()).data();
          if (pointer?.storagePath !== path) throw fail('BOOTSTRAP_PROOF_INVALID');
          const proof = artifactProof(type, pointer, m, resourceBinding.resources.storageBucket);
          const [currentHead] = await file.getMetadata();
          assertSameArtifact(proof, artifactProof(type, pointer, currentHead, resourceBinding.resources.storageBucket));
          artifacts.set(type, proof);
          return { exists: true, contentType: m.contentType, metadata: m.metadata, size: m.size };
        } catch (error) {
          if (error.code === 404) return { exists: false };
          throw error;
        }
      },
      confirmProofs: (expected, opts) =>
        db.runTransaction(async (tx) => {
          assertBootstrapControl((await tx.get(controlRef)).data(), opts);
          const latest = await readProofs(BUNDLE_TYPES, tx);
          return latest.every(
            (p, i) =>
              validateBundleProof(p, opts.projectId, BUNDLE_TYPES[i]) &&
              p.entity.activeJobId === expected[i].entity.activeJobId &&
              p.entity.generation === expected[i].entity.generation &&
              p.pointer.storagePath === expected[i].pointer.storagePath &&
              p.pointer.count === expected[i].pointer.count
          );
        }),
    };
  } catch (error) {
    await runWithCleanup(async () => {
      throw error;
    }, close);
  }
}
export function parseBootstrapArgs(args) {
  if (!args.includes('--apply') || args.filter((v) => v === '--apply').length !== 1)
    throw fail('BOOTSTRAP_APPLY_REQUIRED');
  args = args.filter((v) => v !== '--apply');
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    if (
      ![
        '--project',
        '--release-id',
        '--control-revision',
        '--timeout-ms',
        '--runtime-root',
        '--release',
        '--operator-binding-digest',
      ].includes(args[i]) ||
      !args[i + 1] ||
      values[args[i]]
    )
      throw fail('INVALID_BOOTSTRAP_ARGUMENTS');
    values[args[i]] = args[i + 1];
  }
  const options = {
    projectId: values['--project'],
    releaseId: values['--release-id'],
    controlRevision: Number(values['--control-revision']),
    ...(values['--operator-binding-digest'] ? { operatorBindingDigest: values['--operator-binding-digest'] } : {}),
    ...(values['--runtime-root'] ? { runtimeRoot: resolve(values['--runtime-root']) } : {}),
    ...(values['--release'] ? { releasePath: resolve(values['--release']) } : {}),
  };
  if (values['--timeout-ms'] !== undefined) {
    options.timeoutMs = Number(values['--timeout-ms']);
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1000 || options.timeoutMs > 60 * 60 * 1000)
      throw fail('INVALID_BOOTSTRAP_ARGUMENTS');
  }
  validateBootstrapOptions(options);
  return options;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.slice(2).length === 1 && process.argv[2] === '--help')
    console.log(
      'Usage: node scripts/temporal-bootstrap-bundles.mjs --project PROJECT --release-id UUID --control-revision N --apply [--timeout-ms N]\nRelease controller --apply only; requires matching paused private control. Waits up to 20 minutes for six immutable bundle artifacts.'
    );
  else {
    try {
      const options = parseBootstrapArgs(process.argv.slice(2));
      const deps = await firebaseDependencies(options);
      const result = await runWithCleanup(() => runBundleBootstrap(options, deps), deps.close);
      console.log(JSON.stringify(result));
    } catch (error) {
      console.error(/^BOOTSTRAP_|^INVALID_BOOTSTRAP_/.test(error.code ?? '') ? error.code : 'BOOTSTRAP_FAILED');
      process.exitCode = 1;
    }
  }
}
