import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

/*
  Automated Reminders (workflow doc, "Automated Reminders"; Requirements §7).
  Run once a day by cron — see README.md in this directory for the schedule.

    pre_event   day before / day of  → take photos and videos, estimate
                                       attendance and demographics, save
                                       receipts, collect stories.
    post_event  two days after       → upload everything to the hub,
                                       including the expense report.

  Unlike send-hub-notification, nothing here is triggered by a person: there
  is no user session to attribute it to, and WHICH events are due is decided
  in SQL (claim_due_event_reminders), because the day-boundary arithmetic has
  to happen in America/Los_Angeles and belongs next to the data.

  The claim is taken in the same statement that finds the work, so a double
  run cannot double-send. If the send itself then fails the claim is released
  and tomorrow's run retries it.

  The mail configuration below is deliberately a copy of the one in
  send-hub-notification rather than a shared import: each function in this
  directory is self-contained (as the three older ones already are), which
  keeps deploys a single-file upload.
*/

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

type ReminderKind = "pre_event" | "post_event";

interface DueReminder {
  event_request_id: string;
  kind: ReminderKind;
  title: string;
  starts_at: string;
  location: string | null;
  created_by: string;
  ministry_name: string | null;
  needs_budget: boolean;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!
  );
}

function wrap(bodyHtml: string): string {
  return `
    <div style="font-family: Georgia, serif; max-width: 600px; margin: 0 auto; padding: 24px;">
      ${bodyHtml}
      <p style="color: #888; font-size: 13px; margin-top: 24px;">This is an automated reminder from the Ministry Leaders Hub.</p>
    </div>
  `;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  const json = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  try {
    const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    /* Only the scheduler may run this. verify_jwt already blocks anonymous
       callers, but any signed-in hub user would otherwise pass it and could
       burn today's claims, so one of two further proofs is required:

         X-Cron-Secret        what the cron job sends. A purpose-specific
                              secret, so the schedule does not need a copy of
                              the project's service-role key.
         Authorization bearer the service-role key itself, for an operator
                              triggering a run by hand.

       Compared byte-by-byte without an early exit: these are bearer
       credentials, and `===` can return as soon as it finds a difference,
       which times how many leading bytes of a guess were right. Length is
       not treated as secret. */
    const timingSafeEqual = (a: string, b: string): boolean => {
      const ab = new TextEncoder().encode(a);
      const bb = new TextEncoder().encode(b);
      if (ab.length !== bb.length) return false;
      let diff = 0;
      for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
      return diff === 0;
    };

    const CRON_SECRET = Deno.env.get("REMINDER_CRON_SECRET");
    const bearer = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const cronHeader = req.headers.get("X-Cron-Secret") ?? "";

    const bySecret = !!CRON_SECRET && timingSafeEqual(cronHeader, CRON_SECRET);
    const byServiceKey = timingSafeEqual(bearer, SERVICE_KEY);
    if (!bySecret && !byServiceKey) {
      return json({ error: "this function is only callable by the scheduler" }, 403);
    }

    const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
    if (!RESEND_API_KEY) {
      console.error("RESEND_API_KEY is not set for this project — no reminders can be sent.");
      return json({ error: "RESEND_API_KEY is not configured" }, 500);
    }

    const SITE = (Deno.env.get("HUB_SITE_URL") ?? "https://corpuschristipiedmont.com")
      .replace(/\/+$/, "");
    const FROM = Deno.env.get("HUB_FROM_EMAIL") ?? "Ministry Hub <onboarding@resend.dev>";
    const OVERRIDE = Deno.env.get("HUB_EMAIL_OVERRIDE") || null;

    const admin = createClient(Deno.env.get("SUPABASE_URL")!, SERVICE_KEY);

    const { data, error } = await admin.rpc("claim_due_event_reminders");
    if (error) {
      console.error("claim_due_event_reminders failed:", error.message);
      return json({ error: error.message }, 500);
    }

    const due = (data ?? []) as DueReminder[];
    if (due.length === 0) {
      console.log("No reminders due.");
      return json({ success: true, sent: 0, due: 0 }, 200);
    }

    let sent = 0;
    const failed: string[] = [];

    for (const r of due) {
      const to = (await admin.auth.admin.getUserById(r.created_by)).data.user?.email;
      if (!to) {
        // No deliverable address: give the claim back rather than silently
        // consuming it, in case the account gains an email later.
        await admin.rpc("release_event_reminder", { req: r.event_request_id, reminder_kind: r.kind });
        console.log(`No email for the creator of "${r.title}" — released ${r.kind}.`);
        continue;
      }

      const title = esc(r.title);
      const when = new Date(r.starts_at).toLocaleDateString("en-US", {
        timeZone: "America/Los_Angeles", weekday: "long", month: "long", day: "numeric",
      });
      const link = `${SITE}/hub/events/${r.event_request_id}`;

      const subject = r.kind === "pre_event"
        ? `Tomorrow: ${r.title} — a few things to capture`
        : `Don't forget to wrap up ${r.title}`;

      const html = r.kind === "pre_event"
        ? wrap(`
            <h2 style="color: #2C3E6B;">${title} is coming up</h2>
            <p style="color: #444; font-size: 15px;">${when}${r.location ? `, at ${esc(r.location)}` : ""}. While it's happening, please remember to:</p>
            <ul style="color: #444; font-size: 15px; line-height: 1.7;">
              <li>Take photos and videos</li>
              <li>Estimate attendance, and roughly who came (age ranges and gender mix)</li>
              <li>Save your receipts${r.needs_budget ? " for the expense report" : ""}</li>
              <li>Collect a story or two — what moved people, what they said</li>
            </ul>
            <p style="color: #444; font-size: 15px;">Afterwards it all goes in the <a href="${link}">Ministry Hub</a>. Estimates are fine; nothing here has to be exact.</p>
          `)
        : wrap(`
            <h2 style="color: #2C3E6B;">How did ${title} go?</h2>
            <p style="color: #444; font-size: 15px;">It was on ${when}, and its wrap-up is still open. When you have a moment, add:</p>
            <ul style="color: #444; font-size: 15px; line-height: 1.7;">
              <li>Photos and videos</li>
              <li>Attendance and estimated demographics</li>
              <li>What worked well, and what you'd do differently</li>
              ${r.needs_budget ? "<li>Your expense report and receipts, for reimbursement</li>" : ""}
            </ul>
            <p style="color: #444; font-size: 15px;">Everything goes on the <a href="${link}">event's page in the Ministry Hub</a>. Submitting it closes the event out.</p>
          `);

      const finalTo = OVERRIDE ? [OVERRIDE] : [to];
      const finalSubject = OVERRIDE ? `[TEST -> ${to}] ${subject}` : subject;

      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: FROM, to: finalTo, subject: finalSubject, html }),
      });

      if (res.ok) {
        sent++;
        console.log(`Sent ${r.kind} reminder for "${r.title}" to ${finalTo.join(", ")}`);
      } else {
        // Hand the claim back so tomorrow's run tries again.
        await admin.rpc("release_event_reminder", { req: r.event_request_id, reminder_kind: r.kind });
        const body = await res.text();
        console.error(`${r.kind} reminder for "${r.title}" failed (${res.status}): ${body}`);
        failed.push(`${r.title} (${r.kind})`);
      }
    }

    return json({ success: true, due: due.length, sent, failed }, 200);
  } catch (err) {
    console.error(err);
    return json({ error: "Failed to send reminders" }, 500);
  }
});
