// How long the poller sleeps around a kickoff, and that a stalled logo cannot hold it up.
// Touches neither the network nor DATABASE_URL: it starts its own empty Postgres and
// deletes it afterwards.
// Run: node poller.test.mjs      (needs the Postgres server binaries installed)
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---- a Postgres of our own
const installed = '/usr/lib/postgresql';
const bin =
	process.env.PG_BIN ??
	(existsSync(installed)
		? join(installed, readdirSync(installed).sort((a, z) => Number(z) - Number(a))[0], 'bin')
		: execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim());
const dir = mkdtempSync(join(tmpdir(), 'pickem-'));
const pgPort = await new Promise((ok) => {
	const s = createHttp().listen(0, '127.0.0.1', () => {
		const { port } = s.address();
		s.close(() => ok(port));
	});
});
execFileSync(join(bin, 'initdb'), ['-D', dir, '-U', 'pickem', '-A', 'trust', '--no-sync'], { stdio: 'ignore' });
const server = spawn(
	join(bin, 'postgres'),
	['-D', dir, '-p', String(pgPort), '-h', '127.0.0.1', '-c', 'unix_socket_directories=', '-F'],
	{ stdio: 'ignore' }
);
process.on('exit', () => {
	server.kill('SIGKILL');
	rmSync(dir, { recursive: true, force: true });
});
process.env.DATABASE_URL = `postgres://pickem@127.0.0.1:${pgPort}/postgres`;

// ---- a fake ESPN, and a logo host that accepts the request and never answers
const MINUTE = 60_000;
const event = (id, state, minutes, logo) => ({
	id, date: new Date(Date.now() + minutes * MINUTE).toISOString(), season: { year: 2026, type: 2 }, week: { number: 1 },
	competitions: [{
		competitors: ['home', 'away'].map((homeAway) => ({
			homeAway, score: '0', team: { abbreviation: 'T', shortDisplayName: 'Team', logo: logo && `${logo}${homeAway}.png` }
		})),
		status: { type: { state } }
	}]
});
let feed = [];
let logosAsked = 0;
globalThis.fetch = (url, init) => {
	if (new URL(url).hostname === 'site.api.espn.com')
		return Promise.resolve(Response.json({ season: { year: 2026, type: 2 }, week: { number: 1 }, events: feed }));
	logosAsked++;
	return new Promise((_, fail) => init?.signal?.addEventListener('abort', () => fail(init.signal.reason)));
};
// The real limits, a hundred times faster.
const realTimeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => realTimeout(ms / 100);

const { createServer } = await import('vite');
const vite = await createServer({
	server: { middlewareMode: true, hmr: false, ws: false, watch: null },
	appType: 'custom',
	logLevel: 'error'
});
const db = await vite.ssrLoadModule('/src/lib/server/db.ts');
const espn = await vite.ssrLoadModule('/src/lib/server/espn.ts');

let failed = 0;
const check = async (name, fn) => {
	try {
		await fn();
		console.log('✓', name);
	} catch (e) {
		failed++;
		console.error('✗', name, '\n   ', e.message.split('\n').slice(0, 6).join('\n    '));
	}
};
for (let i = 0; ; i++) {
	try {
		await db.pool.query('SELECT 1');
		break;
	} catch (e) {
		if (i > 100) throw e;
		await new Promise((r) => setTimeout(r, 100));
	}
}
await db.migrate();

// ---- [state, minutes until kickoff] for every game on file -> minutes until the next check
const cases = [
	['two minutes before kickoff', [['pre', 2], ['pre', 210]], 1],
	['a minute after, and ESPN has not started it yet', [['pre', -1], ['pre', 210]], 5],
	['still not started after a two-hour weather delay', [['pre', -120], ['pre', 210]], 5],
	['the last game of the week kicks off late', [['pre', -1]], 5],
	['under way', [['in', -30], ['pre', 210]], 5],
	['never played: it stops counting after six hours', [['pre', -361], ['pre', 210]], 60],
	['finished, with the next game hours off', [['post', -200], ['pre', 210]], 60],
	['wakes ten minutes before the next kickoff', [['pre', 40]], 30],
	['nothing scheduled', [], 60]
];
for (const [name, games, want] of cases)
	await check(`${name}: ${want} min`, async () => {
		await db.run('DELETE FROM games');
		for (const [i, [state, mins]] of games.entries())
			await db.run(
				"INSERT INTO games (id, season, week, start, state) VALUES (?, 2026, 1, now() + ? * interval '1 minute', ?)",
				String(i), mins, state
			);
		const got = await espn.minutesToNextPoll();
		assert.ok(Math.abs(got - want) < 0.1, `expected ${want}, got ${got}`);
	});

await check('the running poller comes back in 5 minutes when a kickoff runs late', async () => {
	await db.run('DELETE FROM games');
	feed = [event('late', 'pre', -1), event('later', 'pre', 210)];
	const slept = new Promise((ok) => {
		const real = globalThis.setTimeout;
		globalThis.setTimeout = (fn, ms, ...rest) => {
			// the poller never sleeps less than a minute, and nothing else here sleeps that long
			if (ms < MINUTE) return real(fn, ms, ...rest);
			globalThis.setTimeout = real;
			ok(ms / MINUTE);
			return real(() => {}, 0);
		};
	});
	espn.startScraper();
	assert.equal(await slept, 5);
});

await check('logo downloads that never answer are given up on', async () => {
	feed = Array.from({ length: 20 }, (_, i) => event(`g${i}`, 'pre', 210, `https://logos.test/${i}-`));
	const done = await Promise.race([
		espn.scrapeWeek().then(() => true),
		new Promise((ok) => setTimeout(ok, 5_000, false))
	]);
	assert.ok(done, 'the scrape is still waiting on a logo');
	assert.equal(logosAsked, 3, 'a dead logo host is not waited on once per team');
});

console.log(failed ? `\n${failed} FAILED` : '\nALL POLLER CHECKS PASSED');
process.exit(failed ? 1 : 0);
