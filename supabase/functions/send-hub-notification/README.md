# `send-hub-notification` — deploy & test

Automation & Notifications for the Ministry Leaders Hub (Requirements §7,
Workflow "SYSTEM" blocks). One function handles all seven notification kinds;
recipients are resolved server-side from `user_roles`, never passed by the
client.

## Configuration — environment only

No parish, domain, mail account or recipient list is compiled into
`index.ts`. The same file deploys unchanged to test and to live; only the
secrets differ.

| Secret | Required | Purpose |
| --- | --- | --- |
| `RESEND_API_KEY` | **yes** | Resend key for that project. Missing → the function returns 500 and logs it, rather than silently 401ing on every send. |
| `HUB_FROM_EMAIL` | no | Sender, e.g. `Ministry Hub <no-reply@corpuschristipiedmont.com>`. Defaults to `Ministry Hub <onboarding@resend.dev>`, which works on a new key with no verified domain. |
| `HUB_SITE_URL` | no | Origin for the hub links in each email. Defaults to `https://corpuschristipiedmont.com`. |
| `HUB_CC_EMAIL` | no | Always copied on finance mail — the "Anne copied" step in the workflow doc. Comma-separated. Blank disables it. |
| `HUB_EMAIL_OVERRIDE` | **test only** | Redirects every message to one address, prefixing the subject with the real intended recipients. **Must stay unset in live.** |

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected by the platform.

### Why the override exists

A free Resend key with no verified domain may only deliver to the address the
Resend account was registered with. Hub mail goes to whoever holds the
`admin` / `finance` / `communications` role in `user_roles`, so on a test
project none of it would be deliverable and no branch could be verified.
With `HUB_EMAIL_OVERRIDE` set, every one of the seven kinds lands in one
inbox with a subject like:

```
[TEST -> finance@example.org, cc:anne@example.org] Budget request: Advent Giving Tree
```

so the routing is verifiable without a verified domain. Live sets a verified
sender and leaves the override unset; the code path is then a no-op.

## Deploy to the test project

```bash
npx supabase login
npx supabase link --project-ref sqtadsuxmpuuvdkfmulo     # the TEST project

npx supabase secrets set \
  RESEND_API_KEY=re_xxxxxxxx \
  HUB_FROM_EMAIL='Ministry Hub <onboarding@resend.dev>' \
  HUB_SITE_URL=http://localhost:5173 \
  HUB_EMAIL_OVERRIDE=you@example.com

npx supabase functions deploy send-hub-notification
# Logs: Dashboard -> Edge Functions -> send-hub-notification -> Logs
# (this CLI version has no `functions logs` subcommand)
```

`npx supabase link` writes `supabase/.temp/project-ref`, which is how the CLI
decides which project `secrets set` and `functions deploy` talk to. Confirm
it reads the test ref before either command — this repo's `.env` also points
at test, but the CLI does not read `.env`.

## End-to-end test

Each row is one `notifyHub(...)` call site. Run them against the test project
with the override set, and check both the inbox and the dashboard function logs.

| Kind | How to trigger in the UI | Should reach |
| --- | --- | --- |
| `event_submitted` | `/hub` → new event → **Submit** | admins; submitter; comms if "needs promotion"; finance + CC if "needs budget" |
| `event_decision` (approved) | `/hub/approvals` → **Approve & publish** | submitter |
| `event_decision` (changes) | `/hub/events/:id` (admin, status submitted) → **Request changes** → write the reason → **Send back to leader** | submitter, with the reason quoted |
| `comms_submitted` | Event detail → Promotion → submit | communications |
| `budget_submitted` | Event detail → Budget → submit | finance + admins + CC |
| `reimbursement_submitted` | Event detail → Reimbursement → submit | finance + admins + CC |
| `reimbursement_processed` | `/hub/finance` → **Mark check sent** | submitter |
| `wrapup_submitted` | Event detail → Post-event wrap-up → submit | communications + finance + CC |
| `finance_decision` | `/hub/finance` → **Approve** or **Reject** on a budget or reimbursement | submitter, told the outcome |
| `event_updated` | A **submitted/published** event → **Edit details** → change something → save | admins + communications; submitter gets "Updated:" confirmation. Drafts and no-change saves send nothing. |

Budget, reimbursement, promotion and wrap-up submissions also send the submitter a confirmation (Requirements §7).

Role recipients come from `user_roles` joined to `auth.users`, so the test
project needs at least one user per role with a real email, or the log line
reads `No recipients for "..." — nothing sent.` (which is not a failure).

Notifications are fire-and-forget (`src/lib/hubNotify.ts`): a mail failure
never blocks or error-surfaces on the action that triggered it. So a broken
key looks like a silent no-op in the UI — read the dashboard function logs, not the
screen, when something seems missing.

## Hand-off to live

The parish's Supabase and Resend accounts are not accessible from this repo,
so these three steps need someone with live access:

1. **Verify the sending domain in Resend** for the parish account
   (`corpuschristipiedmont.com`) and create a live API key.
2. **Set the live secrets** — note no override:
   ```bash
   npx supabase link --project-ref <LIVE_REF>
   npx supabase secrets set \
     RESEND_API_KEY=re_live_xxxxxxxx \
     HUB_FROM_EMAIL='Corpus Christi Ministry Hub <no-reply@corpuschristipiedmont.com>' \
     HUB_SITE_URL=https://corpuschristipiedmont.com \
     HUB_CC_EMAIL=anne@corpuschristipiedmont.com
   npx supabase secrets unset HUB_EMAIL_OVERRIDE   # if it was ever set
   ```
3. **Deploy**: `npx supabase functions deploy send-hub-notification`.

Deploying the function is additive — it adds a new function and touches no
table, policy or existing function, so it does not require `db push` (which
this repo's CLAUDE.md forbids against live) and cannot affect the public site.

After deploying, re-run the table above once on live with `HUB_EMAIL_OVERRIDE`
pointed at a staff address, then unset it.
