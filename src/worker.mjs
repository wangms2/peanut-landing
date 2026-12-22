// API for the shared admin page (admin.html): daily players and games for every
// game, read straight from each game's D1 database. Everything outside /api/ is
// a static file and never reaches this Worker.

const TIMEZONE = 'America/New_York';
const RANGES = [7, 30, 90];
const DAY_MS = 24 * 60 * 60 * 1000;

const dayFormat = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
});

const rows = async (db, sql, ...params) => (await db.prepare(sql).bind(...params).all()).results;

// Sorted! and In On It share a schema (server/stats.js in each repo)
async function partyGame(db, firstDay) {
    const [players, games] = await Promise.all([
        rows(db, 'SELECT day, COUNT(*) AS n FROM daily_players WHERE day >= ? GROUP BY day', firstDay),
        rows(db, 'SELECT day, games AS n FROM daily_games WHERE day >= ?', firstDay),
    ]);
    return { players: toMap(players), games: toMap(games) };
}

// Daily Battle's own schema (apps/server/migrations in its repo). A person is an
// account, or a device without one, as on its own admin page. Player days are the
// player's local date; games are stored as timestamps, so group them here.
async function dailyBattle(db, firstDay) {
    const [players, starts] = await Promise.all([
        rows(
            db,
            `SELECT d.day AS day, COUNT(DISTINCT COALESCE(p.account_key, p.id)) AS n
               FROM player_days d JOIN players p ON p.id = d.id
              WHERE d.day >= ? GROUP BY d.day`,
            firstDay,
        ),
        // Midnight UTC is before midnight Eastern, so this never misses a game
        rows(db, 'SELECT started_at FROM games WHERE started_at >= ?', Date.parse(firstDay)),
    ]);
    const games = new Map();
    for (const { started_at } of starts) {
        const day = dayFormat.format(started_at);
        games.set(day, (games.get(day) || 0) + 1);
    }
    return { players: toMap(players), games };
}

const toMap = (list) => new Map(list.map((r) => [r.day, r.n]));

// Shown on the page in this order
const GAMES = [
    {
        id: 'daily-battle', name: 'Daily Battle', url: 'https://battle.peanutbuilds.com', binding: 'DAILY_BATTLE_DB', read: dailyBattle,
        gamesLabel: 'Multiplayer games', adminUrl: 'https://battle.peanutbuilds.com/#admin',
        note: 'Players include the solo daily game, lessons and trainer.',
    },
    { id: 'sorted', name: 'Sorted!', url: 'https://sorted.peanutbuilds.com', binding: 'SORTED_DB', read: partyGame, gamesLabel: 'Games' },
    { id: 'in-on-it', name: 'In On It', url: 'https://inonit.peanutbuilds.com', binding: 'IN_ON_IT_DB', read: partyGame, gamesLabel: 'Games' },
];

export async function getStats(env, numDays, now = Date.now()) {
    const end = Date.parse(dayFormat.format(now)); // UTC midnight, so stepping by 24h is DST-safe
    const days = Array.from({ length: numDays }, (_, i) =>
        new Date(end - (numDays - 1 - i) * DAY_MS).toISOString().slice(0, 10)
    );
    const games = await Promise.all(GAMES.map(async ({ binding, read, ...info }) => {
        try {
            const { players, games } = await read(env[binding], days[0]);
            return { ...info, players: days.map((d) => players.get(d) || 0), games: days.map((d) => games.get(d) || 0) };
        } catch (err) {
            // One broken database shouldn't hide the other games
            console.error(`Failed to load ${info.id}:`, err);
            return { ...info, error: 'Could not load this game’s stats.' };
        }
    }));
    return { timezone: TIMEZONE, days, games };
}

const digest = async (text) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));

// Compares hashes in constant time so neither length nor content leaks
async function isAdmin(request, password) {
    const given = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
    const [a, b] = await Promise.all([digest(given), digest(password)]);
    return a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) === 0;
}

const json = (body, status = 200) =>
    Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname !== '/api/admin/stats' || request.method !== 'GET') {
            return json({ error: 'Not found' }, 404);
        }
        if (!env.ADMIN_PASSWORD) {
            return json({ error: 'The admin page is off. Add the ADMIN_PASSWORD secret to this Worker.' }, 503);
        }
        if (!(await isAdmin(request, env.ADMIN_PASSWORD))) return json({ error: 'Wrong password' }, 401);
        const requested = Number(url.searchParams.get('days'));
        return json(await getStats(env, RANGES.includes(requested) ? requested : 30));
    },
};
