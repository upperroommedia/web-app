import { installMediaProviderStatusFixture } from './helpers/providerStatusFixture';
import { routePlayableAudio } from './helpers/ownedAudioFixture';
import { createMediaTest, expect, test } from './helpers/mediaTest';
import { FieldValue } from 'firebase-admin/firestore';
import type { DurableJob } from '@upperroom/contracts/temporal';
import { getAdminDb, seedPlayableSermon, type SeededPlayableSermon } from './helpers/seedPlayableSermon';

const playingTest = createMediaTest<SeededPlayableSermon>(async (page, usePrepared) => {
  const seededSermon = await seedPlayableSermon();
  try {
    await routePlayableAudio(page, seededSermon.id);
    await usePrepared({ callbackPath: '/admin/sermons', data: seededSermon });
  } finally {
    await seededSermon.cleanup();
  }
});

async function playSermonFromSearch(page: import('@playwright/test').Page, sermonTitle: string) {
  const searchBox = page.getByRole('searchbox').first();
  await expect(searchBox).toBeVisible();
  await expect(page.getByText(sermonTitle, { exact: true })).toBeVisible();
  await searchBox.fill(sermonTitle);
  await expect(page.getByText(sermonTitle)).toBeVisible({ timeout: 10_000 });

  const card = page.locator('.MuiCard-root').filter({ has: page.getByText(sermonTitle, { exact: true }) });
  await expect(card).toHaveCount(1);
  const playButton = card.getByRole('button', { name: 'Play sermon', exact: true });
  await expect(playButton).toBeVisible();
  await playButton.click();
}

test.describe('Player clear on upload / edit routes', () => {
  test('bottom audio bar is not shown on upload page', async ({ authenticatedMedia: { page } }) => {
    await expect(page.getByRole('switch', { name: 'Upload from Youtube Url', exact: true })).toBeVisible();
    await expect(page.getByTestId('floating-audio-bar')).toHaveCount(0);
  });

  test('iPhone Safari fits the upload form and navigation at 320 pixels', async ({
    authenticatedMedia: { page },
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'iphone-safari', 'Run with the iPhone Safari project');
    await page.setViewportSize({ width: 320, height: 568 });

    const title = page.getByRole('textbox', { name: 'Title', exact: true });
    await expect(title).toBeVisible();
    expect((await title.boundingBox())?.width).toBeGreaterThanOrEqual(270);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);

    await page.getByRole('button', { name: /choose date/i }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    const menu = page.getByRole('button', { name: 'open drawer' });
    expect((await menu.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await menu.click();
    const drawer = page.getByRole('dialog', { name: 'Main navigation' });
    await expect(drawer.getByRole('link', { name: 'Upload Sermon' })).toHaveAttribute('aria-current', 'page');
    await drawer.getByRole('link', { name: 'Sermons', exact: true }).click();
    await expect(drawer).toBeHidden();
    await expect(page.getByRole('heading', { name: 'Sermons', exact: true })).toBeVisible();
  });

  playingTest(
    'navigating to upload clears player when a sermon was playing',
    async ({ authenticatedMedia: { page, data: seededSermon } }) => {
      await page.waitForURL(/\/admin\/sermons$/);

      await playSermonFromSearch(page, seededSermon.title);

      await expect(page.getByTestId('floating-audio-bar')).toBeVisible({ timeout: 6000 });
      await expect(page.getByRole('region', { name: 'Sermon audio player' }).locator('audio')).toHaveCount(1);
      await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe(seededSermon.title);

      await page.evaluate(() => {
        Object.assign(window, { __mediaSpaNavigation: 'player-clear' });
      });
      const uploadLink = page.getByRole('link', { name: 'Upload Sermon', exact: true });
      if (!(await uploadLink.isVisible())) await page.getByRole('button', { name: 'open drawer', exact: true }).click();
      await uploadLink.click();
      await page.waitForURL((url) => url.pathname === '/');

      // The root route has an index title before its lazy uploader supplies the final title.
      // Verify independent media cleanup immediately rather than waiting for that form to load.
      await Promise.all([
        expect(page).toHaveTitle(/^(?:Upload Sermon \| Upper Room Media|Uploader)$/),
        expect(page.getByTestId('floating-audio-bar')).toHaveCount(0),
        expect(page.locator('audio')).toHaveCount(0),
        expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata)).toBeNull(),
      ]);
      expect(
        await page.evaluate(() => (window as unknown as { __mediaSpaNavigation?: string }).__mediaSpaNavigation)
      ).toBe('player-clear');
    }
  );
});

