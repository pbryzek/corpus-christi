import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { supabase } from '../../lib/supabase';
import { useHubRole } from '../../lib/useHubRole';
import {
  AgeDemographics, BudgetRequest, CHANNEL_LABELS, CommsChannel, CommunicationsRequest,
  EventRequest, EventWrapup, EventWrapupMedia, GenderDemographics, Reimbursement,
  ReimbursementReceipt, Room, RoomBooking,
} from '../../lib/hubTypes';
import { formatDateTime, formatDisplayTime, toDateStr, toIso, toTimeStr } from '../../lib/parishTime';
import { currency, financeBadge } from '../../lib/hubFormat';
import { notifyHub } from '../../lib/hubNotify';
import HubShell, { ErrorNote, Spinner, StatusBadge } from '../../components/hub/HubShell';
import { Check, Field, inputClass, RecurrenceSelect } from '../../components/hub/NewEventRequestForm';

export default function EventRequestDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { userId, isAdmin } = useHubRole();

  const [req, setReq] = useState<EventRequest | null>(null);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [bookings, setBookings] = useState<RoomBooking[]>([]);
  const [budgets, setBudgets] = useState<BudgetRequest[]>([]);
  const [reimbursements, setReimbursements] = useState<Reimbursement[]>([]);
  const [receipts, setReceipts] = useState<ReimbursementReceipt[]>([]);
  const [comms, setComms] = useState<CommunicationsRequest[]>([]);
  const [wrapup, setWrapup] = useState<EventWrapup | null>(null);
  const [wrapupMedia, setWrapupMedia] = useState<EventWrapupMedia[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const [changesNote, setChangesNote] = useState('');

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);

    const [reqRes, roomRes, bookRes, budgetRes, reimbRes, commsRes, wrapupRes] = await Promise.all([
      supabase.from('event_requests').select('*').eq('id', id).maybeSingle(),
      supabase.from('rooms').select('id, name, capacity, is_active').eq('is_active', true).order('name'),
      supabase.from('room_bookings').select('*').eq('event_request_id', id).order('starts_at'),
      supabase.from('budget_requests').select('*').eq('event_request_id', id).order('created_at'),
      supabase.from('reimbursements').select('*').eq('event_request_id', id).order('created_at'),
      supabase.from('communications_requests').select('*').eq('event_request_id', id).order('created_at', { ascending: false }),
      supabase.from('event_wrapups').select('*').eq('event_request_id', id).maybeSingle(),
    ]);

    if (reqRes.error) { setError(reqRes.error.message); setLoading(false); return; }
    if (!reqRes.data) { setError('That event request does not exist, or you do not have access to it.'); setLoading(false); return; }

    setReq(reqRes.data as EventRequest);
    setRooms((roomRes.data ?? []) as Room[]);
    setBookings((bookRes.data ?? []) as RoomBooking[]);
    // budget_requests/reimbursements are invisible to the communications role by
    // design, so an empty result here is expected for them, not a failure.
    setBudgets((budgetRes.data ?? []) as BudgetRequest[]);
    const reimb = (reimbRes.data ?? []) as Reimbursement[];
    setReimbursements(reimb);
    setComms((commsRes.data ?? []) as CommunicationsRequest[]);

    if (reimb.length > 0) {
      const { data: receiptData } = await supabase
        .from('reimbursement_receipts')
        .select('*')
        .in('reimbursement_id', reimb.map(r => r.id));
      setReceipts((receiptData ?? []) as ReimbursementReceipt[]);
    } else {
      setReceipts([]);
    }

    const w = (wrapupRes.data ?? null) as EventWrapup | null;
    setWrapup(w);
    if (w) {
      const { data: mediaData } = await supabase
        .from('event_wrapup_media')
        .select('*')
        .eq('wrapup_id', w.id)
        .order('uploaded_at');
      setWrapupMedia((mediaData ?? []) as EventWrapupMedia[]);
    } else {
      setWrapupMedia([]);
    }
    setLoading(false);
  }, [id]);

  useEffect(() => { void load(); }, [load]);

  async function setStatus(status: string, successMessage: string) {
    if (!id) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const { error } = await supabase.from('event_requests').update({ status }).eq('id', id);
    setBusy(false);
    if (error) { setError(error.message); return; }
    setNotice(successMessage);
    if (status === 'submitted') notifyHub('event_submitted', id);
    await load();
  }

  /**
   * "Request changes" must say what to change: the leader gets an email and a
   * banner, and without a reason both are just "something is wrong". The note
   * is written in the same update as the status so the email (which reads
   * review_notes from the row) can never go out without it.
   */
  async function requestChanges() {
    if (!id) return;
    const note = changesNote.trim();
    if (!note) { setError('Tell the leader what needs to change.'); return; }
    setBusy(true);
    setError(null);
    setNotice(null);
    const { error } = await supabase
      .from('event_requests')
      .update({ status: 'changes_requested', review_notes: note })
      .eq('id', id);
    setBusy(false);
    if (error) { setError(error.message); return; }
    setNotice('Sent back for changes.');
    setChangesOpen(false);
    setChangesNote('');
    notifyHub('event_decision', id, { decision: 'changes_requested' });
    await load();
  }

  async function publish() {
    if (!id) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const { error } = await supabase.rpc('approve_event_request', { req: id });
    setBusy(false);
    if (error) { setError(error.message); return; }
    setNotice('Published to the parish calendar.');
    notifyHub('event_decision', id, { decision: 'approved' });
    await load();
  }

  async function withdraw() {
    if (!id) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const { error } = await supabase.rpc('unpublish_event_request', { req: id });
    setBusy(false);
    if (error) setError(error.message);
    else { setNotice('Removed from the parish calendar.'); await load(); }
  }

  if (loading) return <HubShell><Spinner /></HubShell>;

  if (!req) {
    return (
      <HubShell>
        <ErrorNote message={error ?? 'Not found.'} />
        <Link to="/hub" className="inline-block mt-4 text-sm font-medium text-blue-700">← Back to my events</Link>
      </HubShell>
    );
  }

  const mine = req.created_by === userId;
  const editable = ['draft', 'submitted', 'changes_requested'].includes(req.status);
  const canSubmit = mine && ['draft', 'changes_requested'].includes(req.status);

  return (
    <HubShell>
      <Link to="/hub" className="text-sm font-medium text-slate-500 hover:text-slate-800">← My events</Link>

      <div className="flex items-start justify-between gap-4 mt-3 mb-1">
        <h1 className="text-2xl font-bold text-slate-800">{req.title}</h1>
        <StatusBadge status={req.status} />
      </div>
      <p className="text-slate-500 text-sm mb-6">
        {formatDateTime(req.starts_at, req.time_tbd)}
        {req.ends_at && !req.time_tbd && <> – {formatDisplayTime(req.ends_at)}</>}
        {req.location && <> · {req.location}</>}
      </p>

      {notice && (
        <div className="mb-5 bg-emerald-50 border border-emerald-100 rounded-lg px-4 py-3 text-emerald-800 text-sm">
          {notice}
        </div>
      )}
      {error && <div className="mb-5"><ErrorNote message={error} /></div>}

      {req.review_notes && (
        <div className="mb-5 bg-amber-50 border border-amber-100 rounded-xl px-5 py-4">
          <p className="text-xs font-semibold text-amber-900 uppercase tracking-wide">Note from the office</p>
          <p className="text-sm text-amber-900 mt-1">{req.review_notes}</p>
        </div>
      )}

      <div className="flex flex-wrap gap-3 mb-8">
        {canSubmit && (
          <button onClick={() => void setStatus('submitted', 'Sent to the parish office for approval.')} disabled={busy} className={primaryBtn}>
            Send for approval
          </button>
        )}
        {isAdmin && req.status === 'submitted' && (
          <>
            <button onClick={() => void publish()} disabled={busy} className={primaryBtn}>
              Approve &amp; publish
            </button>
            <button onClick={() => { setError(null); setChangesOpen(o => !o); }} disabled={busy} className={secondaryBtn}>
              Request changes
            </button>
          </>
        )}
        {isAdmin && req.status === 'published' && (
          <button onClick={() => void withdraw()} disabled={busy} className={secondaryBtn}>
            Remove from calendar
          </button>
        )}
        {mine && editable && (
          <button onClick={() => void setStatus('cancelled', 'Event cancelled.')} disabled={busy} className={secondaryBtn}>
            Cancel event
          </button>
        )}
      </div>

      {changesOpen && isAdmin && req.status === 'submitted' && (
        <div className="mb-8 bg-amber-50 border border-amber-100 rounded-xl px-5 py-4">
          <label htmlFor="changes-note" className="block text-sm font-semibold text-amber-900">
            What needs to change?
          </label>
          <p className="text-xs text-amber-800 mt-0.5 mb-2">
            This is emailed to the event's creator and shown on their event page.
          </p>
          <textarea
            id="changes-note"
            rows={3}
            value={changesNote}
            onChange={e => setChangesNote(e.target.value)}
            className={inputClass}
            placeholder="e.g. Please confirm the room — the parish hall is booked that evening."
          />
          <div className="flex gap-3 mt-3">
            <button onClick={() => void requestChanges()} disabled={busy || !changesNote.trim()} className={primaryBtn}>
              Send back to leader
            </button>
            <button onClick={() => { setChangesOpen(false); setChangesNote(''); setError(null); }} disabled={busy} className={secondaryBtn}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {req.published_event_id && (
        <div className="mb-8 bg-emerald-50 border border-emerald-100 rounded-xl px-5 py-4 text-sm text-emerald-900">
          This event is live on the{' '}
          <Link to="/calendar" className="font-semibold underline">parish calendar</Link>.
        </div>
      )}

      <Section title="Event details">
        <EventDetailsSection
          req={req}
          canEdit={(mine || isAdmin) && !['cancelled', 'closed'].includes(req.status)}
          onChange={load}
        />
      </Section>

      <Section title="Rooms">
        <RoomSection
          requestId={req.id}
          rooms={rooms}
          bookings={bookings}
          eventDate={req.starts_at}
          editable={editable}
          onChange={load}
        />
      </Section>

      {(req.needs_communications || comms.length > 0) && (
        <Section title="Promotion" aside={
          <Link to="/hub/toolkit" className="text-xs font-medium text-blue-700 hover:text-blue-800">
            Communications toolkit
          </Link>
        }>
          <CommsSection
            requestId={req.id}
            userId={userId}
            requests={comms}
            editable={editable}
            onChange={load}
          />
        </Section>
      )}

      {(req.needs_budget || budgets.length > 0) && (
        <Section title="Budget">
          <BudgetSection
            requestId={req.id}
            userId={userId}
            budgets={budgets}
            editable={editable}
            onChange={load}
          />
        </Section>
      )}

      {(req.needs_budget || reimbursements.length > 0) && (
        <Section title="Reimbursements">
          <ReimbursementSection
            requestId={req.id}
            userId={userId}
            reimbursements={reimbursements}
            receipts={receipts}
            onChange={load}
          />
        </Section>
      )}

      {(['published', 'held', 'closed'].includes(req.status) && (mine || isAdmin)) || wrapup ? (
        <Section title="Post-event wrap-up">
          <WrapupSection
            requestId={req.id}
            wrapup={wrapup}
            media={wrapupMedia}
            canEdit={mine || isAdmin}
            onChange={load}
          />
        </Section>
      ) : null}
    </HubShell>
  );
}

const primaryBtn =
  'bg-blue-700 hover:bg-blue-800 text-white font-semibold text-sm px-4 py-2.5 rounded-lg transition disabled:opacity-60';
const secondaryBtn =
  'bg-white border border-slate-200 hover:border-slate-300 text-slate-700 font-semibold text-sm px-4 py-2.5 rounded-lg transition disabled:opacity-60';

function Section({ title, children, aside }: {
  title: string;
  children: React.ReactNode;
  /** Optional right-aligned link beside the heading, e.g. the toolkit. */
  aside?: React.ReactNode;
}) {
  return (
    <section className="mb-8">
      <div className="flex items-baseline justify-between gap-4 mb-3">
        <h2 className="text-sm font-semibold text-slate-700 uppercase tracking-wide">{title}</h2>
        {aside}
      </div>
      <div className="bg-white border border-slate-100 rounded-2xl p-5">{children}</div>
    </section>
  );
}

/* ── Event details (edit) ──────────────────────────────────────────────── */

/**
 * "Update a Scheduled Event" in the workflow doc. Always goes through
 * update_event_request_details() — never a direct client update — because
 * that's the only path that (a) works once the leader has lost direct
 * UPDATE rights past draft/submitted/changes_requested, and (b) propagates
 * the edit onto the linked public calendar row when one exists.
 */
function EventDetailsSection({ req, canEdit, onChange }: {
  req: EventRequest;
  canEdit: boolean;
  onChange: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(req.title);
  const [description, setDescription] = useState(req.description ?? '');
  const [date, setDate] = useState(toDateStr(req.starts_at));
  const [startTime, setStartTime] = useState(toTimeStr(req.starts_at));
  const [endTime, setEndTime] = useState(req.ends_at ? toTimeStr(req.ends_at) : '');
  const [timeTbd, setTimeTbd] = useState(req.time_tbd);
  const [recurrence, setRecurrence] = useState(req.recurrence ?? '');
  const [location, setLocation] = useState(req.location ?? '');
  const [registrationUrl, setRegistrationUrl] = useState(req.registration_url ?? '');
  const [paymentUrl, setPaymentUrl] = useState(req.payment_url ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function resetFromReq() {
    setTitle(req.title);
    setDescription(req.description ?? '');
    setDate(toDateStr(req.starts_at));
    setStartTime(toTimeStr(req.starts_at));
    setEndTime(req.ends_at ? toTimeStr(req.ends_at) : '');
    setTimeTbd(req.time_tbd);
    setRecurrence(req.recurrence ?? '');
    setLocation(req.location ?? '');
    setRegistrationUrl(req.registration_url ?? '');
    setPaymentUrl(req.payment_url ?? '');
    setError(null);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (!timeTbd && !startTime) {
      setError('Enter a start time, or tick "time to be decided".');
      return;
    }
    const startsAt = toIso(date, timeTbd ? '00:00' : startTime);
    const endsAt = !timeTbd && endTime ? toIso(date, endTime) : null;
    if (endsAt && endsAt < startsAt) {
      setError('The end time is before the start time.');
      return;
    }

    const sameInstant = (a: string | null, b: string | null) =>
      (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null);
    const changed =
      title.trim() !== req.title ||
      (description.trim() || null) !== (req.description || null) ||
      !sameInstant(startsAt, req.starts_at) ||
      !sameInstant(endsAt, req.ends_at) ||
      timeTbd !== req.time_tbd ||
      (recurrence || null) !== (req.recurrence || null) ||
      (location.trim() || null) !== (req.location || null) ||
      (registrationUrl.trim() || null) !== (req.registration_url || null) ||
      (paymentUrl.trim() || null) !== (req.payment_url || null);

    setBusy(true);
    const { error } = await supabase.rpc('update_event_request_details', {
      req: req.id,
      new_title: title.trim(),
      new_description: description.trim() || null,
      new_starts_at: startsAt,
      new_ends_at: endsAt,
      new_time_tbd: timeTbd,
      new_location: location.trim() || null,
      new_registration_url: registrationUrl.trim() || null,
      new_payment_url: paymentUrl.trim() || null,
      new_recurrence: recurrence || null,
    });
    setBusy(false);

    if (error) { setError(error.message); return; }
    setOpen(false);
    // Saving with nothing changed shouldn't email staff; drafts are filtered
    // out again server-side.
    if (changed) notifyHub('event_updated', req.id);
    await onChange();
  }

  if (!open) {
    return (
      <div className="space-y-2">
        {req.description && <p className="text-sm text-slate-600 whitespace-pre-line">{req.description}</p>}
        {(req.registration_url || req.payment_url) && (
          <p className="text-sm">
            {req.registration_url && (
              <a href={req.registration_url} target="_blank" rel="noopener noreferrer" className="text-blue-700 hover:text-blue-800 font-medium underline mr-4">
                Registration link
              </a>
            )}
            {req.payment_url && (
              <a href={req.payment_url} target="_blank" rel="noopener noreferrer" className="text-blue-700 hover:text-blue-800 font-medium underline">
                Payment link
              </a>
            )}
          </p>
        )}
        {!req.description && !req.registration_url && !req.payment_url && (
          <p className="text-sm text-slate-500">No description or links yet.</p>
        )}
        {canEdit && (
          <button onClick={() => { resetFromReq(); setOpen(true); }} className="text-sm font-medium text-blue-700 hover:text-blue-800">
            Edit details
          </button>
        )}
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label="Event name">
        <input required value={title} onChange={e => setTitle(e.target.value)} className={inputClass} />
      </Field>
      <div className="grid sm:grid-cols-3 gap-4">
        <Field label="Date">
          <input required type="date" value={date} onChange={e => setDate(e.target.value)} className={inputClass} />
        </Field>
        <Field label="Start time">
          <input
            type="time" value={startTime} disabled={timeTbd}
            onChange={e => setStartTime(e.target.value)}
            className={`${inputClass} disabled:bg-slate-50 disabled:text-slate-400`}
          />
        </Field>
        <Field label="End time">
          <input
            type="time" value={endTime} disabled={timeTbd}
            onChange={e => setEndTime(e.target.value)}
            className={`${inputClass} disabled:bg-slate-50 disabled:text-slate-400`}
          />
        </Field>
      </div>
      <Check checked={timeTbd} onChange={setTimeTbd} label="Time to be decided" />

      <Field label="Repeats">
        <RecurrenceSelect value={recurrence} onChange={setRecurrence} />
      </Field>
      <Field label="Location">
        <input value={location} onChange={e => setLocation(e.target.value)} className={inputClass} />
      </Field>
      <Field label="Description">
        <textarea rows={3} value={description} onChange={e => setDescription(e.target.value)} className={inputClass} />
      </Field>
      <div className="grid sm:grid-cols-2 gap-4">
        <Field label="Registration link">
          <input type="url" value={registrationUrl} onChange={e => setRegistrationUrl(e.target.value)} className={inputClass} placeholder="https://…" />
        </Field>
        <Field label="Payment link">
          <input type="url" value={paymentUrl} onChange={e => setPaymentUrl(e.target.value)} className={inputClass} placeholder="https://…" />
        </Field>
      </div>
      {error && <ErrorNote message={error} />}
      <div className="flex items-center gap-3">
        <button type="submit" disabled={busy} className={primaryBtn}>
          {busy ? 'Saving…' : 'Save changes'}
        </button>
        <button type="button" onClick={() => { setOpen(false); resetFromReq(); }} className="text-sm font-medium text-slate-600">
          Cancel
        </button>
      </div>
      {req.published_event_id && (
        <p className="text-xs text-slate-400">
          This event is live on the parish calendar — saving updates that listing too.
        </p>
      )}
    </form>
  );
}

/* ── Rooms ──────────────────────────────────────────────────────────────── */

function RoomSection({ requestId, rooms, bookings, eventDate, editable, onChange }: {
  requestId: string;
  rooms: Room[];
  bookings: RoomBooking[];
  eventDate: string;
  editable: boolean;
  onChange: () => Promise<void>;
}) {
  const { userId } = useHubRole();
  const [open, setOpen] = useState(false);
  const [roomId, setRoomId] = useState('');
  const [date, setDate] = useState(eventDate.slice(0, 10));
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function book(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const startsAt = toIso(date, start);
    const endsAt = toIso(date, end);
    if (endsAt <= startsAt) { setError('The end time must be after the start time.'); return; }

    setBusy(true);
    const { error } = await supabase.from('room_bookings').insert({
      room_id: roomId,
      event_request_id: requestId,
      starts_at: startsAt,
      ends_at: endsAt,
      setup_notes: notes.trim() || null,
      created_by: userId,
    });
    setBusy(false);

    if (error) {
      // 23P01 is the exclusion constraint: another booking already holds the slot.
      setError(
        error.code === '23P01'
          ? 'That room is already booked for part of that time. Pick another slot or room.'
          : error.message,
      );
      return;
    }
    setOpen(false);
    setRoomId(''); setStart(''); setEnd(''); setNotes('');
    await onChange();
  }

  async function release(bookingId: string) {
    setBusy(true);
    const { error } = await supabase.from('room_bookings').update({ status: 'released' }).eq('id', bookingId);
    setBusy(false);
    if (error) setError(error.message);
    else await onChange();
  }

  const live = bookings.filter(b => b.status !== 'released');

  return (
    <div className="space-y-4">
      {live.length === 0 ? (
        <p className="text-sm text-slate-500">No room reserved.</p>
      ) : (
        <ul className="divide-y divide-slate-100 -my-1">
          {live.map(b => {
            const room = rooms.find(r => r.id === b.room_id);
            return (
              <li key={b.id} className="flex items-center justify-between gap-4 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-800">{room?.name ?? 'Room'}</p>
                  <p className="text-xs text-slate-500">
                    {formatDateTime(b.starts_at)} – {formatDisplayTime(b.ends_at)}
                  </p>
                  {b.setup_notes && <p className="text-xs text-slate-400 mt-0.5">{b.setup_notes}</p>}
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <StatusBadge status={b.status === 'confirmed' ? 'approved' : 'submitted'} />
                  {editable && (
                    <button onClick={() => void release(b.id)} disabled={busy} className="text-xs font-medium text-slate-500 hover:text-red-700">
                      Release
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {rooms.length === 0 ? (
        <p className="text-xs text-amber-700">
          No rooms have been set up yet — the parish office adds the bookable spaces.
        </p>
      ) : editable && !open ? (
        <button onClick={() => setOpen(true)} className="text-sm font-medium text-blue-700 hover:text-blue-800">
          + Reserve a room
        </button>
      ) : null}

      {open && (
        <form onSubmit={book} className="border-t border-slate-100 pt-4 space-y-4">
          <Field label="Room">
            <select required value={roomId} onChange={e => setRoomId(e.target.value)} className={inputClass}>
              <option value="">Choose…</option>
              {rooms.map(r => (
                <option key={r.id} value={r.id}>
                  {r.name}{r.capacity ? ` (holds ${r.capacity})` : ''}
                </option>
              ))}
            </select>
          </Field>
          <div className="grid sm:grid-cols-3 gap-4">
            <Field label="Date">
              <input required type="date" value={date} onChange={e => setDate(e.target.value)} className={inputClass} />
            </Field>
            <Field label="From">
              <input required type="time" value={start} onChange={e => setStart(e.target.value)} className={inputClass} />
            </Field>
            <Field label="To">
              <input required type="time" value={end} onChange={e => setEnd(e.target.value)} className={inputClass} />
            </Field>
          </div>
          <Field label="Setup notes">
            <input value={notes} onChange={e => setNotes(e.target.value)} className={inputClass} placeholder="30 chairs in a circle, projector" />
          </Field>
          {error && <ErrorNote message={error} />}
          <div className="flex items-center gap-3">
            <button type="submit" disabled={busy} className={primaryBtn}>
              {busy ? 'Reserving…' : 'Request room'}
            </button>
            <button type="button" onClick={() => { setOpen(false); setError(null); }} className="text-sm font-medium text-slate-600">
              Cancel
            </button>
          </div>
          <p className="text-xs text-slate-400">
            Includes setup and cleanup time — the room is held for the whole slot you enter.
          </p>
        </form>
      )}
      {!open && error && <ErrorNote message={error} />}
    </div>
  );
}

/* ── Promotion ──────────────────────────────────────────────────────────── */

const OFFERED_CHANNELS: CommsChannel[] = [
  'bulletin', 'weekly_email', 'pulpit_announcement', 'website', 'flyer', 'signup_form',
];

function CommsSection({ requestId, userId, requests, editable, onChange }: {
  requestId: string;
  userId: string | null;
  requests: CommunicationsRequest[];
  editable: boolean;
  onChange: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [headline, setHeadline] = useState('');
  const [body, setBody] = useState('');
  const [cta, setCta] = useState('');
  const [neededBy, setNeededBy] = useState('');
  const [channels, setChannels] = useState<CommsChannel[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function toggle(c: CommsChannel) {
    setChannels(prev => prev.includes(c) ? prev.filter(x => x !== c) : [...prev, c]);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (channels.length === 0) {
      setError('Choose at least one place to promote this.');
      return;
    }
    setBusy(true);
    const { error } = await supabase.from('communications_requests').insert({
      event_request_id: requestId,
      requested_by: userId,
      headline: headline.trim(),
      body_copy: body.trim() || null,
      call_to_action: cta.trim() || null,
      needed_by: neededBy || null,
      channels,
      status: 'requested',
    });
    setBusy(false);
    if (error) { setError(error.message); return; }
    setOpen(false);
    setHeadline(''); setBody(''); setCta(''); setNeededBy(''); setChannels([]);
    notifyHub('comms_submitted', requestId);
    await onChange();
  }

  return (
    <div className="space-y-4">
      {requests.length === 0 ? (
        <p className="text-sm text-slate-500">No promotion requested yet.</p>
      ) : (
        <ul className="divide-y divide-slate-100 -my-1">
          {requests.map(c => (
            <li key={c.id} className="py-3">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-800">{c.headline}</p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {c.channels.map(ch => CHANNEL_LABELS[ch]).join(' · ')}
                  </p>
                  {c.needed_by && (
                    <p className="text-xs text-slate-400 mt-0.5">Needed by {c.needed_by}</p>
                  )}
                  {c.handler_notes && (
                    <p className="text-xs text-slate-500 mt-1 italic">{c.handler_notes}</p>
                  )}
                </div>
                <StatusBadge status={c.status === 'requested' ? 'submitted' : c.status} />
              </div>
            </li>
          ))}
        </ul>
      )}

      {editable && !open && (
        <button onClick={() => setOpen(true)} className="text-sm font-medium text-blue-700 hover:text-blue-800">
          + Request promotion
        </button>
      )}

      {open && (
        <form onSubmit={submit} className="border-t border-slate-100 pt-4 space-y-4">
          <Field label="Headline">
            <input required value={headline} onChange={e => setHeadline(e.target.value)} className={inputClass} placeholder="Join us for Lessons and Carols" />
          </Field>
          <Field label="Copy">
            <textarea rows={3} value={body} onChange={e => setBody(e.target.value)} className={inputClass} placeholder="The text you'd like used, if you have it." />
          </Field>
          <div className="grid sm:grid-cols-2 gap-4">
            <Field label="Call to action">
              <input value={cta} onChange={e => setCta(e.target.value)} className={inputClass} placeholder="Sign up at the parish office" />
            </Field>
            <Field label="Needed by">
              <input type="date" value={neededBy} onChange={e => setNeededBy(e.target.value)} className={inputClass} />
            </Field>
          </div>
          <fieldset>
            <legend className="text-sm font-medium text-slate-700 mb-2">Where</legend>
            <div className="grid sm:grid-cols-2 gap-y-2">
              {OFFERED_CHANNELS.map(c => (
                <Check key={c} checked={channels.includes(c)} onChange={() => toggle(c)} label={CHANNEL_LABELS[c]} />
              ))}
            </div>
          </fieldset>
          {error && <ErrorNote message={error} />}
          <div className="flex items-center gap-3">
            <button type="submit" disabled={busy} className={primaryBtn}>
              {busy ? 'Sending…' : 'Send to communications'}
            </button>
            <button type="button" onClick={() => { setOpen(false); setError(null); }} className="text-sm font-medium text-slate-600">
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

/* ── Budget ─────────────────────────────────────────────────────────────── */

function BudgetSection({ requestId, userId, budgets, editable, onChange }: {
  requestId: string;
  userId: string | null;
  budgets: BudgetRequest[];
  editable: boolean;
  onChange: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [purpose, setPurpose] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const value = Number(amount);
    if (!Number.isFinite(value) || value < 0) {
      setError('Enter a valid amount.');
      return;
    }
    setBusy(true);
    const { error } = await supabase.from('budget_requests').insert({
      event_request_id: requestId,
      submitted_by: userId,
      amount_requested: value,
      purpose: purpose.trim(),
      status: 'submitted',
    });
    setBusy(false);
    if (error) { setError(error.message); return; }
    setOpen(false);
    setAmount(''); setPurpose('');
    notifyHub('budget_submitted', requestId);
    await onChange();
  }

  return (
    <div className="space-y-4">
      {budgets.length === 0 ? (
        <p className="text-sm text-slate-500">No budget requested yet.</p>
      ) : (
        <ul className="divide-y divide-slate-100 -my-1">
          {budgets.map(b => (
            <li key={b.id} className="flex items-start justify-between gap-4 py-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-slate-800">
                  {currency(b.amount_requested)}
                </p>
                <p className="text-xs text-slate-500 mt-0.5">{b.purpose}</p>
                {b.decision_notes && (
                  <p className="text-xs text-slate-500 mt-1 italic">{b.decision_notes}</p>
                )}
              </div>
              <StatusBadge status={financeBadge(b.status)} />
            </li>
          ))}
        </ul>
      )}

      {editable && !open && (
        <button onClick={() => setOpen(true)} className="text-sm font-medium text-blue-700 hover:text-blue-800">
          + Request a budget
        </button>
      )}

      {open && (
        <form onSubmit={submit} className="border-t border-slate-100 pt-4 space-y-4">
          <div className="grid sm:grid-cols-2 gap-4">
            <Field label="Amount (USD)">
              <input
                required type="number" min="0" step="0.01"
                value={amount} onChange={e => setAmount(e.target.value)}
                className={inputClass} placeholder="450.00"
              />
            </Field>
            <Field label="What for">
              <input required value={purpose} onChange={e => setPurpose(e.target.value)} className={inputClass} placeholder="Food and supplies" />
            </Field>
          </div>
          {error && <ErrorNote message={error} />}
          <div className="flex items-center gap-3">
            <button type="submit" disabled={busy} className={primaryBtn}>
              {busy ? 'Sending…' : 'Send to finance'}
            </button>
            <button type="button" onClick={() => { setOpen(false); setError(null); }} className="text-sm font-medium text-slate-600">
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

/* ── Reimbursements ─────────────────────────────────────────────────────── */

/**
 * A reimbursement can carry several receipts (`reimbursement_receipts`), but
 * this form attaches at most one at submission time — adding more later is a
 * follow-up, not something the first version needs. The file goes to the
 * PRIVATE `finance-docs` bucket, so it is served through a signed URL the
 * viewer requests on demand, never a public storage URL.
 */
function ReimbursementSection({ requestId, userId, reimbursements, receipts, onChange }: {
  requestId: string;
  userId: string | null;
  reimbursements: Reimbursement[];
  receipts: ReimbursementReceipt[];
  onChange: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [payee, setPayee] = useState('');
  const [amount, setAmount] = useState('');
  const [notes, setNotes] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [signing, setSigning] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const value = Number(amount);
    if (!Number.isFinite(value) || value < 0) {
      setError('Enter a valid amount.');
      return;
    }

    setBusy(true);
    const { data: created, error: insertError } = await supabase
      .from('reimbursements')
      .insert({
        event_request_id: requestId,
        submitted_by: userId,
        payee_name: payee.trim(),
        amount_total: value,
        notes: notes.trim() || null,
        status: 'submitted',
      })
      .select('id')
      .single();

    if (insertError) {
      setError(insertError.message);
      setBusy(false);
      return;
    }

    if (file) {
      const path = `${created.id}/${Date.now()}-${file.name}`;
      const { error: uploadError } = await supabase.storage
        .from('finance-docs')
        .upload(path, file, { contentType: file.type || 'application/octet-stream' });

      if (uploadError) {
        // The reimbursement itself was saved; only the attachment failed. Say
        // so rather than implying the whole submission needs to be redone.
        setError(`Submitted, but the receipt failed to upload: ${uploadError.message}`);
      } else {
        await supabase.from('reimbursement_receipts').insert({
          reimbursement_id: created.id,
          storage_path: path,
          amount: value,
          uploaded_by: userId,
        });
      }
    }

    setBusy(false);
    setOpen(false);
    setPayee(''); setAmount(''); setNotes(''); setFile(null);
    notifyHub('reimbursement_submitted', requestId);
    await onChange();
  }

  async function viewReceipt(path: string) {
    setSigning(path);
    const { data, error } = await supabase.storage.from('finance-docs').createSignedUrl(path, 60);
    setSigning(null);
    if (error || !data) {
      setError(`Could not open that receipt: ${error?.message ?? 'unknown error'}`);
      return;
    }
    window.open(data.signedUrl, '_blank', 'noopener,noreferrer');
  }

  return (
    <div className="space-y-4">
      {reimbursements.length === 0 ? (
        <p className="text-sm text-slate-500">No reimbursements submitted yet.</p>
      ) : (
        <ul className="divide-y divide-slate-100 -my-1">
          {reimbursements.map(r => {
            const own = receipts.filter(rc => rc.reimbursement_id === r.id);
            return (
              <li key={r.id} className="py-3">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-slate-800">{currency(r.amount_total)}</p>
                    <p className="text-xs text-slate-500 mt-0.5">Payable to {r.payee_name}</p>
                    {r.notes && <p className="text-xs text-slate-500 mt-1">{r.notes}</p>}
                    {r.decision_notes && (
                      <p className="text-xs text-slate-500 mt-1 italic">{r.decision_notes}</p>
                    )}
                    {r.processed_at && (
                      <p className="text-xs text-emerald-700 mt-1">Check sent {formatDateTime(r.processed_at)}</p>
                    )}
                    {own.length > 0 && (
                      <div className="flex flex-wrap gap-2 mt-2">
                        {own.map(rc => (
                          <button
                            key={rc.id}
                            onClick={() => void viewReceipt(rc.storage_path)}
                            disabled={signing === rc.storage_path}
                            className="text-xs font-medium text-blue-700 hover:text-blue-800 underline disabled:opacity-60"
                          >
                            {signing === rc.storage_path ? 'Opening…' : 'View receipt'}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <StatusBadge status={financeBadge(r.status)} />
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {/* Unlike the budget request above, this is never gated on `editable`:
          a reimbursement is normally filed AFTER the event happens, when the
          request is already published or closed. */}
      {!open && (
        <button onClick={() => setOpen(true)} className="text-sm font-medium text-blue-700 hover:text-blue-800">
          + Submit a reimbursement
        </button>
      )}

      {open && (
        <form onSubmit={submit} className="border-t border-slate-100 pt-4 space-y-4">
          <div className="grid sm:grid-cols-2 gap-4">
            <Field label="Payee name">
              <input required value={payee} onChange={e => setPayee(e.target.value)} className={inputClass} placeholder="Who should be paid back" />
            </Field>
            <Field label="Amount (USD)">
              <input
                required type="number" min="0" step="0.01"
                value={amount} onChange={e => setAmount(e.target.value)}
                className={inputClass} placeholder="82.50"
              />
            </Field>
          </div>
          <Field label="Notes">
            <input value={notes} onChange={e => setNotes(e.target.value)} className={inputClass} placeholder="What the expense was for" />
          </Field>
          <Field label="Receipt (optional)">
            <input
              type="file"
              accept="application/pdf,image/*"
              onChange={e => setFile(e.target.files?.[0] ?? null)}
              className="block w-full text-sm text-slate-600"
            />
            <p className="text-xs text-slate-400 mt-1">
              Only you, finance and the office can ever open this file — it is never public.
            </p>
          </Field>
          {error && <ErrorNote message={error} />}
          <div className="flex items-center gap-3">
            <button type="submit" disabled={busy} className={primaryBtn}>
              {busy ? 'Sending…' : 'Send to finance'}
            </button>
            <button type="button" onClick={() => { setOpen(false); setError(null); }} className="text-sm font-medium text-slate-600">
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

/* ── Post-event wrap-up ─────────────────────────────────────────────────── */

const AGE_BUCKETS: { key: keyof AgeDemographics; label: string }[] = [
  { key: 'under_18', label: 'Under 18' },
  { key: '18_34', label: '18–34' },
  { key: '35_54', label: '35–54' },
  { key: '55_74', label: '55–74' },
  { key: '75_plus', label: '75+' },
];

const GENDER_BUCKETS: { key: keyof GenderDemographics; label: string }[] = [
  { key: 'male', label: 'Male' },
  { key: 'female', label: 'Female' },
  { key: 'other', label: 'Other / unspecified' },
];

function toCounts<K extends string>(obj: Partial<Record<K, number>> | null | undefined, keys: K[]): Record<K, string> {
  const out = {} as Record<K, string>;
  for (const k of keys) out[k] = obj?.[k] != null ? String(obj[k]) : '';
  return out;
}

function toJsonbOrNull<K extends string>(counts: Record<K, string>): Partial<Record<K, number>> | null {
  const out: Partial<Record<K, number>> = {};
  let any = false;
  for (const k in counts) {
    const v = counts[k as K].trim();
    if (v !== '') { out[k as K] = Number(v); any = true; }
  }
  return any ? out : null;
}

/**
 * Submitting always goes through submit_event_wrapup() — never a direct
 * insert — because that RPC is also the only thing allowed to flip the
 * parent event_request to 'closed' (a leader has no direct UPDATE right on
 * a published row; see event_requests_update's RLS).
 */
function WrapupSection({ requestId, wrapup, media, canEdit, onChange }: {
  requestId: string;
  wrapup: EventWrapup | null;
  media: EventWrapupMedia[];
  canEdit: boolean;
  onChange: () => Promise<void>;
}) {
  const { userId } = useHubRole();
  const [attendance, setAttendance] = useState('');
  const [age, setAge] = useState<Record<keyof AgeDemographics, string>>(toCounts(null, AGE_BUCKETS.map(b => b.key)));
  const [gender, setGender] = useState<Record<keyof GenderDemographics, string>>(toCounts(null, GENDER_BUCKETS.map(b => b.key)));
  const [worked, setWorked] = useState('');
  const [changed, setChanged] = useState('');
  const [share, setShare] = useState(false);
  const [files, setFiles] = useState<FileList | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signing, setSigning] = useState<string | null>(null);

  useEffect(() => {
    setAttendance(wrapup?.attendance_count != null ? String(wrapup.attendance_count) : '');
    setAge(toCounts(wrapup?.demographics_age, AGE_BUCKETS.map(b => b.key)));
    setGender(toCounts(wrapup?.demographics_gender, GENDER_BUCKETS.map(b => b.key)));
    setWorked(wrapup?.what_worked ?? '');
    setChanged(wrapup?.what_would_change ?? '');
    setShare(wrapup?.share_with_other_ministries ?? false);
  }, [wrapup]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);

    const { data: wrapupId, error: rpcError } = await supabase.rpc('submit_event_wrapup', {
      req: requestId,
      attendance: attendance.trim() === '' ? null : Number(attendance),
      age_demo: toJsonbOrNull(age),
      gender_demo: toJsonbOrNull(gender),
      worked: worked.trim() || null,
      would_change: changed.trim() || null,
      share,
    });

    if (rpcError) {
      setError(rpcError.message);
      setBusy(false);
      return;
    }

    if (files && files.length > 0) {
      for (const file of Array.from(files)) {
        const path = `${wrapupId}/${Date.now()}-${file.name}`;
        const { error: uploadError } = await supabase.storage
          .from('event-wrapup-media')
          .upload(path, file, { contentType: file.type || 'application/octet-stream' });
        if (uploadError) {
          setError(`Wrap-up saved, but "${file.name}" failed to upload: ${uploadError.message}`);
          continue;
        }
        await supabase.from('event_wrapup_media').insert({
          wrapup_id: wrapupId,
          storage_path: path,
          media_type: file.type.startsWith('video') ? 'video' : 'photo',
          uploaded_by: userId,
        });
      }
    }

    setBusy(false);
    setFiles(null);
    notifyHub('wrapup_submitted', requestId);
    await onChange();
  }

  async function viewMedia(path: string) {
    setSigning(path);
    const { data, error } = await supabase.storage.from('event-wrapup-media').createSignedUrl(path, 60);
    setSigning(null);
    if (error || !data) {
      setError(`Could not open that file: ${error?.message ?? 'unknown error'}`);
      return;
    }
    window.open(data.signedUrl, '_blank', 'noopener,noreferrer');
  }

  const summary = wrapup && (
    <div className="mb-4 bg-emerald-50 border border-emerald-100 rounded-lg px-4 py-3 text-sm text-emerald-900">
      Wrap-up submitted {wrapup.submitted_at ? formatDateTime(wrapup.submitted_at) : ''} — this event is closed.
    </div>
  );

  const mediaList = media.length > 0 && (
    <div className="mb-5">
      <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">Photos &amp; videos</p>
      <div className="flex flex-wrap gap-2">
        {media.map(m => (
          <button
            key={m.id}
            onClick={() => void viewMedia(m.storage_path)}
            disabled={signing === m.storage_path}
            className="text-xs font-medium text-blue-700 hover:text-blue-800 underline disabled:opacity-60"
          >
            {signing === m.storage_path ? 'Opening…' : `View ${m.media_type}`}
          </button>
        ))}
      </div>
    </div>
  );

  if (!canEdit) {
    return (
      <div>
        {summary}
        {mediaList}
        {wrapup?.what_worked && <p className="text-sm text-slate-600"><span className="font-medium">What worked:</span> {wrapup.what_worked}</p>}
        {wrapup?.what_would_change && <p className="text-sm text-slate-600 mt-1"><span className="font-medium">What they'd change:</span> {wrapup.what_would_change}</p>}
        {!wrapup && <p className="text-sm text-slate-500">No wrap-up submitted yet.</p>}
      </div>
    );
  }

  return (
    <div>
      {summary}
      {mediaList}
      <form onSubmit={submit} className="space-y-4">
        <Field label="Attendance (estimate)">
          <input
            type="number" min="0" step="1"
            value={attendance} onChange={e => setAttendance(e.target.value)}
            className={inputClass} placeholder="How many people came?"
          />
        </Field>

        <fieldset>
          <legend className="text-sm font-medium text-slate-700 mb-2">Estimated age range (optional)</legend>
          <div className="grid grid-cols-3 sm:grid-cols-5 gap-3">
            {AGE_BUCKETS.map(b => (
              <Field key={b.key} label={b.label}>
                <input
                  type="number" min="0" step="1"
                  value={age[b.key]} onChange={e => setAge(prev => ({ ...prev, [b.key]: e.target.value }))}
                  className={inputClass}
                />
              </Field>
            ))}
          </div>
        </fieldset>

        <fieldset>
          <legend className="text-sm font-medium text-slate-700 mb-2">Estimated gender mix (optional)</legend>
          <div className="grid grid-cols-3 gap-3">
            {GENDER_BUCKETS.map(b => (
              <Field key={b.key} label={b.label}>
                <input
                  type="number" min="0" step="1"
                  value={gender[b.key]} onChange={e => setGender(prev => ({ ...prev, [b.key]: e.target.value }))}
                  className={inputClass}
                />
              </Field>
            ))}
          </div>
        </fieldset>
        <p className="text-xs text-slate-400 -mt-2">
          Rough estimates are fine — none of this is required.
        </p>

        <Field label="What worked well?">
          <textarea rows={2} value={worked} onChange={e => setWorked(e.target.value)} className={inputClass} />
        </Field>
        <Field label="What would you do differently?">
          <textarea rows={2} value={changed} onChange={e => setChanged(e.target.value)} className={inputClass} />
        </Field>

        <Check checked={share} onChange={setShare} label="Share these lessons with other ministry groups" />

        <Field label="Add photos or videos">
          <input
            type="file" multiple accept="image/*,video/*"
            onChange={e => setFiles(e.target.files)}
            className="block w-full text-sm text-slate-600"
          />
        </Field>

        {error && <ErrorNote message={error} />}

        <button type="submit" disabled={busy} className={primaryBtn}>
          {busy ? 'Saving…' : wrapup ? 'Update wrap-up' : 'Submit wrap-up & close event'}
        </button>
        {!wrapup && (
          <p className="text-xs text-slate-400">
            Submitting closes this event out — you can still come back and add more photos or edit this afterward.
          </p>
        )}
      </form>
    </div>
  );
}

