import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '../../lib/supabase';
import { useHubRole } from '../../lib/useHubRole';
import {
  BudgetRequest, CommunicationsRequest, EventRequest, EventWrapup,
  EventWrapupMedia, Reimbursement,
} from '../../lib/hubTypes';
import { TZ, formatDateTime } from '../../lib/parishTime';
import { currency } from '../../lib/hubFormat';
import HubShell, { ErrorNote, Spinner, StatusBadge } from '../../components/hub/HubShell';

/**
 * "Dashboard" from Requirements §6.
 *
 * Every figure here is read through RLS, so the page shows the caller their
 * own slice without any client-side filtering: a leader sees their ministries'
 * events, an admin sees the parish. What the page must NOT do is render a zero
 * for data a role simply cannot read — finance cannot see wrap-ups and
 * communications cannot see budgets, deliberately — so those sections are
 * replaced with a note rather than showing a misleading 0.
 */

/* Age bands are ORDERED, so they take a sequential ramp (one hue, light to
   dark, monotonic). Gender is categorical, so it takes distinct hues; that
   trio was checked with the palette validator — all checks pass, with a
   contrast warning on the amber that obliges permanently visible value
   labels, which the legend below each bar provides. */
const AGE_RAMP = ['#bfdbfe', '#93c5fd', '#60a5fa', '#2563eb', '#1e3a8a'];
const GENDER_HUES = ['#1d4ed8', '#f59e0b', '#0d9488'];

const AGE_LABELS: [keyof NonNullable<EventWrapup['demographics_age']>, string][] = [
  ['under_18', 'Under 18'], ['18_34', '18–34'], ['35_54', '35–54'],
  ['55_74', '55–74'], ['75_plus', '75+'],
];
const GENDER_LABELS: [keyof NonNullable<EventWrapup['demographics_gender']>, string][] = [
  ['male', 'Male'], ['female', 'Female'], ['other', 'Other'],
];

function monthLabel(iso: string): string {
  // Pacific, never the browser's zone — see the time-zone note in CLAUDE.md.
  return new Date(iso).toLocaleDateString('en-US', { timeZone: TZ, month: 'long', year: 'numeric' });
}

