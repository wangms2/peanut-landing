// Emails new Sorted! feedback. Runs every 5 minutes (wrangler.jsonc).

const FROM = 'feedback@peanutbuilds.com';
const MAX_PER_EMAIL = 50; // any more go in the next one
const MODES = { solo: 'Solo', teams: 'Teams', coop: 'Two-player' };

const timeFormat = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

function describe({ name, message, sent_at, mode, players }) {
    const details = [name ?? 'Name deleted', timeFormat.format(new Date(sent_at))];
    if (mode) details.push(MODES[mode] ?? mode, `${players} players`);
    return `${message}\n- ${details.join(', ')}`;
}

export async function emailNewFeedback(env) {
    const db = env.SORTED_DB;
    // Which messages have been emailed. This table is this Worker's own; Sorted! doesn't use it.
    await db.prepare('CREATE TABLE IF NOT EXISTS feedback_emails (feedback_id TEXT PRIMARY KEY) WITHOUT ROWID').run();
    const { results } = await db.prepare(
        `SELECT f.id, f.sent_at, f.name, f.message, g.mode, g.players
           FROM feedback f LEFT JOIN games g ON g.id = f.game_id
          WHERE f.id NOT IN (SELECT feedback_id FROM feedback_emails)
          ORDER BY f.sent_at LIMIT ${MAX_PER_EMAIL}`,
    ).all();
    if (!results.length) return;

    await env.EMAIL.send({
        from: FROM,
        to: env.FEEDBACK_EMAIL,
        subject: results.length === 1 ? 'New Sorted! feedback' : `${results.length} new Sorted! feedback messages`,
        text: `${results.map(describe).join('\n\n')}\n\nSee all feedback: https://peanutbuilds.com/admin`,
    });
    // Only once it's sent, so a failed email is tried again next time
    await db.prepare('INSERT OR IGNORE INTO feedback_emails SELECT value FROM json_each(?)')
        .bind(JSON.stringify(results.map((f) => f.id))).run();
}
