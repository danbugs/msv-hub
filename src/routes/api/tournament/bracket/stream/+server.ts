import type { RequestHandler } from '@sveltejs/kit';
import { getActiveTournament, saveTournament } from '$lib/server/store';
import { assignBracketStations, isBracketFinal, streamAppearances } from '$lib/server/swiss';

/** PUT — set stream match for a bracket */
export const PUT: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

	const tournament = await getActiveTournament();
	if (!tournament) return Response.json({ error: 'No active tournament' }, { status: 404 });
	if (!tournament.brackets) return Response.json({ error: 'No brackets' }, { status: 400 });

	const body = await request.json();
	const { bracketName, matchId } = body as { bracketName: 'main' | 'redemption'; matchId: string };
	if (!bracketName || !matchId) {
		return Response.json({ error: 'bracketName and matchId are required' }, { status: 400 });
	}

	const bracket = tournament.brackets[bracketName];
	if (!bracket) return Response.json({ error: `Bracket "${bracketName}" not found` }, { status: 404 });

	const targetMatch = bracket.matches.find((m) => m.id === matchId);
	if (!targetMatch) return Response.json({ error: 'Match not found' }, { status: 404 });

	// If target is already stream, toggle it OFF (remove stream from all brackets)
	if (targetMatch.isStream) {
		const streamStn = tournament.settings.streamStation;
		const allRegular = Array.from({ length: tournament.settings.numStations }, (_, i) => i + 1)
			.filter((s) => s !== streamStn);
		const halfIdx = Math.floor(allRegular.length / 2);
		const pool = bracketName === 'redemption' ? allRegular.slice(halfIdx) : allRegular.slice(0, halfIdx);
		const usedStations = new Set(
			[...tournament.brackets.main.matches, ...(tournament.brackets.redemption?.matches ?? [])]
				.filter((m) => m.station !== undefined && m.station !== streamStn && !m.winnerId && m.id !== targetMatch.id)
				.map((m) => m.station!)
		);
		targetMatch.isStream = false;
		// Off the stream setup: its own half first, then anywhere free, else it waits. Left
		// on the stream setup without the flag, the next report would send a second set there.
		const free = [...pool, ...allRegular].find((s) => !usedStations.has(s));
		if (free === undefined) delete targetMatch.station;
		else targetMatch.station = free;
		// A final held back for the stream takes it now, rather than when this set ends.
		const { main, redemption } = tournament.brackets;
		// Not the set just taken off: a TO turning a final off stream (a broken setup) means it.
		const waitingFinal = main.matches.some((m) => m.id !== targetMatch.id && m.topPlayerId && m.bottomPlayerId && !m.winnerId && m.station === undefined && isBracketFinal(main, m));
		if (waitingFinal && !redemption?.matches.some((m) => m.isStream && !m.winnerId)) {
			const redemptionStations = new Set((redemption?.matches ?? []).filter((m) => m.station !== undefined && !m.winnerId).map((m) => m.station!));
			tournament.brackets.main = assignBracketStations(main, tournament.settings, 'main', false, streamAppearances(tournament), redemptionStations, tournament.mode);
		}
		await saveTournament(tournament);
		return Response.json({ ok: true, removed: true });
	}

	const streamStn = tournament.settings.streamStation;

	// Build station pools same as initial assignment (exclude stream, split evenly)
	const allRegular = Array.from({ length: tournament.settings.numStations }, (_, i) => i + 1)
		.filter((s) => s !== streamStn);
	const halfIdx = Math.floor(allRegular.length / 2);
	const mainPool = new Set(allRegular.slice(0, halfIdx));
	const redemptionPool = new Set(allRegular.slice(halfIdx));

	// Collect all used stations across both brackets (excluding stream station)
	const allMatches = [...tournament.brackets.main.matches, ...(tournament.brackets.redemption?.matches ?? [])];
	const usedStations = new Set(
		allMatches
			.filter((m) => m.station !== undefined && m.station !== streamStn && !m.winnerId)
			.map((m) => m.station!)
	);

	// Swap stations: old stream match gets the new stream match's station, new stream match gets stream station
	const targetOldStation = targetMatch.station;

	for (const [name, b] of Object.entries(tournament.brackets)) {
		for (const m of b?.matches ?? []) {
			// Finished sets keep the flag: it records who was on stream, which spreads it later.
			if (!m.isStream || m.id === targetMatch.id || m.winnerId) continue;
			m.isStream = false;
			if (m.station !== streamStn) continue;
			// The old stream set takes the new one's station, or a free one when the new one
			// was still waiting, so the two never share the stream setup.
			const pool = [...(name === 'redemption' ? redemptionPool : mainPool), ...allRegular];
			const free = targetOldStation ?? pool.find((s) => !usedStations.has(s));
			if (free === undefined) delete m.station;
			else { m.station = free; usedStations.add(free); }
		}
	}

	// Set new stream match with stream station
	targetMatch.station = streamStn;
	targetMatch.isStream = true;

	await saveTournament(tournament);
	return Response.json({ ok: true });
};
