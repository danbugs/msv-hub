import type { RequestHandler } from './$types';
import {
	getActiveTournament, getLastDeletedSlug, listSnapshots, latestSnapshotMeta, getSnapshot, snapshotTournament, saveTournament,
	acquireLock, releaseLock, STARTGG_SYNC_LOCK
} from '$lib/server/store';
import { describeUndo, undoEffectLines, keepStartggState } from '$lib/undo';
import { logRiskyAction } from '$lib/server/action-log';
import { carryResultsForward } from '$lib/server/undo-carry';
import type { TournamentState } from '$lib/types/tournament';

/**
 * The undo point, with StartGG's side as it is now and every result entered since carried
 * over. A carried bracket result still waiting for StartGG stays in the queue to be sent.
 */
function restoreKeepingResults(snap: TournamentState, now: TournamentState): TournamentState {
	const { state, landed } = carryResultsForward(keepStartggState(snap, now), now);
	const sync = state.startggSync;
	if (sync && now.startggSync) {
		// Still waiting for StartGG before the undo: still waiting after it, on the set it landed on.
		for (const key of now.startggSync.pendingBracketMatchIds) {
			const to = landed.get(key);
			if (to && !sync.pendingBracketMatchIds.includes(to)) sync.pendingBracketMatchIds.push(to);
		}
		// A carried result StartGG refused (and so never queued) keeps its error showing, or
		// StartGG would quietly lack it.
		for (const e of now.startggSync.errors) {
			const bracket = e.matchId.split('-')[0];
			const to = landed.get(`${bracket}:${e.matchId}`)?.slice(bracket.length + 1);
			if (to && !sync.errors.some((x) => x.matchId === to)) sync.errors.push({ ...e, matchId: to });
		}
	}
	return state;
}

/**
 * GET — snapshots for the active tournament, or the last deleted one if none is active.
 * GET ?latest — only the newest one (the Undo bar asks after every result).
 */
export const GET: RequestHandler = async ({ locals, url }) => {
	if (!locals.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

	const active = await getActiveTournament();
	const slug = active?.slug ?? (await getLastDeletedSlug());
	if (!slug) return Response.json({ slug: null, deleted: false, snapshots: [] });
	if (url.searchParams.has('latest')) {
		const newest = await latestSnapshotMeta(slug);
		return Response.json({ slug, deleted: !active, snapshots: newest ? [newest] : [] });
	}
	return Response.json({ slug, deleted: !active, snapshots: await listSnapshots(slug) });
};

/**
 * POST { slug, ts } — restore a snapshot as the active tournament.
 * POST { slug, ts, preview: true } — say what restoring would throw away, change nothing.
 */
export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

	const { slug, ts, preview } = (await request.json()) as { slug?: string; ts?: number; preview?: boolean };
	if (!slug || typeof ts !== 'number') return Response.json({ error: 'slug and ts are required' }, { status: 400 });

	const snap = await getSnapshot(slug, ts);
	if (!snap) return Response.json({ error: 'Snapshot not found (they expire after 7 days)' }, { status: 404 });

	const current = await getActiveTournament();
	// Another tournament has started since: restoring would replace it, which an undo must never do.
	if (current && current.slug !== slug) {
		return Response.json({ error: `That undo point belongs to ${snap.name}, not the tournament running now (${current.name}).` }, { status: 409 });
	}
	if (preview) {
		if (!current) return Response.json({ lines: [] });
		const { state: after, kept, lost } = carryResultsForward(keepStartggState(snap, current), current);
		// Compared with what the undo really leaves, so a phase the carry finishes again or a
		// fix the undo reverts is described as it will be.
		const effect = describeUndo(current, after);
		const lines = undoEffectLines({ ...effect, resultsLost: 0 });
		if (kept) lines.push(`${kept} result${kept === 1 ? '' : 's'} entered since then will be kept.`);
		if (effect.resultsLost) {
			const n = effect.resultsLost;
			lines.push(`${n} result${n === 1 ? '' : 's'} will go back to how ${n === 1 ? 'it was' : 'they were'} then${lost.length ? ` (${lost.join(', ')})` : ''}. Re-enter any that were right.`);
		}
		return Response.json({ lines });
	}

	// A running StartGG sync saves the tournament it read when it started, which would
	// quietly put back everything this undo removes.
	// Holding the sync's own lock also keeps a new sync from starting mid-restore.
	if (!(await acquireLock(STARTGG_SYNC_LOCK, 30))) {
		return Response.json({ error: 'A StartGG sync is running. Try Undo again once it has finished.' }, { status: 409 });
	}
	try {
		// Re-read under the lock: what StartGG has may have changed since the check above.
		const now = await getActiveTournament();
		// Snapshot the current state first so the restore itself can be undone.
		if (now) await snapshotTournament(now, 'Before undo', locals.user.email);
		await saveTournament(now ? restoreKeepingResults(snap, now) : snap);
	} finally {
		await releaseLock(STARTGG_SYNC_LOCK);
	}
	const when = new Date(ts).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Vancouver' });
	await logRiskyAction(locals.user.email, `Undo (back to ${when})`, snap.name);
	return Response.json({ ok: true });
};
