// The points line above the moneyline board, read off the real page in a browser.
// Touches neither the network nor DATABASE_URL: it starts its own empty Postgres and
// deletes it afterwards.
// Run: node moneyline.test.mjs      (needs Playwright and the Postgres server binaries)
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

// Playwright is not a dependency of this project; see e2e.mjs.
const { chromium } = await import('playwright')
	.catch(() => import(join(homedir(), 'kit/node_modules/playwright/index.mjs')))
	.catch(() => import('/home/claude/dev/mockup-sandbox/node_modules/playwright/index.mjs'))
	.catch(() => {
		console.error('this needs playwright: pnpm add -D playwright && npx playwright install chromium');
		process.exit(1);
	});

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
globalThis.fetch = async () => new Response('', { status: 404 }); // no ESPN: every game is put in below

const { createServer } = await import('vite');
const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null }, logLevel: 'error' });
const db = await vite.ssrLoadModule('/src/lib/server/db.ts');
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

// ---- one player's moneyline picks: [home, the line their side got, state, home score, away score]
const me = (await db.one("INSERT INTO players (name, pass) VALUES ('Marcus', 'x') RETURNING id")).id;
const HOURS = { pre: 24, in: -1, post: -24 };
const week = async (n, picks) => {
	for (const [home, line, state, hs, as] of picks) {
		await db.run(
			`INSERT INTO games (id, season, week, start, state, detail, spread, ml_home, ml_away,
         home_abbr, home_name, home_rank, home_score, away_abbr, away_name, away_rank, away_score)
       VALUES (?, 2026, ?, now() + ? * interval '1 hour', ?, ?, ?, -110, -110, ?, ?, 99, ?, 'OPP', 'Opponent', 99, ?)`,
			`${n}-${home}`, n, HOURS[state], state, state === 'post' ? (hs === null ? 'Canceled' : 'Final') : '3rd',
			line, home, `${home} State`, hs, as
		);
		await db.run(
			"INSERT INTO picks (player_id, game_id, kind, side, spread_at, odds_at) VALUES (?, ?, 'ml', 'home', ?, -110)",
			me, `${n}-${home}`, line
		);
	}
};
const WON = ['post', 28, 21], LOST = ['post', 21, 28], CANCELED = ['post', null, null];
// Every game over: 3-6. The nine picks were worth +56 / -34 before kickoff.
await week(9, [
	['AAA', 17.5, ...LOST], ['BBB', 14, ...LOST], ['CCC', 10.5, ...LOST], ['DDD', 7, ...WON], ['EEE', 7, ...LOST],
	['FFF', 0, ...LOST], ['GGG', 3, ...WON], ['HHH', -3, ...WON], ['III', -3.5, ...LOST]
]);
// Saturday afternoon: -5 and +6 banked, 7 / -3 under way, 5 / -5 tonight, and one called off.
await week(10, [
	['LST', -3, ...LOST], ['WIN', 7, ...WON], ['LIV', 10.5, 'in', 0, 14], ['OPN', 0, 'pre', null, null], ['OFF', 0, ...CANCELED]
]);
for (const id of ['10-LIV', '10-OPN'])
	await db.run("INSERT INTO picks (player_id, game_id, kind, side, spread_at) VALUES (?, ?, 'spread', 'home', 0)", me, id);
await week(11, [['OFF', 0, ...CANCELED]]);
await week(12, [['ONE', -7, 'pre', null, null], ['TWO', 7, 'pre', null, null]]);

const http = createHttp(vite.middlewares);
await new Promise((ok) => http.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${http.address().port}`;
// Any Chromium already on this machine will do; it need not be the build this Playwright asks for.
const cache = join(homedir(), '.cache/ms-playwright');
const shell = (existsSync(cache) ? readdirSync(cache).sort().reverse() : [])
	.map((d) => join(cache, d, 'chrome-headless-shell-linux64/chrome-headless-shell'))
	.find(existsSync);
const browser = await chromium.launch(shell && !existsSync(chromium.executablePath()) ? { executablePath: shell } : {});
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
page.setDefaultTimeout(8_000);
await page.context().addCookies([{ name: 'sid', value: await db.createSession(me), url: base }]);

const tab = page.locator('button', { hasText: 'MONEYLINE' });
const spreads = page.locator('button', { hasText: 'SPREADS' });
const open = async (n) => {
	await page.goto(`${base}/?season=2026&week=${n}`, { waitUntil: 'networkidle' });
	await tab.click();
	await page.getByRole('button', { name: 'ALL', exact: true }).first().click(); // nobody here is ranked
	await page.locator('button[aria-label^="Moneyline pick"]').first().waitFor();
};
/** The line under the tabs, as it reads. */
const points = async () => (await page.locator('.sticky p').innerText()).replace(/\s+/g, ' ').trim();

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

await check('a week that is over shows what it came to, the same as My Picks', async () => {
	await open(9);
	assert.equal(await points(), 'YOUR WEEK -4');
	await page.goto(`${base}/me?season=2026&week=9`);
	assert.match(await page.locator('section').first().innerText(), /MONEYLINE\s+3-6\s+-4 pts/);
});

await check('part-way through, only games still to finish can go either way', async () => {
	await open(10);
	assert.equal(await points(), 'ALL HIT +13 ALL MISS -7');
});

await check('searching and filtering the board leaves the total and the tab counts alone', async () => {
	await open(10);
	const line = async () => [await points(), await tab.innerText(), await spreads.innerText()];
	const before = await line();
	assert.deepEqual(before.slice(1), ['MONEYLINE5', 'SPREADS2']);
	await page.fill('input[type=search]', 'LIV');
	await page.waitForFunction(() => document.querySelectorAll('article').length === 1);
	assert.deepEqual(await line(), before);
	await page.fill('input[type=search]', 'nobody');
	await page.getByText('NOTHING MATCHES THAT FILTER.').waitFor();
	assert.deepEqual(await line(), before);
});

await check('a canceled game is worth nothing', async () => {
	await open(11);
	assert.equal(await points(), 'YOUR WEEK 0');
});

await check('before kickoff it is still best and worst', async () => {
	await open(12);
	assert.equal(await points(), 'ALL HIT +10 ALL MISS -10');
});

await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL MONEYLINE CHECKS PASSED');
process.exit(failed ? 1 : 0);
