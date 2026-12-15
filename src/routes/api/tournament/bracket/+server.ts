import type { RequestHandler } from './$types';
import { getActiveTournament, saveTournament, snapshotTournament } from '$lib/server/store';
import {
	reportBracketMatch, isGauntletRedemptionReady, generateGauntletRedemption,
	prebuildSplitRedemption, swissOpponents, swissWins, seatSplitRedemptionArrivals, isAwaitingArrivals, assignBracketStations, streamAppearances, hasFinalWaitingForStream
} from '$lib/server/swiss';
import type { BracketState } from '$lib/types/tournament';
import { isAllToMainMode } from '$lib/modes';
import { reportBracketMatch as reportBracketMatchToStartGG } from '$lib/server/startgg-reporter';
import { gql, EVENT_PHASES_QUERY, pushBracketSeeding, fetchPhaseGroups, StartGGAuthError } from '$lib/server/startgg';
import { getTournamentParticipants, updateParticipantEvents } from '$lib/server/startgg-admin';
import { sendMessage } from '$lib/server/discord';
import { formatTimingReportForDiscord } from '$lib/server/timing-report';
import { finishedBracketRounds } from '$lib/round-timing';
import { postRoundFinishes } from '$lib/server/round-timing-post';

/** Stations a bracket is playing on right now. */
function stationsInUse(bracket: BracketState | undefined): Set<number> {
	return new Set((bracket?.matches ?? []).filter((m) => m.station !== undefined && !m.winnerId).map((m) => m.station!));
}

