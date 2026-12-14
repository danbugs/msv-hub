import type { RequestHandler } from './$types';
import { runSeeder, type SeederInput } from '$lib/server/seeder';

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) {
		return new Response(JSON.stringify({ error: 'Unauthorized' }), {
			status: 401,
			headers: { 'Content-Type': 'application/json' }
		});
	}

	const body = await request.json();

	const input: SeederInput = {
		mode: body.mode === 'macro' ? 'macro' : 'micro',
		targetNumber: Number(body.targetNumber),
		seasonStart: Number(body.seasonStart),
		microEnd: body.microEnd ? Number(body.microEnd) : undefined,
		macros: body.macros
			? String(body.macros).split(',').map((s: string) => Number(s.trim())).filter(Boolean)
			: undefined,
		avoidEvents: body.avoidEvents
			? String(body.avoidEvents).split(',').map((s: string) => s.trim()).filter(Boolean)
			: undefined,
		jitter: body.jitter !== undefined ? Number(body.jitter) : 5.0,
		seed: body.seed !== undefined && body.seed !== '' ? Number(body.seed) : undefined,
		apply: body.apply === true,
		leagueSeasonId: body.leagueSeasonId !== undefined && body.leagueSeasonId !== '' ? Number(body.leagueSeasonId) : undefined,
		partial: body.partial === true
	};

	if (!input.targetNumber) {
		return new Response(JSON.stringify({ error: 'targetNumber is required' }), {
			status: 400,
			headers: { 'Content-Type': 'application/json' }
		});
	}
	// Auto-compute seasonStart if not provided (last 10 events)
	if (!input.seasonStart) {
		input.seasonStart = Math.max(1, input.targetNumber - 10);
	}

	const ac = new AbortController();
	const encoder = new TextEncoder();
	const stream = new ReadableStream({
		async start(controller) {
			function sendEvent(event: string, data: unknown) {
				controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
			}

			try {
				const result = await runSeeder(input, (msg) => {
					sendEvent('log', { message: msg });
				}, ac.signal);

				sendEvent('result', {
					entrants: result.entrants,
					pairings: result.pairings.map(([a, b]) => ({ top: a, bottom: b })),
					unresolvedCollisions: result.unresolvedCollisions.map(([a, b]) => ({ top: a, bottom: b })),
					avoidPairs: result.avoidPairs,
					targetSlug: result.targetSlug,
					logs: result.logs,
					partial: result.partial ?? false,
					dropped: result.dropped ?? []
				});
			} catch (err) {
				if (err instanceof DOMException && err.name === 'AbortError') return;
				const msg = err instanceof Error ? err.message : 'Unknown error';
				sendEvent('error', { error: msg });
			}

			controller.close();
		},
		cancel() {
			ac.abort();
		}
	});

	return new Response(stream, {
		headers: {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache',
			Connection: 'keep-alive'
		}
	});
};
