/**
 * Linking each Swiss round to its phase group on StartGG.
 *
 * A round's results are reported into that round's phase group, so the tournament needs
 * the group for every round, not just the first. Creating a tournament from a seeded
 * event links them all; creating it from the seeding page used to link only round 1,
 * and round 2 then failed with "No phase group for round 2" until the tournament was
 * deleted and recreated. Anything that needs a round's group asks here, and a missing
 * one is looked up on StartGG and remembered.
 */
import { gql, EVENT_PHASES_QUERY, fetchPhaseGroups } from '$lib/server/startgg';
import type { TournamentState } from '$lib/types/tournament';

export interface SwissRoundGroup { id: number; displayIdentifier: string; phaseId: number; roundNumber: number }

/** Every Swiss round's phase group for an event, from the phases named "… Round N". */
export async function fetchSwissRoundGroups(eventId: number): Promise<SwissRoundGroup[]> {
	const data = await gql<{ event: { phases: { id: number; name: string }[] } }>(EVENT_PHASES_QUERY, { eventId });
	const phases = (data?.event?.phases ?? []).filter((p) => !p.name.toLowerCase().includes('final'));
	const found: SwissRoundGroup[] = [];
	for (let i = 0; i < phases.length; i++) {
		const roundNumber = parseInt(phases[i].name.match(/\d+/)?.[0] ?? String(i + 1));
		const groups = await fetchPhaseGroups(phases[i].id).catch(() => []);
		if (groups.length > 0) found.push({ ...groups[0], phaseId: phases[i].id, roundNumber });
	}
	return found.sort((a, b) => a.roundNumber - b.roundNumber);
}

/** The stored group for a round, if the tournament has one. */
export function storedSwissRoundGroup(tournament: TournamentState, roundNumber: number) {
	const groups = tournament.startggPhase1Groups ?? [];
	// Entries from older tournaments carry no round number and are in round order.
	return groups.find((g) => g.roundNumber === roundNumber) ??
		(groups.every((g) => g.roundNumber === undefined) ? groups[roundNumber - 1] : undefined);
}

/**
 * The group for a round, looking it up on StartGG if the tournament doesn't have it yet.
 * Fills in `tournament.startggPhase1Groups` for every round found; the caller saves.
 */
export async function ensureSwissRoundGroup(tournament: TournamentState, roundNumber: number) {
	const stored = storedSwissRoundGroup(tournament, roundNumber);
	if (stored || !tournament.startggEventId) return stored;
	const fetched = await fetchSwissRoundGroups(tournament.startggEventId).catch(() => []);
	if (fetched.length === 0) return undefined;
	const byRound = new Map<number, { id: number; displayIdentifier: string; phaseId?: number; roundNumber?: number }>();
	for (const g of fetched) byRound.set(g.roundNumber, g);
	// What was already linked wins: it is what results so far were reported into.
	(tournament.startggPhase1Groups ?? []).forEach((g, i) => byRound.set(g.roundNumber ?? i + 1, { ...g, roundNumber: g.roundNumber ?? i + 1 }));
	tournament.startggPhase1Groups = [...byRound.entries()].sort((a, b) => a[0] - b[0]).map(([, g]) => g);
	return storedSwissRoundGroup(tournament, roundNumber);
}
