/**
 * Reseeding after subs: keep the seating that was already done and place only the
 * players who joined since.
 *
 * A full reseed reorders everyone (ratings are jittered each run), so a late sub would
 * shuffle seeds that players may already have seen. Here the players who were seated
 * keep their order, the ones who left are taken out, and each newcomer is slotted in
 * where their rating puts them among the players who stayed.
 */
import type { AttendeeStatus } from '$lib/types/tournament';

/** Someone who was in the seating already done. */
export interface SeatedPlayer {
	playerId?: number;
	gamerTag: string;
}

export interface RatedPlayer {
	playerId: number;
	gamerTag: string;
	elo: number;
}

const tagKey = (tag: string) => tag.trim().toLowerCase();

/**
 * The new order: seated players in their old order, newcomers placed by rating.
 *
 * A newcomer goes below every staying player rated higher than them, counted over the
 * whole list rather than by scanning, because the old order is not strictly by rating
 * (it was jittered and may have been dragged by hand).
 */
export function reseatWithSubs<T extends RatedPlayer>(
	current: T[],
	seated: SeatedPlayer[]
): { order: (T & { isNew: boolean })[]; added: T[]; dropped: SeatedPlayer[] } {
	const byId = new Map<number, T>();
	for (const p of current) byId.set(p.playerId, p);

	const used = new Set<T>();
	// Player IDs first: a tag can change between registering and the night. Then the
	// exact tag, then any case: "Sho" and "sho" are two people, and each keeps their seat.
	const find = (s: SeatedPlayer): T | undefined => {
		const id = s.playerId !== undefined ? byId.get(s.playerId) : undefined;
		if (id && !used.has(id)) return id;
		const exact = current.find((p) => !used.has(p) && p.gamerTag === s.gamerTag);
		// A seat with a player ID that matched nobody left; any-case is for seats known by tag only.
		if (exact || s.playerId !== undefined) return exact;
		return current.find((p) => !used.has(p) && tagKey(p.gamerTag) === tagKey(s.gamerTag));
	};

	const kept: T[] = [];
	const dropped: SeatedPlayer[] = [];
	for (const s of seated) {
		const match = find(s);
		if (match) {
			used.add(match);
			kept.push(match);
		} else {
			dropped.push(s);
		}
	}

	const added = current
		.filter((p) => !used.has(p))
		.sort((a, b) => b.elo - a.elo || a.gamerTag.localeCompare(b.gamerTag));

	const order: (T & { isNew: boolean })[] = kept.map((p) => ({ ...p, isNew: false }));
	added.forEach((p, placed) => {
		// Every newcomer placed before this one is rated at least as high, so it sits above.
		const keptAbove = kept.filter((k) => k.elo > p.elo).length;
		order.splice(keptAbove + placed, 0, { ...p, isNew: true });
	});
	return { order, added, dropped };
}

/**
 * Does an attendance entry belong to this player? The attendance list comes from
 * StartGG's export, whose tag can carry a sponsor prefix ("MSFT | Dantotto"). Case
 * counts: "Sho" and "sho" are two people.
 */
export function sameTag(attendanceTag: string, gamerTag: string): boolean {
	const a = attendanceTag.trim(), g = gamerTag.trim();
	return a === g || a.endsWith(` | ${g}`);
}

/**
 * The attendance list after subs: players who left are taken off, players who joined
 * are added. Everyone else keeps their entry (and so their present/late/setup marks).
 */
export function updateRosterForSubs(
	roster: AttendeeStatus[],
	added: string[],
	dropped: string[]
): AttendeeStatus[] {
	const kept = roster.filter((a) => !dropped.some((tag) => sameTag(a.gamerTag, tag)));
	const missing = added.filter((tag) => !kept.some((a) => sameTag(a.gamerTag, tag)));
	return [...kept, ...missing.map((gamerTag) => ({ gamerTag, pledgedSetup: false }))];
}

/** Is this hub tournament the one for this StartGG tournament ("microspacing-vancouver-160")? */
export function isForTournament(
	t: { slug: string; startggEventSlug?: string },
	tournamentSlug: string
): boolean {
	return (
		t.slug === tournamentSlug ||
		t.slug.startsWith(`tournament-${tournamentSlug}-`) ||
		!!t.startggEventSlug?.includes(`tournament/${tournamentSlug}/`)
	);
}
