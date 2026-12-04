<script lang="ts">
	import { onMount } from 'svelte';

	// ---------------------------------------------------------------------------
	// Config state
	// ---------------------------------------------------------------------------

	interface DiscordConfig {
		eventSlug: string;
		attendeeCap: 32 | 64;
		registrationDay: string;
		registrationHour: number;
		registrationMinute: number;
		announcementTemplate: string;
		paused: boolean;
		waitlistCreated: boolean;
		nearCapAlerted: boolean;
		fastestRegPosted: boolean;
		updatedAt: number;
	}

	let config = $state<DiscordConfig>({
		eventSlug: '',
		attendeeCap: 32,
		registrationDay: 'wed',
		registrationHour: 8,
		registrationMinute: 30,
		announcementTemplate: '',
		paused: false,
		waitlistCreated: false,
		nearCapAlerted: false,
		fastestRegPosted: false,
		updatedAt: 0
	});

	const SEND_CHANNELS = [
		{ value: 'general',          label: '#general' },
		{ value: 'announcements',    label: '#announcements' },
		{ value: 'talk-to-balrog',   label: '#talk-to-balrog' }
	];

	let pingRunning = $state(false);
	let pingMessage = $state('');
	let pingChannel = $state('general');
	let pingResult = $state<{ ok: boolean; msg: string } | null>(null);

	let registerRunning = $state(false);
	let registerResult = $state<{ ok: boolean; msg: string } | null>(null);

	async function registerSlashCommands() {
		registerRunning = true;
		registerResult = null;
		const res = await fetch('/api/discord/register-commands', { method: 'POST' });
		const data = await res.json().catch(() => ({}));
		if (res.ok) {
			const names = (data['registered'] as string[] | undefined) ?? [];
			registerResult = { ok: true, msg: `Registered ${names.length} command(s): ${names.join(', ')}` };
		} else {
			registerResult = { ok: false, msg: (data['error'] as string | undefined) ?? `HTTP ${res.status}` };
		}
		registerRunning = false;
	}

	// --- Manual fastest reg ---
	let fastestRegSlug = $state('');
	let fastestRegRunning = $state(false);
	let fastestRegResult = $state<{ ok: boolean; msg: string } | null>(null);
	let fastestRegPostToReal = $state(false);

	async function sendFastestReg() {
		const slug = fastestRegSlug.trim();
		if (!slug) return;
		fastestRegRunning = true;
		fastestRegResult = null;
		const res = await fetch('/api/discord/test-trigger', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ action: 'fastest-reg', eventSlug: slug, postToReal: fastestRegPostToReal })
		});
		const data = await res.json().catch(() => ({}));
		fastestRegResult = res.ok
			? { ok: true, msg: data.message ?? `Posted! Winner: ${data.winner}` }
			: { ok: false, msg: data.error ?? 'Failed' };
		fastestRegRunning = false;
	}

	// --- New season leaderboard ---
	let newSeasonRunning = $state(false);
	let newSeasonResult = $state<{ ok: boolean; msg: string } | null>(null);

	async function createNewSeason() {
		newSeasonRunning = true;
		newSeasonResult = null;
		const res = await fetch('/api/discord/test-trigger', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ action: 'new-season' })
		});
		const data = await res.json().catch(() => ({}));
		newSeasonResult = res.ok
			? { ok: true, msg: data.message ?? 'New season created!' }
			: { ok: false, msg: data.error ?? 'Failed' };
		newSeasonRunning = false;
	}

	async function sendPing() {
		if (!pingMessage.trim()) return;
		pingRunning = true;
		pingResult = null;
		const res = await fetch('/api/discord/ping', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ message: pingMessage.trim(), channel: pingChannel })
		});
		const data = await res.json().catch(() => ({}));
		if (res.ok) {
			const label = SEND_CHANNELS.find(c => c.value === pingChannel)?.label ?? pingChannel;
			pingResult = { ok: true, msg: `Sent to ${label}.` };
			pingMessage = '';
		} else {
			pingResult = { ok: false, msg: (data as { error?: string }).error ?? `HTTP ${res.status}` };
		}
		pingRunning = false;
	}

	let configLoading = $state(true);
	let configSaving = $state(false);
	let configError = $state('');
	let configSaved = $state(false);

	// Form-bound copies so we don't mutate config until save
	let eventSlugInput = $state('');
	let attendeeCapInput = $state<32 | 64>(32);
	let regDayInput = $state('wed');
	let regHourInput = $state(8);
	let regMinuteInput = $state(30);
	let announcementTemplateInput = $state('');

	async function loadConfig() {
		configLoading = true;
		configError = '';
		try {
			const res = await fetch('/api/discord/config');
			if (res.ok) {
				config = await res.json();
				eventSlugInput = config.eventSlug;
				attendeeCapInput = config.attendeeCap;
				regDayInput = config.registrationDay;
				regHourInput = config.registrationHour;
				regMinuteInput = config.registrationMinute;
				announcementTemplateInput = config.announcementTemplate || DEFAULT_TEMPLATE;
			} else {
				const data = await res.json().catch(() => ({}));
				configError = (data as { error?: string }).error ?? `HTTP ${res.status}`;
				announcementTemplateInput = DEFAULT_TEMPLATE;
			}
		} catch (e) {
			configError = e instanceof Error ? e.message : 'Failed to load config.';
			announcementTemplateInput = DEFAULT_TEMPLATE;
		} finally {
			configLoading = false;
		}
	}

	async function saveConfig() {
		configSaving = true;
		configError = '';
		configSaved = false;
		const res = await fetch('/api/discord/config', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				eventSlug: eventSlugInput.trim(),
				attendeeCap: attendeeCapInput,
				registrationDay: regDayInput,
				registrationHour: Number(regHourInput),
				registrationMinute: Number(regMinuteInput),
				// Only save a custom template if it differs from the default.
			announcementTemplate: announcementTemplateInput.trim() === DEFAULT_TEMPLATE.trim() ? '' : announcementTemplateInput
			})
		});
		if (res.ok) {
			config = await res.json();
			configSaved = true;
			setTimeout(() => (configSaved = false), 3000);
		} else {
			const data = await res.json().catch(() => ({}));
			configError = (data as { error?: string }).error ?? 'Failed to save config.';
		}
		configSaving = false;
	}

	// Extract slug from a full start.gg URL if pasted
	function normaliseSlug(raw: string): string {
		// "https://www.start.gg/tournament/foo/event/bar" → "tournament/foo/event/bar"
		const match = raw.match(/start\.gg\/(tournament\/.+)/);
		return match ? match[1] : raw;
	}

	function onSlugInput(e: Event) {
		const val = (e.target as HTMLInputElement).value;
		eventSlugInput = normaliseSlug(val);
	}

	// ---------------------------------------------------------------------------
	// Pause / Resume bot
	// ---------------------------------------------------------------------------

	let pauseRunning = $state(false);
	let pauseError = $state('');

	async function togglePause() {
		pauseRunning = true;
		pauseError = '';
		const res = await fetch('/api/discord/config', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ paused: !config.paused })
		});
		if (res.ok) {
			config = await res.json();
		} else {
			const data = await res.json().catch(() => ({}));
			pauseError = (data as { error?: string }).error ?? 'Failed to toggle pause.';
		}
		pauseRunning = false;
	}

	// ---------------------------------------------------------------------------
	// Waitlist flag reset
	// ---------------------------------------------------------------------------

	let resetWaitlistRunning = $state(false);
	let resetWaitlistResult = $state<{ ok: boolean; msg: string } | null>(null);

	async function resetWaitlistFlag() {
		resetWaitlistRunning = true;
		resetWaitlistResult = null;
		const res = await fetch('/api/discord/config', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ waitlistCreated: false, nearCapAlerted: false })
		});
		if (res.ok) {
			config = await res.json();
			resetWaitlistResult = { ok: true, msg: 'Waitlist flag reset — monitoring will resume.' };
			setTimeout(() => (resetWaitlistResult = null), 4000);
		} else {
			const data = await res.json().catch(() => ({}));
			resetWaitlistResult = { ok: false, msg: (data as { error?: string }).error ?? 'Failed to reset.' };
		}
		resetWaitlistRunning = false;
	}

	// ---------------------------------------------------------------------------
	// Manual actions (real channels, flip flags)
	// ---------------------------------------------------------------------------

	let manualWaitlistRunning = $state(false);
	let manualWaitlistResult = $state<{ ok: boolean; msg: string } | null>(null);

	async function triggerManualWaitlist() {
		manualWaitlistRunning = true;
		manualWaitlistResult = null;
		const res = await fetch('/api/discord/manual-action', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ action: 'waitlist' })
		});
		const data = await res.json().catch(() => ({}));
		if (res.ok) {
			manualWaitlistResult = { ok: true, msg: data.message ?? 'Waitlist created!' };
			config.waitlistCreated = true;
			config.nearCapAlerted = true;
		} else {
			manualWaitlistResult = { ok: false, msg: data.error ?? 'Failed' };
		}
		manualWaitlistRunning = false;
	}

	let manualFastestRegRunning = $state(false);
	let manualFastestRegResult = $state<{ ok: boolean; msg: string } | null>(null);

	async function triggerManualFastestReg() {
		manualFastestRegRunning = true;
		manualFastestRegResult = null;
		const res = await fetch('/api/discord/manual-action', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ action: 'fastest-reg' })
		});
		const data = await res.json().catch(() => ({}));
		if (res.ok) {
			manualFastestRegResult = { ok: true, msg: data.message ?? 'Fastest reg posted!' };
			config.fastestRegPosted = true;
		} else {
			manualFastestRegResult = { ok: false, msg: data.error ?? 'Failed' };
		}
		manualFastestRegRunning = false;
	}

	let resetFastestRegRunning = $state(false);
	let resetFastestRegResult = $state<{ ok: boolean; msg: string } | null>(null);

	async function resetFastestRegFlag() {
		resetFastestRegRunning = true;
		resetFastestRegResult = null;
		const res = await fetch('/api/discord/config', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ fastestRegPosted: false })
		});
		if (res.ok) {
			config = await res.json();
			resetFastestRegResult = { ok: true, msg: 'Fastest reg flag reset.' };
			setTimeout(() => (resetFastestRegResult = null), 4000);
		} else {
			const data = await res.json().catch(() => ({}));
			resetFastestRegResult = { ok: false, msg: (data as { error?: string }).error ?? 'Failed to reset.' };
		}
		resetFastestRegRunning = false;
	}

	// ---------------------------------------------------------------------------
	// Pre-tournament setup
	// ---------------------------------------------------------------------------

	interface StepResult {
		step: string;
		ok: boolean;
		detail: string;
	}

	let setupRunning = $state(false);
	let setupLog = $state<StepResult[]>([]);
	let setupError = $state('');
	let setupDone = $state(false);
	let setupDry = $state(false);

	async function runPreTournamentSetup() {
		setupRunning = true;
		setupLog = [];
		setupError = '';
		setupDone = false;

		const url = setupDry
			? '/api/discord/pre-tournament-setup?dry=true'
			: '/api/discord/pre-tournament-setup';
		const res = await fetch(url, { method: 'POST' });
		const data = await res.json().catch(() => ({}));

		if (!res.ok) {
			setupError = (data as { error?: string }).error ?? `HTTP ${res.status}`;
		} else {
			const body = data as { ok: boolean; log: StepResult[] };
			setupLog = body.log ?? [];
			setupDone = true;
		}
		setupRunning = false;
	}

	// ---------------------------------------------------------------------------
	// Announcement (manual override)
	// ---------------------------------------------------------------------------

	let announceRunning = $state(false);
	let announceError = $state('');
	let announceDone = $state(false);

	async function sendAnnouncementNow() {
		announceRunning = true;
		announceError = '';
		announceDone = false;

		const res = await fetch('/api/discord/announce', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ test: false })
		});
		const data = await res.json().catch(() => ({}));

		if (!res.ok) {
			announceError = (data as { error?: string }).error ?? `HTTP ${res.status}`;
		} else {
			announceDone = true;
		}
		announceRunning = false;
	}

	// ---------------------------------------------------------------------------
	// Test triggers (all post to test channels)
	// ---------------------------------------------------------------------------

	let testRunning = $state('');
	let testResult = $state<{ ok: boolean; msg: string } | null>(null);

	async function runTest(action: string) {
		testRunning = action;
		testResult = null;
		const res = await fetch('/api/discord/test-trigger', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ action })
		});
		const data = await res.json();
		testResult = res.ok
			? { ok: true, msg: data.message ?? JSON.stringify(data) }
			: { ok: false, msg: data.error ?? 'Failed' };
		testRunning = '';
	}

	// ---------------------------------------------------------------------------
	// Derived helpers
	// ---------------------------------------------------------------------------

	let shortSlug = $derived.by(() => {
		const s = config.eventSlug;
		const parts = s.split('/');
		if (parts.length >= 4) return `${parts[1]}/${parts[3]}`;
		return s || '—';
	});

	/** Compute the next scheduled announcement as a human-readable string. */
	let nextAnnouncement = $derived.by(() => {
		const dayLabels: Record<string, string> = {
			mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday',
			thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday'
		};
		const day = dayLabels[config.registrationDay] ?? config.registrationDay;
		const h = String(config.registrationHour).padStart(2, '0');
		const m = String(config.registrationMinute).padStart(2, '0');
		return `${day} at ${h}:${m} Vancouver time`;
	});

	const DEFAULT_TEMPLATE =
		`@everyone ~ registration for next week's event is open!\n\n` +
		`- {{cap}} player cap.\n` +
		`- for venue access, see: #how-to-get-to-the-venue .\n` +
		`- **:warning: BRING YOUR NINTENDO SWITCHES (DOCK, CONSOLE, POWER CABLE, AND HDMI) WITH GAME CUBE ADAPTERS :warning:**\n` +
		`- if you are trying to register, but we've already reached the cap, please drop your StartGG tag ` +
		`(and say if you can bring a setup) at #add-me-to-the-waitlist once it opens. ` +
		`Are you from out-of-region? If so, you have priority in the waitlist!\n\n` +
		`PS If you can't bring a full setup, but would still like to contribute, _please bring your GCC adapter_.\n\n` +
		`https://start.gg/{{slug}}`;

	const inputClass =
		'mt-1 block w-full rounded-lg border border-input bg-secondary px-3 py-2 text-foreground placeholder-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring';

	const days = [
		{ value: 'mon', label: 'Monday' },
		{ value: 'tue', label: 'Tuesday' },
		{ value: 'wed', label: 'Wednesday' },
		{ value: 'thu', label: 'Thursday' },
		{ value: 'fri', label: 'Friday' },
		{ value: 'sat', label: 'Saturday' },
		{ value: 'sun', label: 'Sunday' }
	];

	// What the scheduler has been doing: when it last called each job and what the hub decided.
	type JobRun = { at: number; fired: boolean; reason: string };
	type ScheduleStatus = {
		now: number;
		announcement: { nextAt: number; willPost: boolean; onlyOpens: boolean; blockedBy: string | null; lastCall: JobRun | null; lastPost: JobRun | null };
		waitlist: { created: boolean; lastCall: JobRun | null; callsLastHour: number };
	};
	let scheduleStatus = $state<ScheduleStatus | null>(null);
	async function loadScheduleStatus() {
		try {
			const res = await fetch('/api/discord/schedule-status');
			if (res.ok) scheduleStatus = await res.json();
		} catch { /* shown as "unknown" */ }
	}
	const vancouverTime = (ms: number) =>
		new Date(ms - 7 * 3600_000).toLocaleString('en-CA', {
			timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
		});
	function ago(ms: number, now: number): string {
		const minutes = Math.max(0, Math.round((now - ms) / 60000));
		if (minutes < 60) return `${minutes} min ago`;
		if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
		return `${Math.round(minutes / 1440)} days ago`;
	}

	onMount(() => { loadConfig(); loadScheduleStatus(); });
