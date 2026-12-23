import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker, { getStats } from '../src/worker.mjs';

const NOW = Date.parse('2026-12-23T02:00:00Z'); // still Dec 22 in New York

// The parts of D1 the Worker uses, over in-memory SQLite
function fakeD1(schema) {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(schema);
    return {
        prepare(sql) {
            const statement = (...params) => ({
                all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
                run: async () => { sqlite.prepare(sql).run(...params); },
            });
            return { ...statement(), bind: statement };
        },
    };
}
const PARTY = `
    CREATE TABLE daily_players (day TEXT NOT NULL, player_id TEXT NOT NULL, PRIMARY KEY (day, player_id)) WITHOUT ROWID;
    CREATE TABLE daily_games (day TEXT PRIMARY KEY, games INTEGER NOT NULL);`;
const SORTED = `${PARTY}
    CREATE TABLE games (id TEXT PRIMARY KEY, day TEXT NOT NULL, started_at TEXT NOT NULL, players INTEGER NOT NULL, rounds INTEGER NOT NULL, mood TEXT NOT NULL, mode TEXT NOT NULL, timer INTEGER NOT NULL, seconds INTEGER, finished INTEGER NOT NULL DEFAULT 0, team_scores TEXT);
    CREATE TABLE game_players (game_id TEXT NOT NULL, seat INTEGER NOT NULL, name TEXT, score INTEGER, team INTEGER, won INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (game_id, seat)) WITHOUT ROWID;`;
const FEEDBACK = `
    CREATE TABLE feedback (id TEXT PRIMARY KEY, day TEXT NOT NULL, sent_at TEXT NOT NULL, game_id TEXT, name TEXT, message TEXT NOT NULL);
    INSERT INTO feedback VALUES ('f1', '2026-12-21', '2026-12-21T21:00:00Z', 's1', 'Ana', 'Fun'), ('f2', '2026-12-22', '2026-12-22T21:00:00Z', NULL, NULL, 'More decks'),
        ('f0', '2026-01-01', '2026-01-01T21:00:00Z', 'old', 'Zed', 'Old');`;
const BATTLE = `
    CREATE TABLE games (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL);
    CREATE TABLE players (id TEXT PRIMARY KEY, account_key TEXT);
    CREATE TABLE player_days (id TEXT NOT NULL, day TEXT NOT NULL, activity TEXT NOT NULL, PRIMARY KEY (id, day, activity));`;

const makeEnv = () => ({
    ADMIN_PASSWORD: 'pw',
    SORTED_DB: fakeD1(`${SORTED}
        INSERT INTO daily_players VALUES ('2026-12-22', 'a'), ('2026-12-22', 'b'), ('2026-12-20', 'a'), ('2026-01-01', 'old');
        INSERT INTO daily_games VALUES ('2026-12-22', 3);
        INSERT INTO games VALUES ('s1', '2026-12-21', '2026-12-21T20:00:00Z', 3, 2, 'mix', 'solo', 60, 1200, 1, NULL),
            ('s2', '2026-12-22', '2026-12-22T20:00:00Z', 4, 5, 'mix', 'teams', 60, 100, 0, '[4,7]'),
            ('s3', '2026-12-22', '2026-12-22T21:00:00Z', 2, 1, 'new_friends', 'coop', 60, NULL, 0, NULL),
            ('old', '2026-01-01', '2026-01-01T20:00:00Z', 9, 1, 'mix', 'solo', 60, 9, 1, NULL);
        INSERT INTO game_players VALUES ('s1', 0, 'Ana', 5, NULL, 0), ('s1', 1, NULL, 9, NULL, 1), ('s1', 2, 'Cy', 7, NULL, 0),
            ('s2', 0, 'Di', 3, 1, 0), ('old', 0, 'Zed', 1, NULL, 1);
        ${FEEDBACK}`),
    IN_ON_IT_DB: fakeD1(PARTY),
    DAILY_BATTLE_DB: fakeD1(`${BATTLE}
        INSERT INTO players VALUES ('phone', 'ann'), ('laptop', 'ann'), ('guest', NULL);
        INSERT INTO player_days VALUES ('phone', '2026-12-22', 'daily-gen4ou'), ('phone', '2026-12-22', 'versus'),
            ('laptop', '2026-12-22', 'daily-gen4ou'), ('guest', '2026-12-22', 'versus');
        INSERT INTO games VALUES ('g1', ${Date.parse('2026-12-23T01:00:00Z')}), ('g2', ${Date.parse('2026-12-22T04:00:00Z')});`),
});
const call = (env, { password, path = '/api/admin/stats?days=7', method = 'GET' } = {}) =>
    worker.fetch(new Request(`https://x.test${path}`, { method, headers: password ? { Authorization: `Bearer ${password}` } : {} }), env);

