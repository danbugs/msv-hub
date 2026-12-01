<script lang="ts">
	import { onMount } from 'svelte';
	import type { BracketMatch, BracketState, Entrant } from '$lib/types/tournament';
	import type { WaveMap } from '$lib/waves';

	interface MatchPos { match: BracketMatch; x: number; y: number; }
	interface Connector { x1: number; y1: number; mx: number; x2: number; y2: number; }
	interface BracketLayout { matchPositions: MatchPos[]; connectors: Connector[]; width: number; height: number; }

	interface Props {
		bracket: BracketState;
		entrants: Entrant[];
		/** If provided, Report/Fix buttons appear on match cards. */
		onReport?: (match: BracketMatch) => void;
		/** If provided, Call/Uncall buttons appear on ready match cards. */
		onCall?: (match: BracketMatch) => void;
		/** If provided, a stream button appears on ready match cards. */
		onStream?: (match: BracketMatch) => void;
		/** If provided, player names in unreported matches are clickable to swap. */
		onPlacePlayer?: (matchId: string, slot: 'top' | 'bottom', entrantId: string) => Promise<void>;
		waveMap?: WaveMap;
	}

	let { bracket, entrants, onReport, onCall, onStream, onPlacePlayer, waveMap }: Props = $props();

	let editingSlot = $state<{ matchId: string; slot: 'top' | 'bottom' } | null>(null);
	let editSearch = $state('');

	function startEdit(matchId: string, slot: 'top' | 'bottom') {
		if (!onPlacePlayer) return;
		editingSlot = { matchId, slot };
		editSearch = '';
	}

	async function pickPlayer(entrantId: string) {
		if (!editingSlot || !onPlacePlayer) return;
		const { matchId, slot } = editingSlot;
		editingSlot = null;
		await onPlacePlayer(matchId, slot, entrantId);
	}

	const editFilteredEntrants = $derived.by(() => {
		if (!editingSlot) return [];
		const q = editSearch.toLowerCase();
		return entrants
			.filter((e) => !q || e.gamerTag.toLowerCase().includes(q))
			.sort((a, b) => a.gamerTag.localeCompare(b.gamerTag))
			.slice(0, 12);
	});

	let showProjected = $state(false);
	let now = $state(Date.now());
	onMount(() => {
		const id = setInterval(() => { now = Date.now(); }, 1000);
		return () => clearInterval(id);
	});

	function elapsed(calledAt: number): string {
		const s = Math.floor((now - calledAt) / 1000);
		return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
	}

	function toMatchLetter(n: number): string {
		let result = '';
		let idx = n;
		do {
			result = String.fromCharCode(65 + (idx % 26)) + result;
			idx = Math.floor(idx / 26) - 1;
		} while (idx >= 0);
		return result;
	}

	const matchLetterMap = $derived.by(() => {
		const allMatches = bracket.matches;
		const byRound = new Map<number, BracketMatch[]>();
		for (const m of allMatches) {
			if (!byRound.has(m.round)) byRound.set(m.round, []);
			byRound.get(m.round)!.push(m);
		}
		for (const ms of byRound.values()) ms.sort((a, b) => a.matchIndex - b.matchIndex);

		const maxRound = Math.max(...allMatches.map((m) => m.round));
		const hasGFR = allMatches.some((m) => m.id.includes('-GFR-'));
		const gfRound = hasGFR ? maxRound - 1 : maxRound;

		const map = new Map<string, string>();
		let idx = 0;
		for (let r = 1; r < gfRound; r++) for (const m of byRound.get(r) ?? []) map.set(m.id, toMatchLetter(idx++));
		for (const m of byRound.get(gfRound) ?? []) map.set(m.id, toMatchLetter(idx++));
		// Always reserve a slot for GFR to match StartGG's convention
		if (hasGFR) { for (const m of byRound.get(maxRound) ?? []) map.set(m.id, toMatchLetter(idx++)); }
		else { idx++; }
		const losRounds = [...byRound.keys()].filter((r) => r < 0).sort((a, b) => Math.abs(a) - Math.abs(b));
		for (const r of losRounds) for (const m of byRound.get(r) ?? []) map.set(m.id, toMatchLetter(idx++));
		return map;
	});

	const slotSourceMap = $derived.by(() => {
		const map = new Map<string, { top?: { matchId: string; type: 'winner' | 'loser' }; bottom?: { matchId: string; type: 'winner' | 'loser' } }>();
		for (const m of bracket.matches) {
			if (m.winnerNextMatchId && m.winnerNextSlot) {
				const entry = map.get(m.winnerNextMatchId) ?? {};
				entry[m.winnerNextSlot] = { matchId: m.id, type: 'winner' };
				map.set(m.winnerNextMatchId, entry);
			}
			if (m.loserNextMatchId && m.loserNextSlot) {
				const entry = map.get(m.loserNextMatchId) ?? {};
				entry[m.loserNextSlot] = { matchId: m.id, type: 'loser' };
				map.set(m.loserNextMatchId, entry);
			}
		}
		return map;
	});

	function slotLabel(matchId: string, slot: 'top' | 'bottom'): string {
		// A seat held for someone still playing in the other bracket.
		const held = bracket.matches.find((m) => m.id === matchId);
		const heldSeed = slot === 'top' ? held?.topPendingSeed : held?.bottomPendingSeed;
		if (heldSeed) {
			const from = bracket.arrivals?.find((a) => a.seed === heldSeed)?.fromMatchId ?? '';
			const round = from.match(/-([WL]\d+)-/)?.[1];
			return round ? `Main ${round} loser` : 'From main';
		}
		const src = slotSourceMap.get(matchId)?.[slot];
		if (!src) return '—';
		const letter = matchLetterMap.get(src.matchId);
		if (!letter) return '—';
		return `${src.type === 'winner' ? 'W' : 'L'}. of ${letter}`;
	}

	const CARD_W = 168;
	const CARD_H = 52;
	const H_GAP = 32;
	const BASE_SLOT_H = 80;
	const BADGE_SIZE = 20;

	function getEntrant(id?: string): Entrant | undefined {
		if (!id) return undefined;
		return entrants.find((e) => e.id === id);
	}

	function isReady(match: BracketMatch): boolean {
		if (match.winnerId || !match.topPlayerId || !match.bottomPlayerId) return false;
		for (const m of bracket.matches) {
			if ((m.winnerNextMatchId === match.id || m.loserNextMatchId === match.id) && !m.winnerId) return false;
		}
		return true;
	}

	/** Compute projected players for unplayed matches (higher seed always wins) */
	const projectedPlayers = $derived.by(() => {
		if (!showProjected) return new Map<string, { top?: string; bottom?: string }>();
		const seedMap = new Map(bracket.players.map((p) => [p.entrantId, p.seed]));
		const projected = new Map<string, { top?: string; bottom?: string }>();

		// Clone match state
		const matchState = new Map(bracket.matches.map((m) => [m.id, {
			topPlayerId: m.topPlayerId,
			bottomPlayerId: m.bottomPlayerId,
			winnerId: m.winnerId,
			loserId: m.topPlayerId && m.bottomPlayerId && m.winnerId
				? (m.winnerId === m.topPlayerId ? m.bottomPlayerId : m.topPlayerId)
				: undefined,
			winnerNextMatchId: m.winnerNextMatchId,
			winnerNextSlot: m.winnerNextSlot,
			loserNextMatchId: m.loserNextMatchId,
			loserNextSlot: m.loserNextSlot,
			advanced: false,
		}]));

		// Multi-pass: resolve matches as their dependencies become available.
		// This correctly handles GF (needs losers finals winner) and bye cascades.
		let changed = true;
		while (changed) {
			changed = false;
			for (const [matchId, ms] of matchState) {
				if (ms.advanced) continue;

				if (ms.winnerId) {
					if (!ms.loserId && ms.topPlayerId && ms.bottomPlayerId) {
						ms.loserId = ms.winnerId === ms.topPlayerId ? ms.bottomPlayerId : ms.topPlayerId;
					}
				} else if (ms.topPlayerId && ms.bottomPlayerId) {
					const topSeed = seedMap.get(ms.topPlayerId) ?? Infinity;
					const botSeed = seedMap.get(ms.bottomPlayerId) ?? Infinity;
					ms.winnerId = topSeed <= botSeed ? ms.topPlayerId : ms.bottomPlayerId;
					ms.loserId = topSeed <= botSeed ? ms.bottomPlayerId : ms.topPlayerId;
					projected.set(matchId, { top: ms.topPlayerId, bottom: ms.bottomPlayerId });
				} else {
					continue;
				}

				if (ms.winnerNextMatchId) {
					const next = matchState.get(ms.winnerNextMatchId);
					if (next) {
						if (ms.winnerNextSlot === 'top') next.topPlayerId = ms.winnerId;
						else next.bottomPlayerId = ms.winnerId;
					}
				}
				if (ms.loserNextMatchId && ms.loserId) {
					const next = matchState.get(ms.loserNextMatchId);
					if (next) {
						if (ms.loserNextSlot === 'top') next.topPlayerId = ms.loserId;
						else next.bottomPlayerId = ms.loserId;
					}
				}

				ms.advanced = true;
				changed = true;
			}
		}

		// Build projection map: for each match that doesn't have players yet, show projected players
		const result = new Map<string, { top?: string; bottom?: string }>();
		for (const m of bracket.matches) {
			const ms = matchState.get(m.id)!;
			if (!m.topPlayerId && ms.topPlayerId) result.set(m.id, { ...result.get(m.id), top: ms.topPlayerId });
			if (!m.bottomPlayerId && ms.bottomPlayerId) result.set(m.id, { ...result.get(m.id), bottom: ms.bottomPlayerId });
		}
		return result;
	});

	function getRoundName(round: number, isGFR: boolean): string {
		if (isGFR) return 'Grand Final Reset';
		const maxW = Math.max(...bracket.matches.filter((m) => m.round > 0 && !m.id.includes('-GFR-')).map((m) => m.round));
		const maxL = Math.max(...bracket.matches.filter((m) => m.round < 0).map((m) => Math.abs(m.round)), 0);
		if (round > 0) {
			if (round === maxW) return 'Grand Final';
			if (round === maxW - 1) return 'Winners Final';
			if (round === maxW - 2) return 'Winners Semi-Final';
			if (round === maxW - 3) return 'Winners Quarter-Final';
			return `Winners Round ${round}`;
		} else {
			const absR = Math.abs(round);
			if (absR === maxL) return 'Losers Final';
			if (absR === maxL - 1) return 'Losers Semi-Final';
			if (absR === maxL - 2) return 'Losers Quarter-Final';
			return `Losers Round ${absR}`;
		}
	}

	/** Can this match be fixed? Only if ALL downstream matches are unreported (recursive). */
	function canFix(match: BracketMatch): boolean {
		if (!match.winnerId) return false;
		const allMatches = bracket.matches;

		// Special case: GF can't be fixed if GF Reset has been reported.
		// (GF doesn't have winnerNextMatchId pointing to GFR in our data model.)
		const isGF = match.id.includes('-GF-') && !match.id.includes('-GFR-');
		if (isGF) {
			const gfr = allMatches.find((m) => m.id.includes('-GFR-'));
			if (gfr?.winnerId) return false;
		}

		const checked = new Set<string>();
		function anyDownstreamReported(m: BracketMatch): boolean {
			if (checked.has(m.id)) return false;
			checked.add(m.id);
			for (const nextId of [m.winnerNextMatchId, m.loserNextMatchId]) {
				if (!nextId) continue;
				const next = allMatches.find((n) => n.id === nextId);
				if (!next) continue;
				if (next.winnerId) return true;
				if (anyDownstreamReported(next)) return true;
			}
			return false;
		}

		return !anyDownstreamReported(match);
	}

	function computeLayout(b: BracketState): BracketLayout {
		const allMatches = b.matches;

		const byRound = new Map<number, BracketMatch[]>();
		for (const m of allMatches) {
			if (!byRound.has(m.round)) byRound.set(m.round, []);
			byRound.get(m.round)!.push(m);
		}
		for (const [, ms] of byRound) ms.sort((a, x) => a.matchIndex - x.matchIndex);

		const maxRound = Math.max(...allMatches.map((m) => m.round));
		const hasGFR = allMatches.some((m) => m.id.includes('-GFR-'));
		const gfRound = hasGFR ? maxRound - 1 : maxRound;
		const gfrRound = hasGFR ? maxRound : null;

		const winRounds = [...byRound.keys()].filter((r) => r > 0 && r < gfRound).sort((a, x) => a - x);
		const losRounds = [...byRound.keys()].filter((r) => r < 0).sort((a, x) => Math.abs(a) - Math.abs(x));

		const firstWinRound = winRounds[0] ?? 1;
		const maxMatchesW = byRound.get(firstWinRound)?.length ?? 1;
		const maxMatchesL = losRounds.length > 0 ? (byRound.get(losRounds[0])?.length ?? 0) : 0;

		const winnersH = Math.max(maxMatchesW * BASE_SLOT_H, CARD_H + 8);
		const losersH = Math.max(maxMatchesL * BASE_SLOT_H, maxMatchesL > 0 ? CARD_H + 8 : 0);
		const SECTION_GAP = losersH > 0 ? 32 : 0;
		const losersSectionY = winnersH + SECTION_GAP;

		const posMap = new Map<string, { x: number; y: number }>();
		const LEFT_PAD = BADGE_SIZE / 2 + 2;

		for (let ri = 0; ri < winRounds.length; ri++) {
			const round = winRounds[ri];
			const ms = byRound.get(round)!;
			const numM = ms.length;
			const slotH = winnersH / numM;
			const colX = LEFT_PAD + ri * (CARD_W + H_GAP);
			for (let mi = 0; mi < numM; mi++) {
				posMap.set(ms[mi].id, { x: colX, y: mi * slotH + (slotH - CARD_H) / 2 });
			}
		}

		const gfMs = byRound.get(gfRound);
		const gfColX = LEFT_PAD + winRounds.length * (CARD_W + H_GAP);
		if (gfMs?.length) {
			posMap.set(gfMs[0].id, { x: gfColX, y: (winnersH - CARD_H) / 2 });
		}

		if (gfrRound !== null) {
			const gfrMs = byRound.get(gfrRound);
			if (gfrMs?.length) {
				posMap.set(gfrMs[0].id, { x: gfColX + CARD_W + H_GAP, y: (winnersH - CARD_H) / 2 });
			}
		}

		for (let ri = 0; ri < losRounds.length; ri++) {
			const round = losRounds[ri];
			const ms = byRound.get(round)!;
			const numM = ms.length;
			const slotH = losersH > 0 ? losersH / numM : BASE_SLOT_H;
			const colX = LEFT_PAD + ri * (CARD_W + H_GAP);
			for (let mi = 0; mi < numM; mi++) {
				posMap.set(ms[mi].id, { x: colX, y: losersSectionY + mi * slotH + (slotH - CARD_H) / 2 });
			}
		}

		const connectors: Connector[] = [];
		for (const match of allMatches) {
			const from = posMap.get(match.id);
			if (!from || !match.winnerNextMatchId) continue;
			const to = posMap.get(match.winnerNextMatchId);
			if (!to) continue;
			const x1 = from.x + CARD_W;
			const y1 = from.y + CARD_H / 2;
			const mx = x1 + H_GAP / 2;
			connectors.push({ x1, y1, mx, x2: to.x, y2: to.y + CARD_H / 2 });
		}

		if (gfrRound !== null) {
			const gfPos = gfMs?.length ? posMap.get(gfMs[0].id) : undefined;
			const gfrMs2 = byRound.get(gfrRound);
			const gfrPos = gfrMs2?.length ? posMap.get(gfrMs2[0].id) : undefined;
			if (gfPos && gfrPos) {
				const x1 = gfPos.x + CARD_W;
				const y1 = gfPos.y + CARD_H / 2;
				connectors.push({ x1, y1, mx: x1 + H_GAP / 2, x2: gfrPos.x, y2: gfrPos.y + CARD_H / 2 });
			}
		}

		let maxX = 0, maxY = 0;
		for (const [, p] of posMap) {
			maxX = Math.max(maxX, p.x + CARD_W);
			maxY = Math.max(maxY, p.y + CARD_H);
		}

		return {
			matchPositions: allMatches
				.map((m) => ({ match: m, ...(posMap.get(m.id) ?? { x: 0, y: 0 }) }))
				.filter((mp) => posMap.has(mp.match.id)),
			connectors,
			width: maxX + 16,
			height: maxY + 16
		};
	}

	const layout = $derived(computeLayout(bracket));
	// Separate winners and losers round labels (they can share x-positions)
	const winnersRoundLabels = $derived(
		[...new Map(
			layout.matchPositions
				.filter((mp) => mp.match.round > 0 || mp.match.id.includes('-GFR-'))
				.map((mp) => [mp.x, mp.match] as [number, BracketMatch])
		).entries()].sort((a, b) => a[0] - b[0])
	);
	const losersRoundLabels = $derived(
		[...new Map(
			layout.matchPositions
				.filter((mp) => mp.match.round < 0 && !mp.match.id.includes('-GFR-'))
				.map((mp) => [mp.x, mp.match] as [number, BracketMatch])
		).entries()].sort((a, b) => a[0] - b[0])
	);
	const losersSectionY = $derived(
		layout.matchPositions.filter((mp) => mp.match.round < 0).reduce((min, mp) => Math.min(min, mp.y), Infinity)
	);
