/*
  # Ministry Leaders Hub — recurring events

  "One-time or recurring – put in public calendar" (Requirements §5).

  Almost all of this already worked: `event_requests.recurrence` and
  `events.recurrence` both exist, and approve_event_request() already copies
  one to the other. The only gap was that nothing in the hub ever SET the
  column, and update_event_request_details() had no parameter for it — so a
  leader could not choose a repeat, and an admin editing a published event
  would have had no way to change one.

  This adds `new_recurrence` to that function. The argument list changes, so
  the old signature is dropped and recreated rather than CREATE OR REPLACE'd,
  which cannot alter parameters. Both happen in one transaction, so there is
  no moment where the function is missing.

  Deploy order matters: apply this BEFORE the front end that passes the new
  argument, or the edit form will fail against the old signature.
*/

DROP FUNCTION IF EXISTS public.update_event_request_details(
  uuid, text, text, timestamptz, timestamptz, boolean, text, text, text
);

CREATE FUNCTION public.update_event_request_details(
  req uuid,
  new_title text,
  new_description text,
  new_starts_at timestamptz,
  new_ends_at timestamptz,
  new_time_tbd boolean,
  new_location text,
  new_registration_url text,
  new_payment_url text,
  new_recurrence text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  current_status event_request_status;
  linked_event_id uuid;
BEGIN
  SELECT status, published_event_id INTO current_status, linked_event_id
  FROM event_requests WHERE id = req FOR UPDATE;

  IF current_status IS NULL THEN
    RAISE EXCEPTION 'event request not found' USING ERRCODE = 'no_data_found';
  END IF;

  IF NOT (owns_event_request(req) OR has_role('admin')) THEN
    RAISE EXCEPTION 'not authorized to edit this event' USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF current_status IN ('cancelled', 'closed') THEN
    RAISE EXCEPTION 'a % event cannot be edited', current_status USING ERRCODE = '22023';
  END IF;

  IF trim(coalesce(new_title, '')) = '' THEN
    RAISE EXCEPTION 'title is required' USING ERRCODE = '22023';
  END IF;

  IF new_ends_at IS NOT NULL AND new_ends_at < new_starts_at THEN
    RAISE EXCEPTION 'end time is before start time' USING ERRCODE = '22023';
  END IF;

  UPDATE event_requests SET
    title = new_title,
    description = new_description,
    starts_at = new_starts_at,
    ends_at = new_ends_at,
    time_tbd = new_time_tbd,
    location = new_location,
    registration_url = new_registration_url,
    payment_url = new_payment_url,
    -- Empty string is how a <select> reports "one-time"; store that as NULL so
    -- `WHERE recurrence IS NULL` keeps meaning "does not repeat" everywhere.
    recurrence = nullif(trim(coalesce(new_recurrence, '')), '')
  WHERE id = req;

  -- "Calendar updated": if this request is already live on the public site,
  -- the edit has to reach that row too, or the two would silently drift.
  IF linked_event_id IS NOT NULL THEN
    UPDATE events SET
      title = new_title,
      description = new_description,
      event_date = new_starts_at,
      end_time = new_ends_at,
      time_tbd = new_time_tbd,
      location = new_location,
      recurrence = nullif(trim(coalesce(new_recurrence, '')), '')
    WHERE id = linked_event_id;
  END IF;
END $$;

REVOKE EXECUTE ON FUNCTION public.update_event_request_details(
  uuid, text, text, timestamptz, timestamptz, boolean, text, text, text, text
) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.update_event_request_details(
  uuid, text, text, timestamptz, timestamptz, boolean, text, text, text, text
) FROM anon;
GRANT EXECUTE ON FUNCTION public.update_event_request_details(
  uuid, text, text, timestamptz, timestamptz, boolean, text, text, text, text
) TO authenticated;
