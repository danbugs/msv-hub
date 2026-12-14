/**
 * POST /api/tournament/reseat
 *
 * After reseeding for subs, bring the hub's tournament in line without recreating it:
 * same tournament, same StartGG links and settings, new player list and seeds. Only
 * before round 1, since after that the seeds are already in play.
 *
 * Attendance follows: players who left come off the list, subs are added and marked
 * present (they are being subbed in at the venue). Everyone else keeps their marks.
 *
 * Body: { targetSlug: "microspacing-vancouver-160", entrants: [{ gamerTag, seedNum }], check?: true }
 * Returns { updated: false } when the hub has no tournament for this event yet, so the
 * caller creates one the usual way. With `check`, only says whether it could update
 * (or why not) and changes nothing: the caller asks before pushing seeds to StartGG, so
 * a refusal here cannot leave StartGG reseeded and the hub not.
 */
import type { RequestHandler } from './$types';
import { getActiveTournament, saveTournament, snapshotTournament, setAttendanceFlags } from '$lib/server/store';
import { isForTournament, sameTag, updateRosterForSubs } from '$lib/partial-seeding';
import type { Entrant } from '$lib/types/tournament';

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

	const { targetSlug, entrants, check } = (await request.json()) as {
		targetSlug?: string;
		entrants?: { gamerTag: string; seedNum: number }[];
		check?: boolean;
	};
	if (!targetSlug || !entrants?.length) {
		return Response.json({ error: 'targetSlug and entrants are required' }, { status: 400 });
	}

	const tournament = await getActiveTournament();
	if (!tournament || !isForTournament(tournament, targetSlug)) return Response.json({ updated: false });

	if (tournament.phase !== 'swiss') {
		return Response.json(
			{ error: 'Reseeding subs into an existing tournament works for Swiss events only. For a Macro event, delete the tournament in the hub and use Quick Start.' },
			{ status: 409 }
		);
	}
	if (tournament.currentRound > 0 || tournament.rounds.length > 0) {
		return Response.json(
			{ error: 'Round 1 has already started in the hub, so its seeds are in play. Delete the tournament there first if you really want to reseed.' },
			{ status: 409 }
		);
	}
	if (check) return Response.json({ canUpdate: true });

	await snapshotTournament(tournament, 'Before reseating subs', locals.user.email);

	// Exact tags: both lists come from StartGG's player tags, and "Sho" and "sho" are two people.
	const oldTags = tournament.entrants.map((e) => e.gamerTag);
	const newTags = entrants.map((e) => e.gamerTag);
	const added = newTags.filter((t) => !oldTags.includes(t));
	const dropped = oldTags.filter((o) => !newTags.includes(o));

	const previous = new Map(tournament.entrants.map((e) => [e.gamerTag, e]));
	tournament.entrants = [...entrants]
		.sort((a, b) => a.seedNum - b.seedNum)
		.map((e, i): Entrant => ({
			id: `e-${i + 1}`,
			gamerTag: e.gamerTag,
			initialSeed: e.seedNum,
			// Kept for players who stay; the StartGG sync that follows looks up the subs'.
			startggEntrantId: previous.get(e.gamerTag)?.startggEntrantId
		}));

	// An empty list is filled from StartGG when the attendance page opens, subs included.
	if (tournament.attendance?.length) {
		tournament.attendance = updateRosterForSubs(tournament.attendance, added, dropped);
	}
	await saveTournament(tournament);

	if (tournament.attendance?.length) {
		for (const tag of added) {
			const entry = tournament.attendance.find((a) => sameTag(a.gamerTag, tag));
			if (!entry) continue;
			await setAttendanceFlags(tournament.slug, entry.gamerTag, { present: entry.present, late: entry.late, setupDeployed: entry.setupDeployed }, { present: true, late: false })
				.catch(() => {});
		}
	}

	return Response.json({ updated: true, added, dropped });
};