</script>

<main class="mx-auto max-w-3xl px-4 py-8">
	<a href="/dashboard" class="text-sm text-primary hover:text-primary/80">&larr; Dashboard</a>
	<h1 class="mt-4 text-2xl font-bold text-foreground">Discord Setup</h1>
	<p class="mt-1 text-muted-foreground">Configure event, automation, and pre-tournament tasks.</p>

	{#if configLoading}
		<div class="mt-8 flex items-center gap-2 text-muted-foreground">
			<div class="h-2 w-2 rounded-full bg-primary animate-pulse"></div>
			Loading config…
		</div>
	{:else}

	<!-- ── Status Card ── -->
	<div class="mt-6 rounded-xl border {config.paused ? 'border-warning-border bg-warning-muted' : config.eventSlug ? 'border-primary bg-primary/10' : 'border-dashed border-border bg-card/50'} p-4">
		<div class="flex items-start justify-between gap-4">
			<div class="min-w-0 flex-1">
				<div class="flex items-center gap-2">
					<p class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Current Event</p>
					{#if config.paused}
						<span class="rounded-full bg-warning-muted px-2 py-0.5 text-xs font-semibold text-warning border border-warning-border">PAUSED</span>
					{:else if config.eventSlug}
						<span class="flex items-center gap-1 text-xs text-success">
							<span class="inline-block h-1.5 w-1.5 rounded-full bg-success"></span>Active
						</span>
					{/if}
				</div>
				{#if config.eventSlug}
					<p class="mt-1 font-mono text-sm text-foreground break-all">{config.eventSlug}</p>
					<div class="mt-1.5 flex flex-wrap gap-3 text-xs text-muted-foreground">
						<span>Cap: <span class="text-foreground">{config.attendeeCap}</span></span>
						<span>Announcement: <span class="text-foreground">{nextAnnouncement}</span></span>
						<span>Waitlist: <span class="text-foreground">{config.waitlistCreated ? 'Created' : 'Monitoring'}</span></span>
							<span>Fastest Reg: <span class="text-foreground">{config.fastestRegPosted ? 'Posted' : 'Waiting'}</span></span>
					</div>
				{:else}
					<p class="mt-1 text-sm text-muted-foreground">No event configured — set one below.</p>
				{/if}
			</div>
			<div class="flex shrink-0 flex-col items-end gap-2">
				<button onclick={loadConfig}
					class="rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground hover:border-primary hover:text-primary transition-colors">
					Refresh
				</button>
				<button onclick={togglePause} disabled={pauseRunning}
					class="rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50
						{config.paused
							? 'border-green-700 bg-green-900/20 text-success hover:border-green-600'
							: 'border-amber-700 bg-amber-900/20 text-warning hover:border-amber-600'}">
					{pauseRunning ? '…' : config.paused ? 'Resume Bot' : 'Pause Bot'}
				</button>
			</div>
		</div>
		{#if pauseError}<p class="mt-2 text-xs text-destructive">{pauseError}</p>{/if}
	</div>

	<!-- ── Timeline ── -->
	<div class="mt-8 space-y-0">

	<!-- ── Step 1: Event Configuration ── -->
	<div class="flex gap-4">
		<div class="flex flex-col items-center">
			<div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-primary bg-primary/10 text-xs font-bold text-primary">1</div>
			<div class="mt-1 w-px flex-1 bg-secondary"></div>
		</div>
		<div class="pb-6 pt-1 min-w-0 flex-1">
		<p class="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Event Configuration</p>

		<div class="mt-4 space-y-4">
			<div>
				<label for="event-slug" class="block text-sm font-medium text-foreground">
					StartGG event URL or slug <span class="text-destructive">*</span>
				</label>
				<p class="mt-0.5 text-xs text-muted-foreground">
					Paste the full start.gg URL or just the slug like
					<code class="text-muted-foreground">tournament/micro-132/event/ultimate-singles</code>.
				</p>
				<input
					id="event-slug"
					type="text"
					value={eventSlugInput}
					oninput={onSlugInput}
					placeholder="tournament/microspacing-vancouver-133/event/ultimate-singles"
					class={inputClass}
				/>
				{#if eventSlugInput}
					<p class="mt-1 text-xs text-muted-foreground">
						Short slug: <span class="text-foreground">{shortSlug}</span>
					</p>
				{/if}
			</div>

			<div class="grid gap-4 sm:grid-cols-2">
				<div>
					<label for="attendee-cap" class="block text-sm font-medium text-foreground">Attendee cap</label>
					<select id="attendee-cap" bind:value={attendeeCapInput} class={inputClass}>
						<option value={32}>32 (micro)</option>
						<option value={64}>64 (macro)</option>
					</select>
				</div>

				<div>
					<label for="reg-day" class="block text-sm font-medium text-foreground">
						Announcement day <span class="text-xs text-muted-foreground">(Vancouver time)</span>
					</label>
					<select id="reg-day" bind:value={regDayInput} class={inputClass}>
						{#each days as d}
							<option value={d.value}>{d.label}</option>
						{/each}
					</select>
				</div>

				<div>
					<label for="reg-hour" class="block text-sm font-medium text-foreground">Hour (0–23, Vancouver time)</label>
					<input
						id="reg-hour"
						type="number"
						min="0"
						max="23"
						bind:value={regHourInput}
						class={inputClass}
					/>
				</div>

				<div>
					<label for="reg-minute" class="block text-sm font-medium text-foreground">Minute (0–59)</label>
					<input
						id="reg-minute"
						type="number"
						min="0"
						max="59"
						bind:value={regMinuteInput}
						class={inputClass}
					/>
				</div>
			</div>

			<!-- Announcement template -->
			<div>
				<label for="announce-template" class="block text-sm font-medium text-foreground">
					Announcement message template
				</label>
				<p class="mt-0.5 text-xs text-muted-foreground">
					Leave blank to use the default message.
					<code class="text-muted-foreground">&#123;&#123;slug&#125;&#125;</code> and
					<code class="text-muted-foreground">&#123;&#123;cap&#125;&#125;</code> will be replaced.
				</p>
				<textarea
					id="announce-template"
					bind:value={announcementTemplateInput}
					rows={8}
					placeholder={"Leave blank to use the default message. Supports {{slug}} and {{cap}}."}
					class="mt-1 block w-full rounded-lg border border-input bg-secondary px-3 py-2 font-mono text-sm text-foreground placeholder-muted-foreground focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring"
				></textarea>
				<div class="mt-1 flex items-center justify-between gap-3">
					{#if announcementTemplateInput.trim() && announcementTemplateInput.trim() !== DEFAULT_TEMPLATE.trim()}
						<p class="text-xs text-warning">Custom template active — default message will not be used.</p>
					{:else}
						<p class="text-xs text-muted-foreground">Using default message.</p>
					{/if}
					{#if announcementTemplateInput.trim() !== DEFAULT_TEMPLATE.trim()}
						<button
							type="button"
							onclick={() => (announcementTemplateInput = DEFAULT_TEMPLATE)}
							class="shrink-0 text-xs text-muted-foreground hover:text-foreground transition-colors"
						>
							Revert to default
						</button>
					{/if}
				</div>
			</div>

			{#if configError}
				<div class="rounded-lg border border-destructive-border bg-destructive-muted p-3 text-sm text-destructive">
					{configError}
				</div>
			{/if}

			<div class="flex items-center gap-3">
				<button
					type="button"
					onclick={saveConfig}
					disabled={configSaving}
					class="rounded-lg bg-primary px-5 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors"
				>
					{configSaving ? 'Saving…' : 'Save Config'}
				</button>

				{#if configSaved}
					<span class="text-sm text-success">Saved.</span>
				{/if}

				{#if config.updatedAt}
					<span class="ml-auto text-xs text-muted-foreground">
						Last saved {new Date(config.updatedAt).toLocaleString()}
					</span>
				{/if}
			</div>
		</div>
	</div>
	</div>

	<!-- ── Step 2: Pre-Tournament Setup ── -->
	<div class="flex gap-4">
		<div class="flex flex-col items-center">
			<div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-primary bg-primary/10 text-xs font-bold text-primary">2</div>
			<div class="mt-1 w-px flex-1 bg-secondary"></div>
		</div>
		<div class="pb-6 pt-1 min-w-0 flex-1">
		<p class="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Pre-Tournament Setup</p>
		<p class="mb-3 text-xs text-muted-foreground">Lock old threads, create forum posts for top-8 graphic, drop-outs, and priority registration.</p>

		{#if !config.eventSlug}
			<div class="mt-4 rounded-lg border border-warning-border bg-warning-muted p-3 text-sm text-warning">
				Set and save an event slug above before running setup.
			</div>
		{:else}
			<div class="mt-4 rounded-lg border border-border bg-card/50 p-4">
				<p class="text-sm text-muted-foreground">
					Event: <span class="font-mono text-foreground">{config.eventSlug}</span>
				</p>
				<p class="mt-0.5 text-sm text-muted-foreground">
					Cap: <span class="text-foreground">{config.attendeeCap} players</span>
				</p>
			</div>

			<div class="mt-4 flex flex-wrap items-center gap-3">
				<button
					type="button"
					onclick={runPreTournamentSetup}
					disabled={setupRunning}
					class="rounded-lg {setupDry ? 'bg-secondary hover:bg-accent' : 'bg-primary hover:bg-primary/90'} px-5 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50 transition-colors"
				>
					{setupRunning ? 'Running…' : setupDry ? 'Dry Run' : 'Run Pre-Tournament Setup'}
				</button>

				<label class="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground select-none">
					<input
						type="checkbox"
						bind:checked={setupDry}
						class="h-4 w-4 rounded border-border bg-secondary accent-primary"
					/>
					Dry run (uses test channels)
				</label>
			</div>
		{/if}

		{#if setupError}
			<div class="mt-4 rounded-lg border border-destructive-border bg-destructive-muted p-3 text-sm text-destructive">
				{setupError}
			</div>
		{/if}

		{#if setupLog.length > 0}
			<div class="mt-4 space-y-1.5">
				{#each setupLog as step}
					<div
						class="flex items-start gap-2 rounded-lg border px-3 py-2 text-sm
							{step.ok
								? 'border-success-border bg-success-muted'
								: 'border-destructive-border bg-destructive-muted'}"
					>
						<span class="mt-0.5 shrink-0 {step.ok ? 'text-success' : 'text-destructive'}">
							{step.ok ? '✓' : '✗'}
						</span>
						<div class="min-w-0">
							<div class="font-medium {step.ok ? 'text-success' : 'text-destructive'}">{step.step}</div>
							<div class="text-xs text-muted-foreground">{step.detail}</div>
						</div>
					</div>
				{/each}

				{#if setupDone}
					{@const allOk = setupLog.every((s) => s.ok)}
					<div
						class="mt-2 rounded-lg border px-4 py-3 text-sm font-medium
							{allOk
								? 'border-success-border bg-success-muted text-success'
								: 'border-warning-border bg-warning-muted text-warning'}"
					>
						{#if setupDry}
							Dry run complete — actions ran against test channels.
						{:else}
							{allOk ? 'All steps completed successfully.' : 'Setup finished with some errors — see above.'}
						{/if}
					</div>
				{/if}
			</div>
		{/if}
	</div>
	</div>

	<!-- ── Step 3: Automation (Announcement + Waitlist) ── -->
	<div class="flex gap-4">
		<div class="flex flex-col items-center">
			<div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-primary bg-primary/10 text-xs font-bold text-primary">3</div>
			<div class="mt-1 w-px flex-1 bg-secondary"></div>
		</div>
		<div class="pb-6 pt-1 min-w-0 flex-1">
		<p class="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Automation</p>

		<!-- Announcement -->
		<div class="rounded-lg border border-border bg-card/50 p-4">
			<div class="flex items-center justify-between">
				<div class="min-w-0">
					<p class="text-sm font-medium text-foreground">Registration Announcement</p>
					<div class="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
						<span class="inline-block h-1.5 w-1.5 rounded-full bg-primary"></span>
						{nextAnnouncement} <span class="text-muted-foreground">(automatic via QStash)</span>
					</div>
				</div>
				<div>

		{#if config.eventSlug}
					<button onclick={sendAnnouncementNow} disabled={announceRunning}
						class="rounded-lg border border-amber-700 bg-amber-900/20 px-3 py-1.5 text-xs font-medium text-warning hover:border-amber-600 disabled:opacity-50 transition-colors">
						{announceRunning ? 'Sending…' : 'Send Now'}
					</button>
				{/if}
				</div>
			</div>
			{#if announceError}<p class="mt-2 text-xs text-destructive">{announceError}</p>{/if}
			{#if announceDone}<p class="mt-2 text-xs text-success">Sent to #announcements.</p>{/if}
		</div>

		<!-- Scheduler activity -->
		<div class="mt-3 rounded-lg border border-border bg-card/50 p-4">
			<div class="flex items-center justify-between">
				<p class="text-sm font-medium text-foreground">Scheduler activity</p>
				<button onclick={loadScheduleStatus} class="text-xs text-muted-foreground hover:text-foreground">Refresh</button>
			</div>
			{#if !scheduleStatus}
				<p class="mt-1 text-xs text-muted-foreground">Unknown.</p>
			{:else}
				{@const a = scheduleStatus.announcement}
				{@const w = scheduleStatus.waitlist}
				{@const quietMinutes = w.lastCall ? Math.round((scheduleStatus.now - w.lastCall.at) / 60000) : null}
				<div class="mt-2 space-y-2 text-xs text-muted-foreground">
					<div>
						<p class="text-foreground">Registration announcement</p>
						<p>
							Next: {vancouverTime(a.nextAt)} Vancouver time.
							{#if a.willPost && a.onlyOpens}
								<span class="text-success">The announcement for this event was already sent by hand, so then the hub will only open registration.</span>
							{:else if a.willPost}
								<span class="text-success">The hub will open registration and post then, on the weekly call or on the first five-minute check after it.</span>
							{:else}
								<span class="text-warning">The hub will not post then: {a.blockedBy ?? 'unknown reason'}.</span>
							{/if}
						</p>
						<p>
							Last weekly call from QStash:
							{#if a.lastCall}{vancouverTime(a.lastCall.at)} ({ago(a.lastCall.at, scheduleStatus.now)}) — {a.lastCall.reason}{:else}none logged yet{/if}
						</p>
					</div>
					<div>
						<p class="text-foreground">Five-minute check (waitlist, fastest registrant, and a second trigger for the announcement)</p>
						<p>
							Last call from QStash:
							{#if w.lastCall}{vancouverTime(w.lastCall.at)} ({ago(w.lastCall.at, scheduleStatus.now)}) — {w.lastCall.reason}{:else}none logged yet{/if}
						</p>
						<p>Calls in the last hour: {w.callsLastHour} (12 expected at one every five minutes).</p>
						{#if !w.created && config.eventSlug && !config.paused && (quietMinutes === null || quietMinutes > 20)}
							<p class="text-warning">
								QStash has not called the waitlist check {quietMinutes === null ? 'since logging started' : `for ${ago(w.lastCall!.at, scheduleStatus.now).replace(' ago', '')}`}.
								If the event fills up now, the waitlist waits for the next call.
							</p>
						{/if}
					</div>
				</div>
			{/if}
		</div>

		<!-- Waitlist Monitoring -->
		<div class="mt-3 rounded-lg border border-border bg-card/50 p-4">
			<div class="flex items-center justify-between">
				<div class="min-w-0">
					<p class="text-sm font-medium text-foreground">Waitlist Monitoring</p>
					<p class="mt-1 text-xs text-muted-foreground">Creates the waitlist forum post when the cap is hit. It can only do that while QStash is calling the check.</p>
					<div class="mt-1.5">
						{#if !config.eventSlug}
							<span class="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
								<span class="inline-block h-1.5 w-1.5 rounded-full bg-muted-foreground"></span>No event set
							</span>
						{:else if config.paused}
							<span class="inline-flex items-center gap-1.5 text-xs text-warning">
								<span class="inline-block h-1.5 w-1.5 rounded-full bg-warning"></span>Paused
							</span>
						{:else if config.waitlistCreated}
							<span class="inline-flex items-center gap-1.5 text-xs text-info">
								<span class="inline-block h-1.5 w-1.5 rounded-full bg-info"></span>Waitlist created
							</span>
						{:else}
							<span class="inline-flex items-center gap-1.5 text-xs text-success">
								<span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-success"></span>Active
							</span>
						{/if}
					</div>
				</div>
				<div class="flex flex-col items-end gap-1.5">
					{#if config.eventSlug && !config.waitlistCreated}
						<button onclick={triggerManualWaitlist} disabled={manualWaitlistRunning}
							class="rounded-lg border border-amber-700 bg-amber-900/20 px-3 py-1.5 text-xs font-medium text-warning hover:border-amber-600 disabled:opacity-50 transition-colors">
							{manualWaitlistRunning ? 'Creating…' : 'Create Now'}
						</button>
					{/if}
					{#if config.eventSlug && config.waitlistCreated}
						<button onclick={resetWaitlistFlag} disabled={resetWaitlistRunning}
							class="rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground hover:border-primary hover:text-primary disabled:opacity-40 transition-colors">
							{resetWaitlistRunning ? 'Resetting…' : 'Reset Flag'}
						</button>
					{/if}
				</div>
			</div>
			{#if manualWaitlistResult}
				<p class="mt-2 text-xs {manualWaitlistResult.ok ? 'text-success' : 'text-destructive'}">{manualWaitlistResult.msg}</p>
			{/if}
			{#if resetWaitlistResult}
				<p class="mt-2 text-xs {resetWaitlistResult.ok ? 'text-success' : 'text-destructive'}">{resetWaitlistResult.msg}</p>
			{/if}
		</div>

		<!-- Fastest Registrant -->
		<div class="mt-3 rounded-lg border border-border bg-card/50 p-4">
			<div class="flex items-center justify-between">
				<div class="min-w-0">
					<p class="text-sm font-medium text-foreground">Fastest Registrant</p>
					<p class="mt-1 text-xs text-muted-foreground">Auto-posts when 4+ public registrants detected. Posts to forum + updates leaderboard.</p>
					<div class="mt-1.5">
						{#if !config.eventSlug}
							<span class="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
								<span class="inline-block h-1.5 w-1.5 rounded-full bg-muted-foreground"></span>No event set
							</span>
						{:else if config.paused}
							<span class="inline-flex items-center gap-1.5 text-xs text-warning">
								<span class="inline-block h-1.5 w-1.5 rounded-full bg-warning"></span>Paused
							</span>
						{:else if config.fastestRegPosted}
							<span class="inline-flex items-center gap-1.5 text-xs text-info">
								<span class="inline-block h-1.5 w-1.5 rounded-full bg-info"></span>Posted
							</span>
						{:else}
							<span class="inline-flex items-center gap-1.5 text-xs text-success">
								<span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-success"></span>Waiting
							</span>
						{/if}
					</div>
				</div>
				<div class="flex flex-col items-end gap-1.5">
					{#if config.eventSlug && !config.fastestRegPosted}
						<button onclick={triggerManualFastestReg} disabled={manualFastestRegRunning}
							class="rounded-lg border border-amber-700 bg-amber-900/20 px-3 py-1.5 text-xs font-medium text-warning hover:border-amber-600 disabled:opacity-50 transition-colors">
							{manualFastestRegRunning ? 'Posting…' : 'Post Now'}
						</button>
					{/if}
					{#if config.eventSlug && config.fastestRegPosted}
						<button onclick={resetFastestRegFlag} disabled={resetFastestRegRunning}
							class="rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground hover:border-primary hover:text-primary disabled:opacity-40 transition-colors">
							{resetFastestRegRunning ? 'Resetting…' : 'Reset Flag'}
						</button>
					{/if}
				</div>
			</div>
			{#if manualFastestRegResult}
				<p class="mt-2 text-xs {manualFastestRegResult.ok ? 'text-success' : 'text-destructive'}">{manualFastestRegResult.msg}</p>
			{/if}
			{#if resetFastestRegResult}
				<p class="mt-2 text-xs {resetFastestRegResult.ok ? 'text-success' : 'text-destructive'}">{resetFastestRegResult.msg}</p>
			{/if}
		</div>
	</div>
	</div>

	<!-- ── Step 4: Testing ── -->
	<div class="flex gap-4">
		<div class="flex flex-col items-center">
			<div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border bg-card text-xs font-bold text-muted-foreground">T</div>
			<div class="mt-1 w-px flex-1 bg-secondary"></div>
		</div>
		<div class="pb-6 pt-1 min-w-0 flex-1">
		<p class="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Testing</p>
		<p class="mb-3 text-xs text-muted-foreground">All tests post to #talk-to-balrog or the test waitlist channel — never real channels.</p>

		<div class="grid gap-2 sm:grid-cols-2">
			<button onclick={() => runTest('announcement')} disabled={!!testRunning}
				class="rounded-lg border border-border bg-card px-4 py-3 text-left transition-colors hover:border-primary disabled:opacity-50">
				<div class="text-sm font-medium text-foreground">Test Announcement</div>
				<div class="mt-0.5 text-xs text-muted-foreground">Posts to #talk-to-balrog</div>
			</button>
			<button onclick={() => runTest('attendee-check')} disabled={!!testRunning}
				class="rounded-lg border border-border bg-card px-4 py-3 text-left transition-colors hover:border-primary disabled:opacity-50">
				<div class="text-sm font-medium text-foreground">Test Attendee Check</div>
				<div class="mt-0.5 text-xs text-muted-foreground">Checks count, no posting</div>
			</button>
			<button onclick={() => runTest('waitlist-test')} disabled={!!testRunning}
				class="rounded-lg border border-border bg-card px-4 py-3 text-left transition-colors hover:border-primary disabled:opacity-50">
				<div class="text-sm font-medium text-foreground">Test Waitlist</div>
				<div class="mt-0.5 text-xs text-muted-foreground">Forum post in test channel</div>
			</button>
			<button onclick={() => runTest('motivational-ai')} disabled={!!testRunning}
				class="rounded-lg border border-border bg-card px-4 py-3 text-left transition-colors hover:border-primary disabled:opacity-50">
				<div class="text-sm font-medium text-foreground">Test Motivational</div>
				<div class="mt-0.5 text-xs text-muted-foreground">AI-generated, #talk-to-balrog</div>
			</button>
			<button onclick={() => runTest('fastest-reg')} disabled={!!testRunning}
				class="rounded-lg border border-border bg-card px-4 py-3 text-left transition-colors hover:border-primary disabled:opacity-50">
				<div class="text-sm font-medium text-foreground">Test Fastest Reg</div>
				<div class="mt-0.5 text-xs text-muted-foreground">Current event, #talk-to-balrog</div>
			</button>
		</div>
		{#if testRunning}<p class="mt-2 text-xs text-muted-foreground animate-pulse">Running {testRunning}...</p>{/if}
		{#if testResult}<pre class="mt-2 text-xs whitespace-pre-wrap break-words {testResult.ok ? 'text-success' : 'text-destructive'}">{testResult.msg}</pre>{/if}
	</div>
	</div>

	<!-- ── Tools ── -->
	<div class="flex gap-4">
		<div class="flex flex-col items-center">
			<div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border bg-card text-xs font-bold text-muted-foreground">∞</div>
		</div>
		<div class="pb-2 pt-1 min-w-0 flex-1">
		<p class="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Tools</p>
		<div class="flex gap-2">
			<select bind:value={pingChannel}
				class="rounded-lg border border-input bg-secondary px-2 py-1.5 text-sm text-foreground focus:border-ring focus:outline-none">
				{#each SEND_CHANNELS as ch}
					<option value={ch.value}>{ch.label}</option>
				{/each}
			</select>
			<input type="text" bind:value={pingMessage} placeholder="Send a message…"
				onkeydown={(e) => e.key === 'Enter' && sendPing()}
				class="flex-1 rounded-lg border border-input bg-secondary px-3 py-1.5 text-sm text-foreground placeholder-muted-foreground focus:border-ring focus:outline-none" />
			<button onclick={sendPing} disabled={pingRunning || !pingMessage.trim()}
				class="rounded-lg border border-border px-4 py-1.5 text-sm text-muted-foreground hover:border-primary hover:text-primary/80 disabled:opacity-50 transition-colors">
				{pingRunning ? '…' : 'Send'}
			</button>
		</div>
		{#if pingResult}<p class="mt-1.5 text-xs {pingResult.ok ? 'text-success' : 'text-destructive'}">{pingResult.msg}</p>{/if}

		<!-- Manual Fastest Reg -->
		<div class="mt-4">
			<p class="mb-1.5 text-xs font-medium text-muted-foreground">Manual Fastest Reg</p>
			<div class="flex flex-wrap gap-2">
				<input type="text" bind:value={fastestRegSlug} placeholder="tournament/microspacing-vancouver-135/event/ultimate-singles"
					class="flex-1 rounded-lg border border-input bg-secondary px-3 py-1.5 text-sm text-foreground placeholder-muted-foreground focus:border-ring focus:outline-none" />
				<label class="flex items-center gap-1.5 text-xs text-muted-foreground">
					<input type="checkbox" bind:checked={fastestRegPostToReal} class="rounded" />
					Post to real forum
				</label>
				<button onclick={sendFastestReg} disabled={fastestRegRunning || !fastestRegSlug.trim()}
					class="rounded-lg border border-border px-4 py-1.5 text-sm text-muted-foreground hover:border-primary hover:text-primary/80 disabled:opacity-50 transition-colors">
					{fastestRegRunning ? '…' : 'Send'}
				</button>
			</div>
			{#if fastestRegResult}<pre class="mt-1.5 text-xs whitespace-pre-wrap break-words {fastestRegResult.ok ? 'text-success' : 'text-destructive'}">{fastestRegResult.msg}</pre>{/if}
		</div>

		<!-- Other tools -->
		<div class="mt-4 flex flex-wrap gap-2">
			<button onclick={registerSlashCommands} disabled={registerRunning}
				class="rounded-lg border border-border px-4 py-1.5 text-sm text-muted-foreground hover:border-primary hover:text-primary/80 disabled:opacity-50 transition-colors">
				{registerRunning ? 'Registering…' : 'Register Slash Commands'}
			</button>
			<button onclick={createNewSeason} disabled={newSeasonRunning}
				class="rounded-lg border border-border px-4 py-1.5 text-sm text-muted-foreground hover:border-primary hover:text-primary/80 disabled:opacity-50 transition-colors">
				{newSeasonRunning ? 'Creating…' : 'New Fastest Reg Season'}
			</button>
		</div>
		{#if registerResult}<p class="mt-1.5 text-xs {registerResult.ok ? 'text-success' : 'text-destructive'}">{registerResult.msg}</p>{/if}
		{#if newSeasonResult}<p class="mt-1.5 text-xs {newSeasonResult.ok ? 'text-success' : 'text-destructive'}">{newSeasonResult.msg}</p>{/if}
	</div>
	</div>

	</div><!-- end timeline -->

	{/if}
</main>
