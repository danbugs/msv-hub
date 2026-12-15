<script lang="ts">
	/**
	 * One-click Undo for the last risky action (a sync, reset, round start or result fix).
	 * The hub saves a copy of the tournament before each of those; this offers the newest
	 * copy, says what going back would throw away, and restores it. StartGG is not touched.
	 */
	interface SnapshotMeta { ts: number; reason: string; by?: string }

	let { version, onRestored }: { version?: number; onRestored: () => void | Promise<void> } = $props();

	// Older undo points are still on the dashboard's Undo history; here only the fresh one.
	const FRESH_MS = 6 * 60 * 60 * 1000;

	let slug = $state<string | null>(null);
	let latest = $state<SnapshotMeta | null>(null);
	let busy = $state(false);
	let message = $state('');

	async function load() {
		const res = await fetch('/api/tournament/snapshots?latest').catch(() => null);
		if (!res?.ok) return;
		const data = (await res.json()) as { slug: string | null; deleted: boolean; snapshots: SnapshotMeta[] };
		const newest = data.snapshots[0];
		slug = data.slug;
		latest = !data.deleted && newest && Date.now() - newest.ts < FRESH_MS ? newest : null;
	}

	// Reload whenever the tournament changes: every risky action saves a new undo point.
	$effect(() => {
		void version;
		load();
	});

	const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
	/** "Before Swiss sync from StartGG" reads as the action that was taken: "Swiss sync from StartGG". */
	const actionOf = (reason: string) => reason.replace(/^Before /, '');

	async function undo() {
		if (!latest || !slug || busy) return;
		busy = true;
		message = '';
		const target = latest;
		const body = { slug, ts: target.ts };
		const preview = await fetch('/api/tournament/snapshots', {
			method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, preview: true })
		}).catch(() => null);
		const p = preview ? await preview.json().catch(() => ({})) : { error: 'Could not reach the hub' };
		if (!preview?.ok) { message = p.error ?? 'Could not check the undo'; busy = false; return; }
		const lines: string[] = p.lines ?? [];
		const ok = confirm(
			`Undo "${actionOf(target.reason)}" and go back to ${time(target.ts)}?\n\n` +
			(lines.length ? lines.map((l) => `• ${l}`).join('\n') + '\n\n' : 'Nothing entered since then is lost.\n\n') +
			'This rolls back MSV Hub only; StartGG is not changed. You can undo this undo the same way.'
		);
		if (!ok) { busy = false; return; }
		const res = await fetch('/api/tournament/snapshots', {
			method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
		}).catch(() => null);
		if (res?.ok) {
			message = `Back to ${time(target.ts)}.`;
			await onRestored();
			await load();
		} else {
			message = (res ? (await res.json().catch(() => ({}))).error : null) ?? 'Undo failed';
		}
		busy = false;
	}
</script>

{#if latest || message}
	<div class="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border bg-card/50 px-3 py-2 text-xs text-muted-foreground">
		{#if latest}
			<span class="min-w-0 truncate">
				Last undo point: <span class="text-foreground">{actionOf(latest.reason)}</span>
				· {time(latest.ts)}{#if latest.by} · {latest.by.split('@')[0]}{/if}
			</span>
			<button onclick={undo} disabled={busy}
				class="shrink-0 rounded border border-border px-2 py-0.5 font-medium text-foreground hover:border-primary hover:text-primary disabled:opacity-50">
				{busy ? 'Undoing…' : 'Undo'}
			</button>
		{/if}
		{#if message}<span class="text-foreground">{message}</span>{/if}
		<a href="/dashboard" class="ml-auto shrink-0 hover:text-primary">All undo points ↗</a>
	</div>
{/if}