const processingTest = createMediaTest<SeededPlayableSermon>(async (_page, usePrepared) => {
  const sermon = await seedPlayableSermon();
  const db = getAdminDb();
  const sermonRef = db.doc(`sermons/${sermon.id}`);
  const jobRef = db.doc(`durableJobs/${sermon.id}-processing`);
  const now = Date.now();
  const projectId = process.env.GCLOUD_PROJECT ?? 'urm-app';
  const job: DurableJob = {
    schemaVersion: 1,
    jobId: jobRef.id,
    generation: 1,
    revision: 1,
    projectId,
    kind: 'audio.process',
    entity: { type: 'sermon', id: sermon.id },
    workflowId: jobRef.id,
    requestId: jobRef.id,
    requestedBy: 'playwright-e2e',
    state: 'running',
    createdAt: now,
    updatedAt: now,
    steps: [
      {
        id: 'transcoding',
        label: 'Process audio',
        state: 'running',
        attempt: 1,
        progress: { completed: 20, total: 80, unit: 'seconds' },
      },
    ],
    actions: [],
  };
  try {
    const batch = db.batch();
    batch.update(sermonRef, {
      'status.audioStatus': 'PROCESSING',
      searchPending: true,
      'activeDurableJobs.audio': { jobId: job.jobId, projectId, generation: 1 },
    });
    batch.set(jobRef, job);
    await batch.commit();
    await usePrepared({ callbackPath: '/admin/sermons', data: sermon });
  } finally {
    await jobRef.delete();
    await sermon.cleanup();
  }
});

processingTest(
  'shows the running stage and measured progress on the sermons list and details',
  async ({ authenticatedMedia: { page, data: sermon } }) => {
    const title = page.getByText(sermon.title, { exact: true });
    const card = page.locator('.MuiCard-root').filter({ has: title });
    await expect(card.getByText('Process audio 25%', { exact: true })).toBeVisible();
    const processingBar = card.getByRole('progressbar', { name: 'Process audio' });
    await expect(processingBar).toHaveAttribute('aria-valuenow', '25');
    await expect(processingBar).toBeVisible();
    expect(await processingBar.evaluate((bar) => bar.clientWidth)).toBeGreaterThan(100);
    await title.click();
    await expect(page).toHaveURL(new RegExp(`/admin/sermons/${sermon.id}$`));
    const progress = page.getByTestId('sermon-detail-processing');
    await expect(progress.getByRole('status')).toContainText('Process audio · 25%');
    await expect(progress.getByRole('progressbar', { name: 'Process audio' })).toHaveAttribute('aria-valuenow', '25');
  }
);

test('automatic publishing requires a verified mode and explicit consent on each upload', async ({
  authenticatedMedia: { page },
}) => {
  const toggle = page.getByRole('switch', { name: 'Publish automatically', exact: true });
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeDisabled();
  await installMediaProviderStatusFixture(page, 'sandbox');
  await page.reload();
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(page.getByText(/After processing, simulate publishing/)).toBeVisible();
  await page.getByRole('button', { name: 'Clear Form', exact: true }).click();
  await expect(toggle).not.toBeChecked();
});

