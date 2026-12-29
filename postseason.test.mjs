// Bowl season, games called off, and games under way, against a fake ESPN feed and a throwaway Postgres.
// Touches neither the network nor DATABASE_URL: it starts its own empty cluster and
// deletes it afterwards.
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
const team = (homeAway, name, score = '21') => ({
	homeAway, score,
	team: name
		? { abbreviation: name, shortDisplayName: `${name} State`, logo: `https://logos.test/${name}.png`, conferenceId: '8' }
		: { abbreviation: 'TBD', shortDisplayName: 'TBD' }
});
const event = (id, type, start, state, names, line = -3, { week = 1, scores = [], calledOff, detail } = {}) => ({
	id, date: start, season: { year: SEASON, type }, week: { number: week },
	competitions: [{
		competitors: [team('home', names[0], scores[0]), team('away', names[1], scores[1])],
		status: { type: { state, completed: state === 'post' && !calledOff, shortDetail: calledOff ?? detail ?? (state === 'post' ? 'Final' : 'Scheduled') } },
		odds: names[0] && state === 'pre' ? [{ spread: line }] : undefined
	}]
});
const september = Array.from({ length: 11 }, (_, i) => event(`sep-${i}`, 2, day(-100), 'pre', [`H${i}`, `A${i}`]));
// Three bowls already played, twelve to come, and a semifinal nobody has reached yet.
const played = Array.from({ length: 3 }, (_, i) => event(`played-${i}`, 3, day(-8), 'post', [`P${i}`, `Q${i}`]));
const coming = Array.from({ length: 12 }, (_, i) => event(`bowl-${i}`, 3, day(4 + i), 'pre', [`B${i}`, `C${i}`]));
const semi = event('semi', 3, day(20), 'pre', [null, null]);

const feed = { header: { type: 2, week: 1 }, front: september, bowls: [...played, ...coming, semi], later: {} };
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
		: [{ type, week }, type === 3 && week === 1 ? feed.bowls : type === 2 && week === 1 ? september : (feed.later[week] ?? [])];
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

const http = createHttp(vite.middlewares);
await new Promise((ok) => http.listen(0, '127.0.0.1', ok));
const get = async (path, player = me) => {
	const res = await fetch(`http://127.0.0.1:${http.address().port}${path}`, {
		headers: { cookie: `sid=${await db.createSession(player)}` }
	});
	assert.equal(res.status, 200, path);
	return (await res.text()).replace(/<!--.*?-->/g, '');
};

