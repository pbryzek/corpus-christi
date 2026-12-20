import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CommsChannel, CHANNEL_LABELS } from '../../lib/hubTypes';
import HubShell from '../../components/hub/HubShell';

/**
 * "Communications Toolkit" from Requirements §4 and §5 — templates,
 * instructions, checklist and support, reachable from anywhere in the
 * workflow.
 *
 * ── FOR THE PARISH OFFICE ───────────────────────────────────────────────
 * The three constants below are the only parish-specific values on this
 * page. They are deliberately in one block so communications can change a
 * deadline without hunting through the file. Anything still reading
 * "to be confirmed" has not been set yet.
 */
const LEAD_TIMES: Partial<Record<CommsChannel, string>> = {
  bulletin: 'to be confirmed',
  weekly_email: 'to be confirmed',
  pulpit_announcement: 'to be confirmed',
  website: 'to be confirmed',
  flyer: 'to be confirmed',
  qr_code: 'to be confirmed',
  signup_form: 'to be confirmed',
};

const COMMS_CONTACT = 'to be confirmed';

/* Requirements §3 separates the tools the parish has today from the ones it
   intends to add. Channels are listed either way so leaders can see what is
   coming, but the future ones are marked — asking for a text-message blast
   today would simply sit unanswered. */
const FUTURE_CHANNELS: CommsChannel[] = ['social_media', 'mobile_app', 'text_message'];

const CHANNEL_NOTES: Record<CommsChannel, string> = {
  bulletin: 'Printed and handed out at weekend Masses. Best for anything aimed at regular Mass-goers.',
  weekly_email: 'Goes to the parish mailing list. Good for detail and for links people need to click.',
  pulpit_announcement: 'Read aloud after Mass. Keep it to two or three sentences — it is heard, not read.',
  website: 'A page or calendar entry on the parish site. This is where links in other channels should point.',
  flyer: 'A printed sheet for noticeboards and the narthex. Needs the most lead time.',
  qr_code: 'A scannable code for a flyer or slide, usually pointing at registration.',
  signup_form: 'An online form for registrations or volunteers.',
  social_media: 'Parish social accounts.',
  text_message: 'SMS to parishioners who have opted in.',
  mobile_app: 'A push notification in the parish app.',
};

const TEMPLATES = [
  {
    name: 'Bulletin or website notice',
    body: `[Event name]
[Day, date] · [start time] · [location]

[One or two sentences: who it is for, and what will happen.]

[Cost, if any. Say "Free" if it is free.]
Register: [link]
Questions: [name, email]`,
  },
  {
    name: 'Pulpit announcement',
    body: `[Ministry name] invites you to [event name] on [day, date] at [time] in [location].

[One sentence on why someone would come.]

[Sign up in the narthex after Mass / Details are in this week's bulletin.]`,
  },
  {
    name: 'Weekly email',
    body: `Subject: [Event name] — [day, date]

[Greeting,]

[Two or three sentences: what it is, who it is for, and what happens.]

When: [day, date, start–end time]
Where: [location]
Cost: [amount, or Free]

[Register here: link]

[Closing, name, ministry]`,
  },
];