test('primary pages measure usable content and Series filters reach beyond the first 20', async ({
  authenticatedMedia: { page },
}) => {
  const db = getAdminDb();
  const refs = Array.from({ length: 23 }, () => db.collection('series').doc());
  const initial = db.batch();
  const now = Date.now();
  refs.forEach((ref, i) =>
    initial.create(ref, {
      name: 'Fixture series ' + (100 + i),
      ownerId: 'ci-player-admin',
      updatedAt: new Date(now - i * 1000),
      images: [],
      status: 'draft',
      subsplashId: '',
    })
  );
  await initial.commit();
  const sample = (name: string) =>
    page.evaluate((label) => {
      const marks = performance.getEntriesByName(label, 'mark') as PerformanceMark[];
      return marks.map(({ detail }) => ({ positive: detail.duration_ms > 0, ...detail }));
    }, name);
  try {
    await expect.poll(() => sample('urm_upload_form')).toMatchObject([{ positive: true, navigation: 'document' }]);
    await expect.poll(() => sample('urm_upload_catalog')).toMatchObject([{ outcome: 'content' }]);
    const bundles = await page.evaluate(
      () => performance.getEntriesByType('resource').filter((e) => e.name.includes('createtopicbundle')).length
    );
    expect(bundles).toBe(0);
    await page.locator('#bundle-list-selector-input').click();
    await expect
      .poll(() =>
        page.evaluate(
          () => performance.getEntriesByType('resource').filter((e) => e.name.includes('createtopicbundle')).length
        )
      )
      .toBe(1);
    await page.keyboard.press('Escape');
    await page.goto('/admin/series');
    await expect(page.getByText('Fixture series 100', { exact: true })).toBeVisible();
    await expect(page.getByText('Fixture series 122', { exact: true })).toHaveCount(0);
    await expect.poll(() => sample('urm_series_ready')).toMatchObject([{ positive: true, outcome: 'content' }]);
    await page.getByRole('textbox', { name: 'Search series' }).fill('series 122');
    await expect(page.getByText('Fixture series 122', { exact: true })).toBeVisible();
    await page.getByRole('textbox', { name: 'Search series' }).clear();
    await expect(page.getByText('Fixture series 100', { exact: true })).toBeVisible();
    await page.goto('/admin/sermons');
    await expect.poll(() => sample('urm_sermons_ready')).toMatchObject([{ positive: true, navigation: 'document' }]);
  } finally {
    const cleanup = db.batch();
    refs.forEach((ref) => cleanup.delete(ref));
    await cleanup.commit();
  }
});

