import type { RequestHandler } from './$types';
import {
	getActiveTournament, getLastDeletedSlug, listSnapshots, latestSnapshotMeta, getSnapshot, snapshotTournament, saveTournament,
	acquireLock, releaseLock, STARTGG_SYNC_LOCK
} from '$lib/server/store';
import { describeUndo, undoEffectLines, keepStartggState } from '$lib/undo';
import { logRiskyAction } from '$lib/server/action-log';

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
	if (preview) return Response.json({ lines: current ? undoEffectLines(describeUndo(current, snap)) : [] });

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
		await saveTournament(now ? keepStartggState(snap, now) : snap);
	} finally {
		await releaseLock(STARTGG_SYNC_LOCK);
	}
	const when = new Date(ts).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Vancouver' });
	await logRiskyAction(locals.user.email, `Undo (back to ${when})`, snap.name);
	return Response.json({ ok: true });
};
