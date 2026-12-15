/**
 * POST /api/tournament/startgg-sync
 *
 * "Split Done" — automatically assigns players to main/redemption bracket events
 * on StartGG, pushes seeding, triggers conversion, and flushes queued reports.
 *
 * DELETE /api/tournament/startgg-sync
 *
 * Clears stored StartGG errors from the tournament state.
 */

import type { RequestHandler } from './$types';
import { env } from '$env/dynamic/private';
import { getActiveTournament, saveTournament, acquireLock, releaseLock, isLocked, setSyncProgress, getSyncProgress, STARTGG_SYNC_LOCK } from '$lib/server/store';
import { flushPendingBracketMatches } from '$lib/server/startgg-reporter';
import { pushBracketSeeding, gql, EVENT_PHASES_QUERY, TOURNAMENT_QUERY, fetchPhaseGroups } from '$lib/server/startgg';
import { assignBracketSplit, getTournamentParticipants, updateParticipantEvents } from '$lib/server/startgg-admin';
import { syncSplitBracket } from '$lib/server/startgg-split';
import { isAllToMainMode } from '$lib/modes';
import { isAwaitingArrivals } from '$lib/server/swiss';
import { sendMessage } from '$lib/server/discord';

const SYNC_LOCK = STARTGG_SYNC_LOCK;

// Pushing a bracket and its queued results is a few dozen StartGG calls, and results
// keep being reported while it runs. Give it room instead of dying halfway.
export const config = { maxDuration: 300 };

/** GET — whether a sync is running right now, and the step it is on. */
export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
	const [running, progress] = await Promise.all([isLocked(SYNC_LOCK), getSyncProgress()]);
	return Response.json({ running, progress: running ? progress : null });
};

