<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { goto } from '$app/navigation';
	import type { TournamentMode } from '$lib/types/tournament';
	import { isShortSwissMode, modeLabel } from '$lib/modes';

	// ── Config ──
	let mode = $state<'micro' | 'macro'>('micro');
	let targetNumber = $state('');
	let seasonStart = $state('');
	let microEnd = $state('');
	let macros = $state('');
	let avoidEvents = $state('');
	let jitter = $state('5');
	let seed = $state('');
	let leagueSeasons = $state<{ id: number; name: string }[]>([]);
	let leagueSeasonId = $state('');

	// ── State ──
	let loading = $state(false);
	let error = $state('');
	let liveLogs = $state<string[]>([]);
	let currentStep = $state(1);
	let startingSwiss = $state(false);
	let numStations = $state('16');
	let swissRounds = $state('');  // empty = auto (calculated from player count + stations)
	let eventUrl = $state('');
	let loadingEvent = $state(false);
	let tournamentMode = $state<TournamentMode>('default');
	let showModeInfo = $state(false);
	let quickPreview = $state<{ seedNum: number; gamerTag: string; playerId?: number; elo: number; jitteredElo: number; isNewcomer: boolean }[] | null>(null);
	let loadingPreview = $state(false);

	// Bracket collision predictions
	interface BracketCollision { seed1: number; seed2: number; tag1: string; tag2: string; round: string; bracket: string; event: string; count?: number; isRegional?: boolean }
	let bracketCollisions = $state<BracketCollision[]>([]);
	let loadingCollisions = $state(false);

	let fixingCollisions = $state(false);
	let fixAttempted = $state(false);
	let lastSwaps = $state<{ from: string; to: string; fromSeed: number; toSeed: number; reason?: string }[]>([]);

	async function fetchBracketCollisions(entrants: { seedNum: number; gamerTag: string; playerId?: number }[]) {
		loadingCollisions = true;
		fixAttempted = false;
		const res = await fetch('/api/tournament/bracket-collisions', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ entrants, mode: tournamentMode })
		});
		if (res.ok) {
			const data = await res.json();
			bracketCollisions = data.collisions;
		}
		loadingCollisions = false;
	}

	async function fixBracketCollisions(entrants: { seedNum: number; gamerTag: string; playerId?: number }[], target: 'quick' | 'seeder') {
		fixingCollisions = true;
		fixAttempted = true;
		const res = await fetch('/api/tournament/bracket-collisions', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ entrants, fix: true, mode: tournamentMode })
		});
		if (res.ok) {
			const data = await res.json();
			bracketCollisions = data.collisions;
			lastSwaps = data.swaps ?? [];
			if (data.fixedEntrants) {
				if (target === 'quick' && quickPreview) {
					quickPreview = data.fixedEntrants.map((e: { seedNum: number; gamerTag: string; playerId?: number }) => {
						const orig = quickPreview!.find(q => q.gamerTag === e.gamerTag);
						return { ...e, elo: orig?.elo ?? 0, jitteredElo: orig?.jitteredElo ?? 0, isNewcomer: orig?.isNewcomer ?? false };
					});
				} else if (target === 'seeder' && result) {
					result = {
						...result,
						entrants: data.fixedEntrants.map((e: { seedNum: number; gamerTag: string; playerId?: number }) => {
							const orig = result!.entrants.find(r => r.gamerTag === e.gamerTag);
							return { ...e, elo: orig?.elo ?? 0, jitteredElo: orig?.jitteredElo ?? 0, isNewcomer: orig?.isNewcomer ?? false, isNew: orig?.isNew };
						})
					};
				}
			}
		}
		fixingCollisions = false;
	}

	function findCollision(tag1: string, tag2: string): BracketCollision | undefined {
		return bracketCollisions.find((c) =>
			(c.tag1 === tag1 && c.tag2 === tag2) || (c.tag1 === tag2 && c.tag2 === tag1)
		);
	}

	// Drag state
	let dragIdx = $state<number | null>(null);
	let dragOverIdx = $state<number | null>(null);

	// Touch drag state
	let touchDragIdx = $state<number | null>(null);
	let touchPendingIdx: number | null = null;
	let touchStartY = 0;
	let touchHoldTimer: ReturnType<typeof setTimeout> | null = null;
	let touchClone: HTMLElement | null = null;
	let touchRow: HTMLElement | null = null;
	let tableBody: HTMLElement | null = null;
	let scrollRaf: number | null = null;
	let lastTouchY = 0;
	let touchActive = false;
	const SCROLL_EDGE = 60;
	const SCROLL_SPEED = 8;

	let abortController: AbortController | null = null;
	let result = $state<{
		entrants: { seedNum: number; gamerTag: string; elo: number; jitteredElo: number; isNewcomer: boolean; playerId?: number; isNew?: boolean }[];
		pairings: { top: { seedNum: number; gamerTag: string; playerId?: number }; bottom: { seedNum: number; gamerTag: string; playerId?: number } }[];
		unresolvedCollisions: { top: { gamerTag: string }; bottom: { gamerTag: string } }[];
		avoidPairs: string[];
		targetSlug: string;
		logs: string[];
		/** Reseeded for subs: the seating already done was kept. */
		partial?: boolean;
		dropped?: { gamerTag: string }[];
	} | null>(null);

	onMount(async () => {
		const [tourneyRes, seasonsRes] = await Promise.all([
			fetch('/api/tournament'),
			fetch('/api/league/seasons')
		]);
		if (tourneyRes.ok) {
			const t = await tourneyRes.json();
			if (t?.startggEventSlug) { eventUrl = t.startggEventSlug; }
		}
		if (!eventUrl) {
			const cfgRes = await fetch('/api/discord/config');
			if (cfgRes.ok) {
				const cfg = await cfgRes.json();
				if (cfg?.eventSlug) eventUrl = cfg.eventSlug;
			}
		}
		if (seasonsRes.ok) {
			leagueSeasons = await seasonsRes.json();
			const allTime = leagueSeasons.find((s) => /all.?time/i.test(s.name));
			if (allTime) leagueSeasonId = String(allTime.id);
			else if (leagueSeasons.length) leagueSeasonId = String(leagueSeasons[0].id);
		}
	});

	function onTargetChange(val: string) {
		targetNumber = val;
		if (val) {
			const n = Number(val);
			if (n > 10) seasonStart = String(n - 10);
		}
	}

	function cancelSeeder() { abortController?.abort(); abortController = null; loading = false; }
	onDestroy(() => { abortController?.abort(); handleDocTouchEnd(); });

	async function runSeeder(partial = false) {
		loading = true; error = ''; result = null; liveLogs = [];
		// Auto-set seasonStart if not manually set
		if (!seasonStart && targetNumber) {
			const n = Number(targetNumber);
			seasonStart = String(n > 10 ? n - 10 : 1);
		}
		abortController = new AbortController();
		const signal = abortController.signal;
		let res: Response;
		try {
			res = await fetch('/api/seeder', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					mode, targetNumber, seasonStart,
					microEnd: microEnd || undefined, macros: macros || undefined,
					avoidEvents: avoidEvents || undefined, jitter: jitter || 5,
					seed: seed || undefined, apply: false,
					leagueSeasonId: leagueSeasonId || undefined,
					partial
				}),
				signal
			});
		} catch (err) {
			if (signal.aborted) return;
			loading = false; error = err instanceof Error ? err.message : 'Network error'; return;
		}
		if (!res.ok || !res.body) {
			loading = false;
			try { const body = await res.json(); error = body.error ?? 'Something went wrong'; }
			catch { error = `HTTP ${res.status}`; }
			return;
		}
		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let buffer = '';
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				const lines = buffer.split('\n');
				buffer = lines.pop() ?? '';
				let eventType = '';
				for (const line of lines) {
					if (line.startsWith('event: ')) eventType = line.slice(7);
					else if (line.startsWith('data: ')) {
						const data = JSON.parse(line.slice(6));
						if (eventType === 'log') liveLogs = [...liveLogs, data.message];
						else if (eventType === 'result') result = data;
						else if (eventType === 'error') error = data.error;
					}
				}
			}
		} catch (err) { if (signal.aborted) return; throw err; }
		loading = false; abortController = null;
		if (result) {
			currentStep = 2;
		}
	}

	// ── Drag & drop reorder ──
	function onDragStart(idx: number) { dragIdx = idx; }
	function onDragOver(idx: number, e: DragEvent) { e.preventDefault(); dragOverIdx = idx; }
	function onDragLeave() { dragOverIdx = null; }
	function onDrop(targetIdx: number) {
		if (dragIdx === null || dragIdx === targetIdx || !result) { dragIdx = null; dragOverIdx = null; return; }
		const e = [...result.entrants];
		const [moved] = e.splice(dragIdx, 1);
		e.splice(targetIdx, 0, moved);
		e.forEach((ent, i) => ent.seedNum = i + 1);
		result = { ...result, entrants: e };
		lastSwaps = [];
		dragIdx = null; dragOverIdx = null;
	}
	function onDragEnd() { dragIdx = null; dragOverIdx = null; }

	// ── Touch reorder (mobile, long-press to drag) ──
	function preventTouchScroll(e: TouchEvent) {
		if (touchActive) e.preventDefault();
	}

	function handleDocTouchMove(e: TouchEvent) {
		const y = e.touches[0].clientY;
		if (touchDragIdx === null) {
			if (touchHoldTimer && Math.abs(y - touchStartY) > 10) {
				clearTimeout(touchHoldTimer);
				touchHoldTimer = null;
				touchPendingIdx = null;
			}
			return;
		}
		lastTouchY = y;
		if (scrollRaf === null) scrollRaf = requestAnimationFrame(autoScrollLoop);
	}

	function handleDocTouchEnd() {
		if (touchHoldTimer) { clearTimeout(touchHoldTimer); touchHoldTimer = null; }
		if (scrollRaf !== null) { cancelAnimationFrame(scrollRaf); scrollRaf = null; }
		if (touchDragIdx !== null && dragOverIdx !== null) {
			onDrop(dragOverIdx);
		}
		touchDragIdx = null;
		touchPendingIdx = null;
		touchRow = null;
		dragIdx = null;
		dragOverIdx = null;
		if (touchClone) { touchClone.remove(); touchClone = null; }
		if (touchActive) {
			touchActive = false;
			document.removeEventListener('touchmove', preventTouchScroll);
			document.removeEventListener('touchmove', handleDocTouchMove);
			document.removeEventListener('touchend', handleDocTouchEnd);
			document.removeEventListener('touchcancel', handleDocTouchEnd);
		}
	}

	function activateTouchDrag() {
		if (touchPendingIdx === null || !touchRow) return;
		touchDragIdx = touchPendingIdx;
		dragIdx = touchPendingIdx;
		touchActive = true;
		touchClone = touchRow.cloneNode(true) as HTMLElement;
		const rect = touchRow.getBoundingClientRect();
		touchClone.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;opacity:0.85;z-index:50;pointer-events:none;background:var(--color-card, #1a1a2e);`;
		document.body.appendChild(touchClone);
		document.addEventListener('touchmove', preventTouchScroll, { passive: false });
		document.addEventListener('touchmove', handleDocTouchMove);
		document.addEventListener('touchend', handleDocTouchEnd);
		document.addEventListener('touchcancel', handleDocTouchEnd);
	}

	function findClosestRow(y: number): number | null {
		if (!tableBody) return null;
		const rows = Array.from(tableBody.children) as HTMLElement[];
		let closest: number | null = null;
		let minDist = Infinity;
		for (let i = 0; i < rows.length; i++) {
			if (i === touchDragIdx) continue;
			const r = rows[i].getBoundingClientRect();
			const mid = (r.top + r.bottom) / 2;
			const d = Math.abs(y - mid);
			if (d < minDist) { minDist = d; closest = i; }
		}
		return closest;
	}

	function autoScrollLoop() {
		const y = lastTouchY;
		const vh = window.innerHeight;
		if (y < SCROLL_EDGE) {
			window.scrollBy(0, -SCROLL_SPEED);
		} else if (y > vh - SCROLL_EDGE) {
			window.scrollBy(0, SCROLL_SPEED);
		}
		if (touchClone) touchClone.style.top = `${y - 20}px`;
		dragOverIdx = findClosestRow(y);
		scrollRaf = requestAnimationFrame(autoScrollLoop);
	}

	function onTouchStart(idx: number, e: TouchEvent) {
		touchPendingIdx = idx;
		touchStartY = e.touches[0].clientY;
		touchRow = e.currentTarget as HTMLElement;
		touchHoldTimer = setTimeout(activateTouchDrag, 300);
	}

	function computePairings(entrants: NonNullable<typeof result>['entrants']) {
		const n = entrants.length;
		const pairings = [];
		// Only Macro (gauntlet) opens straight into a bracket. Every other mode opens with a
		// Swiss round, which pairs seed i with seed i + half (#160 showed bracket pairs here).
		const useBracketPairing = tournamentMode === 'gauntlet';

		if (useBracketPairing) {
			// DE bracket pairing: seed 1 vs N, seed 2 vs N-1, etc.
			const half = Math.floor(n / 2);
			for (let i = 0; i < half; i++) {
				const j = n - 1 - i;
				pairings.push({
					top: { seedNum: entrants[i].seedNum, gamerTag: entrants[i].gamerTag, playerId: entrants[i].playerId },
					bottom: { seedNum: entrants[j].seedNum, gamerTag: entrants[j].gamerTag, playerId: entrants[j].playerId }
				});
			}
		} else if (n % 2 === 1) {
			const half = (n + 1) / 2;
			for (let i = 0; i < half - 1; i++) {
				pairings.push({
					top: { seedNum: entrants[i].seedNum, gamerTag: entrants[i].gamerTag, playerId: entrants[i].playerId },
					bottom: { seedNum: entrants[i + half].seedNum, gamerTag: entrants[i + half].gamerTag, playerId: entrants[i + half].playerId }
				});
			}
		} else {
			const half = n / 2;
			for (let i = 0; i < half; i++) {
				pairings.push({
					top: { seedNum: entrants[i].seedNum, gamerTag: entrants[i].gamerTag, playerId: entrants[i].playerId },
					bottom: { seedNum: entrants[i + half].seedNum, gamerTag: entrants[i + half].gamerTag, playerId: entrants[i + half].playerId }
				});
			}
		}
		return pairings;
	}

	let displayPairings = $derived.by(() => {
		if (!result) return [];
		return computePairings(result.entrants);
	});

	/** Check if a pairing is a rematch from last week using the full avoidance set */
	function isCollision(topPlayerId: number | undefined, bottomPlayerId: number | undefined): boolean {
		if (!result?.avoidPairs?.length || !topPlayerId || !bottomPlayerId) return false;
		const k1 = `${Math.min(topPlayerId, bottomPlayerId)}:${Math.max(topPlayerId, bottomPlayerId)}`;
		return result.avoidPairs.includes(k1);
	}

	/** Count current collisions in pairings */
	let collisionCount = $derived.by(() => {
		if (!result) return 0;
		return displayPairings.filter((p) => isCollision(p.top.playerId, p.bottom.playerId)).length;
	});

	let quickPairings = $derived.by(() => {
		if (!quickPreview) return [];
		return computePairings(quickPreview);
	});

	// Drag handlers for quick preview
	let qDragIdx = $state<number | null>(null);
	let qDragOverIdx = $state<number | null>(null);

	function onQDragStart(idx: number) { qDragIdx = idx; }
	function onQDragOver(idx: number, e: DragEvent) { e.preventDefault(); qDragOverIdx = idx; }
	function onQDragLeave() { qDragOverIdx = null; }
	function onQDrop(targetIdx: number) {
		if (qDragIdx === null || qDragIdx === targetIdx || !quickPreview) { qDragIdx = null; qDragOverIdx = null; return; }
		const e = [...quickPreview];
		const [moved] = e.splice(qDragIdx, 1);
		e.splice(targetIdx, 0, moved);
		e.forEach((ent, i) => ent.seedNum = i + 1);
		quickPreview = e;
		lastSwaps = [];
		qDragIdx = null; qDragOverIdx = null;
	}
	function onQDragEnd() { qDragIdx = null; qDragOverIdx = null; }

	// Touch drag for quick preview
	let qTouchDragIdx = $state<number | null>(null);
	let qTouchPendingIdx: number | null = null;
	let qTouchStartY = 0;
	let qTouchHoldTimer: ReturnType<typeof setTimeout> | null = null;
	let qTouchClone: HTMLElement | null = null;
	let qTouchRow: HTMLElement | null = null;
	let qTableBody: HTMLElement | null = null;
	let qTouchActive = false;
	let qLastTouchY = 0;
	let qScrollRaf: number | null = null;

	function qPreventTouchScroll(e: TouchEvent) { if (qTouchActive) e.preventDefault(); }

	function qHandleDocTouchMove(e: TouchEvent) {
		const y = e.touches[0].clientY;
		if (qTouchDragIdx === null) {
			if (qTouchHoldTimer && Math.abs(y - qTouchStartY) > 10) {
				clearTimeout(qTouchHoldTimer); qTouchHoldTimer = null; qTouchPendingIdx = null;
			}
			return;
		}
		qLastTouchY = y;
		if (qScrollRaf === null) qScrollRaf = requestAnimationFrame(qAutoScrollLoop);
	}

	function qHandleDocTouchEnd() {
		if (qTouchHoldTimer) { clearTimeout(qTouchHoldTimer); qTouchHoldTimer = null; }
		if (qScrollRaf !== null) { cancelAnimationFrame(qScrollRaf); qScrollRaf = null; }
		if (qTouchDragIdx !== null && qDragOverIdx !== null) { onQDrop(qDragOverIdx); }
		qTouchDragIdx = null; qTouchPendingIdx = null; qTouchRow = null;
		qDragIdx = null; qDragOverIdx = null;
		if (qTouchClone) { qTouchClone.remove(); qTouchClone = null; }
		if (qTouchActive) {
			qTouchActive = false;
			document.removeEventListener('touchmove', qPreventTouchScroll);
			document.removeEventListener('touchmove', qHandleDocTouchMove);
			document.removeEventListener('touchend', qHandleDocTouchEnd);
			document.removeEventListener('touchcancel', qHandleDocTouchEnd);
		}
	}

	function qActivateTouchDrag() {
		if (qTouchPendingIdx === null || !qTouchRow) return;
		qTouchDragIdx = qTouchPendingIdx; qDragIdx = qTouchPendingIdx; qTouchActive = true;
		qTouchClone = qTouchRow.cloneNode(true) as HTMLElement;
		const rect = qTouchRow.getBoundingClientRect();
		qTouchClone.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;opacity:0.85;z-index:50;pointer-events:none;background:var(--color-card, #1a1a2e);`;
		document.body.appendChild(qTouchClone);
		document.addEventListener('touchmove', qPreventTouchScroll, { passive: false });
		document.addEventListener('touchmove', qHandleDocTouchMove);
		document.addEventListener('touchend', qHandleDocTouchEnd);
		document.addEventListener('touchcancel', qHandleDocTouchEnd);
	}

	function qFindClosestRow(y: number): number | null {
		if (!qTableBody) return null;
		const rows = Array.from(qTableBody.children) as HTMLElement[];
		let closest: number | null = null; let minDist = Infinity;
		for (let i = 0; i < rows.length; i++) {
			if (i === qTouchDragIdx) continue;
			const r = rows[i].getBoundingClientRect();
			const d = Math.abs(y - (r.top + r.bottom) / 2);
			if (d < minDist) { minDist = d; closest = i; }
		}
		return closest;
	}

	function qAutoScrollLoop() {
		const y = qLastTouchY; const vh = window.innerHeight;
		if (y < SCROLL_EDGE) window.scrollBy(0, -SCROLL_SPEED);
		else if (y > vh - SCROLL_EDGE) window.scrollBy(0, SCROLL_SPEED);
		if (qTouchClone) qTouchClone.style.top = `${y - 20}px`;
		qDragOverIdx = qFindClosestRow(y);
		qScrollRaf = requestAnimationFrame(qAutoScrollLoop);
	}

	function onQTouchStart(idx: number, e: TouchEvent) {
		qTouchPendingIdx = idx; qTouchStartY = e.touches[0].clientY;
		qTouchRow = e.currentTarget as HTMLElement;
		qTouchHoldTimer = setTimeout(qActivateTouchDrag, 300);
	}

	let syncStatus = $state('');

	async function runInitialSync(eventSlug?: string) {
		syncStatus = 'Syncing players to StartGG...';
		const body: Record<string, string> = {};
		if (eventSlug) body.eventSlug = eventSlug;
		const syncRes = await fetch('/api/tournament/startgg-initial-sync', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
		const syncData = await syncRes.json().catch(() => ({}));
		if (!syncRes.ok) {
			syncStatus = '';
			const rawErr = (syncData as Record<string, unknown>).error ?? (syncData as Record<string, unknown>).message ?? 'failed';
			error = `StartGG sync: ${typeof rawErr === 'string' ? rawErr : JSON.stringify(rawErr)}`;
			return false;
		}
		const { moved, cleaned, failed: syncFailed, seedingResult } = syncData as { moved: number; cleaned: number; failed: number; seedingResult?: string };
		syncStatus = `Synced ${moved} players${cleaned ? ` (${cleaned} moved)` : ''}${syncFailed ? `, ${syncFailed} failed` : ''}`;
		if (seedingResult && seedingResult.includes('failed')) {
			error = `StartGG seeding: ${seedingResult}`;
		}
		return true;
	}

	async function previewFromEvent() {
		if (!eventUrl.trim()) return;
		loadingPreview = true; error = '';
		const res = await fetch('/api/tournament/preview-seeds', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ eventSlug: eventUrl.trim(), mode: tournamentMode })
		});
		if (!res.ok) { loadingPreview = false; const data = await res.json(); error = data.error ?? 'Failed'; return; }
		const data = await res.json();
		quickPreview = data.entrants;
		loadingPreview = false;
	}

	async function startFromEvent() {
		if (!eventUrl.trim()) return;
		if (tournamentMode !== 'gauntlet' && swissRounds !== '' && (Number(swissRounds) < 1 || Number(swissRounds) > 5)) { error = 'Swiss rounds must be between 1 and 5'; return; }
		loadingEvent = true; error = '';
		const payload: Record<string, unknown> = {
			eventSlug: eventUrl.trim(), numStations: Number(numStations), streamStation: 16,
			numRounds: tournamentMode !== 'gauntlet' && swissRounds ? Number(swissRounds) : undefined,
			mode: tournamentMode
		};
		if (quickPreview) {
			payload.overrideSeeds = quickPreview.map((e) => ({
				seedNum: e.seedNum, gamerTag: e.gamerTag, playerId: e.playerId
			}));
		}
		const res = await fetch('/api/tournament/from-event', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload)
		});
		if (!res.ok) { loadingEvent = false; const data = await res.json(); error = data.error ?? 'Failed'; return; }

		const ok = await runInitialSync();
		loadingEvent = false;
		if (ok) goto(tournamentMode === 'gauntlet' ? '/dashboard/tournament/brackets' : '/dashboard/tournament/swiss');
	}

	async function startSwiss() {
		if (!result) return;
		if (tournamentMode !== 'gauntlet' && swissRounds !== '' && (Number(swissRounds) < 1 || Number(swissRounds) > 5)) { error = 'Swiss rounds must be between 1 and 5'; return; }
		startingSwiss = true; error = '';
		const reseatBody = { targetSlug: result.targetSlug, entrants: result.entrants.map((e) => ({ gamerTag: e.gamerTag, seedNum: e.seedNum })) };

		// Subs: ask the hub first whether it can take the new seating, so a refusal (round 1
		// already started) stops here instead of after StartGG has been reseeded.
		if (result.partial) {
			const checkRes = await fetch('/api/tournament/reseat', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ ...reseatBody, check: true })
			}).catch(() => null);
			if (!checkRes?.ok) {
				const data = checkRes ? await checkRes.json().catch(() => ({})) : { error: 'Network error: could not reach the hub' };
				error = data.error ?? 'Could not update the tournament';
				startingSwiss = false;
				return;
			}
		}

		// Step 1: Apply seeding to StartGG
		const applyRes = await fetch('/api/seeder/apply', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ targetSlug: result.targetSlug, entrants: result.entrants })
		});
		if (!applyRes.ok) {
			const data = await applyRes.json();
			error = `Failed to apply seeding: ${data.error ?? 'Unknown error'}`;
			startingSwiss = false;
			return;
		}

		// Subs reseeded before round 1: update the hub's tournament (and its attendance)
		// rather than replacing it. With no tournament for this event yet, create one below.
		if (result.partial) {
			const reseatRes = await fetch('/api/tournament/reseat', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(reseatBody)
			});
			const reseat = await reseatRes.json().catch(() => ({}));
			if (!reseatRes.ok) { error = reseat.error ?? 'Could not update the tournament'; startingSwiss = false; return; }
			if (reseat.updated) {
				const ok = await runInitialSync(result.targetSlug);
				startingSwiss = false;
				if (ok) goto('/dashboard/tournament/swiss');
				return;
			}
		}

		// Step 2: Create the tournament
		const slug = result.targetSlug.replace(/\//g, '-');
		const name = result.targetSlug.split('/').pop() ?? slug;
		const res = await fetch('/api/tournament', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				name, slug,
				entrants: result.entrants.map((e) => ({ gamerTag: e.gamerTag, initialSeed: e.seedNum })),
				numStations: Number(numStations), streamStation: 16,
				numRounds: tournamentMode !== 'gauntlet' && swissRounds ? Number(swissRounds) : undefined,
				mode: tournamentMode
			})
		});
		if (!res.ok) { startingSwiss = false; const data = await res.json(); error = data.error ?? 'Failed'; return; }

		// Step 3: Sync players on StartGG
		const ok = await runInitialSync(result.targetSlug);
		startingSwiss = false;
		if (ok) goto(tournamentMode === 'gauntlet' ? '/dashboard/tournament/brackets' : '/dashboard/tournament/swiss');
	}

	const inputClass = 'mt-1 block w-full rounded-lg border border-input bg-secondary px-3 py-2 text-foreground placeholder-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring';