export default function HubToolkitPage() {
  const [copied, setCopied] = useState<string | null>(null);

  async function copy(name: string, body: string) {
    try {
      await navigator.clipboard.writeText(body);
      setCopied(name);
      window.setTimeout(() => setCopied(c => (c === name ? null : c)), 2000);
    } catch {
      // Clipboard access can be refused (insecure origin, denied permission).
      // The text is on screen and selectable, so this is not worth an error.
      setCopied(null);
    }
  }

  const current = (Object.keys(CHANNEL_LABELS) as CommsChannel[])
    .filter(c => !FUTURE_CHANNELS.includes(c));

  return (
    <HubShell>
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-slate-800">Communications toolkit</h1>
        <p className="text-slate-500 text-sm mt-1">
          What the parish can promote, how to ask for it, and copy you can start from.
        </p>
      </div>

      <Card title="How promotion works">
        <ol className="space-y-2 text-sm text-slate-600 list-decimal list-inside">
          <li>Open your event in the hub and tick <strong>needs promotion</strong>.</li>
          <li>Add a promotion request: the channels you want, a headline, and the copy.</li>
          <li>The communications team is emailed, and picks it up from their queue.</li>
          <li>You can follow its status on the event's page — requested, in progress,
            scheduled, then published.</li>
        </ol>
        <p className="text-sm text-slate-500 mt-3">
          You do not need to wait for approval to request promotion, but nothing is
          published until the event itself is approved.
        </p>
      </Card>

      <Card title="Channels" subtitle="What the parish can do today">
        <ul className="divide-y divide-slate-100">
          {current.map(c => (
            <li key={c} className="py-3 flex items-baseline justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-medium text-slate-800">{CHANNEL_LABELS[c]}</p>
                <p className="text-xs text-slate-500 mt-0.5">{CHANNEL_NOTES[c]}</p>
              </div>
              <span className="text-xs text-slate-400 shrink-0 whitespace-nowrap">
                Lead time: {LEAD_TIMES[c] ?? 'to be confirmed'}
              </span>
            </li>
          ))}
        </ul>
      </Card>

      <Card title="Not available yet"
        subtitle="The parish plans to add these; asking for one today will not reach anyone">
        <ul className="flex flex-wrap gap-2">
          {FUTURE_CHANNELS.map(c => (
            <li key={c} className="text-xs bg-slate-100 text-slate-500 rounded-full px-3 py-1">
              {CHANNEL_LABELS[c]}
            </li>
          ))}
        </ul>
      </Card>

      <Card title="Before you submit" subtitle="A request with all of this needs no back-and-forth">
        <ul className="space-y-2 text-sm text-slate-600">
          {[
            'The date, start time and end time are final.',
            'The room is booked — not just hoped for.',
            'The location is named the way a parishioner would recognise it.',
            'You have said who the event is for, not only what it is.',
            'Cost is stated, even when it is free.',
            'The registration or payment link works, and you have opened it yourself.',
            'A contact name and email are on the request.',
            'Any photo you supply has permission behind it — see below.',
          ].map(item => (
            <li key={item} className="flex gap-2.5">
              <span aria-hidden="true" className="text-slate-300 mt-0.5">☐</span>
              <span>{item}</span>
            </li>
          ))}
        </ul>
      </Card>

      <Card title="Copy you can start from"
        subtitle="Replace anything in [square brackets]. Shorter is almost always better.">
        <div className="space-y-4">
          {TEMPLATES.map(t => (
            <div key={t.name} className="border border-slate-100 rounded-xl overflow-hidden">
              <div className="flex items-center justify-between gap-4 px-4 py-2.5 bg-slate-50">
                <p className="text-sm font-medium text-slate-700">{t.name}</p>
                <button
                  onClick={() => void copy(t.name, t.body)}
                  className="text-xs font-medium text-blue-700 hover:text-blue-800"
                >
                  {copied === t.name ? 'Copied' : 'Copy'}
                </button>
              </div>
              <pre className="px-4 py-3 text-xs text-slate-600 whitespace-pre-wrap font-sans leading-relaxed">
                {t.body}
              </pre>
            </div>
          ))}
        </div>
      </Card>

      <Card title="Photos of people">
        <p className="text-sm text-slate-600">
          Before sending a photo for publication, be sure the people in it agreed to
          appear. Take extra care with children: the parish needs a parent's permission
          before a child's photo goes in the bulletin, on the website, or anywhere public.
          If you are unsure about a particular photo, say so on the request and send it
          anyway — communications would rather decide than guess.
        </p>
        <p className="text-sm text-slate-500 mt-3">
          Photos attached to a post-event wrap-up are stored privately and are not
          published anywhere automatically.
        </p>
      </Card>

      <Card title="Support">
        <p className="text-sm text-slate-600">
          Questions about promotion go to {COMMS_CONTACT === 'to be confirmed'
            ? <span className="text-slate-400">[parish communications contact — to be confirmed]</span>
            : <strong>{COMMS_CONTACT}</strong>}.
        </p>
        <p className="text-sm text-slate-500 mt-2">
          For anything about the event itself — dates, rooms, approval — use your{' '}
          <Link to="/hub" className="text-blue-700 hover:text-blue-800 font-medium">event's page</Link>{' '}
          rather than email, so the request and its history stay together.
        </p>
      </Card>
    </HubShell>
  );
}

function Card({ title, subtitle, children }: {
  title: string; subtitle?: string; children: React.ReactNode;
}) {
  return (
    <section className="bg-white border border-slate-100 rounded-2xl px-6 py-5 mb-6">
      <h2 className="font-semibold text-slate-800">{title}</h2>
      {subtitle && <p className="text-xs text-slate-500 mt-0.5">{subtitle}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}
