import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TournamentState } from '$lib/types/tournament';

// The store is replaced: these tests must never write to the real Redis.
const store = vi.hoisted(() => ({
	active: null as TournamentState | null,
	saved: [] as TournamentState[],
	flags: [] as { tag: string; patch: Record<string, unknown> }[],
	snapshots: 0
}));
vi.mock('$lib/server/store', () => ({
	getActiveTournament: async () => (store.active ? structuredClone(store.active) : null),
	saveTournament: async (t: TournamentState) => { store.saved.push(structuredClone(t)); },
	snapshotTournament: async () => { store.snapshots++; },
	setAttendanceFlags: async (_slug: string, tag: string, _base: unknown, patch: Record<string, unknown>) => { store.flags.push({ tag, patch }); return patch; }
}));

const { POST } = await import('./+server');

const call = (body: unknown) =>
	POST({ request: new Request('http://x', { method: 'POST', body: JSON.stringify(body) }), locals: { user: { email: 'to@example.com' } } } as never) as Promise<Response>;

const tournament = (over: Partial<TournamentState> = {}): TournamentState => ({
	slug: 'microspacing-vancouver-160', name: 'microspacing-vancouver-160', phase: 'swiss',
	entrants: [
		{ id: 'e-1', gamerTag: 'A', initialSeed: 1, startggEntrantId: 101 },
		{ id: 'e-2', gamerTag: 'Gone', initialSeed: 2, startggEntrantId: 102 },
		{ id: 'e-3', gamerTag: 'C', initialSeed: 3, startggEntrantId: 103 }
	],
	settings: { numRounds: 3, numStations: 16, streamStation: 16 }, rounds: [], currentRound: 0,
	attendance: [
		{ gamerTag: 'A', pledgedSetup: true, present: true },
		{ gamerTag: 'Gone', pledgedSetup: false },
		{ gamerTag: 'TEAM | C', pledgedSetup: true, late: true }
	],
	createdAt: 0, updatedAt: 0, ...over
} as TournamentState);

const subs = { targetSlug: 'microspacing-vancouver-160', entrants: [{ gamerTag: 'A', seedNum: 1 }, { gamerTag: 'Sub', seedNum: 2 }, { gamerTag: 'C', seedNum: 3 }] };

beforeEach(() => { store.active = null; store.saved = []; store.flags = []; store.snapshots = 0; });

describe('updating the hub tournament after reseeding subs', () => {
	it('replaces the players, keeps StartGG IDs for those who stay, and updates attendance', async () => {
		store.active = tournament();
		const res = await call(subs);
		expect(await res.json()).toEqual({ updated: true, added: ['Sub'], dropped: ['Gone'] });
		const saved = store.saved.at(-1)!;
		expect(saved.entrants).toEqual([
			{ id: 'e-1', gamerTag: 'A', initialSeed: 1, startggEntrantId: 101 },
			{ id: 'e-2', gamerTag: 'Sub', initialSeed: 2, startggEntrantId: undefined },
			{ id: 'e-3', gamerTag: 'C', initialSeed: 3, startggEntrantId: 103 }
		]);
		expect(saved.attendance!.map((a) => a.gamerTag)).toEqual(['A', 'TEAM | C', 'Sub']);
		expect(saved.attendance![1]).toMatchObject({ late: true, pledgedSetup: true });
		expect(store.flags).toEqual([{ tag: 'Sub', patch: { present: true, late: false } }]);
		expect(store.snapshots).toBe(1);
	});

	it('with check, answers without changing anything', async () => {
		store.active = tournament();
		expect(await (await call({ ...subs, check: true })).json()).toEqual({ canUpdate: true });
		expect(store.saved).toEqual([]);
		expect(store.snapshots).toBe(0);
		store.active = tournament({ currentRound: 1 });
		expect((await call({ ...subs, check: true })).status).toBe(409);
	});

	it('refuses a Macro event, whose tournament starts in the bracket phase', async () => {
		store.active = tournament({ phase: 'brackets' });
		expect((await call({ ...subs, check: true })).status).toBe(409);
	});

	it('says so, and changes nothing, when the hub has no tournament for this event', async () => {
		store.active = tournament({ slug: 'microspacing-vancouver-159' });
		expect(await (await call(subs)).json()).toEqual({ updated: false });
		expect(store.saved).toEqual([]);
	});

	it('refuses once round 1 has started', async () => {
		store.active = tournament({ currentRound: 1 });
		const res = await call(subs);
		expect(res.status).toBe(409);
		expect(store.saved).toEqual([]);
		expect(store.snapshots).toBe(0);
	});

	it('leaves an empty attendance list empty, to be filled from StartGG', async () => {
		store.active = tournament({ attendance: undefined });
		await call(subs);
		expect(store.saved.at(-1)!.attendance).toBeUndefined();
		expect(store.flags).toEqual([]);
	});
});
