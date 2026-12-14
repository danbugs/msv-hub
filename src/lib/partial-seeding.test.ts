import { describe, it, expect } from 'vitest';
import { reseatWithSubs, updateRosterForSubs, sameTag, isForTournament } from './partial-seeding';

const p = (playerId: number, gamerTag: string, elo: number) => ({ playerId, gamerTag, elo });
const tags = (xs: { gamerTag: string }[]) => xs.map((x) => x.gamerTag);

describe('reseeding after subs', () => {
	// Seated order as applied: not strictly by rating (jitter, a hand drag of D over C).
	const seated = [p(1, 'A', 2000), p(2, 'B', 1900), p(4, 'D', 1700), p(3, 'C', 1750), p(5, 'E', 1500), p(6, 'F', 1400)]
		.map(({ playerId, gamerTag }) => ({ playerId, gamerTag }));

	it('keeps the seated order exactly when nobody joined or left', () => {
		const current = [p(6, 'F', 1400), p(1, 'A', 2000), p(3, 'C', 1750), p(2, 'B', 1900), p(5, 'E', 1500), p(4, 'D', 1700)];
		const r = reseatWithSubs(current, seated);
		expect(tags(r.order)).toEqual(['A', 'B', 'D', 'C', 'E', 'F']);
		expect(r.added).toEqual([]);
		expect(r.dropped).toEqual([]);
	});

	it('takes out who left, places a sub by rating, and moves nobody else relative to each other', () => {
		// C left; S (1600) subbed in.
		const current = [p(1, 'A', 2000), p(2, 'B', 1900), p(4, 'D', 1700), p(5, 'E', 1500), p(6, 'F', 1400), p(9, 'S', 1600)];
		const r = reseatWithSubs(current, seated);
		expect(tags(r.order)).toEqual(['A', 'B', 'D', 'S', 'E', 'F']);
		expect(r.order.map((x) => x.isNew)).toEqual([false, false, false, true, false, false]);
		expect(tags(r.dropped)).toEqual(['C']);
	});

	it('places several subs in rating order, a top newcomer at the top and a weak one at the bottom', () => {
		const current = [...seated.map((s, i) => p(s.playerId!, s.gamerTag, [2000, 1900, 1700, 1750, 1500, 1400][i])), p(10, 'X', 2100), p(11, 'Y', 1000), p(12, 'Z', 1720)];
		const r = reseatWithSubs(current, seated);
		// Z (1720) gets as many stayers above it as are rated higher (A, B, C: three), so it
		// takes the fourth stayer's place, after X. The hand-dragged D and C keep their order.
		expect(tags(r.order)).toEqual(['X', 'A', 'B', 'D', 'Z', 'C', 'E', 'F', 'Y']);
	});

	it('matches by player ID before tag, so a renamed player keeps their seat', () => {
		const current = [p(1, 'A', 2000), p(2, 'B-renamed', 1900), p(4, 'D', 1700), p(3, 'C', 1750), p(5, 'E', 1500), p(6, 'F', 1400)];
		const r = reseatWithSubs(current, seated);
		expect(tags(r.order)).toEqual(['A', 'B-renamed', 'D', 'C', 'E', 'F']);
		expect(r.added).toEqual([]);
	});

	it('matches by tag (any case) when the seating has no player IDs, as from the hub tournament', () => {
		const byTag = seated.map((s) => ({ gamerTag: s.gamerTag.toLowerCase() }));
		const current = [p(1, 'A', 2000), p(2, 'B', 1900), p(4, 'D', 1700), p(3, 'C', 1750), p(5, 'E', 1500), p(6, 'F', 1400)];
		expect(tags(reseatWithSubs(current, byTag).order)).toEqual(['A', 'B', 'D', 'C', 'E', 'F']);
	});

	it('keeps two players whose tags differ only by case in their own seats', () => {
		const r = reseatWithSubs([p(7, 'sho', 1500), p(8, 'Sho', 1800)], [{ gamerTag: 'Sho' }, { gamerTag: 'sho' }]);
		expect(r.order.map((x) => x.playerId)).toEqual([8, 7]);
		expect(r.dropped).toEqual([]);
	});

	it('does not give a seat recorded by player ID to someone else whose tag differs only by case', () => {
		const r = reseatWithSubs([p(7, 'sho', 1500)], [{ playerId: 8, gamerTag: 'Sho' }]);
		expect(r.order).toEqual([{ ...p(7, 'sho', 1500), isNew: true }]);
		expect(tags(r.dropped)).toEqual(['Sho']);
	});

	it('does not seat one player twice when the seating lists a tag twice', () => {
		const r = reseatWithSubs([p(1, 'A', 2000)], [{ gamerTag: 'A' }, { gamerTag: 'a' }]);
		expect(tags(r.order)).toEqual(['A']);
		expect(tags(r.dropped)).toEqual(['a']);
	});
});

describe('attendance after subs', () => {
	const roster = [
		{ gamerTag: 'MSFT | Dantotto', pledgedSetup: true, present: true },
		{ gamerTag: 'Gone', pledgedSetup: true, present: false },
		{ gamerTag: 'Stays', pledgedSetup: false, late: true }
	];

	it('removes who left, adds the subs, and keeps everyone else as they were', () => {
		const next = updateRosterForSubs(roster, ['Sub'], ['Gone']);
		expect(next).toEqual([roster[0], roster[2], { gamerTag: 'Sub', pledgedSetup: false }]);
	});

	it('does not add a sub twice when the list already has them (with a sponsor prefix)', () => {
		const next = updateRosterForSubs([...roster, { gamerTag: 'TEAM | Sub', pledgedSetup: true }], ['Sub'], []);
		expect(next.filter((a) => sameTag(a.gamerTag, 'Sub'))).toHaveLength(1);
	});

	it('matches a prefixed export tag to the plain tag, and not a different player', () => {
		expect(sameTag('MSFT | Dantotto', 'Dantotto')).toBe(true);
		expect(sameTag('Dantotto2', 'Dantotto')).toBe(false);
		expect(sameTag('Sho', 'sho')).toBe(false);
	});

	it('keeps "Sho" and "sho" apart when one leaves and the other subs in', () => {
		const next = updateRosterForSubs([{ gamerTag: 'Sho', pledgedSetup: true, present: true }], ['sho'], []);
		expect(next.map((a) => a.gamerTag)).toEqual(['Sho', 'sho']);
		expect(updateRosterForSubs(next, [], ['Sho']).map((a) => a.gamerTag)).toEqual(['sho']);
	});
});

describe('which hub tournament belongs to the event', () => {
	it('recognises both ways a tournament gets its slug, and not a neighbouring number', () => {
		expect(isForTournament({ slug: 'microspacing-vancouver-160' }, 'microspacing-vancouver-160')).toBe(true);
		expect(isForTournament({ slug: 'tournament-microspacing-vancouver-160-event-ultimate-singles-phase-1-swiss' }, 'microspacing-vancouver-160')).toBe(true);
		expect(isForTournament({ slug: 'x', startggEventSlug: 'tournament/microspacing-vancouver-160/event/swiss' }, 'microspacing-vancouver-160')).toBe(true);
		expect(isForTournament({ slug: 'tournament-microspacing-vancouver-1600-event-x' }, 'microspacing-vancouver-160')).toBe(false);
		expect(isForTournament({ slug: 'microspacing-vancouver-16' }, 'microspacing-vancouver-160')).toBe(false);
	});
});
