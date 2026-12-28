// Bowl season against a fake ESPN feed and a throwaway Postgres. Touches neither the
// network nor DATABASE_URL: it starts its own empty cluster and deletes it afterwards.
// Run: node postseason.test.mjs      (needs the Postgres server binaries installed)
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
const freePort = () =>
	new Promise((ok) => {
		const s = createHttp().listen(0, '127.0.0.1', () => {
			const { port } = s.address();
			s.close(() => ok(port));
		});
	});
const pgPort = await freePort();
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

// ---- a fake ESPN. Dates hang off today, so this passes in any month.
const SEASON = 2026;
const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString();
const team = (homeAway, name) => ({
	homeAway, score: '21',
	team: name
		? { abbreviation: name, shortDisplayName: `${name} State`, logo: `https://logos.test/${name}.png`, conferenceId: '8' }
		: { abbreviation: 'TBD', shortDisplayName: 'TBD' }
});
const event = (id, type, start, state, names, line = -3) => ({
	id, date: start, season: { year: SEASON, type }, week: { number: 1 },
	competitions: [{
		competitors: [team('home', names[0]), team('away', names[1])],
		status: { type: { state, shortDetail: state === 'post' ? 'Final' : 'Scheduled' } },
		odds: names[0] && state === 'pre' ? [{ spread: line }] : undefined
	}]
});
const september = Array.from({ length: 11 }, (_, i) => event(`sep-${i}`, 2, day(-100), 'pre', [`H${i}`, `A${i}`]));
// Three bowls already played, twelve to come, and a semifinal nobody has reached yet.
const played = Array.from({ length: 3 }, (_, i) => event(`played-${i}`, 3, day(-8), 'post', [`P${i}`, `Q${i}`]));
const coming = Array.from({ length: 12 }, (_, i) => event(`bowl-${i}`, 3, day(4 + i), 'pre', [`B${i}`, `C${i}`]));
const semi = event('semi', 3, day(20), 'pre', [null, null]);

const feed = { header: { type: 2, week: 1 }, front: september, bowls: [...played, ...coming, semi] };
const asked = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
	const u = new URL(url.url ?? url);
	if (u.hostname === '127.0.0.1') return realFetch(url, init);
	if (u.hostname !== 'site.api.espn.com') return new Response('', { status: 404 });
	asked.push(u.search);
	const type = Number(u.searchParams.get('seasontype'));
	const week = Number(u.searchParams.get('week'));
	const [header, events] = !type
		? [feed.header, feed.front]
		: [{ type, week }, type === 3 && week === 1 ? feed.bowls : type === 2 && week === 1 ? september : []];
	return Response.json({ season: { year: SEASON, type: header.type }, week: { number: header.week }, events });
};

// ---- the app itself, through vite so $lib resolves the way it does in production
const { createServer } = await import('vite');
const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false }, logLevel: 'error' });
const db = await vite.ssrLoadModule('/src/lib/server/db.ts');
const { scrapeWeek, unfinishedWeeks } = await vite.ssrLoadModule('/src/lib/server/espn.ts');
const { getSlate } = await vite.ssrLoadModule('/src/lib/server/slate.ts');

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
const weekOf = async (id) => (await db.one('SELECT week FROM games WHERE id = ?', id))?.week;
const BOWLS = 21;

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
const me = (await db.one("INSERT INTO players (name, pass) VALUES ('test', 'x') RETURNING id")).id;

// September: week 1 is played and its card frozen.
await scrapeWeek();
assert.equal((await getSlate(me, SEASON, 1)).games.length, 10, 'the September card froze');

// December. ESPN starts counting again: the bowls are week 1 of season type 3.
feed.header = { type: 3, week: 1 };
feed.front = feed.bowls;
await scrapeWeek();

await check('bowls are filed apart from September', async () => {
	assert.equal((await db.one('SELECT COUNT(*) AS n FROM games WHERE week = 1')).n, 11);
	assert.equal((await db.one('SELECT COUNT(*) AS n FROM games WHERE week = ?', BOWLS)).n, 16);
});

