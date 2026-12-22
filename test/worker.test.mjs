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
        prepare: (sql) => ({ bind: (...params) => ({ all: async () => ({ results: sqlite.prepare(sql).all(...params) }) }) }),
    };
}
const PARTY = `
    CREATE TABLE daily_players (day TEXT NOT NULL, player_id TEXT NOT NULL, PRIMARY KEY (day, player_id)) WITHOUT ROWID;
    CREATE TABLE daily_games (day TEXT PRIMARY KEY, games INTEGER NOT NULL);`;
const BATTLE = `
    CREATE TABLE games (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL);
    CREATE TABLE players (id TEXT PRIMARY KEY, account_key TEXT);
    CREATE TABLE player_days (id TEXT NOT NULL, day TEXT NOT NULL, activity TEXT NOT NULL, PRIMARY KEY (id, day, activity));`;

const makeEnv = () => ({
    ADMIN_PASSWORD: 'pw',
    SORTED_DB: fakeD1(`${PARTY}
        INSERT INTO daily_players VALUES ('2026-12-22', 'a'), ('2026-12-22', 'b'), ('2026-12-20', 'a'), ('2026-01-01', 'old');
        INSERT INTO daily_games VALUES ('2026-12-22', 3);`),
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