await check('the site opens on Bowls, and says so', async () => {
	const home = await get('/');
	assert.match(home, /<title>Bowls — CFB Pick'em<\/title>/);
	assert.match(home, /role="tab" aria-selected="true"[^>]*>BOWLS<\/a>/);
	assert.match(home, /role="tab" aria-selected="false"[^>]*>1<\/a>/);
	const mine = await get('/me');
	assert.match(mine, /<title>My picks — Bowls<\/title>/);
	for (const html of [home, mine]) assert.doesNotMatch(html, /week 21|>21</i);
});

// ---- games called off. ESPN files them as 'post', not completed, 0-0.
const called = (word, week, start = day(-1)) =>
	event('off', 2, start, 'post', ['HOM', 'AWY'], -3, { week, scores: ['0', '0'], calledOff: word });
const row = () => db.one("SELECT week, spread, home_score, away_score, odds_frozen FROM games WHERE id = 'off'");
const { load: standings } = await vite.ssrLoadModule('/src/routes/standings/+page.server.ts');
const board = async () => standings({ locals: { player: { id: me } } });
const SCORE = /class="display absolute bottom-2/;
const BADGE = /class="display absolute right-0 top-0/;

// Alice took the home side and Bob the points, in all three games.
const [alice, bob] = await db.all("INSERT INTO players (name, pass) VALUES ('Alice', 'x'), ('Bob', 'x') RETURNING id");
feed.later[2] = [event('off', 2, day(1), 'pre', ['HOM', 'AWY'], -3, { week: 2 })];
await scrapeWeek({ season: SEASON, week: 2 });
await db.run("INSERT INTO slate (season, week, game_id, seed) VALUES (?, 2, 'off', 1)", SEASON);
for (const [p, side] of [[alice.id, 'home'], [bob.id, 'away']]) {
	for (const kind of ['spread', 'ml'])
		await db.run("INSERT INTO picks (player_id, game_id, kind, side, spread_at, odds_at) VALUES (?, 'off', ?, ?, -3, -110)", p, kind, side);
	await db.run("INSERT INTO slate_picks (player_id, game_id, side) VALUES (?, 'off', ?)", p, side);
	await db.run('INSERT INTO slate_submits (player_id, season, week) VALUES (?, ?, 2)', p, SEASON);
}

for (const word of ['Canceled', 'Postponed'])
	await check(`a ${word.toLowerCase()} game grades nobody, and says so`, async () => {
		feed.later[2] = [called(word, 2)];
		await scrapeWeek({ season: SEASON, week: 2 });
		assert.deepEqual(await row(), { week: 2, spread: -3, home_score: null, away_score: null, odds_frozen: false });
		const { players, gotw, ledger } = await board();
		assert.deepEqual([players, gotw, ledger], [[], [], []]);
		for (const p of [alice.id, bob.id]) {
			const home = await get('/?week=2', p);
			assert.match(home, new RegExp(`>\\s*${word}\\s*<`));
			assert.doesNotMatch(home, SCORE);
			assert.doesNotMatch(home, BADGE);
			const mine = await get('/me?week=2', p);
			assert.equal(mine.split(`>${word}<`).length - 1, 3, 'one for each pick on My Picks');
			assert.doesNotMatch(mine, /0-0|>PUSH<|>W<|>L</);
		}
	});

await check('one already saved as a 0-0 final is put right', async () => {
	await db.run("UPDATE games SET home_score = 0, away_score = 0, odds_frozen = true WHERE id = 'off'");
	const old = { season: SEASON, week: 2 };
	const again = async () => (await unfinishedWeeks({ season: SEASON, week: BOWLS })).some((w) => w.week === 2);
	assert.ok(await again(), 'its week is fetched again');
	await scrapeWeek(old);
	assert.deepEqual(await row(), { week: 2, spread: -3, home_score: null, away_score: null, odds_frozen: false });
	assert.ok(!(await again()), 'and only once');
});

await check('a postponed game moves to its new week and line, then grades', async () => {
	feed.later[2] = [];
	feed.later[4] = [event('off', 2, day(2), 'pre', ['HOM', 'AWY'], -7, { week: 4 })];
	await scrapeWeek({ season: SEASON, week: 4 });
	assert.deepEqual(await row(), { week: 4, spread: -7, home_score: null, away_score: null, odds_frozen: false });

	// Under way: the score shows and the line stops moving.
	feed.later[4] = [event('off', 2, day(0), 'in', ['HOM', 'AWY'], -7, { week: 4, scores: ['0', '0'] })];
	await scrapeWeek({ season: SEASON, week: 4 });
	assert.deepEqual(await row(), { week: 4, spread: -7, home_score: 0, away_score: 0, odds_frozen: true });

	// Home by 5 covers the -3 both of them locked in, not the -7 it was replayed at.
	feed.later[4] = [event('off', 2, day(0), 'post', ['HOM', 'AWY'], -7, { week: 4, scores: ['26', '21'] })];
	await scrapeWeek({ season: SEASON, week: 4 });
	const { players, gotw } = await board();
	assert.deepEqual(players.map((p) => [p.name, p.w, p.l, p.mlW, p.mlL]), [['Alice', 1, 0, 1, 0], ['Bob', 0, 1, 0, 1]]);
	assert.deepEqual(gotw.map((p) => [p.name, p.w, p.l]), [['Alice', 1, 0], ['Bob', 0, 1]]);
	const home = await get('/?week=2', alice.id);
	assert.match(home, SCORE);
	assert.match(home, BADGE);
});

// ---- a game under way. Alice has the home side at -3 and Bob the points, in all three games.
const underWay = (home, away) =>
	event('live', 2, day(0), 'in', ['LVH', 'LVA'], -3, { week: 5, scores: [home, away], detail: '13:00 - 3rd' });
feed.later[5] = [underWay('0', '0')];
await scrapeWeek({ season: SEASON, week: 5 });
await db.run("INSERT INTO slate (season, week, game_id, seed) VALUES (?, 5, 'live', 1)", SEASON);
for (const [p, side] of [[alice.id, 'home'], [bob.id, 'away']]) {
	for (const kind of ['spread', 'ml'])
		await db.run("INSERT INTO picks (player_id, game_id, kind, side, spread_at, odds_at) VALUES (?, 'live', ?, ?, -3, -110)", p, kind, side);
	await db.run("INSERT INTO slate_picks (player_id, game_id, side) VALUES (?, 'live', ?)", p, side);
	await db.run('INSERT INTO slate_submits (player_id, season, week) VALUES (?, ?, 5)', p, SEASON);
}

await check('My Picks shows a live game under way, your score first, and counts none of it', async () => {
	const { load: myPicks } = await vite.ssrLoadModule('/src/routes/me/+page.server.ts');
	const url = new URL('http://localhost/me?week=5');
	// Ahead but not covering, then a push, then covering.
	for (const [home, away, hers, his] of [
		['20', '18', 'NOT COVERING', 'COVERING'],
		['21', '18', 'EVEN', 'EVEN'],
		['24', '18', 'COVERING', 'NOT COVERING']
	]) {
		feed.later[5] = [underWay(home, away)];
		await scrapeWeek({ season: SEASON, week: 5 });
		for (const [p, score, now] of [[alice.id, `${home}-${away}`, hers], [bob.id, `${away}-${home}`, his]]) {
			const mine = await get('/me?week=5', p);
			assert.equal(mine.split(`>${score}<`).length - 1, 3, `${score} on each pick`);
			assert.equal(mine.split('● 13:00 - 3rd').length - 1, 3, 'the clock on each pick');
			assert.deepEqual(mine.match(/>(NOT COVERING|COVERING|EVEN)</g), [`>${now}<`], 'only the spread can cover');
			assert.doesNotMatch(mine, />PUSH<|>W<|>L</);
			const none = { w: 0, l: 0, t: 0, pts: 0 };
			assert.deepEqual((await myPicks({ locals: { player: { id: p } }, url })).thisWeek, { spread: none, ml: none, gotw: none });
		}
	}
});

console.log(failed ? `\n${failed} FAILED` : '\nALL POSTSEASON CHECKS PASSED');
process.exit(failed ? 1 : 0);