// One sync at a time. Any open brackets page may start one (see the dashboard), and two
// running together would both be moving players and reseeding the same StartGG brackets.
export const POST: RequestHandler = async (event) => {
	if (!event.locals.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
	// The TTL only matters if the function dies mid-sync; a normal run releases the lock.
	if (!(await acquireLock(SYNC_LOCK, 300))) {
		return Response.json({ error: 'A StartGG sync is already running', inProgress: true }, { status: 409 });
	}
	try {
		return await runSync(event);
	} finally {
		await setSyncProgress(null).catch(() => {});
		await releaseLock(SYNC_LOCK);
	}
};

const runSync = async ({ request }: Parameters<RequestHandler>[0]): Promise<Response> => {
	const body = await request.json().catch(() => ({}));
	const announceChannel = ((body as { announceChannel?: string }).announceChannel ?? '').trim();

	const tournament = await getActiveTournament();
	if (!tournament) return Response.json({ error: 'No active tournament' }, { status: 404 });
	if (tournament.phase !== 'brackets' && tournament.phase !== 'completed') {
		return Response.json({ error: 'Tournament is not in brackets phase' }, { status: 400 });
	}
	if (!tournament.brackets) {
		return Response.json({ error: 'No brackets generated' }, { status: 400 });
	}

	const isGauntlet = tournament.mode === 'gauntlet';
	const allPlayersToMain = isAllToMainMode(tournament.mode);

	if (!allPlayersToMain && !tournament.finalStandings) {
		return Response.json({ error: 'No final standings' }, { status: 400 });
	}

	const logs: string[] = [];
	const startedAt = Date.now();
	const log = (msg: string) => {
		logs.push(msg);
		console.log(`[split-done] ${msg}`);
		// Best effort: a dashboard reads this to show the sync is moving.
		setSyncProgress({ step: msg.trim(), startedAt, at: Date.now() }).catch(() => {});
	};

	// Step 1: Auto-assign players to bracket events on StartGG
	const swissEventId = tournament.startggEventId;
	let mainEventId = tournament.startggMainBracketEventId;
	let redEventId = tournament.startggRedemptionBracketEventId;
	const eventSlug = tournament.startggEventSlug;

	// A redemption bracket still being filled from main isn't pushed yet: StartGG needs
	// everyone in it before it can lay the bracket out.
	const redemptionFilling = isAwaitingArrivals(tournament.brackets.redemption);
	const hasAutoRedemption = allPlayersToMain && !!tournament.brackets.redemption && !redemptionFilling;
	let redemptionPushed = false;
	let mainPushed = false;

	// Auto-discover bracket events if not yet linked
	if (eventSlug && (!mainEventId || (!allPlayersToMain && !redEventId) || (hasAutoRedemption && !redEventId))) {
		const tournamentSlug = eventSlug.match(/tournament\/([^/]+)/)?.[1];
		if (tournamentSlug) {
			const tData = await gql<{ tournament: { events: { id: number; name: string; numEntrants: number }[] } }>(
				TOURNAMENT_QUERY, { slug: tournamentSlug }
			);
			const allEvents = tData?.tournament?.events ?? [];
			const otherEvents = allEvents.filter((e) => e.id !== swissEventId);
			if (!mainEventId) {
				const mainEvt = otherEvents.find((e) => /main/i.test(e.name));
				if (mainEvt) { mainEventId = mainEvt.id; tournament.startggMainBracketEventId = mainEvt.id; log(`Auto-linked main: ${mainEvt.name} (${mainEvt.id})`); }
			}
			if (!redEventId) {
				const redEvt = otherEvents.find((e) => /redemption/i.test(e.name));
				if (redEvt) { redEventId = redEvt.id; tournament.startggRedemptionBracketEventId = redEvt.id; log(`Auto-linked redemption: ${redEvt.name} (${redEvt.id})`); }
			}
			if (!mainEventId && !redEventId && otherEvents.length === 2) {
				const sorted = [...otherEvents].sort((a, b) => b.numEntrants - a.numEntrants);
				mainEventId = sorted[0].id; tournament.startggMainBracketEventId = sorted[0].id;
				redEventId = sorted[1].id; tournament.startggRedemptionBracketEventId = sorted[1].id;
				log(`Auto-linked by size: main=${sorted[0].name}, redemption=${sorted[1].name}`);
			}
		}
	}

	let splitResult = { mainOk: 0, redemptionOk: 0, failed: 0, errors: [] as string[] };

	// Once main is on StartGG there is nothing to redo for it. The later syncs of a night
	// are about redemption and the queue, and they run while sets are being reported.
	const mainAlreadyPushed = !!tournament.startggSync?.mainBracketPushed;
	if (allPlayersToMain) {
		// All-to-main modes: move ALL players to main bracket event
		if (swissEventId && mainEventId && eventSlug) {
			const tournamentSlug = eventSlug.match(/tournament\/([^/]+)/)?.[1];
			if (tournamentSlug) {
				const allTags = tournament.entrants.map((e) => e.gamerTag);
				if (mainAlreadyPushed) {
					log('Main bracket is already on StartGG');
					splitResult.mainOk = allTags.length;
				} else {
					log(`Assigning all ${allTags.length} players to Main bracket...`);
					splitResult = await assignBracketSplit(
						tournamentSlug, swissEventId, mainEventId,
						redEventId ?? mainEventId,
						allTags, [], log, true
					);
				}

				// If redemption bracket exists, add eliminated players to redemption event
				if (hasAutoRedemption && redEventId) {
					const redemptionBracket = tournament.brackets.redemption!;
					const entrantMap = new Map(tournament.entrants.map((e) => [e.id, e]));
					const redTags = new Set(
						redemptionBracket.players
							.map((p) => entrantMap.get(p.entrantId)?.gamerTag?.toLowerCase())
							.filter((t): t is string => !!t)
					);
					log(`Adding ${redTags.size} eliminated players to Redemption event...`);

					const redPhaseData = await gql<{ event: { phases: { id: number }[] } }>(
						EVENT_PHASES_QUERY, { eventId: redEventId }
					);
					const redPhaseId = redPhaseData?.event?.phases?.[0]?.id;

					const participants = await getTournamentParticipants(tournamentSlug);
					let redOk = 0;
					const toAdd = participants.filter((p) => {
						const ptag = p.playerGamerTag?.toLowerCase() ?? p.gamerTag.toLowerCase();
						if (!redTags.has(p.gamerTag.toLowerCase()) && !redTags.has(ptag)) return false;
						if (p.currentEventIds.includes(redEventId!)) { redOk++; return false; }
						return true;
					});
					// A few at a time: one by one is most of what makes this sync slow.
					for (let i = 0; i < toAdd.length; i += 4) {
						await Promise.all(toAdd.slice(i, i + 4).map(async (p) => {
							const newEvents = [...new Set([...p.currentEventIds, redEventId!])];
							const phaseDests = redPhaseId ? [{ eventId: redEventId!, phaseId: redPhaseId }] : [];
							const result = await updateParticipantEvents(p.participantId, newEvents, phaseDests);
							if (result.ok) redOk++;
							else { splitResult.failed++; log(`  ✗ ${p.gamerTag}: ${result.error}`); }
						}));
						log(`  ${Math.min(i + 4, toAdd.length)}/${toAdd.length} players added to Redemption`);
					}
					splitResult.redemptionOk = redOk;
				}
			}
		} else {
			log('Skipping auto-assign: missing event IDs');
		}
	} else {
		// Default: split players into main and redemption
		if (swissEventId && mainEventId && redEventId && eventSlug && tournament.finalStandings) {
			const tournamentSlug = eventSlug.match(/tournament\/([^/]+)/)?.[1];
			if (tournamentSlug) {
				const entrantMap = new Map(tournament.entrants.map((e) => [e.id, e]));
				const mainTags = tournament.finalStandings
					.filter((s) => s.bracket === 'main')
					.map((s) => entrantMap.get(s.entrantId)?.gamerTag ?? '')
					.filter(Boolean);
				const redTags = tournament.finalStandings
					.filter((s) => s.bracket === 'redemption')
					.map((s) => entrantMap.get(s.entrantId)?.gamerTag ?? '')
					.filter(Boolean);
				log(`Assigning ${mainTags.length} players to Main, ${redTags.length} to Redemption...`);
				splitResult = await assignBracketSplit(
					tournamentSlug, swissEventId, mainEventId, redEventId, mainTags, redTags, log
				);
			}
		} else {
			log('Skipping auto-assign: missing event IDs');
		}
	}

	// Step 2: Push bracket seeding + trigger conversion
	let swissPgId = tournament.startggPhase1Groups?.[0]?.id;
	if (!swissPgId && eventSlug) {
		const swissPhaseData = await gql<{ event: { phases: { id: number }[] } }>(
			EVENT_PHASES_QUERY, { eventId: swissEventId }
		);
		const swissPhaseId = swissPhaseData?.event?.phases?.[0]?.id;
		if (swissPhaseId) {
			const groups = await fetchPhaseGroups(swissPhaseId).catch(() => []);
			if (groups.length) {
				swissPgId = groups[0].id;
				tournament.startggPhase1Groups = groups.map((g) => ({ ...g, phaseId: swissPhaseId, roundNumber: 1 }));
				log(`Resolved Swiss phase group: ${swissPgId}`);
			}
		}
	}
	if (!swissPgId) log('WARNING: Could not resolve Swiss phase group — seeding will not be pushed');
	const bracketEntrantMap = new Map(tournament.entrants.map((e) => [e.id, e]));
	const splitSyncErrors: string[] = [];
	// Build startggEntrantId → gamerTag map for fallback matching in pushBracketSeeding
	// (needed when Swiss PG is empty, e.g. gauntlet mode)
	const entrantGamerTags = new Map<number, string>();
	for (const ent of tournament.entrants) {
		if (ent.startggEntrantId && ent.gamerTag) {
			entrantGamerTags.set(ent.startggEntrantId, ent.gamerTag);
		}
	}
	for (const [bName, bEventId] of [
		['main', mainEventId] as const,
		['redemption', redEventId] as const
	]) {
		if (!bEventId || !tournament.brackets) continue;
		const bracket = tournament.brackets[bName];
		if (!bracket) continue;
		if (bName === 'main' && mainAlreadyPushed) continue;
		if (bName === 'redemption' && redemptionFilling) {
			log('Redemption is still filling from main; it goes to StartGG once everyone is in');
			continue;
		}
		if (bName === 'redemption' && bracket.arrivals && !bracket.winnersCount) redemptionPushed = true;
		if (bracket.winnersCount) {
			// Split start: sides and seeding go together, and the seed numbers depend on
			// where StartGG seats each seed once the sides are set.
			const result = await syncSplitBracket(bEventId, bracket, tournament.entrants, log)
				.catch((e) => ({ ok: false as const, error: String(e) }));
			if (!result.ok) {
				log(`${bName} bracket sync failed: ${result.error}`);
				splitSyncErrors.push(`${bName}: ${result.error}`);
			} else if (bName === 'redemption') {
				redemptionPushed = true;
			} else {
				mainPushed = true;
			}
			continue;
		}
		if (!swissPgId) continue;
		try {
			const epData = await gql<{ event: { phases: { id: number; name: string }[] } }>(
				EVENT_PHASES_QUERY, { eventId: bEventId }
			);
			const bracketPhase = epData?.event?.phases?.[0];
			if (!bracketPhase) continue;
			const bGroups = await fetchPhaseGroups(bracketPhase.id).catch(() => []);
			if (!bGroups.length) continue;
			const bPgId = bGroups[0].id;

			const rankedSwissEntrantIds = bracket.players
				.sort((a, b) => a.seed - b.seed)
				.map((p) => bracketEntrantMap.get(p.entrantId)?.startggEntrantId)
				.filter((id): id is number => id !== undefined);
			if (rankedSwissEntrantIds.length) {
				const result = await pushBracketSeeding(bracketPhase.id, bPgId, rankedSwissEntrantIds, swissPgId, entrantGamerTags)
					.catch((e) => ({ ok: false as const, error: String(e) }));
				if (result.ok) {
					log(`Pushed ${bName} bracket seeding`);
				} else {
					log(`${bName} bracket seeding failed: ${result.error}`);
				}
			}
		} catch (e) {
			log(`${bName} bracket error: ${e}`);
		}
	}

	// A split-start bracket that StartGG hasn't laid out the way the hub has can't take
	// reports: they are matched by player pair. Leave them queued so the TO can re-run.
	if (splitSyncErrors.length) {
		const latest = await getActiveTournament();
		if (latest) {
			latest.startggMainBracketEventId = tournament.startggMainBracketEventId;
			latest.startggRedemptionBracketEventId = tournament.startggRedemptionBracketEventId;
			await saveTournament(latest);
		}
		return Response.json({
			ok: false,
			error: `StartGG bracket sync failed (${splitSyncErrors.join('; ')}). Results stay queued; fix and sync again.`,
			logs
		}, { status: 502 });
	}

	// Step 3: Flush pending bracket reports
	const holdRedemption = !!tournament.startggSync?.redemptionHeld && !redemptionPushed;
	const { reported, failed, flushedIds } = await flushPendingBracketMatches(tournament, log, holdRedemption);

	// Step 4: Optionally announce bracket start to Discord.
	if (announceChannel) {
		const CHANNEL_IDS: Record<string, string> = {
			'general':        '1066863005591162961',
			'announcements':  '1066863301885173800',
			'talk-to-balrog': '1317322917129879562'
		};
		const channelId = CHANNEL_IDS[announceChannel] ?? announceChannel;
		const appUrl = (env as Record<string, string | undefined>)['APP_URL']
			? `https://${(env as Record<string, string | undefined>)['APP_URL']}`
			: '';
		const tSlugMatch = eventSlug?.match(/^(tournament\/[^/]+)/);
		const tournamentUrl = tSlugMatch ? `https://start.gg/${tSlugMatch[1]}` : '';
		const lines = ['🏆 Brackets are starting!'];
		if (tournamentUrl) lines.push(`Bracket on StartGG: ${tournamentUrl}`);
		if (appUrl) lines.push(`MSV Hub live: ${appUrl}/live/${tournament.slug}`);
		await sendMessage(channelId, lines.join('\n')).catch(() => { /* best-effort */ });
	}

	// Concurrency-safe save: reload from Redis and merge bracket match results.
	// The sync takes a long time (many API calls); matches may have been reported
	// concurrently via the bracket PATCH endpoint. Without merging, we'd overwrite them.
	const fresh = await getActiveTournament();
	if (fresh?.brackets) {
		for (const bn of ['main', 'redemption'] as const) {
			const ourBracket = tournament.brackets?.[bn];
			const freshBracket = fresh.brackets[bn];
			if (!ourBracket || !freshBracket) continue;
			for (let i = 0; i < freshBracket.matches.length; i++) {
				const fm = freshBracket.matches[i];
				const om = ourBracket.matches.find((m) => m.id === fm.id);
				if (!om) continue;
				// Keep whichever has a winner (prefer fresh = concurrently reported)
				if (fm.winnerId) continue;
				if (om.winnerId) { freshBracket.matches[i] = om; continue; }
				// Merge player slots individually to avoid overwriting concurrent advancement
				if (om.topPlayerId && !fm.topPlayerId) fm.topPlayerId = om.topPlayerId;
				if (om.bottomPlayerId && !fm.bottomPlayerId) fm.bottomPlayerId = om.bottomPlayerId;
			}
		}
		// Carry over sync state and metadata from our run.
		// Our pending IDs are authoritative (flush removed successful ones).
		// Only add IDs from fresh that are genuinely new (added by concurrent
		// PATCH requests AFTER our flush ran — not ones we already processed).
		if (!fresh.startggSync) {
			fresh.startggSync = { splitConfirmed: true, pendingBracketMatchIds: [], errors: [] };
		} else {
			fresh.startggSync.splitConfirmed = true;
			const attempted = new Set(flushedIds);
			const ourPostFlush = tournament.startggSync?.pendingBracketMatchIds ?? [];
			const result = new Set(ourPostFlush);
			for (const id of fresh.startggSync.pendingBracketMatchIds) {
				if (!attempted.has(id)) result.add(id);
			}
			fresh.startggSync.pendingBracketMatchIds = [...result];
			fresh.startggSync.errors = tournament.startggSync?.errors ?? [];
		}
		// Redemption results flow again once its bracket has been pushed, unless someone
		// was seated in it while this ran (then it is pushed on the next sync).
		if (redemptionPushed && !isAwaitingArrivals(fresh.brackets.redemption)) fresh.startggSync.redemptionHeld = false;
		if (mainPushed) fresh.startggSync.mainBracketPushed = true;
		fresh.startggMainBracketEventId = tournament.startggMainBracketEventId;
		fresh.startggRedemptionBracketEventId = tournament.startggRedemptionBracketEventId;
		fresh.startggPhase1Groups = tournament.startggPhase1Groups;
		await saveTournament(fresh);
	} else {
		if (!tournament.startggSync) {
			tournament.startggSync = { splitConfirmed: true, pendingBracketMatchIds: [], errors: [] };
		} else {
			tournament.startggSync.splitConfirmed = true;
		}
		if (redemptionPushed) tournament.startggSync.redemptionHeld = false;
		if (mainPushed) tournament.startggSync.mainBracketPushed = true;
		await saveTournament(tournament);
	}

	return Response.json({
		ok: true,
		splitConfirmed: true,
		split: splitResult,
		reported,
		failed,
		logs,
		errors: tournament.startggSync?.errors ?? []
	});
};

export const DELETE: RequestHandler = async ({ locals }) => {
	if (!locals.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

	const tournament = await getActiveTournament();
	if (!tournament) return Response.json({ error: 'No active tournament' }, { status: 404 });

	if (tournament.startggSync) {
		tournament.startggSync.errors = [];
	}
	await saveTournament(tournament);
	return Response.json({ ok: true });
};