test('confirmed Series drafts close the dialog once and later worker writes appear without a reload', async ({
  authenticatedMedia: { page },
}) => {
  expect(process.env.GCLOUD_PROJECT).toBe('demo-temporal-ci');
  expect(process.env.FIRESTORE_EMULATOR_HOST).toMatch(/^127\.0\.0\.1:\d+$/);
  const db = getAdminDb();
  const title = 'An immediate Series draft';
  const later = db.collection('series').doc();
  const fixtureImages = ['wide', 'banner'].map((type) => ({
    type,
    id: 'series-fixture-' + type,
    size: 'original',
    width: 1920,
    height: type === 'wide' ? 1080 : 692,
    dateAddedMillis: Date.now(),
    downloadLink: '/user.png',
    name: 'Series fixture ' + type,
  }));
  const created: string[] = [];
  const cleanup = db.batch();
  cleanup.delete(later);
  for (const image of fixtureImages) {
    const ref = db.collection('images').doc(image.id);
    await ref.set(image);
    cleanup.delete(ref);
  }
  try {
    await page.route(/\/submitDurableJob(?:\?.*)?$/i, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const { data } = route.request().postDataJSON();
      expect(data.kind).toBe('series.create');
      expect(data.payload.input).toMatchObject({ skipSubsplash: true });
      expect(data.payload.input.images).toHaveLength(2);
      const id = data.entity.id;
      created.push(id);
      const ref = db.collection('series').doc(id);
      cleanup.delete(ref);
      await ref.create({
        name: data.payload.input.title,
        ownerId: 'ci-player-admin',
        status: 'draft',
        images: fixtureImages,
        updatedAt: new Date(),
      });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({
          result: {
            jobId: 'series-save-' + id,
            requestId: data.requestId,
            projectId: 'demo-temporal-ci',
            admissionState: 'accepted',
            revision: 1,
            generation: 1,
            clientResult: { alreadyComplete: true, seriesId: id },
          },
        }),
      });
    });
    await page.goto('/admin/series');
    await page.getByRole('textbox', { name: 'Search series' }).fill('unrelated');
    await page.getByRole('button', { name: 'Add Series', exact: true }).click();
    const submitSeries = async (name: string) => {
      await page.getByRole('textbox', { name: /^Name/ }).fill(name);
      for (const image of fixtureImages) {
        await page.getByRole('button', { name: 'Add ' + image.type + ' image', exact: true }).click();
        await page.getByAltText(image.name, { exact: true }).click();
        await page.getByRole('button', { name: 'Confirm', exact: true }).click();
      }
      await expect(page.getByRole('button', { name: 'Create Series', exact: true })).toBeEnabled();
      await page.getByRole('button', { name: 'Create Series', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    };
    await submitSeries(title);
    await expect(page.getByRole('textbox', { name: 'Search series' })).toHaveValue('');
    await expect(page.getByText(title, { exact: true })).toHaveCount(1);
    expect(created).toHaveLength(1);
    await later.create({
      name: 'Delayed series draft',
      ownerId: 'ci-player-admin',
      status: 'draft',
      images: [],
      updatedAt: new Date(),
    });
    await expect(page.getByText('Delayed series draft', { exact: true })).toBeVisible();
    await expect(page.getByText(title, { exact: true })).toHaveCount(1);
    await page.reload();
    await expect(page.getByText(title, { exact: true })).toBeVisible();
    await expect(page.getByText('Delayed series draft', { exact: true })).toBeVisible();
    await page.goto('/');
    const uploadToSeries = page.getByRole('switch', { name: /Upload to series/i });
    await expect(uploadToSeries).not.toBeChecked();
    await page.getByText('Upload to series', { exact: true }).click();
    await expect(uploadToSeries).toBeChecked();
    await page.getByRole('button', { name: 'Create new series', exact: true }).click();
    await submitSeries('Draft made during upload');
    await expect(page.locator('#series-selector-input')).toHaveValue('Draft made during upload');
    expect(created).toHaveLength(2);
    await later.update({ name: 'Another updated series', updatedAt: new Date() });
    await page.locator('#series-selector-input').click();
    await expect(page.getByRole('option', { name: /Another updated series/ })).toBeVisible();
    await expect(page.locator('#series-selector-input')).toHaveValue('Draft made during upload');
  } finally {
    await cleanup.commit();
  }
});

