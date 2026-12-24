# Ministry Leaders Hub — production deployment notes

Scope: `979c2ed^..HEAD` — seven commits, **including** `979c2ed` ("complete
approve, budget and reimbursement flow on hub page"). Everything below has been
built and verified end-to-end against the **test** project
(`sqtadsuxmpuuvdkfmulo`). None of it has been applied to live.

The change is **entirely additive**: no existing table, column, policy or
function is modified. The public site behaves identically until a hub admin
approves an event, which writes to the existing `events` table through a
controlled RPC.

This is the single deployment document: the inventory of what gets deployed,
what has to exist for it to work, and the SQL to paste.

---

## 0. Before touching anything

Run this read-only and keep the output. It says which steps are already done,
which matters because parts of the hub may have been applied to live earlier.

```sql
select 'user_roles'          as object, to_regclass('public.user_roles')::text          as present
union all select 'ministries',          to_regclass('public.ministries')::text
union all select 'ministry_members',    to_regclass('public.ministry_members')::text
union all select 'event_requests',      to_regclass('public.event_requests')::text
union all select 'rooms',               to_regclass('public.rooms')::text
union all select 'room_bookings',       to_regclass('public.room_bookings')::text
union all select 'budget_requests',     to_regclass('public.budget_requests')::text
union all select 'reimbursements',      to_regclass('public.reimbursements')::text
union all select 'communications_requests', to_regclass('public.communications_requests')::text
union all select 'event_wrapups',       to_regclass('public.event_wrapups')::text
union all select 'event_reminders',     to_regclass('public.event_reminders')::text
union all select 'approve_event_request()',  (select 'yes' from pg_proc where proname='approve_event_request' limit 1)
union all select 'submit_event_wrapup()',    (select 'yes' from pg_proc where proname='submit_event_wrapup' limit 1)
union all select 'update_event_request_details()', (select 'yes' from pg_proc where proname='update_event_request_details' limit 1)
union all select 'claim_due_event_reminders()',    (select 'yes' from pg_proc where proname='claim_due_event_reminders' limit 1)
union all select 'btree_gist',  (select extversion from pg_extension where extname='btree_gist')
union all select 'pg_cron',     (select extversion from pg_extension where extname='pg_cron')
union all select 'pg_net',      (select extversion from pg_extension where extname='pg_net')
union all select 'supabase_vault', (select extversion from pg_extension where extname='supabase_vault')
union all select 'bucket finance-docs',       (select id || ' public=' || public from storage.buckets where id='finance-docs')
union all select 'bucket event-wrapup-media', (select id || ' public=' || public from storage.buckets where id='event-wrapup-media');
```

Both buckets must read **`public=false`**. They are created by migrations 3 and
6 with `ON CONFLICT (id) DO NOTHING`, so if a bucket of that name already exists
on live the insert is skipped and its existing `public` flag is kept. A bucket
left public bypasses the row policies for reads, which for `finance-docs` would
expose receipts at `/object/public/` URLs. If either reads `public=true`, fix it
before going further:

```sql
update storage.buckets set public = false
where id in ('finance-docs', 'event-wrapup-media');
```

Two more read-only checks before deciding how to apply the migrations (§3):

```sql
-- Does the CLI's ledger match the schema? This decides `db push` vs by hand.
select count(*) as recorded, max(version) as head
from supabase_migrations.schema_migrations;

-- Who becomes a hub admin the moment migration 1 runs, and starts getting
-- "Event awaiting approval" mail as soon as the functions are deployed.
select u.email from admins a join auth.users u on u.id = a.user_id;
```

After applying everything, re-run the first query — every row should read present.

---

## 1. Edge functions

Two **new** functions. The three existing public-form functions
(`send-contact-form`, `send-registration-emails`, `send-sacrament-inquiry`) are
untouched.

| Function | `verify_jwt` | Invoked by | Purpose |
| --- | --- | --- | --- |
| `send-hub-notification` | **true** | the browser, via `supabase.functions.invoke` from `src/lib/hubNotify.ts` | all nine workflow notifications |
| `send-event-reminders` | **true** | `pg_cron` → `pg_net` HTTP POST | the daily pre/post-event reminder sweep |

```bash
npx supabase functions deploy send-hub-notification
npx supabase functions deploy send-event-reminders
```

`supabase/config.toml` already carries both `verify_jwt = true` entries — deploy
picks them up, nothing to set in the dashboard.

Notes for whoever deploys:

- **`send-hub-notification` resolves its own recipients server-side** from
  `user_roles` + `auth.users.email` using the service-role key. The client sends
  only a `kind` and an `event_request_id`; no address is ever passed from the
  browser. Changing who gets mail is a database change, never a deploy.
- **`send-event-reminders` additionally requires `X-Cron-Secret`** (or a
  service-role bearer token). `verify_jwt` alone is not enough — a signed-in
  ministry leader passes JWT verification, and must not be able to burn the
  day's reminder claims. Without the header it returns 403.
- Notifications are fire-and-forget. A mail failure never blocks or surfaces an
  error on the action that triggered it; it only logs.

### The nine notification kinds

`event_submitted`, `event_decision`, `budget_submitted`,
`reimbursement_submitted`, `reimbursement_processed`, `comms_submitted`,
`wrapup_submitted`, `finance_decision`, `event_updated`.

Routing, verified against the workflow doc:

| Kind | Goes to |
| --- | --- |
| `event_submitted` | `admin`; submitter; `communications` if promotion needed; `finance` (+cc) if budget needed |
| `event_decision` | submitter |
| `budget_submitted` / `reimbursement_submitted` | `finance` + `admin` (+cc); submitter confirmation |
| `finance_decision` | submitter |
| `reimbursement_processed` | submitter |
| `comms_submitted` | `communications`; submitter confirmation |
| `wrapup_submitted` | `communications` + `finance` (+cc); submitter confirmation |
| `event_updated` | `admin` + `communications`; **separately** `finance` (+cc) if the event has a non-draft budget request; submitter confirmation. Skipped entirely while the request is a draft |

Finance and communications are deliberately walled off: the comms role is never
a recipient on a budget or reimbursement, and finance is never a recipient on a
promotion request. The one message both receive (`wrapup_submitted`) carries no
figures in its body — only a title and a hub link, behind which RLS decides what
each can actually see.

`event_updated` is the one kind that reaches all three roles, and for that
reason it sends **two** messages rather than widening one: admin and
communications get "Event updated" with no financial detail, and finance gets a
separate "Event updated (has a budget)" carrying the amount and status. Adding
finance to the first message would have put the amount in front of
communications.

---

## 2. Secrets

```bash
npx supabase secrets set \
  RESEND_API_KEY=re_live_xxxxxxxx \
  HUB_FROM_EMAIL='Corpus Christi Ministry Hub <no-reply@corpuschristipiedmont.com>' \
  HUB_SITE_URL=https://corpuschristipiedmont.org \
  HUB_CC_EMAIL=<parish office address> \
  REMINDER_CRON_SECRET=<openssl rand -hex 32>
npx supabase secrets unset HUB_EMAIL_OVERRIDE
```

| Secret | Used by | Required | Notes |
| --- | --- | --- | --- |
| `RESEND_API_KEY` | both | **yes** | Must belong to the Resend account where the sending domain is verified. Without it both functions 500 on every call. |
| `HUB_FROM_EMAIL` | both | **in practice yes** | Defaults to `Ministry Hub <onboarding@resend.dev>`, which **only delivers to the Resend account owner's own address**. Mail to anyone else returns 403. Unusable in production. |
| `HUB_SITE_URL` | both | **yes** | Every link in every email is built from it. Wrong value = mail still sends, links go nowhere. |
| `HUB_CC_EMAIL` | notification | optional | The "Anne copied" step. Applied to **finance mail only** (budget, reimbursement, wrap-up). Deduped against the `to` list. Leave unset to disable. |
| `HUB_EMAIL_OVERRIDE` | both | **must stay unset** | Test-only. Redirects every message to one inbox and prefixes the subject with the real intended recipients. Verify with `npx supabase secrets list`. |
| `REMINDER_CRON_SECRET` | reminders | **yes, for the cron job** | Same value must also go into Vault as `reminder_cron_secret` (§4). |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | both | injected automatically | Do not set by hand. |

### Resend

1. Verify the sending domain in the parish's Resend account — add the DNS
   records it asks for and wait for verification.
2. Create a live API key.

Neither function has any address or domain compiled in; both read `HUB_FROM_EMAIL`.

**Current DNS state, checked 2026-12-24:**

- `corpuschristipiedmont.com` — **already fully verified in Resend**:
  `resend._domainkey` DKIM, `send.` subdomain SPF + SES feedback MX, and
  `_dmarc` at `p=quarantine; adkim=r; aspf=r` (relaxed alignment, so the `send.`
  subdomain aligns and DMARC passes). Registered 2026-06-20, GoDaddy. This is
  the domain the three existing form functions already send from.
- `corpuschristipiedmont.org` — the actual parish website (Netlify), mail on
  Microsoft 365, SPF `include:secureserver.net -all`, **no Resend records and no
  DMARC**. Registered 2005, GoDaddy.

So `no-reply@corpuschristipiedmont.com` works today with no DNS change. Sending
from `@corpuschristipiedmont.org` instead would need Resend's records added at
GoDaddy — a change to a live Microsoft 365 mail setup, worth doing deliberately
rather than during this deploy. `HUB_SITE_URL` should point at `.org` either
way, since that is the public site.

---

## 3. Migrations

Apply **one at a time**, each inside `BEGIN; … COMMIT;`. All are re-runnable:
every `CREATE TABLE` is `IF NOT EXISTS`, every `CREATE POLICY` is preceded by
`DROP POLICY IF EXISTS`, every seed `INSERT` is `ON CONFLICT DO NOTHING` or
inside a function body.

| # | File | Adds |
| --- | --- | --- |
| 1 | `20261023190000_ministry_hub_roles_and_event_requests.sql` | `user_roles`, `ministry_members`, `event_requests` |
| 2 | `20261023191000_ministry_hub_rooms_and_bookings.sql` | `rooms`, `room_bookings`, the no-overlap constraint |
| 3 | `20261023192000_ministry_hub_finance.sql` | `budget_requests`, `reimbursements`, `reimbursement_receipts`, `finance-docs` bucket |
| 4 | `20261023193000_ministry_hub_communications.sql` | `communications_requests`, `communications_toolkit` |
| 5 | `20261026120000_ministry_hub_publish_bridge.sql` | the publish RPCs |
| 6 | `20261109120000_ministry_hub_wrapups.sql` | `event_wrapups`, `event_wrapup_media`, `event-wrapup-media` bucket |
| 7 | `20261116120000_ministry_hub_update_event.sql` | the edit-details RPC |
| 8 | `20261220120000_ministry_hub_event_reminders.sql` | `event_reminders` + claim/release |
| 9 | `20261220140000_ministry_hub_event_recurrence.sql` | recurrence argument on the edit RPC |

> **Whether `supabase db push` is safe depends on one query.** Live's schema is
> reported to be at `20261016174131_add_show_on_home_to_events` (#35), which is
> immediately followed by these nine — there is no gap. But `db push` reads
> `supabase_migrations.schema_migrations`, not the schema, and much of this
> project was applied through Bolt and the dashboard, which do not write to that
> table. Check first:
>
> ```sql
> select count(*) as recorded, max(version) as head
> from supabase_migrations.schema_migrations;
> ```
>
> **35 rows ending at `20261016174131`** → `db push` applies exactly #36–44 and
> is the clean route. **Anything less** → apply by hand, one `BEGIN; … COMMIT;`
> each. A partial replay commits duplicate seed rows from
> `20260325234400`, `20260521154723` and `20260526191335` (every page's content
> duplicated), plus both `reset_anne_password` migrations, before dying on the
> unguarded `CREATE TABLE` in `20260629185041`.

> **Migration 9 must land before the front end is deployed.** It drops the
> nine-argument `update_event_request_details` and recreates it with ten. Both
> happen in one transaction so the function is never absent, but a browser still
> running the previous build calls the old signature and its edit form fails
> with "function does not exist" until it reloads.

> **Dependency check (done).** Everything these nine reference outside
> themselves exists at #35: `ministries` (#1), `admins` (#20), `events` plus
> `end_time`/`recurrence`/`event_url` (#6), `time_tbd` (#15), `contact_email`
> (#30) and `show_on_home` (#35 — live's head; `approve_event_request()` inserts
> it, so #35 is a hard floor). `is_admin()`, `bulletins` and `registrations`
> appear only in comments.

> **Migration 1 grants hub admin to existing site admins.** It ends with
> `INSERT INTO user_roles SELECT user_id, 'admin' FROM admins`. Everyone in
> `public.admins` becomes a hub admin immediately and starts receiving
> "Event awaiting approval" mail as soon as the functions are deployed. Run
> `select u.email from admins a join auth.users u on u.id = a.user_id;` first
> and confirm that list is who should be approving events.

### Database functions

| Function | Security | Role |
| --- | --- | --- |
| `has_role(app_role)` | INVOKER | policy helper |
| `leads_ministry(uuid)` | INVOKER | policy helper |
| `owns_event_request(uuid)` | INVOKER | policy helper |
| `has_any_hub_role()` | INVOKER | policy helper (shared wrap-up media) |
| `approve_event_request(uuid, text)` | **DEFINER**, admin-only | the only path that publishes to the public calendar |
| `unpublish_event_request(uuid, text)` | **DEFINER**, admin-only | reverses it; idempotent via `published_event_id` |
| `update_event_request_details(…, 10 args)` | **DEFINER**, owner-or-admin | the only write path for a request's details; propagates to `events` when published |
| `submit_event_wrapup(…)` | **DEFINER** | upserts the wrap-up and closes the parent request in one transaction |
| `claim_due_event_reminders()` | INVOKER, `service_role` only | atomically claims the day's reminders |
| `release_event_reminder(…)` | INVOKER, `service_role` only | hands a claim back when mail fails |
| `set_updated_at()` | INVOKER | shared timestamp trigger |

The four SECURITY DEFINER RPCs exist because RLS deliberately removes a leader's
direct write rights once a request leaves draft. **Do not reimplement any of
them client-side** — `events` has carried an INSERT policy of
`auth.uid() IS NOT NULL` since `20260521155743`, so every signed-in user can
already write to the public calendar directly. That policy predates the hub and
is worth tightening separately; the RPCs are the controlled path meanwhile.

### Triggers

All are **internal guard/timestamp triggers**. None call out to anything.

| Table | Trigger | Function |
| --- | --- | --- |
| `event_requests` | `event_requests_set_updated_at` | `set_updated_at()` |
| `event_requests` | `event_requests_guard_status` | `event_requests_guard_status()` |
| `room_bookings` | `room_bookings_set_updated_at` | `set_updated_at()` |
| `room_bookings` | `room_bookings_guard_status` | `room_bookings_guard_status()` |
| `budget_requests` | `budget_requests_set_updated_at` | `set_updated_at()` |
| `budget_requests` | `budget_requests_guard_status` | `finance_guard_status()` |
| `reimbursements` | `reimbursements_set_updated_at` | `set_updated_at()` |
| `reimbursements` | `reimbursements_guard_status` | `finance_guard_status()` |
| `reimbursements` | `reimbursements_guard_processed` | `reimbursements_guard_processed()` |
| `communications_requests` | `communications_requests_set_updated_at` | `set_updated_at()` |
| `communications_requests` | `communications_requests_guard_status` | `communications_guard_status()` |
| `communications_toolkit` | `communications_toolkit_set_updated_at` | `set_updated_at()` |
| `event_wrapups` | `event_wrapups_set_updated_at` | `set_updated_at()` |

RLS decides **who may touch a row**; these `BEFORE UPDATE` guards decide **who
may advance its status**. Both are needed — without the trigger, a leader with
update rights on their own draft could set `status = 'published'` directly.

### Database webhooks

**There are none, and none are needed.** No migration references `pg_net`,
`net.http_post` or `supabase_functions`. Notifications are invoked from the
browser; the only scheduled HTTP call is the cron job in §4. Nothing needs
creating under Database → Webhooks.

### Extensions

`btree_gist` (migration 2 — required for the room no-overlap EXCLUSION
constraint), plus `pg_cron`, `pg_net` and `supabase_vault` for §4.

### Storage buckets

| Bucket | Public | Created by |
| --- | --- | --- |
| `finance-docs` | **private** — receipts need `createSignedUrl()` | migration 3 |
| `event-wrapup-media` | **private**, wider read (owner, admin, comms, or any hub member if the leader ticked "share with other ministries") | migration 6 |

Signed URLs expire in 60 seconds and are fetched on click. Never cache one.

---

## 4. Cron job

One job. Requires `pg_cron`, `pg_net` and `supabase_vault`.

| Job | Schedule | Calls |
| --- | --- | --- |
| `hub-event-reminders` | `0 16 * * *` | `POST /functions/v1/send-event-reminders` |

```sql
create extension if not exists pg_cron with schema extensions;
create extension if not exists pg_net  with schema extensions;
```

Generate one secret and put it in **both** places — as the
`REMINDER_CRON_SECRET` function secret (§2) and in Vault as
`reminder_cron_secret`, which the job reads to build its `X-Cron-Secret` header.

```bash
SECRET=$(openssl rand -hex 32)
npx supabase secrets set REMINDER_CRON_SECRET="$SECRET"
echo "$SECRET"      # paste into the SQL below, then clear your scrollback
```

```sql
select vault.create_secret(
  '<THE SAME VALUE>',
  'reminder_cron_secret',
  'Lets the pg_cron reminder job authenticate to send-event-reminders'
);

select cron.schedule(
  'hub-event-reminders',
  '0 16 * * *',                      -- 16:00 UTC = 8am PST / 9am PDT
  $job$
  select net.http_post(
    url     := 'https://<LIVE_REF>.supabase.co/functions/v1/send-event-reminders',
    headers := jsonb_build_object(
      'Content-Type',  'application/json',
      'Authorization', 'Bearer <LIVE_ANON_KEY>',
      'X-Cron-Secret', (
        select decrypted_secret from vault.decrypted_secrets
        where name = 'reminder_cron_secret'
      )
    ),
    body    := '{}'::jsonb
  );
  $job$
);
```

Two things that are easy to get wrong:

- **The `Authorization` header is required**, even though `X-Cron-Secret` is
  what authorizes. `verify_jwt` is on, so a call with no `Authorization` is
  rejected by the gateway with `401 UNAUTHORIZED_NO_AUTH_HEADER` before the
  function runs. The **anon** key belongs there — it is public and already ships
  in the browser bundle.
- **Supabase cron runs in UTC and ignores daylight saving.** `0 16 * * *` is
  8am PST in winter and 9am PDT in summer. There is no year-round 8am.

The first run mails leaders about anything published for today or tomorrow, and
about events held 2–30 days ago with no wrap-up. The 30-day floor is deliberate
— it stops the first run reaching back over the whole history. If that is still
more mail than you want on day one, insert suppressing rows **before**
scheduling:

```sql
insert into event_reminders (event_request_id, kind)
select id, 'post_event' from event_requests
where starts_at < now()
on conflict do nothing;
```

---

## 5. Data the parish must supply

Collect these four things from the parish **before** running the SQL below.
Nothing here is permanent — all of it is rows in a table and can be added or
changed later without a code change — but the hub does not work until each has
at least one entry.

1. **Ministries** — the groups that will use the hub. Names only.
2. **Rooms** — the bookable spaces, with capacity (optional). One row per
   physical space.
3. **Staff roles** — name and login email for an administrator (approves and
   publishes), a finance person (budgets, reimbursements) and a communications
   person (promotion, wrap-ups). One person may hold several roles.
4. **Ministry leaders** — name, login email, **and which ministry each leads**.
   The last part is the one that gets forgotten; see below.

The email address must be the one that person signs in with — it keys the
account and is where their notifications are sent.

`ministries` and `rooms` ship **empty** on purpose. Until there is at least one
ministry and one `ministry_members` row, no leader can create an event.

There is no sign-up form — accounts are created in Authentication → Users. Live
has open signup enabled, but a session alone grants nothing: `HubShell` requires
a `user_roles` row.

A ministry leader needs **two** rows: `user_roles` (role = `ministry_leader`)
and `ministry_members` (which ministry, `is_leader = true`). The first alone is
not enough.

```sql
insert into ministries (name) values ('Youth Ministry'), ('Music Ministry');
insert into rooms (name, capacity) values ('Parish Hall', 200), ('Room 5', 25);

-- Roles. 'admin' = parish office (approves events).
insert into user_roles (user_id, role)
select id, 'ministry_leader' from auth.users where email = 'leader@…'
on conflict do nothing;

-- A leader also needs to lead a specific ministry.
insert into ministry_members (ministry_id, user_id, is_leader)
select m.id, u.id, true
from ministries m, auth.users u
where m.name = 'Youth Ministry' and u.email = 'leader@…'
on conflict do nothing;
```

Room and ministry names must match what people at the parish actually say —
double-booking is blocked by a database constraint on the room, so a near-miss
name creates a second bookable room rather than a conflict.

---

## 6. Deploy order

1. Resend: verify domain, create live key.
2. Migrations 1–9, one transaction each.
3. Deploy both edge functions.
4. Set secrets; **unset `HUB_EMAIL_OVERRIDE`**.
5. Schedule the cron job.
6. Seed ministries, rooms, roles, ministry memberships.
7. Build and deploy the front end.
8. Smoke test.

### Step 7 — front end

```bash
npm run build
npx firebase deploy --only hosting
```

`.env` must point at **live** for the build — `VITE_SUPABASE_URL` and
`VITE_SUPABASE_ANON_KEY` are baked in at build time. Live values are in
`.env.live`. This repo appears to deploy to Firebase Hosting (`firebase.json`,
site `corpus-christi`, project `carbonsustain`), though that config is untracked
and has not been confirmed as the production host — check before relying on it.

### Step 8 — smoke test

With `HUB_EMAIL_OVERRIDE` **unset**:

1. Sign in as a test ministry leader, create an event, **Send for approval**.
   Expect: admins get "Event awaiting approval", the leader gets "Submitted".
2. As an admin, **Request changes** with a reason → the leader's email quotes it.
3. **Approve & publish** → the leader is told, and the event appears on the
   public calendar.
4. **Edit details** on the published event → admins and communications are
   notified and the public calendar row updates.
5. Submit a budget and a reimbursement with a receipt → finance and the parish
   office get them; the receipt opens from `/hub/finance` via a signed URL.
6. Submit a wrap-up → the event closes, communications and finance are told.
7. Create a repeating event, approve it, and check it appears on every matching
   day of the **public** calendar — not just its first date.
8. Trigger the reminder job by hand and read the reply:
   ```sql
   select status_code, content from net._http_response order by id desc limit 1;
   ```

Where to watch: Edge Functions → Logs for what was emailed,
`cron.job_run_details` for whether the schedule fired, and the Resend dashboard
for actual delivery.

---

## 7. Known gaps

- **Toolkit lead times are placeholders.** `src/pages/hub/HubToolkitPage.tsx`
  has one constant block at the top reading "to be confirmed" — bulletin
  deadline, other channels' lead times, and who to email with promotion
  questions. Parish fills these in; the rest of the page is ready.
- **Recurring events repeat forever.** No end date in the schema; "every
  Wednesday" runs until someone edits or cancels it.
- **Two dashboard figures are missing:** RSVP counts (registration is an
  external link, so the hub never sees sign-ups) and email open rates (would
  need Resend delivery webhooks, and hub mail only reaches a handful of staff).
- **`events` has a loose INSERT policy** — see §3.
- **The migrations cannot rebuild the schema from scratch.** `page_photos`,
  `page_content`, `page_contacts`, `page_events` and the `page-images` bucket
  were created outside migrations, so four older files fail on an empty
  database. Unrelated to the hub, but it is why `db push` is not an option.