test('reads every game by Eastern day, filling gaps with zeros', async () => {
    const { days, games } = await getStats(makeEnv(), 7, NOW);
    assert.equal(days[0], '2026-12-16');
    assert.equal(days.at(-1), '2026-12-22');
    assert.deepEqual(games.map((g) => g.id), ['daily-battle', 'sorted', 'in-on-it']);
    const [battle, sorted, inOnIt] = games;
    assert.deepEqual(sorted.players, [0, 0, 0, 0, 1, 0, 2]);
    assert.deepEqual(sorted.games, [0, 0, 0, 0, 0, 0, 3]);
    assert.deepEqual(inOnIt.players, Array(7).fill(0));
    // Ann on two devices is one person; g2 was 11pm Eastern the day before
    assert.deepEqual(battle.players, [0, 0, 0, 0, 0, 0, 2]);
    assert.deepEqual(battle.games, [0, 0, 0, 0, 0, 1, 1]);
});

test('one failing database does not hide the others', async (t) => {
    t.mock.method(console, 'error', () => {});
    const { games } = await getStats({ ...makeEnv(), IN_ON_IT_DB: undefined }, 7, NOW);
    assert.deepEqual(games.filter((g) => g.error).map((g) => g.id), ['in-on-it']);
});

test('Sorted! shows totals and the latest games in the range, best score first', async () => {
    const { games } = await getStats(makeEnv(), 7, NOW);
    const { totals, modes, moods, recent } = games[1].details;
    assert.deepEqual({ ...totals }, { games: 3, finished: 1, players: 3, seconds: 1200 });
    assert.equal(modes.length, 3);
    assert.deepEqual(moods.map((m) => [m.name, m.n]), [['mix', 2], ['new_friends', 1]]);
    assert.deepEqual(recent.map((g) => g.started_at.slice(8, 13)), ['22T21', '22T20', '21T20']);
    assert.deepEqual(recent[1].teamScores, [4, 7]);
    assert.deepEqual(recent[2].players.map((p) => [p.name, p.score, p.won]), [[null, 9, 1], ['Cy', 7, 0], ['Ana', 5, 0]]);
    assert.ok(!('details' in games[2]) || games[2].details === undefined);
});

test('Sorted! shows feedback in the range, newest first, with the game it was about', async () => {
    const { games } = await getStats(makeEnv(), 7, NOW);
    assert.deepEqual(games[1].details.feedback.map((f) => [f.name, f.message, f.mode, f.players]), [[null, 'More decks', null, null], ['Ana', 'Fun', 'solo', 3]]);
});

test('games still show if there is no feedback table yet', async (t) => {
    t.mock.method(console, 'error', () => {});
    const { games } = await getStats({ ...makeEnv(), SORTED_DB: fakeD1(SORTED) }, 7, NOW);
    assert.equal(games[1].details.feedback, null);
    assert.equal(games[1].details.error, undefined);
});

test('missing game records do not hide the daily chart', async (t) => {
    t.mock.method(console, 'error', () => {});
    const { games } = await getStats({ ...makeEnv(), SORTED_DB: fakeD1(PARTY) }, 7, NOW);
    assert.equal(games[1].error, undefined);
    assert.ok(games[1].details.error);
});

test('needs the right password', async () => {
    assert.equal((await call(makeEnv())).status, 401);
    assert.equal((await call(makeEnv(), { password: 'nope' })).status, 401);
    assert.equal((await call({ ...makeEnv(), ADMIN_PASSWORD: undefined }, { password: 'undefined' })).status, 503);
    const res = await call(makeEnv(), { password: 'pw' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.equal((await res.json()).days.length, 7);
});

test('unknown ranges use 30 days, other routes are 404', async () => {
    assert.equal((await (await call(makeEnv(), { password: 'pw', path: '/api/admin/stats?days=9999' })).json()).days.length, 30);
    assert.equal((await call(makeEnv(), { password: 'pw', path: '/api/other' })).status, 404);
    assert.equal((await call(makeEnv(), { password: 'pw', method: 'POST' })).status, 404);
});

test('new feedback is emailed once, with several messages in one email', async () => {
    const sent = [];
    const env = { ...makeEnv(), FEEDBACK_EMAIL: 'me@x.test', EMAIL: { send: async (email) => { sent.push(email); } } };
    await worker.scheduled({}, env);
    await worker.scheduled({}, env);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'me@x.test');
    assert.equal(sent[0].subject, '3 new Sorted! feedback messages');
    assert.ok(sent[0].text.replaceAll("\u202f", " ").includes('Fun\n- Ana, Dec 21, 4:00 PM, Solo, 3 players\n\nMore decks\n- Name deleted, Dec 22, 4:00 PM\n\nSee all'), sent[0].text);

    await env.SORTED_DB.prepare("INSERT INTO feedback VALUES ('f3', '2026-12-23', '2026-12-23T01:00:00Z', 's2', 'Di', 'New one')").run();
    await worker.scheduled({}, env);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].subject, 'New Sorted! feedback');
    assert.ok(sent[1].text.startsWith('New one\n- Di, Dec 22'));
});

test('a failed feedback email is sent again next time', async () => {
    let isDown = true;
    let sent = 0;
    const env = { ...makeEnv(), EMAIL: { send: async () => { if (isDown) throw new Error('down'); sent++; } } };
    await assert.rejects(worker.scheduled({}, env));
    isDown = false;
    await worker.scheduled({}, env);
    assert.equal(sent, 1);
});