test('queued Series deletion stays visible and guards only its own row until the exact request settles', async ({
  authenticatedMedia: { page },
}) => {
  expect(process.env.GCLOUD_PROJECT).toBe('demo-temporal-ci');
  expect(process.env.FIRESTORE_EMULATOR_HOST).toMatch(/^127\.0\.0\.1:\d+$/);
  const db = getAdminDb();
  const target = db.collection('series').doc();
  const other = db.collection('series').doc();
  const job = db.collection('durableJobs').doc();
  const concurrent = db.collection('durableJobs').doc();
  const title = 'Remove this test series';
  const ownerId = 'ci-player-admin';
  const calls: string[] = [];
  const cleanup = db.batch();
  for (const ref of [target, other, job, concurrent]) cleanup.delete(ref);
  try {
    const draft = { ownerId, status: 'draft', images: [], updatedAt: new Date() };
    await target.set({ ...draft, name: title });
    await other.set({ ...draft, name: 'Keep this test series' });
    await page.route(/\/submitDurableJob(?:\?.*)?$/i, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const { data } = route.request().postDataJSON();
      expect(data.kind).toBe('series.delete');
      expect(data.entity.id).toBe(target.id);
      calls.push(data.requestId);
      const now = Date.now();
      const queued: DurableJob = {
        schemaVersion: 1,
        jobId: job.id,
        projectId: 'demo-temporal-ci',
        generation: 1,
        revision: 1,
        kind: 'series.delete',
        entity: { type: 'series', id: target.id },
        workflowId: job.id,
        requestId: data.requestId,
        requestedBy: ownerId,
        state: 'queued',
        createdAt: now,
        updatedAt: now,
        steps: [],
        actions: [],
      };
      await job.set(queued);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({
          result: {
            jobId: job.id,
            requestId: data.requestId,
            generation: 1,
            revision: 1,
            projectId: queued.projectId,
            admissionState: 'accepted',
          },
        }),
      });
    });
    await page.goto('/admin/series');
    const row = page.getByRole('article', { name: title });
    const actions = row.getByRole('button', { name: 'Actions for ' + title });
    await actions.click();
    await page.getByRole('menuitem', { name: 'Delete series' }).click();
    await expect(page.getByRole('dialog').getByText(title, { exact: true })).toBeVisible();
    await page.getByText('I understand that deleting is permanent and cannot be undone').click();
    await page.getByRole('button', { name: 'confirm delete series' }).click();
    await expect(page.getByText(/Deleting “Remove this test series”/)).toBeVisible();
    await expect(row.getByText('Deletion pending')).toBeVisible();
    await expect(actions).toBeDisabled();
    await expect(page.getByRole('menuitem', { name: 'Edit series' })).toHaveCount(0);
    const kept = page.getByRole('article', { name: 'Keep this test series' });
    await expect(kept.getByRole('button', { name: 'Actions for Keep this test series' })).toBeEnabled();
    await concurrent.set({
      ...(await job.get()).data(),
      jobId: concurrent.id,
      kind: 'series.update',
      state: 'succeeded',
      createdAt: Date.now(),
    });
    await job.update({ state: 'needs_attention', revision: 2 });
    await expect(page.getByText(/Deletion of “Remove this test series” needs review/)).toBeVisible();
    await expect(actions).toBeDisabled();
    await job.update({ state: 'failed', revision: 3 });
    await expect(page.getByText(/Couldn’t confirm deletion/)).toBeVisible();
    await expect(actions).toBeEnabled();
    expect(calls).toHaveLength(1);
    await concurrent.update({ kind: 'series.delete', state: 'running', revision: 2 });
    await page.reload();
    await expect(row.getByText('Deletion pending')).toBeVisible();
    await expect(actions).toBeDisabled();
    await target.delete();
    await concurrent.update({ state: 'succeeded', revision: 3 });
    await expect(row).toHaveCount(0);
    await expect(kept).toBeVisible();
  } finally {
    await cleanup.commit();
  }
});

test('search finds a pending upload before indexing and shows it once after indexing', async ({
  authenticatedMedia: { page },
}) => {
  const sermon = await seedPlayableSermon();
  const doc = getAdminDb().doc('sermons/' + sermon.id);
  try {
    // The emulator search client orders by createdAtMillis. Missing this field
    // excludes only the index hit, while the pending query orders by editedAtMillis.
    await doc.update({ searchPending: true, createdAtMillis: FieldValue.delete(), 'status.audioStatus': 'PENDING' });
    await page.goto('/admin/sermons');
    const search = page.getByRole('searchbox').first();
    const title = page.getByText(sermon.title, { exact: true });
    await expect(title).toBeVisible();
    await search.fill('unrelated-' + sermon.id);
    await expect(page.getByText(/No results for/)).toBeVisible();
    await expect(title).toHaveCount(0);
    await search.fill(sermon.title);
    await expect(page.getByText('1 result found', { exact: true })).toBeVisible();
    await expect(title).toBeVisible();
    await expect(page.getByText(/No results for/)).toHaveCount(0);
    await doc.update({ searchPending: false, createdAtMillis: Date.now(), 'status.audioStatus': 'PROCESSED' });
    await expect(page.getByRole('button', { name: 'Play sermon', exact: true })).toBeVisible();
    await expect(title).toHaveCount(1);
    await expect(page.getByText('1 result found', { exact: true })).toBeVisible();
    await search.clear();
    await expect(title).toBeVisible();
  } finally {
    await sermon.cleanup();
  }
});