</script>

<div class="mb-2">
	<label class="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none">
		<input type="checkbox" bind:checked={showProjected}
			class="rounded border-input bg-background text-primary focus:ring-ring" />
		Show Projected
	</label>
</div>
<div class="overflow-x-auto rounded-xl border border-border bg-background/60 p-3 cursor-grab active:cursor-grabbing"
	role="region" aria-label="Bracket"
	onmousedown={(e) => {
		const el = e.currentTarget;
		if ((e.target as HTMLElement).closest('button, a, input, label')) return;
		e.preventDefault();
		const startX = e.clientX;
		const startScroll = el.scrollLeft;
		el.style.cursor = 'grabbing';
		const onMove = (ev: MouseEvent) => { el.scrollLeft = startScroll - (ev.clientX - startX); };
		const onUp = () => { el.style.cursor = ''; window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp); };
		window.addEventListener('mousemove', onMove);
		window.addEventListener('mouseup', onUp);
	}}>
	<!-- Winners round labels -->
	<div class="relative" style="width: {layout.width}px; height: 16px; margin-bottom: 2px">
		{#each winnersRoundLabels as [x, match]}
			<div class="absolute text-[9px] font-semibold text-muted-foreground uppercase tracking-wider truncate" style="left: {x}px; width: {CARD_W}px">
				{getRoundName(match.round, match.id.includes('-GFR-'))}
			</div>
		{/each}
	</div>
	<div class="relative" style="width: {layout.width}px; height: {layout.height}px">
		<!-- Losers round labels (inside bracket at losers section y) -->
		{#if losersRoundLabels.length > 0 && losersSectionY < Infinity}
			{#each losersRoundLabels as [x, match]}
				<div class="absolute text-[9px] font-semibold text-muted-foreground uppercase tracking-wider truncate pointer-events-none"
					style="left: {x}px; top: {losersSectionY - 16}px; width: {CARD_W}px">
					{getRoundName(match.round, false)}
				</div>
			{/each}
		{/if}
		<svg class="absolute inset-0 pointer-events-none overflow-visible"
			width={layout.width} height={layout.height}>
			{#each layout.connectors as c}
				<line x1={c.x1} y1={c.y1} x2={c.mx} y2={c.y1} stroke="var(--bracket-connector)" stroke-width="1.5" stroke-linecap="round" />
				{#if c.y1 !== c.y2}
					<line x1={c.mx} y1={c.y1} x2={c.mx} y2={c.y2} stroke="var(--bracket-connector)" stroke-width="1.5" stroke-linecap="round" />
				{/if}
				<line x1={c.mx} y1={c.y2} x2={c.x2} y2={c.y2} stroke="var(--bracket-connector)" stroke-width="1.5" stroke-linecap="round" />
			{/each}
		</svg>

		{#each layout.matchPositions as { match, x, y }}
			{@const proj = projectedPlayers.get(match.id)}
			{@const topId = match.topPlayerId ?? proj?.top}
			{@const botId = match.bottomPlayerId ?? proj?.bottom}
			{@const top = getEntrant(topId)}
			{@const bot = getEntrant(botId)}
			{@const topIsProjected = !match.topPlayerId && !!proj?.top}
			{@const botIsProjected = !match.bottomPlayerId && !!proj?.bottom}
			{@const ready = isReady(match)}
			{@const called = ready && !!match.calledAt}
			{@const accent = called ? 'var(--accent-called)' : match.isStream && ready ? 'var(--accent-stream)' : ready ? 'var(--accent-ready)' : match.winnerId ? 'var(--accent-completed)' : 'var(--accent-waiting)'}
			{@const waveInfo = waveMap?.get(match.id)}
			{@const letter = matchLetterMap.get(match.id) ?? ''}

			<!-- Letter badge -->
			{#if letter}
				<div class="absolute rounded-full bg-zinc-700 dark:bg-zinc-600 flex items-center justify-center text-white font-bold pointer-events-none"
					style="left: {x - BADGE_SIZE / 2 - 1}px; top: {y}px; width: {BADGE_SIZE}px; height: {BADGE_SIZE}px; font-size: {letter.length > 1 ? '7px' : '9px'}; z-index: 10;">
					{letter}
				</div>
			{/if}

			<div class="absolute rounded border border-border bg-card match-card {editingSlot?.matchId === match.id ? '' : 'overflow-hidden'} {called ? 'msv-pulse accent-glow-called' : ''} {ready ? 'match-card-interactive' : ''}"
				style="left: {x}px; top: {y}px; width: {CARD_W}px; border-left: 3px solid {accent}; {waveInfo && !match.winnerId ? `background: ${waveInfo.color}` : ''}{editingSlot?.matchId === match.id ? '; z-index: 60;' : ''}"
			>

				<!-- Top player -->
				<div class="flex items-center gap-1 px-1.5 border-b border-border/50
					{match.winnerId === match.topPlayerId ? 'bg-bracket-winner-bg' :
					 match.winnerId && match.topPlayerId ? 'opacity-40' : ''}"
					style="height: {CARD_H / 2}px;">
					<span class="text-[9px] font-mono text-muted-foreground w-4 text-right shrink-0 tabular-nums">
						{top ? top.initialSeed : ''}
					</span>
					{#if !match.winnerId && onPlacePlayer && editingSlot?.matchId === match.id && editingSlot?.slot === 'top'}
						<div class="flex-1 relative">
							<input type="text" bind:value={editSearch} placeholder="Search..."
								class="w-full rounded border border-input bg-secondary px-1 py-0.5 text-[10px] text-foreground"
								autofocus
								onkeydown={(e) => { if (e.key === 'Escape') editingSlot = null; }}
							/>
							<div class="absolute left-0 top-full z-50 mt-0.5 w-40 max-h-36 overflow-y-auto rounded border border-border bg-card shadow-lg">
								{#each editFilteredEntrants as e}
									<button onclick={() => pickPlayer(e.id)}
										class="block w-full text-left px-2 py-0.5 text-[10px] text-foreground hover:bg-accent truncate">
										{e.gamerTag}
									</button>
								{/each}
							</div>
						</div>
					{:else}
						<!-- svelte-ignore a11y_click_events_have_key_events -->
						<!-- svelte-ignore a11y_no_static_element_interactions -->
						<span class="flex-1 truncate text-xs {topIsProjected ? 'text-bracket-projected italic' : match.winnerId === match.topPlayerId ? 'text-bracket-winner font-semibold' : !top && !match.topPlayerId ? 'text-muted-foreground italic text-[10px]' : 'text-foreground font-medium'} {!match.winnerId && onPlacePlayer ? 'cursor-pointer hover:underline' : ''}"
							onclick={() => { if (!match.winnerId && onPlacePlayer) startEdit(match.id, 'top'); }}>
							{top?.gamerTag ?? (match.topPlayerId ? '?' : slotLabel(match.id, 'top'))}
						</span>
					{/if}
					{#if match.topScore !== undefined}
						<span class="text-[10px] font-mono tabular-nums {match.winnerId === match.topPlayerId ? 'text-bracket-winner font-bold' : 'text-muted-foreground'} shrink-0">
							{match.topScore}
						</span>
					{/if}
					{#if waveInfo && !match.winnerId}
						<span class="shrink-0 rounded-full w-3.5 h-3.5 flex items-center justify-center text-[7px] font-bold text-white"
							style="background: {waveInfo.badgeColor}">{waveInfo.wave}</span>
					{/if}
				</div>

				<!-- Bottom player -->
				<div class="flex items-center gap-1 px-1.5
					{match.winnerId === match.bottomPlayerId ? 'bg-bracket-winner-bg' :
					 match.winnerId && match.bottomPlayerId ? 'opacity-40' : ''}"
					style="height: {CARD_H / 2}px;">
					<span class="text-[9px] font-mono text-muted-foreground w-4 text-right shrink-0 tabular-nums">
						{bot ? bot.initialSeed : ''}
					</span>
					{#if !match.winnerId && onPlacePlayer && editingSlot?.matchId === match.id && editingSlot?.slot === 'bottom'}
						<div class="flex-1 relative">
							<input type="text" bind:value={editSearch} placeholder="Search..."
								class="w-full rounded border border-input bg-secondary px-1 py-0.5 text-[10px] text-foreground"
								autofocus
								onkeydown={(e) => { if (e.key === 'Escape') editingSlot = null; }}
							/>
							<div class="absolute left-0 top-full z-50 mt-0.5 w-40 max-h-36 overflow-y-auto rounded border border-border bg-card shadow-lg">
								{#each editFilteredEntrants as e}
									<button onclick={() => pickPlayer(e.id)}
										class="block w-full text-left px-2 py-0.5 text-[10px] text-foreground hover:bg-accent truncate">
											{e.gamerTag}
									</button>
								{/each}
							</div>
						</div>
					{:else}
						<!-- svelte-ignore a11y_click_events_have_key_events -->
						<!-- svelte-ignore a11y_no_static_element_interactions -->
						<span class="flex-1 truncate text-xs {botIsProjected ? 'text-bracket-projected italic' : match.winnerId === match.bottomPlayerId ? 'text-bracket-winner font-semibold' : !bot && !match.bottomPlayerId ? 'text-muted-foreground italic text-[10px]' : 'text-foreground font-medium'} {!match.winnerId && onPlacePlayer ? 'cursor-pointer hover:underline' : ''}"
							onclick={() => { if (!match.winnerId && onPlacePlayer) startEdit(match.id, 'bottom'); }}>
							{bot?.gamerTag ?? (match.bottomPlayerId ? '?' : slotLabel(match.id, 'bottom'))}
						</span>
					{/if}
					{#if match.bottomScore !== undefined}
						<span class="text-[10px] font-mono tabular-nums {match.winnerId === match.bottomPlayerId ? 'text-bracket-winner font-bold' : 'text-muted-foreground'} shrink-0">
							{match.bottomScore}
						</span>
					{/if}
				</div>

				<!-- Footer: station + action buttons (compact) -->
				{#if ready || match.winnerId}
					<div class="flex items-center justify-between px-1.5 py-0.5 border-t border-border/50 bg-muted/20">
						<div class="flex items-center gap-1 min-w-0 overflow-hidden">
							{#if match.station !== undefined}
								{#if match.isStream}
									<a href="https://twitch.tv/microspacing" target="_blank"
										class="text-[10px] text-primary hover:text-primary/80 shrink-0">STREAM</a>
								{:else}
									<span class="text-[10px] text-muted-foreground shrink-0">Stn {match.station}</span>
								{/if}
							{:else if ready}
								<span class="text-[10px] text-warning shrink-0">Waiting</span>
							{/if}
						</div>
						<div class="flex items-center gap-0.5 shrink-0">
							{#if onCall && ready}
								<button onclick={() => onCall!(match)}
									class="rounded px-1.5 py-px text-[10px] font-medium transition-colors
										{called ? 'bg-amber-100 text-amber-800 hover:bg-amber-200 dark:bg-amber-900/30 dark:text-amber-400 dark:hover:bg-amber-900/50' : 'border border-border text-muted-foreground hover:text-amber-700 hover:border-amber-500 dark:hover:text-amber-400 dark:hover:border-amber-600'}">
									{#if called && match.calledAt}{elapsed(match.calledAt)}{:else}{called ? 'Called' : 'Call'}{/if}
								</button>
							{/if}
							{#if onStream && ready}
								<button onclick={() => onStream!(match)}
									class="rounded px-1 py-px text-[10px] transition-colors inline-flex items-center
										{match.isStream ? 'text-primary bg-primary/10 hover:bg-red-900/20 hover:text-red-400' : 'text-muted-foreground hover:text-primary hover:bg-primary/10'}"
									title={match.isStream ? 'Remove from stream' : 'Set as stream match'}>
									<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
										<rect x="2" y="3" width="20" height="14" rx="2" />
										<path d="M8 21h8" /><path d="M12 17v4" />
									</svg>
								</button>
							{/if}
							{#if onReport}
								{#if ready}
									<button onclick={() => onReport!(match)}
										class="rounded bg-primary px-1.5 py-px text-[10px] font-medium text-primary-foreground hover:bg-primary/90">
										Report
									</button>
								{:else if match.winnerId && match.topPlayerId && match.bottomPlayerId && canFix(match)}
									<button onclick={() => onReport!(match)}
										class="rounded border border-yellow-500/50 px-1.5 py-px text-[10px] text-yellow-700 hover:bg-yellow-100 dark:border-yellow-700/50 dark:text-yellow-500 dark:hover:bg-yellow-900/20">
										Fix
									</button>
								{/if}
							{/if}
						</div>
					</div>
				{/if}
			</div>
		{/each}
	</div>
</div>
