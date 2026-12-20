# `send-event-reminders` — the daily reminder job

Automated Reminders from the workflow doc, and Requirements §7. One run a day
sends two kinds of mail to the ministry leader who created the event:

| Kind | When | Asks them to |
| --- | --- | --- |
| `pre_event` | The day before, or the day of | Take photos and videos, estimate attendance and demographics, save receipts, collect stories |
| `post_event` | Two days after, if the wrap-up is still open | Upload everything, including the expense report |

## How it decides what is due

`claim_due_event_reminders()` (migration `20261220120000`) both finds the work
and records it, in one statement:

- **Pacific days, not UTC days.** Day boundaries are computed
  `AT TIME ZONE 'America/Los_Angeles'`. In UTC, an evening event would get its
  "day before" reminder on the wrong day.
- **Idempotent.** `event_reminders` has a primary key on
  `(event_request_id, kind)`, and the claim is `ON CONFLICT DO NOTHING
  RETURNING`. The job can run twice, or be invoked by hand mid-schedule, and
  a leader still gets one of each.
- **One reminder of each kind per event, ever** — the workflow doc asks for a
  single "two days after" nudge, not a nagging loop. An event whose wrap-up is
  already submitted by day two gets no `post_event` mail at all.
- **A 30-day floor** on `post_event`, so the first ever run doesn't mail a
  leader about every event they have left open since the hub launched.
- **Drafts are skipped.** `pre_event` needs `approved`/`published`;
  `post_event` also accepts `held`.

If Resend rejects a message, the claim is released and the next day's run
retries it. Nothing else retries within a run.

## Secrets

Shared with `send-hub-notification`, all read from the environment:
`RESEND_API_KEY`, `HUB_FROM_EMAIL`, `HUB_SITE_URL`, `HUB_EMAIL_OVERRIDE`
(test only; redirects every reminder to one inbox and prefixes the subject
with its real recipient). `HUB_CC_EMAIL` is not used — reminders go to the
leader alone.

One more of its own:

| Secret | Purpose |
| --- | --- |
| `REMINDER_CRON_SECRET` | What the scheduled job presents as `X-Cron-Secret`. A purpose-specific credential, so the schedule never needs a copy of the project's service-role key. |

## Who may run it

`verify_jwt` is **on**, so anonymous calls are rejected by the gateway. That
alone is not enough — every signed-in hub user holds a valid JWT and would
otherwise be able to consume the day's claims — so the function additionally
requires one of:

- `X-Cron-Secret` matching `REMINDER_CRON_SECRET` — what the cron job sends.
- An `Authorization` bearer equal to the service-role key — for an operator
  triggering a run by hand.

Both are compared byte-by-byte without an early exit. Anything else gets 403.

Because `verify_jwt` is on, the cron job must **also** send an `Authorization`
header or the gateway returns `401 UNAUTHORIZED_NO_AUTH_HEADER` before the
function runs at all. The anon key is what goes there: it is public (it ships
in the browser bundle), and `X-Cron-Secret` is what actually authorizes.

## Setting it up on a project

### 1. Apply the migration

Paste `supabase/migrations/20261220120000_ministry_hub_event_reminders.sql`
into the SQL editor, inside `BEGIN; … COMMIT;`. Do **not** use
`supabase db push` — see the repo's CLAUDE.md: a full replay re-runs unguarded
content seeds.

### 2. Deploy the function

```bash
npx supabase functions deploy send-event-reminders
```

### 3. Create the cron secret

Generate one value and put it in two places — the function's environment, and
Vault so the schedule can read it without storing it in plain text:

```bash
SECRET=$(openssl rand -hex 32)
npx supabase secrets set REMINDER_CRON_SECRET="$SECRET"
```

```sql
select vault.create_secret(
  '<THE SAME VALUE>',
  'reminder_cron_secret',
  'Lets the pg_cron reminder job authenticate to send-event-reminders'
);
```

To rotate it later, `supabase secrets set` the new value and
`select vault.update_secret((select id from vault.secrets where name = 'reminder_cron_secret'), '<NEW VALUE>');`

### 4. Schedule it

```sql
create extension if not exists pg_cron with schema extensions;
create extension if not exists pg_net  with schema extensions;

select cron.schedule(
  'hub-event-reminders',
  '0 16 * * *',          -- 16:00 UTC = 8am PST / 9am PDT
  $job$
  select net.http_post(
    url     := 'https://<PROJECT_REF>.supabase.co/functions/v1/send-event-reminders',
    headers := jsonb_build_object(
      'Content-Type',  'application/json',
      'Authorization', 'Bearer <ANON_KEY>',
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

Re-running `cron.schedule` with the same job name replaces the existing job.

Supabase runs cron in **UTC** and does not follow the Pacific daylight-saving
shift, so this lands at 8am in winter and 9am in summer. Either is fine for a
"the day before" reminder; adjust the hour if the parish wants it fixed.

Useful afterwards:

```sql
select * from cron.job;                                  -- is it scheduled
select * from cron.job_run_details order by start_time desc limit 10;  -- did it run
select unschedule from cron.unschedule('hub-event-reminders');         -- stop it
```

## Testing it without waiting a day

Invoke it directly with the service-role key. It is not callable with a user
session — the function compares the bearer token against the service-role key
and returns 403 otherwise, so a signed-in leader cannot consume the day's
claims.

```bash
curl -s -X POST \
  'https://<PROJECT_REF>.supabase.co/functions/v1/send-event-reminders' \
  -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
  -H 'Content-Type: application/json' -d '{}'
```

It replies `{"success":true,"due":N,"sent":N,"failed":[]}`. To get a `due`
above zero, put a test event on the calendar for tomorrow, or move an existing
published event's `starts_at` back three days and leave its wrap-up unsubmitted.

To exercise the exact path cron uses, including the headers, run the
`net.http_post` from step 4 by hand and then read the reply:

```sql
select status_code, content from net._http_response order by id desc limit 1;
```

Because claims persist, a second curl returns `due: 0`. To re-test the same
event:

```sql
delete from event_reminders where event_request_id = '<EVENT_REQUEST_ID>';
```

`supabase/tests/ministry_hub_reminders_test.sql` covers the selection rules,
idempotency, release, and the RLS and EXECUTE grants (10 checks, rolls back).