</script>

<main class="mx-auto max-w-4xl px-4 py-8">
	<a href="/dashboard" class="text-sm text-primary hover:text-primary/80">&larr; Dashboard</a>
	<h1 class="mt-4 text-2xl font-bold text-foreground">Seed Event</h1>
	<p class="mt-1 text-muted-foreground">Generate seedings for Swiss pairings from league rankings or Elo history.</p>

	{#if error}
		<div class="mt-4 flex items-start gap-2 rounded-lg border border-destructive-border bg-destructive-muted px-4 py-3 text-sm text-destructive">
			<span class="flex-1">{error}</span>
			<button onclick={() => error = ''} class="shrink-0 text-destructive hover:text-foreground">✕</button>
		</div>
	{/if}

	<div class="mt-8 space-y-0">

	<!-- ═══ Step 1: Generate Seeding ═══ -->
	<div class="flex gap-4">
		<div class="flex flex-col items-center">
			<div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border
				{currentStep >= 1 ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-card text-muted-foreground'}
				text-xs font-bold">1</div>
			<div class="mt-1 w-px flex-1 bg-secondary"></div>
		</div>
		<div class="pb-6 pt-1 min-w-0 flex-1">
			<p class="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Generate Seeding</p>

			<form onsubmit={(e) => { e.preventDefault(); runSeeder(); }} class="space-y-4">
				<div class="flex items-end gap-4">
					<div>
						<label for="target" class="block text-sm font-medium text-foreground">Event number</label>
						<input id="target" type="number"
							value={targetNumber}
							oninput={(e) => onTargetChange((e.target as HTMLInputElement).value)}
							required placeholder="e.g. 134" class="mt-1 w-48 rounded-lg border border-input bg-secondary px-3 py-2 text-foreground placeholder-muted-foreground focus:border-ring focus:outline-none" />
					</div>
					<div class="flex gap-1 pb-0.5">
						<button type="button" onclick={() => { mode = 'micro'; tournamentMode = 'default'; }}
							class="rounded-lg px-3 py-2 text-sm font-medium transition-colors {mode === 'micro' ? 'bg-primary text-primary-foreground' : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'}">
							Micro
						</button>
						<button type="button" onclick={() => { mode = 'macro'; tournamentMode = 'gauntlet'; }}
							class="rounded-lg px-3 py-2 text-sm font-medium transition-colors {mode === 'macro' ? 'bg-primary text-primary-foreground' : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'}">
							Macro
						</button>
					</div>
				</div>

				{#if leagueSeasons.length}
					<div>
						<label for="league-season" class="block text-sm font-medium text-foreground">Rating source</label>
						<select id="league-season" bind:value={leagueSeasonId} class="mt-1 w-64 rounded-lg border border-input bg-secondary px-3 py-2 text-foreground focus:border-ring focus:outline-none">
							{#each leagueSeasons as s}
								<option value={String(s.id)}>{s.name} (TrueSkill)</option>
							{/each}
						</select>
						<p class="mt-1 text-xs text-muted-foreground">
							Uses league rankings for known players, estimates newcomers from StartGG history.
						</p>
					</div>
				{/if}

				<div class="flex items-center gap-4">
					{#if loading}
						<button type="button" onclick={cancelSeeder}
							class="rounded-lg bg-red-600 px-6 py-2 font-medium text-white hover:bg-red-500">Cancel</button>
					{:else}
						<button type="submit" disabled={!targetNumber}
							class="rounded-lg bg-primary px-6 py-2 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
							Generate Seeding
						</button>
						<button type="button" onclick={() => runSeeder(true)} disabled={!targetNumber}
							title="Keeps the seating already done, takes out who left and places who joined since by rating"
							class="rounded-lg bg-secondary px-4 py-2 font-medium text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50">
							Reseed Subs Only
						</button>
					{/if}
				</div>
				<p class="text-xs text-muted-foreground">
					Already seeded and someone got subbed in? <strong class="text-foreground">Reseed Subs Only</strong> keeps everyone's order, removes who left and places the subs by rating.
				</p>
			</form>

			{#if loading && liveLogs.length > 0}
				<div class="mt-4 rounded-lg border border-border bg-card p-4">
					<div class="flex items-center gap-2 mb-2">
						<div class="h-2 w-2 rounded-full bg-violet-500 animate-pulse"></div>
						<span class="text-sm font-medium text-foreground">Progress</span>
					</div>
					<div class="max-h-32 overflow-y-auto">
						{#each liveLogs as msg}
							<div class="text-xs text-muted-foreground font-mono py-0.5">{msg}</div>
						{/each}
					</div>
				</div>
			{:else if loading}
				<div class="mt-4 flex items-center gap-2 text-muted-foreground">
					<div class="h-2 w-2 rounded-full bg-violet-500 animate-pulse"></div>Starting...
				</div>
			{/if}
		</div>
	</div>

	<!-- ═══ Step 2: Review & Reorder ═══ -->
	{#if result}
	<div class="flex gap-4">
		<div class="flex flex-col items-center">
			<div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-primary bg-primary/10 text-xs font-bold text-primary">2</div>
			<div class="mt-1 w-px flex-1 bg-secondary"></div>
		</div>
		<div class="pb-6 pt-1 min-w-0 flex-1">
			<p class="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Review & Reorder</p>
			<p class="mb-3 text-xs text-muted-foreground">Drag rows to reorder seeds. Rematches from last week are highlighted in red.</p>
			{#if result.partial}
				{@const subs = result.entrants.filter((e) => e.isNew)}
				<div class="mb-3 rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
					Kept the seating already done.
					{#if subs.length}Placed {subs.length} new: <span class="text-foreground">{subs.map((e) => `${e.gamerTag} (${e.seedNum})`).join(', ')}</span>.{/if}
					{#if result.dropped?.length}Removed: <span class="text-foreground">{result.dropped.map((d) => d.gamerTag).join(', ')}</span>.{/if}
					{#if !subs.length && !result.dropped?.length}Nobody joined or left since.{/if}
				</div>
			{/if}

			<div class="grid gap-6 lg:grid-cols-2">
				<!-- Seeding table with drag -->
				<div>
					<h3 class="text-sm font-medium text-foreground mb-2">Seeding — {result.entrants.length} players</h3>
					<div class="lg:max-h-[28rem] lg:overflow-auto rounded-lg border border-border">
						<table class="w-full text-sm">
							<thead class="sticky top-0 bg-card z-10">
								<tr class="border-b border-border text-left text-muted-foreground">
									<th class="px-2 py-1.5 text-right w-12">Seed</th>
									<th class="px-2 py-1.5">Tag</th>
									<th class="px-2 py-1.5 text-right w-16">Elo</th>
								</tr>
							</thead>
							<tbody bind:this={tableBody}>
								{#each result.entrants as e, i}
									<tr
										draggable="true"
										ondragstart={() => onDragStart(i)}
										ondragover={(ev) => onDragOver(i, ev)}
										ondragleave={onDragLeave}
										ondrop={() => onDrop(i)}
										ondragend={onDragEnd}
										ontouchstart={(ev) => onTouchStart(i, ev)}
										class="border-b border-border cursor-grab active:cursor-grabbing transition-colors select-none
											{dragOverIdx === i ? 'bg-violet-900/30 border-violet-600' : 'hover:bg-secondary/50'}
											{dragIdx === i ? 'opacity-40' : ''}"
										style="-webkit-user-select:none;-webkit-touch-callout:none">
										<td class="px-2 py-1.5 text-right font-mono text-muted-foreground">{e.seedNum}</td>
										<td class="px-2 py-1.5 text-foreground truncate max-w-[10rem]">
											{e.gamerTag}
											{#if e.isNewcomer}<span class="ml-1 text-xs text-warning">*</span>{/if}
											{#if e.isNew}<span class="ml-1 rounded bg-primary/15 px-1 text-[10px] font-semibold uppercase text-primary">new</span>{/if}
										</td>
										<td class="px-2 py-1.5 text-right font-mono text-muted-foreground">{e.elo.toFixed(0)}</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
					<p class="mt-1 text-xs text-muted-foreground">* = newcomer (Elo estimated from external results)</p>
				</div>

				<!-- R1 Pairings -->
				<div>
					<h3 class="text-sm font-medium text-foreground mb-2">{tournamentMode === 'gauntlet' ? 'R1 Bracket Matchups' : 'Swiss R1 Pairings'}</h3>
					<div class="space-y-1 max-h-[28rem] overflow-y-auto">
						{#each displayPairings as { top, bottom }}
							{@const r1Collision = findCollision(top.gamerTag, bottom.gamerTag)}
							<div class="flex items-center gap-2 rounded px-3 py-1.5 text-sm
								{isCollision(top.playerId, bottom.playerId) ? 'bg-destructive-muted border border-destructive-border' : r1Collision ? 'bg-orange-950/30 border border-orange-700/40' : 'bg-card'}">
								<span class="w-6 text-right font-mono text-xs text-muted-foreground">{top.seedNum}</span>
								<span class="flex-1 text-foreground truncate">{top.gamerTag}</span>
								<span class="text-muted-foreground text-xs">vs</span>
								<span class="flex-1 text-right text-foreground truncate">{bottom.gamerTag}</span>
								<span class="w-6 font-mono text-xs text-muted-foreground">{bottom.seedNum}</span>
								{#if isCollision(top.playerId, bottom.playerId)}
									<span class="text-xs text-destructive" title="Rematch from last week">⚠</span>
								{:else if r1Collision}
									<span class="text-xs text-orange-400" title="Played recently at {r1Collision.event}">⚠</span>
								{/if}
							</div>
						{/each}
						{#if result.entrants.length % 2 === 1}
							{@const bye = result.entrants[Math.floor(result.entrants.length / 2)]}
							<div class="flex items-center gap-2 rounded bg-card px-3 py-1.5 text-sm">
								<span class="w-6 text-right font-mono text-xs text-muted-foreground">{bye.seedNum}</span>
								<span class="text-foreground">{bye.gamerTag}</span>
								<span class="text-warning text-xs ml-auto">BYE</span>
							</div>
						{/if}
					</div>
					{#if collisionCount > 0}
						<div class="mt-3 rounded-lg border border-warning-border bg-warning-muted p-3 text-xs text-warning">
							⚠ {collisionCount} rematch{collisionCount > 1 ? 'es' : ''} from last week — drag seeds to resolve
						</div>
					{/if}
				</div>
			</div>

			<!-- Bracket collision panel (full width) -->
			{#if bracketCollisions.length > 0}
				<div class="mt-4 rounded-lg border border-violet-700/40 bg-violet-950/20 p-4">
					<div class="flex items-center justify-between mb-3">
						<p class="text-sm font-medium text-violet-400">
							{fixAttempted ? 'Remaining' : 'Predicted'} {tournamentMode === 'gauntlet' ? 'bracket' : 'Swiss round 1'} rematches ({bracketCollisions.length})
						</p>
						<div class="flex items-center gap-1.5">
							<button onclick={() => fetchBracketCollisions(result!.entrants)} disabled={loadingCollisions}
								class="rounded bg-muted px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/80 disabled:opacity-50">
								{loadingCollisions ? 'Checking...' : 'Recheck'}
							</button>
							{#if !fixAttempted}
								<button onclick={() => fixBracketCollisions(result!.entrants, 'seeder')} disabled={fixingCollisions}
									class="rounded bg-violet-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-violet-500 disabled:opacity-50">
									{fixingCollisions ? 'Fixing...' : 'Fix Collisions'}
								</button>
							{/if}
						</div>
					</div>
					{#if fixAttempted}
						<p class="mb-3 text-xs text-violet-400/70">These couldn't be resolved without moving players too far from their seeded position.</p>
					{/if}
					<div class="space-y-1 overflow-hidden">
						{#each bracketCollisions as c}
							<div class="flex items-center gap-2 text-sm min-w-0">
								<span class="text-violet-400 font-mono w-20 shrink-0">{c.round}</span>
								<span class="text-foreground shrink-0">{c.tag1}</span>
								<span class="text-muted-foreground shrink-0">vs</span>
								<span class="text-foreground shrink-0">{c.tag2}</span>
								{#if c.isRegional}<span class="shrink-0 rounded bg-red-600/30 px-1 text-red-400 text-xs font-medium">regional</span>{/if}
								{#if (c.count ?? 1) > 1}<span class="shrink-0 rounded bg-violet-600/30 px-1 text-violet-300 text-xs">{c.count}x</span>{/if}
								<span class="text-violet-400/60 ml-auto truncate text-xs min-w-0" title={c.event}>@ {c.event}</span>
							</div>
						{/each}
					</div>
				</div>
			{:else if loadingCollisions}
				<div class="mt-4 flex items-center gap-2 text-xs text-muted-foreground">
					<div class="h-2 w-2 rounded-full bg-violet-500 animate-pulse"></div>Checking for bracket rematches...
				</div>
			{:else if !loadingCollisions && result}
				<div class="mt-4">
					<button onclick={() => fetchBracketCollisions(result!.entrants)} disabled={loadingCollisions}
						class="rounded bg-muted px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/80 disabled:opacity-50">
						Check Collisions
					</button>
				</div>
			{/if}
			{#if lastSwaps.length > 0}
				<div class="mt-2 rounded-lg border border-green-700/40 bg-green-950/20 p-3">
					<p class="text-xs font-medium text-green-400 mb-1">Swaps applied</p>
					<div class="space-y-0.5">
						{#each lastSwaps as s}
							<p class="text-xs text-muted-foreground">
								Seed {s.fromSeed} {s.from} ↔ Seed {s.toSeed} {s.to}
								{#if s.reason}<span class="text-violet-400/70 ml-1">({s.reason})</span>{/if}
							</p>
						{/each}
					</div>
				</div>
			{/if}

			<details class="mt-3 rounded-lg border border-border bg-card">
				<summary class="cursor-pointer px-4 py-2 text-xs text-muted-foreground">Full Log ({result.logs.length})</summary>
				<pre class="max-h-48 overflow-y-auto px-4 py-2 text-xs text-muted-foreground whitespace-pre-wrap">{result.logs.join('\n')}</pre>
			</details>
		</div>
	</div>

	<!-- ═══ Step 3: Apply & Start ═══ -->
	<div class="flex gap-4">
		<div class="flex flex-col items-center">
			<div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border
				{currentStep >= 3 ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-card text-muted-foreground'}
				text-xs font-bold">3</div>
		</div>
		<div class="pb-6 pt-1 min-w-0 flex-1">
			<p class="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Apply & Start</p>
			<p class="mb-3 text-xs text-muted-foreground">Creates the tournament from the seeding above. Seeding will be applied to StartGG automatically.</p>

			<!-- Mode selector -->
			<div class="mb-4">
				<div class="flex items-center gap-2 mb-1.5">
					<span class="text-xs text-muted-foreground">Format</span>
					<button type="button" onclick={() => showModeInfo = !showModeInfo}
						class="text-muted-foreground hover:text-foreground transition-colors" title="What are these modes?">
						<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" stroke-width="2"/><path stroke-width="2" d="M12 16v-4m0-4h.01"/></svg>
					</button>
				</div>
				{#if showModeInfo}
					<div class="mb-3 rounded-lg border border-border bg-card/50 p-3 text-xs text-muted-foreground space-y-2">
						<p><strong class="text-foreground">Micro Default</strong> — Swiss rounds to seed players, then split into Main + Redemption brackets based on record.</p>
						<p><strong class="text-foreground">Macro Default</strong> — All players enter one Main bracket (DE). Players eliminated early with 0-2 or 1-2 records are placed into a Redemption bracket once all early losers are known. Redemption is seeded by bracket performance + initial seed with rematch avoidance.</p>
						<p><strong class="text-foreground">Experimental #1</strong> — 3 Swiss rounds seed all players into one Main bracket (DE). Losers with 0-2 or 1-2 bracket records go to Redemption (like Macro Default). Combines Swiss seeding quality with single-bracket play.</p>
					</div>
				{/if}
				<div class="flex gap-2 flex-wrap">
					<button type="button" onclick={() => tournamentMode = 'default'}
						class="rounded-lg px-4 py-1.5 text-sm font-medium transition-colors {tournamentMode === 'default' ? 'bg-primary text-primary-foreground' : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'}">
						Micro Default
					</button>
					<button type="button" onclick={() => tournamentMode = 'gauntlet'}
						class="rounded-lg px-4 py-1.5 text-sm font-medium transition-colors {tournamentMode === 'gauntlet' ? 'bg-primary text-primary-foreground' : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'}">
						Macro Default
					</button>
					<button type="button" onclick={() => tournamentMode = 'experimental1'}
						class="rounded-lg px-4 py-1.5 text-sm font-medium transition-colors {tournamentMode === 'experimental1' ? 'bg-primary text-primary-foreground' : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'}">
						Experimental #1
					</button>
					<button type="button" onclick={() => tournamentMode = 'experimental2'}
						title="3 Swiss rounds, then one main bracket: top half starts in winners, bottom half in losers"
						class="rounded-lg px-4 py-1.5 text-sm font-medium transition-colors {tournamentMode === 'experimental2' ? 'bg-primary text-primary-foreground' : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'}">
						Experimental #2
					</button>
				</div>
			</div>

			<div class="flex items-end gap-3 flex-wrap">
				<div>
					<label for="num-stations" class="block text-xs text-muted-foreground">Stations</label>
					<input id="num-stations" type="number" bind:value={numStations} min="1"
						class="mt-1 w-24 rounded-lg border border-input bg-secondary px-3 py-2 text-foreground focus:border-ring focus:outline-none" />
				</div>
				{#if tournamentMode === 'default'}
					<div>
						<label for="swiss-rounds" class="block text-xs text-muted-foreground">Swiss rounds</label>
						<input id="swiss-rounds" type="number" bind:value={swissRounds} min="1" max="5"
							placeholder="auto"
							class="mt-1 w-24 rounded-lg border border-input bg-secondary px-3 py-2 text-foreground placeholder-muted-foreground focus:border-ring focus:outline-none" />
					</div>
				{:else if isShortSwissMode(tournamentMode)}
					<span class="self-end pb-2 text-xs text-muted-foreground">3 Swiss rounds (fixed)</span>
				{/if}
				<button onclick={startSwiss} disabled={startingSwiss || !numStations}
					class="rounded-lg bg-primary px-5 py-2 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
					{startingSwiss ? (syncStatus || 'Creating...') : result.partial ? 'Apply & Update Tournament →' : tournamentMode === 'default' ? 'Apply & Start Swiss →' : `Apply & Start ${modeLabel(tournamentMode)} →`}
				</button>
			</div>
		</div>
	</div>
	{/if}

	<!-- ═══ Tools: Quick Start ═══ -->
	<div class="flex gap-4">
		<div class="flex flex-col items-center">
			<div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border bg-card text-xs font-bold text-muted-foreground">∞</div>
		</div>
		<div class="pb-2 pt-1 min-w-0 flex-1">
			<p class="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Quick Start</p>
			<div class="rounded-lg border border-border bg-card/50 p-4">
				<p class="text-sm font-medium text-foreground">Start from StartGG tournament</p>
				<p class="mt-0.5 text-xs text-muted-foreground">Skip Elo seeding — auto-discovers the right event and uses its seedings directly.</p>

				<!-- Mode selector (same state as Step 3) -->
				<div class="mt-3 mb-3">
					<div class="flex items-center gap-2 mb-1.5">
						<span class="text-xs text-muted-foreground">Format</span>
						<button type="button" onclick={() => showModeInfo = !showModeInfo}
							class="text-muted-foreground hover:text-foreground transition-colors" title="What are these modes?">
							<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" stroke-width="2"/><path stroke-width="2" d="M12 16v-4m0-4h.01"/></svg>
						</button>
					</div>
					{#if showModeInfo}
						<div class="mb-3 rounded-lg border border-border bg-card/80 p-3 text-xs text-muted-foreground space-y-2">
							<p><strong class="text-foreground">Micro Default</strong> — Swiss rounds to seed players, then split into Main + Redemption brackets based on record.</p>
							<p><strong class="text-foreground">Macro Default</strong> — All players enter one Main bracket (DE). Players eliminated early with 0-2 or 1-2 records are placed into a Redemption bracket once all early losers are known. Redemption is seeded by bracket performance + initial seed with rematch avoidance.</p>
						</div>
					{/if}
					<div class="flex gap-2 flex-wrap">
						<button type="button" onclick={() => tournamentMode = 'default'}
							class="rounded-lg px-3 py-1 text-xs font-medium transition-colors {tournamentMode === 'default' ? 'bg-primary text-primary-foreground' : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'}">
							Micro Default
						</button>
						<button type="button" onclick={() => tournamentMode = 'gauntlet'}
							class="rounded-lg px-3 py-1 text-xs font-medium transition-colors {tournamentMode === 'gauntlet' ? 'bg-primary text-primary-foreground' : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'}">
							Macro Default
						</button>
						<button type="button" onclick={() => tournamentMode = 'experimental1'}
							class="rounded-lg px-3 py-1 text-xs font-medium transition-colors {tournamentMode === 'experimental1' ? 'bg-primary text-primary-foreground' : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'}">
							Experimental #1
						</button>
						<button type="button" onclick={() => tournamentMode = 'experimental2'}
							title="3 Swiss rounds, then one main bracket: top half starts in winners, bottom half in losers"
							class="rounded-lg px-3 py-1 text-xs font-medium transition-colors {tournamentMode === 'experimental2' ? 'bg-primary text-primary-foreground' : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'}">
							Experimental #2
						</button>
					</div>
				</div>

				<div class="flex flex-wrap items-end gap-3">
					<div class="flex-1 min-w-48">
						<label for="event-url" class="block text-xs text-muted-foreground">StartGG tournament URL</label>
						<input id="event-url" type="text" bind:value={eventUrl}
							placeholder="start.gg/tournament/micro-134" class={inputClass} />
					</div>
					<div>
						<label for="fe-stations" class="block text-xs text-muted-foreground">Stations</label>
						<input id="fe-stations" type="number" bind:value={numStations} min="1"
							class="mt-1 w-20 rounded-lg border border-input bg-secondary px-3 py-2 text-foreground focus:border-ring focus:outline-none" />
					</div>
					{#if tournamentMode === 'default'}
						<div>
							<label for="fe-rounds" class="block text-xs text-muted-foreground">Swiss rounds</label>
							<input id="fe-rounds" type="number" bind:value={swissRounds} min="1" max="5"
								placeholder="auto"
								class="mt-1 w-20 rounded-lg border border-input bg-secondary px-3 py-2 text-foreground placeholder-muted-foreground focus:border-ring focus:outline-none" />
						</div>
					{:else if isShortSwissMode(tournamentMode)}
						<span class="self-end pb-2 text-xs text-muted-foreground">3 rounds</span>
					{/if}
					{#if !quickPreview}
						<button onclick={previewFromEvent} disabled={loadingPreview || !eventUrl.trim()}
							class="rounded-lg bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50">
							{loadingPreview ? 'Loading...' : 'Preview Seeding'}
						</button>
					{/if}
					<button onclick={startFromEvent} disabled={loadingEvent || !eventUrl.trim()}
						class="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
						{loadingEvent ? (syncStatus || 'Loading...') : tournamentMode === 'default' ? 'Start Swiss →' : `Start ${modeLabel(tournamentMode)} →`}
					</button>
				</div>

				{#if quickPreview}
					<div class="mt-4 grid gap-6 lg:grid-cols-2">
						<div>
							<h3 class="text-sm font-medium text-foreground mb-1">Seeding — {quickPreview.length} players</h3>
							<p class="mb-2 text-xs text-muted-foreground">Drag rows to reorder seeds before starting.</p>
							<div class="lg:max-h-[28rem] lg:overflow-auto rounded-lg border border-border">
								<table class="w-full text-sm">
									<thead class="sticky top-0 bg-card z-10">
										<tr class="border-b border-border text-left text-muted-foreground">
											<th class="px-2 py-1.5 text-right w-12">Seed</th>
											<th class="px-2 py-1.5">Tag</th>
										</tr>
									</thead>
									<tbody bind:this={qTableBody}>
										{#each quickPreview as e, i}
											<tr
												draggable="true"
												ondragstart={() => onQDragStart(i)}
												ondragover={(ev) => onQDragOver(i, ev)}
												ondragleave={onQDragLeave}
												ondrop={() => onQDrop(i)}
												ondragend={onQDragEnd}
												ontouchstart={(ev) => onQTouchStart(i, ev)}
												class="border-b border-border cursor-grab active:cursor-grabbing transition-colors select-none
													{qDragOverIdx === i ? 'bg-violet-900/30 border-violet-600' : 'hover:bg-secondary/50'}
													{qDragIdx === i ? 'opacity-40' : ''}"
												style="-webkit-user-select:none;-webkit-touch-callout:none">
												<td class="px-2 py-1.5 text-right font-mono text-muted-foreground">{e.seedNum}</td>
												<td class="px-2 py-1.5 text-foreground truncate max-w-[10rem]">{e.gamerTag}</td>
											</tr>
										{/each}
									</tbody>
								</table>
							</div>
						</div>

						<div>
							<h3 class="text-sm font-medium text-foreground mb-2">{tournamentMode === 'gauntlet' ? 'R1 Bracket Matchups' : 'Swiss R1 Pairings'}</h3>
							<div class="space-y-1 max-h-[28rem] overflow-y-auto">
								{#each quickPairings as { top, bottom }}
									{@const qCollision = findCollision(top.gamerTag, bottom.gamerTag)}
									<div class="flex items-center gap-2 rounded px-3 py-1.5 text-sm
										{qCollision ? 'bg-orange-950/30 border border-orange-700/40' : 'bg-card'}">
										<span class="w-6 text-right font-mono text-xs text-muted-foreground">{top.seedNum}</span>
										<span class="flex-1 text-foreground truncate">{top.gamerTag}</span>
										<span class="text-muted-foreground text-xs">vs</span>
										<span class="flex-1 text-right text-foreground truncate">{bottom.gamerTag}</span>
										<span class="w-6 font-mono text-xs text-muted-foreground">{bottom.seedNum}</span>
										{#if qCollision}
											<span class="text-xs text-orange-400" title="Played recently at {qCollision.event}">⚠</span>
										{/if}
									</div>
								{/each}
								{#if quickPreview.length % 2 === 1}
									{@const bye = quickPreview[Math.floor(quickPreview.length / 2)]}
									<div class="flex items-center gap-2 rounded bg-card px-3 py-1.5 text-sm">
										<span class="w-6 text-right font-mono text-xs text-muted-foreground">{bye.seedNum}</span>
										<span class="text-foreground">{bye.gamerTag}</span>
										<span class="text-warning text-xs ml-auto">BYE</span>
									</div>
								{/if}
							</div>
						</div>
					</div>

					<!-- Bracket collision panel (full width) -->
					{#if bracketCollisions.length > 0}
						<div class="mt-4 rounded-lg border border-violet-700/40 bg-violet-950/20 p-4">
							<div class="flex items-center justify-between mb-3">
								<p class="text-sm font-medium text-violet-400">
									{fixAttempted ? 'Remaining' : 'Predicted'} {tournamentMode === 'gauntlet' ? 'bracket' : 'Swiss round 1'} rematches ({bracketCollisions.length})
								</p>
								<div class="flex items-center gap-1.5">
									<button onclick={() => fetchBracketCollisions(quickPreview!)} disabled={loadingCollisions}
										class="rounded bg-muted px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/80 disabled:opacity-50">
										{loadingCollisions ? 'Checking...' : 'Recheck'}
									</button>
									{#if !fixAttempted}
										<button onclick={() => fixBracketCollisions(quickPreview!, 'quick')} disabled={fixingCollisions}
											class="rounded bg-violet-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-violet-500 disabled:opacity-50">
											{fixingCollisions ? 'Fixing...' : 'Fix Collisions'}
										</button>
									{/if}
								</div>
							</div>
							{#if fixAttempted}
								<p class="mb-3 text-xs text-violet-400/70">These couldn't be resolved without moving players too far from their seeded position.</p>
							{/if}
							<div class="space-y-1 overflow-hidden">
								{#each bracketCollisions as c}
									<div class="flex items-center gap-2 text-sm min-w-0">
										<span class="text-violet-400 font-mono w-20 shrink-0">{c.round}</span>
										<span class="text-foreground shrink-0">{c.tag1}</span>
										<span class="text-muted-foreground shrink-0">vs</span>
										<span class="text-foreground shrink-0">{c.tag2}</span>
										{#if c.isRegional}<span class="shrink-0 rounded bg-red-600/30 px-1 text-red-400 text-xs font-medium">regional</span>{/if}
										{#if (c.count ?? 1) > 1}<span class="shrink-0 rounded bg-violet-600/30 px-1 text-violet-300 text-xs">{c.count}x</span>{/if}
										<span class="text-violet-400/60 ml-auto truncate text-xs min-w-0" title={c.event}>@ {c.event}</span>
									</div>
								{/each}
							</div>
						</div>
					{:else if loadingCollisions}
						<div class="mt-4 flex items-center gap-2 text-xs text-muted-foreground">
							<div class="h-2 w-2 rounded-full bg-violet-500 animate-pulse"></div>Checking for bracket rematches...
						</div>
					{:else if !loadingCollisions && quickPreview}
						<div class="mt-4">
							<button onclick={() => fetchBracketCollisions(quickPreview!)} disabled={loadingCollisions}
								class="rounded bg-muted px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/80 disabled:opacity-50">
								Check Collisions
							</button>
						</div>
					{/if}
					{#if lastSwaps.length > 0}
						<div class="mt-2 rounded-lg border border-green-700/40 bg-green-950/20 p-3">
							<p class="text-xs font-medium text-green-400 mb-1">Swaps applied</p>
							<div class="space-y-0.5">
								{#each lastSwaps as s}
									<p class="text-xs text-muted-foreground">
										Seed {s.fromSeed} {s.from} ↔ Seed {s.toSeed} {s.to}
										{#if s.reason}<span class="text-violet-400/70 ml-1">({s.reason})</span>{/if}
									</p>
								{/each}
							</div>
						</div>
					{/if}
				{/if}
			</div>
		</div>
	</div>

	</div>
</main>
