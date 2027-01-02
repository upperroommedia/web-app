import { guidesFor, invitationFor, releasesFor, roleNames, type Role } from '../guides/catalog';

const now = Date.UTC(2026, 11, 26);
const recent = new Date(now - 10_000).toISOString();
const returning = new Date(now - 60 * 86_400_000).toISOString();

it.each(Object.keys(roleNames) as Role[])(
  'offers %s one dismissible intro then an independent replayable library',
  (role) => {
    const first = invitationFor(role, 0, recent, now);
    expect(first?.welcome).toBe(true);
    expect(first?.guide.id).toBe('start');
    const releases = releasesFor(role);
    expect(invitationFor(role, releases[0].version, recent, now)).toBeUndefined();
    expect(invitationFor(role, releases[0].version + 1, returning, now)).toBeUndefined();
    expect(releases.map((r) => r.version)).toEqual([...new Set(releases.map((r) => r.version))].sort((a, b) => b - a));
    expect(guidesFor(role)[0]).toEqual(first?.guide);
    for (const tour of [...guidesFor(role), ...releases.map((r) => r.tour)]) {
      expect(tour.steps.length).toBeGreaterThan(1);
      if (role !== 'admin') expect(tour.steps.map((step) => step.target)).not.toContain('people');
      if (role === 'user' || role === 'uploader')
        expect(tour.steps.map((step) => step.target)).not.toContain('automatic');
    }
  }
);

it.each(['admin', 'publisher', 'uploader'] as const)('shows returning %s accounts the appropriate changes', (role) => {
  const returningCard = invitationFor(role, 0, returning, now);
  expect(returningCard?.welcome).toBe(false);
  expect(returningCard?.guide.id).toBe('changes');
  const updates = JSON.stringify(releasesFor(role));
  expect(updates).toContain('Source received');
  expect(releasesFor(role)[0].notes.join()).toMatch(/Add to Home Screen.*View in app/);
  expect(updates.includes('Request accepted')).toBe(role !== 'uploader');
  expect(updates.includes('Publish automatically')).toBe(role !== 'uploader');
});

it('limits the awaiting-access library to the request screen', () => {
  expect(guidesFor('user').map((g) => g.id)).toEqual(['start']);
  expect(releasesFor('user')[0].tour.steps.map((step) => step.target)).toEqual(['role', 'reason', 'requests']);
});
