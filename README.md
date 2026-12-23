# peanut-landing

The landing page at peanutbuilds.com, and a shared admin page at `/admin` with daily players and games for Sorted!, In On It and Daily Battle, plus the details of each Sorted! game and its players' feedback.

- `index.html`: landing page
- `admin.html`: admin page
- `src/worker.mjs`: `GET /api/admin/stats`, which reads each game's Cloudflare D1 database
- `src/feedbackEmail.mjs`: emails new Sorted! feedback, checked every 5 minutes
- `test/`: run with `node --test` (Node 22.13+)

Pushing to `main` deploys to Cloudflare. The admin page needs one secret on the `peanut-landing` Worker, `ADMIN_PASSWORD`. Without it the page is off. Feedback emails go to the address in the `FEEDBACK_EMAIL` secret, which has to be a verified destination address in Cloudflare's Email Routing.

To add a game, add its database to `wrangler.jsonc` and an entry to `GAMES` in `src/worker.mjs`.