export default function HubDashboardPage() {
  const { isAdmin, isFinance, isComms, isLeader, loading: roleLoading } = useHubRole();

  const [events, setEvents] = useState<EventRequest[]>([]);
  const [budgets, setBudgets] = useState<BudgetRequest[]>([]);
  const [reimbursements, setReimbursements] = useState<Reimbursement[]>([]);
  const [comms, setComms] = useState<CommunicationsRequest[]>([]);
  const [wrapups, setWrapups] = useState<EventWrapup[]>([]);
  const [media, setMedia] = useState<EventWrapupMedia[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  /* These mirror the SELECT policies exactly. Finance is visible to admin,
     finance, or anyone who owns events; wrap-ups and promotion to admin,
     communications, or an owner. A comms-only user genuinely cannot read
     budgets, and a finance-only user cannot read wrap-ups. */
  const seesFinance = isAdmin || isFinance || isLeader;
  const seesWrapups = isAdmin || isComms || isLeader;
  const seesComms = isAdmin || isComms || isLeader;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);

    const [eventRes, budgetRes, reimbRes, commsRes, wrapRes] = await Promise.all([
      supabase.from('event_requests')
        .select('*, ministries ( name )').order('starts_at', { ascending: false }),
      seesFinance ? supabase.from('budget_requests').select('*')
        : Promise.resolve({ data: [], error: null }),
      seesFinance ? supabase.from('reimbursements').select('*')
        : Promise.resolve({ data: [], error: null }),
      seesComms ? supabase.from('communications_requests').select('*')
        : Promise.resolve({ data: [], error: null }),
      seesWrapups ? supabase.from('event_wrapups').select('*')
        : Promise.resolve({ data: [], error: null }),
    ]);

    if (eventRes.error) { setError(eventRes.error.message); setLoading(false); return; }

    setEvents((eventRes.data ?? []) as EventRequest[]);
    setBudgets((budgetRes.data ?? []) as BudgetRequest[]);
    setReimbursements((reimbRes.data ?? []) as Reimbursement[]);
    setComms((commsRes.data ?? []) as CommunicationsRequest[]);

    const w = (wrapRes.data ?? []) as EventWrapup[];
    setWrapups(w);

    // Photo/video counts hang off the wrap-ups, so only fetch them once we
    // know there are wrap-ups to attach them to.
    if (w.length > 0) {
      const { data: mediaData } = await supabase
        .from('event_wrapup_media').select('*').in('wrapup_id', w.map(x => x.id));
      setMedia((mediaData ?? []) as EventWrapupMedia[]);
    } else {
      setMedia([]);
    }

    setLoading(false);
  }, [seesFinance, seesComms, seesWrapups]);

  useEffect(() => { if (!roleLoading) void load(); }, [roleLoading, load]);

  const stats = useMemo(() => {
    const now = new Date().toISOString();
    const live = ['approved', 'published'];
    const upcoming = events
      .filter(e => live.includes(e.status) && e.starts_at >= now)
      .sort((a, b) => a.starts_at.localeCompare(b.starts_at));

    const wrappedIds = new Set(wrapups.filter(w => w.submitted_at).map(w => w.event_request_id));
    const openWrapups = events.filter(
      e => ['published', 'held'].includes(e.status) && e.starts_at < now && !wrappedIds.has(e.id),
    );

    const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);

    return {
      upcoming,
      awaitingApproval: events.filter(e => e.status === 'submitted'),
      openWrapups,
      closed: events.filter(e => e.status === 'closed'),
      budgetPending: budgets.filter(b => b.status === 'submitted'),
      budgetApprovedTotal: sum(budgets.filter(b => ['approved', 'paid'].includes(b.status))
        .map(b => Number(b.amount_requested) || 0)),
      budgetRequestedTotal: sum(budgets.map(b => Number(b.amount_requested) || 0)),
      reimbPending: reimbursements.filter(r => r.status === 'submitted'),
      reimbPaidTotal: sum(reimbursements.filter(r => r.processed_at)
        .map(r => Number(r.amount_total) || 0)),
      commsOpen: comms.filter(c => ['requested', 'in_progress', 'scheduled'].includes(c.status)),
      commsPublished: comms.filter(c => c.status === 'published'),
      attendanceTotal: sum(wrapups.map(w => w.attendance_count ?? 0)),
      attendanceReported: wrapups.filter(w => w.attendance_count != null).length,
      photos: media.filter(m => m.media_type === 'photo').length,
      videos: media.filter(m => m.media_type === 'video').length,
    };
  }, [events, budgets, reimbursements, comms, wrapups, media]);

  const ageSegments = useMemo(() => AGE_LABELS.map(([key, label], i) => ({
    label,
    value: wrapups.reduce((a, w) => a + (Number(w.demographics_age?.[key]) || 0), 0),
    color: AGE_RAMP[i],
  })), [wrapups]);

  const genderSegments = useMemo(() => GENDER_LABELS.map(([key, label], i) => ({
    label,
    value: wrapups.reduce((a, w) => a + (Number(w.demographics_gender?.[key]) || 0), 0),
    color: GENDER_HUES[i],
  })), [wrapups]);

  const lessons = useMemo(() => {
    const byId = new Map(events.map(e => [e.id, e]));
    return wrapups
      .filter(w => w.submitted_at && (w.what_worked || w.what_would_change))
      .map(w => ({ wrapup: w, event: byId.get(w.event_request_id) }))
      .sort((a, b) => (b.wrapup.submitted_at ?? '').localeCompare(a.wrapup.submitted_at ?? ''))
      .slice(0, 6);
  }, [wrapups, events]);

  if (roleLoading || loading) return <HubShell><Spinner /></HubShell>;

  return (
    <HubShell>
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-slate-800">Dashboard</h1>
        <p className="text-slate-500 text-sm mt-1">
          {isAdmin
            ? 'Across the parish.'
            : 'Across the events you lead. Figures update as wrap-ups come in.'}
        </p>
      </div>

      {error && <div className="mb-6"><ErrorNote message={error} /></div>}

      {/* ── At a glance ─────────────────────────────────────────────────── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
        <StatTile label="Upcoming events" value={stats.upcoming.length} />
        <StatTile label="Awaiting approval" value={stats.awaitingApproval.length}
          tone={stats.awaitingApproval.length > 0 ? 'attention' : undefined} />
        {seesWrapups && (
          <StatTile label="Wrap-ups outstanding" value={stats.openWrapups.length}
            tone={stats.openWrapups.length > 0 ? 'attention' : undefined} />
        )}
        {seesFinance && (
          <StatTile label="Money awaiting review"
            value={stats.budgetPending.length + stats.reimbPending.length}
            tone={stats.budgetPending.length + stats.reimbPending.length > 0 ? 'attention' : undefined} />
        )}
      </div>

      {/* ── Upcoming ────────────────────────────────────────────────────── */}
      <Card title="Upcoming events" subtitle="Approved or already on the parish calendar">
        {stats.upcoming.length === 0 ? (
          <Empty>Nothing on the calendar yet.</Empty>
        ) : (
          <ul className="divide-y divide-slate-100">
            {stats.upcoming.slice(0, 8).map(e => (
              <li key={e.id}>
                <Link to={`/hub/events/${e.id}`}
                  className="flex items-center justify-between gap-4 py-3 group">
                  <div className="min-w-0">
                    <p className="font-medium text-slate-800 truncate group-hover:text-blue-700">{e.title}</p>
                    <p className="text-xs text-slate-500 mt-0.5">
                      {formatDateTime(e.starts_at, e.time_tbd)}
                      {e.location && <> · {e.location}</>}
                    </p>
                  </div>
                  <StatusBadge status={e.status} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* ── Needs attention ─────────────────────────────────────────────── */}
      <Card title="Needs attention">
        {stats.awaitingApproval.length === 0 && stats.openWrapups.length === 0
          && stats.budgetPending.length === 0 && stats.reimbPending.length === 0
          && stats.commsOpen.length === 0 ? (
          <Empty>Nothing waiting.</Empty>
        ) : (
          <div className="space-y-2">
            <AttentionRow n={stats.awaitingApproval.length}
              label="event request awaiting approval" to="/hub/approvals" />
            {seesWrapups && (
              <AttentionRow n={stats.openWrapups.length}
                label="event held but not wrapped up" to="/hub" />
            )}
            {seesFinance && (
              <>
                <AttentionRow n={stats.budgetPending.length}
                  label="budget awaiting a decision" to="/hub/finance" />
                <AttentionRow n={stats.reimbPending.length}
                  label="reimbursement awaiting a decision" to="/hub/finance" />
              </>
            )}
            {seesComms && (
              <AttentionRow n={stats.commsOpen.length}
                label="promotion request still open" to="/hub/communications" />
            )}
          </div>
        )}
      </Card>

      {/* ── Finance ─────────────────────────────────────────────────────── */}
      <Card title="Budgets and reimbursements">
        {!seesFinance ? (
          <RoleNote>
            Budgets and reimbursements aren't visible to the communications role.
          </RoleNote>
        ) : budgets.length === 0 && reimbursements.length === 0 ? (
          <Empty>No budget or reimbursement requests yet.</Empty>
        ) : (
          <div className="grid sm:grid-cols-3 gap-4">
            <Figure label="Requested" value={currency(stats.budgetRequestedTotal)}
              note={`${budgets.length} budget${budgets.length === 1 ? '' : 's'}`} />
            <Figure label="Approved" value={currency(stats.budgetApprovedTotal)} />
            <Figure label="Reimbursed" value={currency(stats.reimbPaidTotal)}
              note={`${reimbursements.filter(r => r.processed_at).length} paid out`} />
          </div>
        )}
      </Card>

      {/* ── Engagement ──────────────────────────────────────────────────── */}
      <Card title="Attendance and who came"
        subtitle="From post-event wrap-ups. Demographics are rough estimates, never a count.">
        {!seesWrapups ? (
          <RoleNote>Wrap-ups aren't visible to the finance role.</RoleNote>
        ) : wrapups.length === 0 ? (
          <Empty>No wrap-ups submitted yet.</Empty>
        ) : (
          <>
            <div className="grid sm:grid-cols-3 gap-4 mb-6">
              <Figure label="Total attendance" value={stats.attendanceTotal.toLocaleString('en-US')}
                note={`across ${stats.attendanceReported} event${stats.attendanceReported === 1 ? '' : 's'}`} />
              <Figure label="Photos submitted" value={stats.photos.toLocaleString('en-US')} />
              <Figure label="Videos submitted" value={stats.videos.toLocaleString('en-US')} />
            </div>
            <div className="grid md:grid-cols-2 gap-6">
              <SegmentedBar title="Age mix" segments={ageSegments} />
              <SegmentedBar title="Gender mix" segments={genderSegments} />
            </div>
          </>
        )}
      </Card>

      {/* ── Lessons learned ─────────────────────────────────────────────── */}
      <Card title="Lessons learned"
        subtitle="What leaders said worked, and what they'd change">
        {!seesWrapups ? (
          <RoleNote>Wrap-ups aren't visible to the finance role.</RoleNote>
        ) : lessons.length === 0 ? (
          <Empty>No lessons recorded yet.</Empty>
        ) : (
          <ul className="space-y-4">
            {lessons.map(({ wrapup, event }) => (
              <li key={wrapup.id} className="border-l-2 border-slate-200 pl-4">
                <p className="text-sm font-medium text-slate-800">
                  {event ? (
                    <Link to={`/hub/events/${event.id}`} className="hover:text-blue-700">{event.title}</Link>
                  ) : 'An event'}
                  {wrapup.submitted_at && (
                    <span className="font-normal text-slate-400"> · {monthLabel(wrapup.submitted_at)}</span>
                  )}
                </p>
                {wrapup.what_worked && (
                  <p className="text-sm text-slate-600 mt-1">
                    <span className="text-emerald-700 font-medium">Worked:</span> {wrapup.what_worked}
                  </p>
                )}
                {wrapup.what_would_change && (
                  <p className="text-sm text-slate-600 mt-1">
                    <span className="text-amber-700 font-medium">Would change:</span> {wrapup.what_would_change}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <p className="text-xs text-slate-400 mt-8 leading-relaxed">
        Two figures from the requirements aren't here yet: <strong>RSVPs</strong>, because
        registration goes through an external link rather than the hub, and{' '}
        <strong>opened/unopened email</strong>, which needs delivery webhooks wired up from Resend.
      </p>
    </HubShell>
  );
}

/* ── pieces ──────────────────────────────────────────────────────────────── */

function Card({ title, subtitle, children }: {
  title: string; subtitle?: string; children: React.ReactNode;
}) {
  return (
    <section className="bg-white border border-slate-100 rounded-2xl px-6 py-5 mb-6">
      <h2 className="font-semibold text-slate-800">{title}</h2>
      {subtitle && <p className="text-xs text-slate-500 mt-0.5 mb-4">{subtitle}</p>}
      <div className={subtitle ? '' : 'mt-4'}>{children}</div>
    </section>
  );
}

function StatTile({ label, value, tone }: { label: string; value: number; tone?: 'attention' }) {
  return (
    <div className={`rounded-2xl px-5 py-4 border ${
      tone === 'attention' ? 'bg-amber-50 border-amber-100' : 'bg-white border-slate-100'
    }`}>
      <p className={`text-3xl font-bold tabular-nums ${
        tone === 'attention' ? 'text-amber-900' : 'text-slate-800'
      }`}>{value}</p>
      <p className={`text-xs mt-1 ${tone === 'attention' ? 'text-amber-800' : 'text-slate-500'}`}>
        {label}
      </p>
    </div>
  );
}

function Figure({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div>
      <p className="text-xs text-slate-500">{label}</p>
      <p className="text-2xl font-bold text-slate-800 tabular-nums mt-0.5">{value}</p>
      {note && <p className="text-xs text-slate-400 mt-0.5">{note}</p>}
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-slate-500 py-2">{children}</p>;
}

function RoleNote({ children }: { children: React.ReactNode }) {
  // Deliberately not a zero: finance and communications are separated on
  // purpose, and a 0 would read as "nothing happened" rather than "not yours".
  return <p className="text-sm text-slate-500 py-2">{children}</p>;
}

function AttentionRow({ n, label, to }: { n: number; label: string; to: string }) {
  if (n === 0) return null;
  return (
    <Link to={to} className="flex items-center gap-3 text-sm text-slate-700 hover:text-blue-700 group">
      <span className="inline-flex items-center justify-center min-w-[1.75rem] h-7 px-2 rounded-lg
                       bg-amber-100 text-amber-900 font-semibold tabular-nums text-xs">{n}</span>
      <span className="group-hover:underline">{n === 1 ? label : `${label}s`}</span>
    </Link>
  );
}

/**
 * A single horizontal stacked bar. Values are labelled in the legend rather
 * than on hover alone: the validator flags the amber in the gender trio as
 * under 3:1 against white, and that warning is discharged by permanently
 * visible labels. Segments are separated by a 2px surface gap and the ends
 * are rounded, per the mark spec.
 */
function SegmentedBar({ title, segments }: {
  title: string;
  segments: { label: string; value: number; color: string }[];
}) {
  const total = segments.reduce((a, s) => a + s.value, 0);

  return (
    <div>
      <p className="text-xs font-medium text-slate-600 mb-2">{title}</p>
      {total === 0 ? (
        <p className="text-sm text-slate-400">Not estimated yet.</p>
      ) : (
        <>
          <div className="flex gap-[2px] h-2.5 mb-3" role="img"
            aria-label={`${title}: ${segments.filter(s => s.value > 0)
              .map(s => `${s.label} ${Math.round((s.value / total) * 100)}%`).join(', ')}`}>
            {segments.filter(s => s.value > 0).map((s, i, shown) => (
              <div key={s.label} title={`${s.label}: ${s.value}`}
                style={{ width: `${(s.value / total) * 100}%`, background: s.color }}
                className={`${i === 0 ? 'rounded-l' : ''} ${i === shown.length - 1 ? 'rounded-r' : ''}`} />
            ))}
          </div>
          <ul className="space-y-1">
            {segments.filter(s => s.value > 0).map(s => (
              <li key={s.label} className="flex items-center gap-2 text-xs">
                <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ background: s.color }} />
                <span className="text-slate-600">{s.label}</span>
                <span className="text-slate-400 tabular-nums ml-auto">
                  {s.value} · {Math.round((s.value / total) * 100)}%
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