test('my backdated upload stays visible after indexing, through audio and automatic publication review', async ({
  authenticatedMedia: { page },
}) => {
  expect(process.env.GCLOUD_PROJECT).toBe('demo-temporal-ci');
  expect(process.env.FIRESTORE_EMULATOR_HOST).toMatch(/^127\.0\.0\.1:\d+$/);
  const db = getAdminDb();
  const sermon = await seedPlayableSermon();
  const doc = db.doc('sermons/' + sermon.id);
  const audio = db.collection('durableJobs').doc(),
    publish = db.collection('durableJobs').doc();
  const cleanup = db.batch();
  cleanup.delete(doc);
  cleanup.delete(audio);
  cleanup.delete(publish);
  const now = Date.now();
  const projectId = 'demo-temporal-ci';
  const source: DurableJob = {
    schemaVersion: 1,
    jobId: audio.id,
    projectId,
    generation: 1,
    revision: 1,
    state: 'queued',
    kind: 'audio.process',
    entity: { type: 'sermon', id: sermon.id },
    requestedBy: 'ci-player-admin',
    workflowId: audio.id,
    requestId: audio.id,
    steps: [],
    actions: [],
    createdAt: now,
    updatedAt: now,
  };
  try {
    const init = db.batch();
    init.set(audio, source);
    init.update(doc, {
      date: new Date('1999-01-01T00:00:00Z'),
      searchPending: true,
      uploaderId: source.requestedBy,
      'status.audioStatus': 'PROCESSING',
      automaticPublication: 'waiting',
      numberOfLists: 3,
      'activeDurableJobs.audio': { jobId: audio.id, projectId, generation: 1 },
    });
    await init.commit();
    await page.goto('/admin/sermons');
    const title = page.getByText(sermon.title, { exact: true });
    const card = page.locator('.MuiCard-root').filter({ has: title });
    await expect(card.getByText('Audio queued', { exact: true })).toBeVisible();
    await doc.update({ searchPending: false });
    await page.reload();
    await expect(card.getByText('Audio queued', { exact: true })).toBeVisible();
    await expect(title).toHaveCount(1);
    const ready = db.batch();
    ready.update(audio, { state: 'succeeded', revision: 2, updatedAt: Date.now() });
    ready.update(doc, { 'status.audioStatus': 'PROCESSED' });
    await ready.commit();
    await expect(card.getByText(/Publishing queued/)).toBeVisible();
    const start = db.batch();
    start.update(doc, {
      automaticPublication: null,
      'activeDurableJobs.publishing': { jobId: publish.id, projectId, generation: 1 },
      numberOfListsUploadedTo: 2,
      'status.soundCloud': 'UPLOADED',
    });
    const publication: DurableJob = {
      ...source,
      jobId: publish.id,
      requestId: publish.id,
      workflowId: publish.id,
      kind: 'sermon.publish',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      state: 'running',
      steps: [{ id: 'lists', label: 'lists', state: 'running', attempt: 1 }],
    };
    start.set(publish, publication);
    for (const [i, name] of ['First', 'Second', 'Latest'].entries()) {
      const ref = doc.collection('sermonLists').doc();
      cleanup.delete(ref);
      start.set(ref, {
        id: ref.id,
        name,
        images: [],
        uploadStatus: i === 2 ? { status: 'NOT_UPLOADED' } : { status: 'UPLOADED', listItemId: ref.id },
      });
    }
    await start.commit();
    await expect(card.getByText(/Publishing to lists.*2\/3 lists/)).toBeVisible();
    await expect(card.getByRole('progressbar', { name: /Publishing to lists/ })).toBeVisible();
    const fits = await card.evaluate((element) => {
      const content = element.querySelector('[role="status"]')?.getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      return !!content && content.bottom <= bounds.bottom + 1 && content.right <= bounds.right + 1;
    });
    expect(fits).toBe(true);
    await publish.update({
      state: 'needs_attention',
      revision: 2,
      attention: { kind: 'remote_drift', stepId: 'lists', message: 'Review required.' },
      steps: [{ id: 'lists', label: 'lists', state: 'waiting', attempt: 1 }],
    });
    await expect(card.getByText(/List publishing needs review/)).toBeVisible();
    await expect(card.getByRole('progressbar')).toHaveCount(0);
    await title.click();
    const progress = page.getByTestId('sermon-detail-publishing');
    await expect(progress).toContainText('2 of 3 lists confirmed');
    await expect(progress).toContainText('SoundCloud confirmed');
    await expect(page.getByText('Unconfirmed', { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Review pending' })).toBeDisabled();
    await page.reload();
    await expect(progress).toContainText('List publishing needs review');
  } finally {
    await cleanup.commit();
  }
});

test('Series cards adapt to the available width, preserve artwork and separate actions from navigation', async ({
  authenticatedMedia: { page },
}) => {
  expect(process.env.GCLOUD_PROJECT).toBe('demo-temporal-ci');
  expect(process.env.FIRESTORE_EMULATOR_HOST).toMatch(/^127\.0\.0\.1:\d+$/);
  const db = getAdminDb();
  const refs = Array.from({ length: 4 }, () => db.collection('series').doc());
  const names = [
    'The Life of Prayer',
    'Finding Peace in the Psalms and Bringing It Into Every Part of Our Daily Lives',
    'Hope and Healing',
    'A'.repeat(110),
  ];
  const now = Date.now();
  const seed = db.batch();
  const cleanup = db.batch();
  const cover = { type: 'wide', downloadLink: '/apple-touch-icon.png' };
  const broken = { type: 'wide', downloadLink: '/broken-series-art.jpg' };
  const images = [[cover], [cover], [], [broken, { type: 'square', downloadLink: '/URM_icon.png' }]];
  refs.forEach((ref, index) => {
    seed.set(ref, {
      name: names[index],
      ownerId: 'ci-player-admin',
      images: images[index],
      updatedAt: new Date(now - index * 1000),
      itemCount: [12, 1, 0, 48][index],
      publishedItemCount: index === 0 ? 8 : 0,
      subsplashId: index === 0 ? 'fixture-published' : '',
      status: index === 0 ? 'published' : 'draft',
    });
    cleanup.delete(ref);
  });
  await page.route('**/broken-series-art.jpg', (route) => route.fulfill({ status: 404 }));
  await seed.commit();
  try {
    await page.goto('/admin/series');
    const cards = page.getByRole('region', { name: 'Series', exact: true }).getByRole('article');
    await expect(cards).toHaveCount(4);
    await expect(cards.nth(0)).toContainText('12 sermons');
    await expect(cards.nth(0)).toContainText('Published');
    await expect(cards.nth(1)).toContainText('1 sermon');
    await expect(cards.nth(1)).toContainText('Draft');
    await expect(cards.nth(2).getByTestId('series-placeholder')).toBeVisible();
    await cards.nth(3).scrollIntoViewIfNeeded();
    await expect(cards.nth(3).locator('img')).toHaveAttribute('src', '/URM_icon.png');
    await expect(cards.nth(3).locator('img')).toHaveCSS('object-fit', 'contain');
    await cards.first().scrollIntoViewIfNeeded();
    for (const [width, columns] of [
      [320, 1],
      [390, 1],
      [600, 2],
      [768, 2],
      [1024, 3],
      [1440, 3],
    ]) {
      await page.setViewportSize({ width, height: 890 });
      // WebKit can acknowledge a viewport change before applying its media queries.
      await expect
        .poll(
          () =>
            cards.evaluateAll((nodes) => {
              const first = nodes[0].getBoundingClientRect();
              return {
                columns: nodes.filter((node) => Math.abs(node.getBoundingClientRect().top - first.top) < 1).length,
                fits: nodes.every((node) => {
                  const card = node.getBoundingClientRect();
                  const trigger = node.querySelector('button')!.getBoundingClientRect();
                  const title = node.querySelector('h2')!.getBoundingClientRect();
                  return (
                    card.width >= 240 &&
                    node.scrollWidth <= node.clientWidth + 1 &&
                    card.left >= 0 &&
                    card.right <= window.innerWidth &&
                    trigger.width >= 44 &&
                    trigger.height >= 44 &&
                    title.right <= trigger.left &&
                    trigger.right <= card.right
                  );
                }),
              };
            }),
          { message: 'Series gallery at ' + width + 'px' }
        )
        .toEqual({ columns, fits: true });
    }
    await page.setViewportSize({ width: 375, height: 812 });
    const button = cards.first().getByRole('button', { name: 'Actions for ' + names[0] });
    await button.focus();
    await button.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Delete series' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(button).toBeFocused();
    await button.click();
    await page.getByRole('menuitem', { name: 'Edit series' }).click();
    await expect(page.getByRole('dialog').getByText('Edit ' + names[0], { exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/admin\/series$/);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await cards.first().click({ position: { x: 30, y: 30 } });
    await expect(page).toHaveURL(new RegExp('/admin/series/' + refs[0].id + '$'));
    const sermon = await seedPlayableSermon();
    try {
      await db.doc('sermons/' + sermon.id).update({ seriesId: refs[0].id, seriesName: names[0] });
      await page.goto('/admin/sermons/' + sermon.id);
      const related = page.getByRole('link', { name: 'View series ' + names[0] });
      await expect(related).toContainText('12 sermons · 8 published');
      await expect(related).toHaveAttribute('href', '/admin/series/' + refs[0].id);
      expect(await related.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    } finally {
      await sermon.cleanup();
    }
  } finally {
    await cleanup.commit();
  }
});

test('a sermon deletion stays visible through reload and document removal until the exact job finishes', async ({
  authenticatedMedia: { page },
}) => {
  const db = getAdminDb();
  const sermon = await seedPlayableSermon();
  const job = db.collection('durableJobs').doc();
  const calls: string[] = [];
  try {
    await page.route(/\/submitDurableJob(?:\?.*)?$/i, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const { data } = route.request().postDataJSON();
      expect(data.kind).toBe('sermon.delete');
      expect(data.entity.id).toBe(sermon.id);
      calls.push(data.requestId);
      const now = Date.now();
      const queued: DurableJob = {
        schemaVersion: 1,
        jobId: job.id,
        projectId: 'demo-temporal-ci',
        generation: 1,
        revision: 1,
        kind: 'sermon.delete',
        entity: { type: 'sermon', id: sermon.id },
        workflowId: job.id,
        requestId: data.requestId,
        requestedBy: 'ci-player-admin',
        state: 'queued',
        createdAt: now,
        updatedAt: now,
        steps: [],
        actions: [],
      };
      await job.set(queued);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({
          result: {
            jobId: job.id,
            requestId: data.requestId,
            generation: 1,
            revision: 1,
            projectId: queued.projectId,
            admissionState: 'accepted',
          },
        }),
      });
    });
    await page.goto('/admin/sermons/' + sermon.id);
    const remove = page.getByRole('button', { name: 'Delete', exact: true });
    await remove.click();
    await page.getByText('I understand that deleting is permanent and cannot be undone').click();
    await page.getByRole('button', { name: 'confirm delete sermon' }).click();
    await expect(page.getByText('Deletion queued', { exact: true })).toBeVisible();
    await expect(remove).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
    await page.reload();
    await expect(page.getByText('Deletion queued', { exact: true })).toBeVisible();
    await job.update({ state: 'running', revision: 2 });
    await sermon.cleanup();
    await expect(page.getByText('Deleting sermon…', { exact: true })).toBeVisible();
    await expect(page.getByText('Sermon deleted', { exact: true })).toHaveCount(0);
    await job.update({ state: 'needs_attention', revision: 3 });
    await expect(page.getByText('Deletion needs review', { exact: true })).toBeVisible();
    await job.update({ state: 'succeeded', revision: 4 });
    await expect(page.getByText('Sermon deleted', { exact: true })).toBeVisible();
    await expect(page.getByText('Sermon not found', { exact: true })).toHaveCount(0);
    expect(calls).toHaveLength(1);
  } finally {
    await job.delete();
    await sermon.cleanup();
  }
});
