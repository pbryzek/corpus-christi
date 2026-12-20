/*
  # Ministry Leaders Hub — automated reminders

  The "Automated Reminders" page of the workflow doc, and Requirements §7:

    Day Before / Day Of Event  → take photos & videos, estimate attendance
                                 and demographics, save receipts, collect
                                 stories.
    Two Days After Event       → upload everything to the Ministry Leaders
                                 Hub, including the expense report.

  Additive: no existing table, column, policy or function is modified.

  1. event_reminders — one row per (event_request, kind) recording that a
     reminder went out. The PRIMARY KEY is what makes the whole thing
     idempotent: the daily job can run twice, or be invoked by hand while
     cron is running, and a leader still only ever gets one of each.
  2. claim_due_event_reminders() — finds what is due AND records the claim in
     one statement, returning only the rows it actually claimed.
  3. release_event_reminder() — undoes a claim when the email could not be
     sent, so the next run tries again.

  Both functions are SECURITY INVOKER with EXECUTE granted to service_role
  only. The reminder job runs with the service-role key, which already
  bypasses RLS, so DEFINER would buy nothing and would turn a mistaken grant
  into a privilege escalation. This matches the INVOKER choice made for
  is_admin()/has_role().

  Scheduling is NOT in this migration — a cron job embeds the project's own
  URL and a Vault-held key, so it differs per project and is set up once per
  environment. See supabase/functions/send-event-reminders/README.md.
*/

-- ── 1. Reminder log ──────────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'event_reminder_kind') THEN
    CREATE TYPE event_reminder_kind AS ENUM ('pre_event', 'post_event');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS event_reminders (
  event_request_id uuid NOT NULL REFERENCES event_requests (id) ON DELETE CASCADE,
  kind event_reminder_kind NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_request_id, kind)
);

ALTER TABLE event_reminders ENABLE ROW LEVEL SECURITY;

-- Read-only, and only for people who can already see the event itself. There
-- is deliberately no INSERT/UPDATE/DELETE policy: the reminder job writes
-- these rows with the service-role key, and nobody else should be able to
-- mark a reminder as sent (which would silently suppress it).
DROP POLICY IF EXISTS event_reminders_read ON event_reminders;
CREATE POLICY event_reminders_read ON event_reminders
  FOR SELECT TO authenticated
  USING (has_role('admin') OR owns_event_request(event_request_id));

-- ── 2. Claim what is due ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.claim_due_event_reminders()
RETURNS TABLE (
  event_request_id uuid,
  kind             event_reminder_kind,
  title            text,
  starts_at        timestamptz,
  location         text,
  created_by       uuid,
  ministry_name    text,
  needs_budget     boolean
)
LANGUAGE sql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  WITH today AS (
    -- Event times are stored UTC and the parish thinks in Pacific; comparing
    -- calendar days in any other zone sends the "day before" reminder on the
    -- wrong day for anything scheduled in the evening.
    SELECT (now() AT TIME ZONE 'America/Los_Angeles')::date AS d
  ),
  due AS (
    -- Day before / day of. Running daily, an event gets claimed on the first
    -- of those two days and the primary key suppresses the second.
    SELECT er.id, 'pre_event'::event_reminder_kind AS kind
    FROM event_requests er, today
    WHERE er.status IN ('approved', 'published')
      AND (er.starts_at AT TIME ZONE 'America/Los_Angeles')::date
          BETWEEN today.d AND today.d + 1

    UNION ALL

    -- Two days after, until the leader actually submits the wrap-up. The
    -- 30-day floor stops the very first run from mailing a leader about every
    -- event they have ever left unclosed.
    SELECT er.id, 'post_event'::event_reminder_kind
    FROM event_requests er, today
    WHERE er.status IN ('approved', 'published', 'held')
      AND (er.starts_at AT TIME ZONE 'America/Los_Angeles')::date
          BETWEEN today.d - 30 AND today.d - 2
      AND NOT EXISTS (
        SELECT 1 FROM event_wrapups w
        WHERE w.event_request_id = er.id
          AND w.submitted_at IS NOT NULL
      )
  ),
  claimed AS (
    INSERT INTO event_reminders (event_request_id, kind)
    -- Qualified deliberately: `kind` is also one of this function's RETURNS
    -- TABLE output names, and an unqualified reference to it here is
    -- ambiguous inside a SQL-language function body.
    SELECT due.id, due.kind FROM due
    ON CONFLICT (event_request_id, kind) DO NOTHING
    RETURNING event_reminders.event_request_id, event_reminders.kind
  )
  SELECT c.event_request_id,
         c.kind,
         er.title,
         er.starts_at,
         er.location,
         er.created_by,
         m.name,
         er.needs_budget
  FROM claimed c
  JOIN event_requests er ON er.id = c.event_request_id
  LEFT JOIN ministries m ON m.id = er.ministry_id;
$$;

-- ── 3. Give a claim back when the send failed ────────────────────────────────
CREATE OR REPLACE FUNCTION public.release_event_reminder(
  req           uuid,
  reminder_kind event_reminder_kind
)
RETURNS void
LANGUAGE sql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  DELETE FROM event_reminders r
  WHERE r.event_request_id = req
    AND r.kind = reminder_kind;
$$;

REVOKE EXECUTE ON FUNCTION public.claim_due_event_reminders() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.claim_due_event_reminders() FROM anon;
REVOKE EXECUTE ON FUNCTION public.claim_due_event_reminders() FROM authenticated;
GRANT  EXECUTE ON FUNCTION public.claim_due_event_reminders() TO service_role;

REVOKE EXECUTE ON FUNCTION public.release_event_reminder(uuid, event_reminder_kind) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.release_event_reminder(uuid, event_reminder_kind) FROM anon;
REVOKE EXECUTE ON FUNCTION public.release_event_reminder(uuid, event_reminder_kind) FROM authenticated;
GRANT  EXECUTE ON FUNCTION public.release_event_reminder(uuid, event_reminder_kind) TO service_role;
