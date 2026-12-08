# Deployment — production/dev split (2026-12-08)

Two completely separate Cloudflare Workers, never cross-deployed:

| | Production | Development |
|---|---|---|
| Domain | `booking.sadawater.com` | `dev-booking.sadawater.com` |
| Worker | `h2o-booking` | `h2o-booking-dev` |
| Supabase project | `ykgtrloptgazeqjgxney` ("SA'DA H2O Manager") | `ouncsmhyyxfmqhhfaceo` (dev-booking) |
| Source branch | `main` | `Design_Changes` |
| Config | `wrangler.jsonc` on `main` only | `wrangler.dev.jsonc` (this branch) |
| Deploy | from a clean `main` checkout only | `npm run deploy:dev` |

## Why this split exists

On 2026-12-08, a dev-pinned `vars` block (dev-booking's `SUPABASE_URL` plus
`SMS_DRY_RUN`/`WHATSAPP_DRY_RUN`/`LLM_DRY_RUN`) was committed into what was
then the only `wrangler.jsonc` in this repo, under the mistaken assumption
that the Worker it named — `h2o-booking` — was the dev Worker. It is
production. A bare `wrangler deploy` run from this branch pushed that
misconfiguration live for a window before it was caught and reverted. No
confirmed customer-data impact was found, but real messaging was
unintentionally disabled for that window.

## The fix

- **This branch (`Design_Changes`) has no root `wrangler.jsonc` at all.** Only
  `wrangler.dev.jsonc`, targeting `h2o-booking-dev` explicitly. A bare
  `wrangler deploy` here now fails instead of silently matching production.
- **Production's `wrangler.jsonc` lives only on `main`**, which this branch
  never edits and never deploys from directly.
- Development — all new features, migrations, and testing — happens
  exclusively against `h2o-booking-dev` / dev-booking, via `npm run deploy:dev`.
- Production only ever runs code from `main`, deployed from a separate, clean
  checkout of `main` (e.g. `git worktree add <path> main`) — never from this
  branch's working directory.