await check('bowls already filed as week 1 move on the next scrape', async () => {
	await db.run("UPDATE games SET week = 1 WHERE id NOT LIKE 'sep-%'");
	await scrapeWeek();
	assert.deepEqual([await weekOf('played-0'), await weekOf('bowl-0'), await weekOf('sep-0')], [BOWLS, BOWLS, 1]);
});

await check('a front page showing only the playoff, as week 999, still brings every bowl', async () => {
	feed.header = { type: 3, week: 999 };
	feed.front = [semi];
	await db.run("DELETE FROM games WHERE id NOT LIKE 'sep-%'");
	await scrapeWeek();
	assert.equal((await db.one('SELECT COUNT(*) AS n FROM games WHERE week = ?', BOWLS)).n, 16);
});

await check('a TBD playoff game picks up its teams', async () => {
	const known = event('semi', 3, day(20), 'pre', ['OSU', 'UGA'], -20);
	feed.bowls = [...played, ...coming, known];
	await scrapeWeek();
	assert.deepEqual(
		await db.one("SELECT home_abbr, home_name, home_logo, away_abbr, away_name, away_logo FROM games WHERE id = 'semi'"),
		{
			home_abbr: 'OSU', home_name: 'OSU State', home_logo: 'https://logos.test/OSU.png',
			away_abbr: 'UGA', away_name: 'UGA State', away_logo: 'https://logos.test/UGA.png'
		}
	);
});

await check('bowls get a card of their own, from games still to play and on no other card', async () => {
	await db.run("INSERT INTO slate (season, week, game_id, seed) VALUES (?, 1, 'bowl-0', 11)", SEASON);
	// Priced before kickoff like any other, so only having been played rules them out.
	await db.run("UPDATE games SET spread = 0 WHERE id LIKE 'played-%'");
	const card = (await getSlate(me, SEASON, BOWLS)).games.map((g) => g.id);
	assert.equal(card.length, 10);
	assert.ok(card.every((id) => /^(bowl-|semi)/.test(id)), 'only bowls still to play: ' + card);
	assert.ok(!card.includes('bowl-0'), 'bowl-0 is already on another card');
});

await check('an unfinished bowl is found again after ESPN moves on', async () => {
	await db.run("UPDATE games SET state = 'in' WHERE id = 'played-0'");
	const [ref] = await unfinishedWeeks({ season: SEASON, week: 1 });
	assert.deepEqual(ref, { season: SEASON, week: BOWLS });
	asked.length = 0;
	await scrapeWeek(ref);
	assert.match(asked[0] ?? '', /seasontype=3&week=1$/);
	assert.equal((await db.one("SELECT state FROM games WHERE id = 'played-0'")).state, 'post');
});

await check('the site opens on Bowls, and says so', async () => {
	const http = createHttp(vite.middlewares);
	await new Promise((ok) => http.listen(0, '127.0.0.1', ok));
	const get = async (path) => {
		const res = await fetch(`http://127.0.0.1:${http.address().port}${path}`, {
			headers: { cookie: `sid=${await db.createSession(me)}` }
		});
		assert.equal(res.status, 200, path);
		return (await res.text()).replace(/<!--.*?-->/g, '');
	};
	const home = await get('/');
	assert.match(home, /<title>Bowls — CFB Pick'em<\/title>/);
	assert.match(home, /role="tab" aria-selected="true"[^>]*>BOWLS<\/a>/);
	assert.match(home, /role="tab" aria-selected="false"[^>]*>1<\/a>/);
	const mine = await get('/me');
	assert.match(mine, /<title>My picks — Bowls<\/title>/);
	for (const html of [home, mine]) assert.doesNotMatch(html, /week 21|>21</i);
	http.close();
});

console.log(failed ? `\n${failed} FAILED` : '\nALL POSTSEASON CHECKS PASSED');
process.exit(failed ? 1 : 0);