/** PATCH — report a bracket match result */
export const PATCH: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

	const tournament = await getActiveTournament();
	if (!tournament) return Response.json({ error: 'No active tournament' }, { status: 404 });
	if (!tournament.brackets) return Response.json({ error: 'No brackets generated' }, { status: 400 });

	const body = await request.json();
	const { bracketName, matchId, winnerId, topCharacters, bottomCharacters, topScore, bottomScore, gameWinners, isDQ } = body as {
		bracketName: 'main' | 'redemption';
		matchId: string;
		winnerId: string;
		topCharacters?: string[];
		bottomCharacters?: string[];
		topScore?: number;
		bottomScore?: number;
		gameWinners?: ('top' | 'bottom')[];
		isDQ?: boolean;
	};

	if (!bracketName || !matchId || !winnerId) {
		return Response.json({ error: 'bracketName, matchId, and winnerId are required' }, { status: 400 });
	}

	const bracket = tournament.brackets[bracketName];
	if (!bracket) return Response.json({ error: `Bracket "${bracketName}" not found` }, { status: 404 });

	// Guard: don't allow editing a GF result if the GF Reset match has been reported.
	// The reset match's state would become inconsistent. Reset GFR first.
	const targetMatch = bracket.matches.find((m) => m.id === matchId);
	const isGFEdit = targetMatch && targetMatch.winnerId && !matchId.includes('-GFR-');
	if (isGFEdit) {
		const maxRound = Math.max(...bracket.matches.filter((m) => !m.id.includes('-GFR-')).map((m) => m.round));
		const isGF = targetMatch.round === maxRound;
		if (isGF) {
			const gfr = bracket.matches.find((m) => m.id.includes('-GFR-'));
			if (gfr?.winnerId) {
				return Response.json({
					error: 'Cannot edit Grand Finals result: the Reset match has already been reported. Unreport the Reset match first (edit it), then edit the Grand Finals.'
				}, { status: 400 });
			}
		}
	}

	if (targetMatch?.winnerId) await snapshotTournament(tournament, `Before fixing ${bracketName} bracket result`, locals.user.email);

	try {
		const otherName = bracketName === 'main' ? 'redemption' : 'main';
		const otherBracket = tournament.brackets[otherName];
		const otherHasStream = otherBracket?.matches.some((m) => m.isStream && !m.winnerId) ?? false;

		// Stream appearances tonight, so the stream goes to players who haven't had it.
		const streamCountByPlayer = streamAppearances(tournament);

		// Neither bracket may take a station the other is playing on.
		tournament.brackets[bracketName] = reportBracketMatch(
			bracket, matchId, winnerId, topCharacters, bottomCharacters, topScore, bottomScore,
			tournament.settings, bracketName, otherHasStream, gameWinners, isDQ, streamCountByPlayer,
			tournament.mode, otherBracket ? stationsInUse(otherBracket) : undefined
		);
	} catch (err) {
		return Response.json({ error: err instanceof Error ? err.message : 'Unknown error' }, { status: 400 });
	}

	// Auto-generate the redemption bracket once main's early exits are all known:
	// the 0-2 / 1-2 players, or for a split start everyone out in losers rounds 1 and 2.
	const hasAutoRedemption = isAllToMainMode(tournament.mode);
	const isSplitNight = hasAutoRedemption && tournament.brackets.main.winnersCount !== undefined;
	let redemptionGenerated = false;
	// Split start: redemption exists from the start and each early main exit is seated
	// the moment their set ends.
	let redemptionSeated = 0;
	const seatConflicts: string[] = [];
	if (isSplitNight && bracketName === 'main') {
		const before = tournament.brackets.redemption ?? prebuildSplitRedemption(tournament.brackets.main, swissOpponents(tournament.rounds), swissWins(tournament.finalStandings));
		const { bracket: seatedBracket, seated, conflicts } = seatSplitRedemptionArrivals(tournament.brackets.main, before);
		redemptionSeated = seated;
		seatConflicts.push(...conflicts);
		tournament.brackets.redemption = seated
			? assignBracketStations(seatedBracket, tournament.settings, 'redemption', false, undefined, stationsInUse(tournament.brackets.main), tournament.mode)
			: seatedBracket;
	}
	if (hasAutoRedemption && !isSplitNight && bracketName === 'main' && !tournament.brackets.redemption) {
		const mainBracket = tournament.brackets.main;
		const mainMatches = mainBracket.matches;
		if (isGauntletRedemptionReady(mainMatches)) {
			const mainOccupied = new Set(
				mainMatches
					.filter((m) => m.station !== undefined && !m.winnerId)
					.map((m) => m.station!)
			);
			tournament.brackets.redemption = generateGauntletRedemption(mainMatches, tournament.entrants, tournament.settings, mainOccupied);
			redemptionGenerated = true;

			// Push redemption seeding to StartGG
			const redEventId = tournament.startggRedemptionBracketEventId;
			const mainEventId = tournament.startggMainBracketEventId;
			// A split-start redemption is pushed by the StartGG sync the dashboard runs next:
			// its seeding depends on the sides being set first, and a plain push from here
			// could land after that and undo it.
			if (redEventId && mainEventId && !tournament.brackets.redemption.winnersCount) {
				(async () => {
					try {
						const redPhaseData = await gql<{ event: { phases: { id: number }[] } }>(
							EVENT_PHASES_QUERY, { eventId: redEventId }
						);
						const redPhaseId = redPhaseData?.event?.phases?.[0]?.id;
						if (!redPhaseId) return;
						const redGroups = await fetchPhaseGroups(redPhaseId).catch(() => []);
						const redPgId = redGroups[0]?.id;
						if (!redPgId) return;

						const entrantMap = new Map(tournament.entrants.map((e) => [e.id, e]));

						// Ensure players are in the redemption event
						const eventSlug = tournament.startggEventSlug;
						const tournamentSlug = eventSlug?.match(/tournament\/([^/]+)/)?.[1];
						if (tournamentSlug) {
							const participants = await getTournamentParticipants(tournamentSlug);
							const redPlayerIds = new Set(
								tournament.brackets!.redemption!.players.map((p) => p.entrantId)
							);
							for (const p of participants) {
								if (p.currentEventIds.includes(redEventId)) continue;
								const matchesRedPlayer = tournament.entrants.some(
									(e) => redPlayerIds.has(e.id) && e.gamerTag === p.gamerTag
								);
								if (!matchesRedPlayer) continue;
								const targetEvents = [...new Set([...p.currentEventIds, redEventId])];
								const phaseDests = [{ eventId: redEventId, phaseId: redPhaseId }];
								await updateParticipantEvents(p.participantId, targetEvents, phaseDests);
							}
						}

						// Source PG = Main bracket (where entrant IDs currently live)
						const mainPhaseData = await gql<{ event: { phases: { id: number }[] } }>(
							EVENT_PHASES_QUERY, { eventId: mainEventId }
						);
						const mainPhaseId = mainPhaseData?.event?.phases?.[0]?.id;
						if (!mainPhaseId) return;
						const mainGroups = await fetchPhaseGroups(mainPhaseId).catch(() => []);
						const mainPgId = mainGroups[0]?.id;
						if (!mainPgId) return;
						const rankedEntrantIds = tournament.brackets!.redemption!.players
							.sort((a, b) => a.seed - b.seed)
							.map((p) => entrantMap.get(p.entrantId)?.startggEntrantId)
							.filter((id): id is number => id !== undefined);

						if (rankedEntrantIds.length) {
							await pushBracketSeeding(redPhaseId, redPgId, rankedEntrantIds, mainPgId);
						}
					} catch (e) {
						console.error('[bracket] Redemption seeding push failed:', e);
					}
				})();
			}
		}
	}

	// Reassign stations on the OTHER bracket when a match frees a station
	let otherBracketReassigned = false;
	if (tournament.brackets.redemption) {
		const otherName = bracketName === 'main' ? 'redemption' : 'main';
		const otherBracket = tournament.brackets[otherName];
		if (otherBracket) {
			const hasWaiting = otherBracket.matches.some(
				(m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId && m.station === undefined
			);
			if (hasWaiting) {
				const thisBracketOccupied = new Set(
					tournament.brackets[bracketName].matches
						.filter((m) => m.station !== undefined && !m.winnerId)
						.map((m) => m.station!)
				);
				// One stream set at a time: this bracket may be holding it.
				const thisHasStream = tournament.brackets[bracketName].matches.some((m) => m.isStream && !m.winnerId);
				tournament.brackets[otherName] = assignBracketStations(
					otherBracket, tournament.settings, otherName as 'main' | 'redemption',
					thisHasStream, streamAppearances(tournament), thisBracketOccupied, tournament.mode
				);
				otherBracketReassigned = true;
			}
		}
	}

	// Check if all bracket matches are complete
	const allComplete = Object.values(tournament.brackets).filter(Boolean).every((b) =>
		b!.matches.filter((m) => m.topPlayerId && m.bottomPlayerId).every((m) => m.winnerId)
	);

	if (allComplete) {
		tournament.phase = 'completed';
		if (!tournament.phaseTimestamps) tournament.phaseTimestamps = {};
		tournament.phaseTimestamps.bracketsCompletedAt = Date.now();
	}

	// Report to StartGG (queued if split not yet confirmed or report fails).
	const reportedMatch = tournament.brackets[bracketName].matches.find((m) => m.id === matchId)!;
	const sgResult = await reportBracketMatchToStartGG(tournament, bracketName, reportedMatch).catch(
		(e) => {
			if (e instanceof StartGGAuthError) {
				return { ok: false as const, authError: true, error: e.message };
			}
			// Thrown errors get queued for retry instead of being lost
			const sync = tournament.startggSync ?? { splitConfirmed: false, pendingBracketMatchIds: [], errors: [] };
			if (!tournament.startggSync) tournament.startggSync = sync;
			const pendingKey = `${bracketName}:${matchId}`;
			if (!sync.pendingBracketMatchIds.includes(pendingKey)) {
				sync.pendingBracketMatchIds.push(pendingKey);
			}
			return { ok: false as const, queued: true, error: e instanceof Error ? e.message : String(e) };
		}
	);

	if ('authError' in sgResult && sgResult.authError) {
		return Response.json({ error: sgResult.error }, { status: 401 });
	}

	// Concurrency-safe save: reload the latest tournament from Redis and merge our
	// bracket changes into it. Protects against two bracket reports racing where
	// the second one loads stale state and overwrites the first's winner.
	const fresh = await getActiveTournament();
	if (fresh?.brackets && fresh.brackets[bracketName]) {
		const freshBracket = fresh.brackets[bracketName];
		const ourBracket = tournament.brackets[bracketName];
		const freshMatchIds = new Set(freshBracket.matches.map((m) => m.id));
		const ourMatchMap = new Map(ourBracket.matches.map((m) => [m.id, m]));
		// What the saved copy already has in play (the set reported here is done): a station
		// or the stream we handed out only carries over where it is still free.
		const freshOpen = [...freshBracket.matches, ...(fresh.brackets[bracketName === 'main' ? 'redemption' : 'main']?.matches ?? [])]
			.filter((m) => !m.winnerId && m.id !== matchId);
		const freshTaken = new Set(freshOpen.filter((m) => m.station !== undefined).map((m) => m.station!));
		let freshStreaming = freshOpen.some((m) => m.isStream);

		// Merge existing fresh matches
		for (let i = 0; i < freshBracket.matches.length; i++) {
			const fm = freshBracket.matches[i];
			const om = ourMatchMap.get(fm.id);
			if (!om) continue;
			// If we just modified this match (the one being reported), take our version
			if (fm.id === matchId) {
				freshBracket.matches[i] = om;
				continue;
			}
			// Preserve fresh's winner if it has one (don't overwrite concurrent reports)
			if (fm.winnerId) continue;
			// Merge player slots individually so concurrent reports advancing
			// different players into the same downstream match don't overwrite
			// each other (e.g. WR2 loser drop-in + LR1 winner into same LR2 match).
			if (om.topPlayerId && !fm.topPlayerId) fm.topPlayerId = om.topPlayerId;
			if (om.bottomPlayerId && !fm.bottomPlayerId) fm.bottomPlayerId = om.bottomPlayerId;
			if (om.station !== undefined && fm.station === undefined && !freshTaken.has(om.station)) {
				fm.station = om.station;
				freshTaken.add(om.station);
				if (om.isStream && !freshStreaming) { fm.isStream = true; freshStreaming = true; }
			}
			if (om.calledAt && !fm.calledAt) fm.calledAt = om.calledAt;
			if (om.reportedAt && !fm.reportedAt) fm.reportedAt = om.reportedAt;
		}

		// Append matches that exist in OUR bracket but not fresh (e.g. newly-created GFR)
		for (const om of ourBracket.matches) {
			if (!freshMatchIds.has(om.id)) {
				freshBracket.matches.push(om);
			}
		}

		// Remove matches that OUR bracket dropped (e.g. GFR deleted when GF flipped to top-winner)
		freshBracket.matches = freshBracket.matches.filter((fm) => ourMatchMap.has(fm.id));

		if (tournament.phase === 'completed') {
			fresh.phase = 'completed';
			fresh.phaseTimestamps = { ...fresh.phaseTimestamps, ...tournament.phaseTimestamps };
		}
		if (isSplitNight && bracketName === 'main') {
			// Seat from the merged main, onto whatever redemption looks like right now: another
			// report may have seated someone or finished a redemption set while this one ran.
			const created = !fresh.brackets!.redemption;
			const base = fresh.brackets!.redemption ?? prebuildSplitRedemption(freshBracket, swissOpponents(fresh.rounds), swissWins(fresh.finalStandings));
			const { bracket: seatedBracket } = seatSplitRedemptionArrivals(freshBracket, base);
			fresh.brackets!.redemption = assignBracketStations(
				seatedBracket, tournament.settings, 'redemption', false, undefined, stationsInUse(freshBracket), tournament.mode
			);
			tournament.brackets.redemption = fresh.brackets!.redemption;
			if (!fresh.startggSync) fresh.startggSync = { splitConfirmed: false, pendingBracketMatchIds: [], errors: [] };
			if (created || isAwaitingArrivals(fresh.brackets!.redemption)) fresh.startggSync.redemptionHeld = true;
		} else if (redemptionGenerated && tournament.brackets.redemption) {
			fresh.brackets!.redemption = tournament.brackets.redemption;
			// Reset splitConfirmed so match reports queue until redemption sync completes
			if (!fresh.startggSync) fresh.startggSync = { splitConfirmed: false, pendingBracketMatchIds: [], errors: [] };
			else fresh.startggSync.splitConfirmed = false;
		} else if (otherBracketReassigned) {
			// Carry over only the stations we handed out. Replacing the other bracket with
			// our copy would drop a result reported in it while this request ran.
			const otherName = bracketName === 'main' ? 'redemption' : 'main';
			const freshOther = fresh.brackets![otherName];
			if (freshOther) {
				const ours = new Map(tournament.brackets[otherName]!.matches.map((m) => [m.id, m]));
				const taken = new Set([...stationsInUse(freshOther), ...stationsInUse(freshBracket)]);
				// The stream travels with its station, or the next report would put a second set there.
				const streamTaken = [...freshOther.matches, ...freshBracket.matches].some((m) => m.isStream && !m.winnerId);
				if (streamTaken) taken.add(tournament.settings.streamStation);
				for (const fm of freshOther.matches) {
					if (fm.station !== undefined || fm.winnerId || !fm.topPlayerId || !fm.bottomPlayerId) continue;
					const mine = ours.get(fm.id);
					const station = mine?.station;
					if (station === undefined || taken.has(station)) continue;
					fm.station = station;
					if (mine?.isStream) fm.isStream = true;
					taken.add(station);
				}
			} else {
				fresh.brackets![otherName] = tournament.brackets[otherName]!;
			}
		}
		// Merge pending bracket match IDs (union of fresh + ours)
		if (tournament.startggSync) {
			if (!fresh.startggSync) fresh.startggSync = { splitConfirmed: false, pendingBracketMatchIds: [], errors: [] };
			const merged = new Set([...fresh.startggSync.pendingBracketMatchIds, ...(tournament.startggSync.pendingBracketMatchIds ?? [])]);
			fresh.startggSync.pendingBracketMatchIds = [...merged];
		}
		// Another report may have freed the stream while this one ran, without seeing the final
		// this one left waiting for it: hand it over now, or nothing else will.
		const freshMain = fresh.brackets?.main;
		const anyStream = [freshMain, fresh.brackets?.redemption].some((b) => b?.matches.some((m) => m.isStream && !m.winnerId));
		if (freshMain && !anyStream && hasFinalWaitingForStream(freshMain)) {
			fresh.brackets!.main = assignBracketStations(freshMain, tournament.settings, 'main', false, streamAppearances(fresh), stationsInUse(fresh.brackets?.redemption), tournament.mode);
		}
		await saveTournament(fresh);
		tournament.brackets[bracketName] = freshBracket;
	} else {
		if (redemptionGenerated && tournament.startggSync) {
			tournament.startggSync.splitConfirmed = false;
		}
		if (isSplitNight && bracketName === 'main' && isAwaitingArrivals(tournament.brackets.redemption)) {
			if (!tournament.startggSync) tournament.startggSync = { splitConfirmed: false, pendingBracketMatchIds: [], errors: [] };
			tournament.startggSync.redemptionHeld = true;
		}
		await saveTournament(tournament);
	}
	// Tell the TOs about any round this result finished. Both brackets are looked at: a main
	// result can finish a redemption round by seating a player with nobody opposite.
	await postRoundFinishes(tournament, () => [
		...finishedBracketRounds(tournament, 'main'),
		...finishedBracketRounds(tournament, 'redemption')
	]);

	// Send timing report to #talk-to-balrog when tournament completes
	if (allComplete) {
		const TALK_TO_BALROG = '1317322917129879562';
		const reportText = formatTimingReportForDiscord(tournament);
		if (reportText) {
			sendMessage(TALK_TO_BALROG, reportText).catch((e) =>
				console.error('[bracket] Failed to send timing report:', e)
			);
		}
	}

	return Response.json({
		ok: true,
		bracket: tournament.brackets[bracketName],
		redemptionBracket: redemptionGenerated ? tournament.brackets.redemption : undefined,
		/** Split start: players this result sent to redemption, and whether it is now full. */
		redemptionSeated,
		redemptionFull: isSplitNight ? !isAwaitingArrivals(tournament.brackets.redemption) : undefined,
		redemptionSeatConflicts: seatConflicts.length ? seatConflicts : undefined,
		tournamentComplete: allComplete,
		pendingBracketMatchIds: tournament.startggSync?.pendingBracketMatchIds ?? [],
		startgg: {
			ok: sgResult.ok,
			queued: sgResult.queued ?? false,
			error: sgResult.ok ? undefined : sgResult.error
		}
	});
};
