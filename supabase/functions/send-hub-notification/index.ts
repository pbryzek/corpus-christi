import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";

/*
  Automation & Notifications for the Ministry Leaders Hub. Unlike the three
  older functions in this directory (which relay anonymous public forms to a
  fixed STAFF_RECIPIENTS list), this one serves signed-in hub users and needs
  to know WHO currently holds which role — that's `user_roles`, not a
  hardcoded address, so recipients are resolved here with the service-role
  key rather than passed in by the client.

  `verify_jwt` is left at its default (true) — unlike the public-form
  functions, this one is only ever called by an authenticated hub session,
  so Supabase rejects anonymous calls before this code even runs. The caller
  still only needs to pass an event_request_id; it is never trusted to pass
  its own recipient list.

  ── Configuration ───────────────────────────────────────────────────────────
  Every deployment-specific value is read from the environment; nothing about
  a particular parish, domain or mail account is compiled in, so the same file
  deploys unchanged to the test project and to live.

    RESEND_API_KEY      required. Resend key for the project.
    HUB_FROM_EMAIL      sender, e.g. "Ministry Hub <no-reply@example.org>".
                        Defaults to Resend's shared onboarding sender, which
                        works on a brand-new key with no verified domain.
    HUB_SITE_URL        origin used to build the hub links in each email.
    HUB_CC_EMAIL        always copied on finance mail (the "Anne copied" step
                        in the workflow doc). Optional; blank disables it.
    HUB_EMAIL_OVERRIDE  TEST ONLY. When set, every message is redirected to
                        this one address and the subject is prefixed with the
                        recipients it would really have gone to. A free Resend
                        key may only deliver to the account owner's address,
                        so this is what makes all seven notification kinds
                        testable on staging. LEAVE IT UNSET IN LIVE.
*/

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

type Kind =
  | "event_submitted"
  | "event_decision"
  | "budget_submitted"
  | "reimbursement_submitted"
  | "reimbursement_processed"
  | "comms_submitted"
  | "wrapup_submitted"
  | "event_updated"
  | "finance_decision";

interface Payload {
  kind: Kind;
  event_request_id: string;
  decision?: "approved" | "changes_requested";
  /* For finance_decision. These only pick the wording; the recipient is still
     resolved from the event row, so a caller cannot redirect the mail. */
  outcome?: "approved" | "rejected";
  kind_label?: "budget" | "reimbursement";
}

function wrap(bodyHtml: string): string {
  return `
    <div style="font-family: Georgia, serif; max-width: 600px; margin: 0 auto; padding: 24px;">
      ${bodyHtml}
      <p style="color: #888; font-size: 13px; margin-top: 24px;">This is an automated message from the Ministry Leaders Hub.</p>
    </div>
  `;
}

/* Recipient addresses and parish-entered copy both end up inside an HTML
   mail body, so neither is interpolated raw. */
function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!
  );
}

async function emailForUser(admin: SupabaseClient, userId: string): Promise<string | null> {
  const { data, error } = await admin.auth.admin.getUserById(userId);
  if (error || !data.user?.email) return null;
  return data.user.email;
}

async function emailsForRole(admin: SupabaseClient, role: string): Promise<string[]> {
  const { data } = await admin.from("user_roles").select("user_id").eq("role", role);
  const ids = (data ?? []).map((r: { user_id: string }) => r.user_id);
  const emails = await Promise.all(ids.map((id: string) => emailForUser(admin, id)));
  return [...new Set(emails.filter((e): e is string => !!e))];
}

interface MailConfig {
  apiKey: string;
  from: string;
  cc: string[];
  override: string | null;
}

/* One sender bound to the deployment's config. `cc` is applied per call (only
   finance mail is copied), the override is applied to every call. */
function makeSender(cfg: MailConfig) {
  return async function sendEmail(
    to: string[],
    subject: string,
    html: string,
    opts?: { cc?: boolean },
  ): Promise<void> {
    const recipients = [...new Set(to.filter(Boolean))];
    const cc = opts?.cc ? cfg.cc.filter((a) => !recipients.includes(a)) : [];
    if (recipients.length === 0 && cc.length === 0) {
      console.log(`No recipients for "${subject}" — nothing sent.`);
      return;
    }

    let finalTo = recipients;
    let finalCc = cc;
    let finalSubject = subject;
    if (cfg.override) {
      const intended = [...recipients, ...cc.map((a) => `cc:${a}`)].join(", ") || "nobody";
      finalTo = [cfg.override];
      finalCc = [];
      finalSubject = `[TEST -> ${intended}] ${subject}`;
    }

    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: cfg.from,
        to: finalTo,
        ...(finalCc.length ? { cc: finalCc } : {}),
        subject: finalSubject,
        html,
      }),
    });
    if (!res.ok) {
      console.error(`Email to ${finalTo.join(", ")} failed (${res.status}):`, await res.text());
      return;
    }
    console.log(`Sent "${finalSubject}" to ${finalTo.join(", ")}`);
  };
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
    const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
    if (!RESEND_API_KEY) {
      // Without this the Resend call 401s on every branch and the only trace
      // is a log line, because the caller is fire-and-forget. Say so instead.
      console.error("RESEND_API_KEY is not set for this project — no mail can be sent.");
      return json({ error: "RESEND_API_KEY is not configured" }, 500);
    }

    const SITE = (Deno.env.get("HUB_SITE_URL") ?? "https://corpuschristipiedmont.com")
      .replace(/\/+$/, "");
    const send = makeSender({
      apiKey: RESEND_API_KEY,
      from: Deno.env.get("HUB_FROM_EMAIL") ?? "Ministry Hub <onboarding@resend.dev>",
      cc: (Deno.env.get("HUB_CC_EMAIL") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      override: Deno.env.get("HUB_EMAIL_OVERRIDE") || null,
    });

    const payload = (await req.json()) as Payload;
    const { kind, event_request_id, decision, outcome, kind_label } = payload;
    if (!kind || !event_request_id) {
      return json({ error: "Missing kind or event_request_id" }, 400);
    }

    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: reqRow, error: reqError } = await admin
      .from("event_requests")
      .select("title, status, starts_at, location, created_by, needs_communications, needs_budget, review_notes, ministries(name)")
      .eq("id", event_request_id)
      .maybeSingle();

    if (reqError || !reqRow) {
      return json({ error: "event request not found" }, 404);
    }

    const title = esc(reqRow.title);
    const ministryName = esc(
      (reqRow.ministries as unknown as { name: string } | null)?.name ?? "A ministry",
    );
    const location = reqRow.location ? esc(reqRow.location) : null;
    // Review notes come from the row, not the request body: the client that
    // fires the notification is not the authority on what the reviewer wrote.
    const reviewNotes = reqRow.review_notes ? esc(reqRow.review_notes) : null;
    const when = new Date(reqRow.starts_at).toLocaleDateString("en-US", {
      timeZone: "America/Los_Angeles", weekday: "short", month: "short", day: "numeric", year: "numeric",
    });
    const submitterEmail = await emailForUser(admin, reqRow.created_by);

    const sends: Promise<void>[] = [];

    // "Automatic confirmation emails after submissions" (Requirements §7):
    // whoever filed the request hears that it landed, in addition to the staff
    // mail. The submitter is the request's owner, resolved from the row.
    const confirmToSubmitter = (subject: string, heading: string, bodyHtml: string) => {
      if (!submitterEmail) return;
      sends.push(send([submitterEmail], subject, wrap(`
        <h2 style="color: #2C3E6B;">${heading}</h2>
        <p style="color: #444; font-size: 15px;">${bodyHtml}</p>
      `)));
    };

    switch (kind) {
      case "event_submitted": {
        const officeTo = await emailsForRole(admin, "admin");
        sends.push(send(officeTo, `Event awaiting approval: ${reqRow.title}`, wrap(`
          <h2 style="color: #2C3E6B;">Event submitted for approval</h2>
          <p style="color: #444; font-size: 15px;"><strong>${title}</strong> (${ministryName}), ${when}${location ? `, at ${location}` : ""}.</p>
          <p style="color: #444; font-size: 15px;">Review it in the <a href="${SITE}/hub/approvals">Ministry Hub</a>.</p>
        `)));
        if (submitterEmail) {
          sends.push(send([submitterEmail], `Submitted: ${reqRow.title}`, wrap(`
            <h2 style="color: #2C3E6B;">Your event was submitted</h2>
            <p style="color: #444; font-size: 15px;"><strong>${title}</strong> has been sent to the parish office for approval. We'll email you once it's reviewed.</p>
          `)));
        }
        if (reqRow.needs_communications) {
          const commsTo = await emailsForRole(admin, "communications");
          sends.push(send(commsTo, `Promotion needed: ${reqRow.title}`, wrap(`
            <h2 style="color: #2C3E6B;">An event needs promotion</h2>
            <p style="color: #444; font-size: 15px;"><strong>${title}</strong> (${ministryName}) has requested promotion. Details in the <a href="${SITE}/hub/communications">Ministry Hub</a>.</p>
          `)));
        }
        if (reqRow.needs_budget) {
          const financeTo = await emailsForRole(admin, "finance");
          sends.push(send(financeTo, `Budget expected: ${reqRow.title}`, wrap(`
            <h2 style="color: #2C3E6B;">An event may need budget review soon</h2>
            <p style="color: #444; font-size: 15px;"><strong>${title}</strong> (${ministryName}) flagged that it needs a budget. Details in the <a href="${SITE}/hub/finance">Ministry Hub</a>.</p>
          `), { cc: true }));
        }
        break;
      }

      case "event_decision": {
        if (submitterEmail) {
          const approved = decision === "approved";
          sends.push(send([submitterEmail],
            approved ? `Approved & published: ${reqRow.title}` : `Changes requested: ${reqRow.title}`,
            wrap(approved ? `
              <h2 style="color: #2C3E6B;">Your event is on the calendar</h2>
              <p style="color: #444; font-size: 15px;"><strong>${title}</strong> has been approved and published to the parish calendar.</p>
            ` : `
              <h2 style="color: #2C3E6B;">Changes requested</h2>
              <p style="color: #444; font-size: 15px;">The parish office asked for changes to <strong>${title}</strong> before it can be approved.</p>
              ${reviewNotes ? `<p style="color: #444; font-size: 15px; background: #FFF8E1; padding: 12px; border-radius: 6px;">${reviewNotes}</p>` : ""}
              <p style="color: #444; font-size: 15px;">Update it in the <a href="${SITE}/hub">Ministry Hub</a> and resubmit.</p>
            `)));
        }
        break;
      }

      case "budget_submitted":
      case "reimbursement_submitted": {
        const isReimb = kind === "reimbursement_submitted";
        const financeTo = await emailsForRole(admin, "finance");
        const officeTo = await emailsForRole(admin, "admin");
        sends.push(send([...new Set([...financeTo, ...officeTo])],
          `${isReimb ? "Reimbursement" : "Budget"} request: ${reqRow.title}`, wrap(`
          <h2 style="color: #2C3E6B;">New ${isReimb ? "reimbursement" : "budget"} request</h2>
          <p style="color: #444; font-size: 15px;">For <strong>${title}</strong> (${ministryName}). Review it in the <a href="${SITE}/hub/finance">Ministry Hub</a>.</p>
        `), { cc: true }));
        confirmToSubmitter(
          `${isReimb ? "Reimbursement" : "Budget"} received: ${reqRow.title}`,
          `Your ${isReimb ? "reimbursement" : "budget"} request was received`,
          `It has been sent to finance for <strong>${title}</strong>. You'll be notified once it has been ${isReimb ? "processed" : "reviewed"}.`,
        );
        break;
      }

      case "reimbursement_processed": {
        if (submitterEmail) {
          sends.push(send([submitterEmail], `Reimbursement processed: ${reqRow.title}`, wrap(`
            <h2 style="color: #2C3E6B;">Your reimbursement check was processed</h2>
            <p style="color: #444; font-size: 15px;">For <strong>${title}</strong> (${ministryName}).</p>
          `)));
        }
        break;
      }

      case "comms_submitted": {
        const commsTo = await emailsForRole(admin, "communications");
        sends.push(send(commsTo, `Promotion request: ${reqRow.title}`, wrap(`
          <h2 style="color: #2C3E6B;">New promotion request</h2>
          <p style="color: #444; font-size: 15px;">For <strong>${title}</strong> (${ministryName}). Details in the <a href="${SITE}/hub/communications">Ministry Hub</a>.</p>
        `)));
        confirmToSubmitter(
          `Promotion request received: ${reqRow.title}`,
          "Your promotion request was received",
          `The communications team has your request for <strong>${title}</strong>.`,
        );
        break;
      }

      case "wrapup_submitted": {
        const commsTo = await emailsForRole(admin, "communications");
        const financeTo = await emailsForRole(admin, "finance");
        sends.push(send([...new Set([...commsTo, ...financeTo])],
          `Event wrap-up submitted: ${reqRow.title}`, wrap(`
          <h2 style="color: #2C3E6B;">An event has been wrapped up and closed</h2>
          <p style="color: #444; font-size: 15px;"><strong>${title}</strong> (${ministryName}) is closed out. Attendance, photos, and lessons learned are in the <a href="${SITE}/hub/events/${event_request_id}">Ministry Hub</a>.</p>
        `), { cc: true }));
        confirmToSubmitter(
          `Wrap-up received: ${reqRow.title}`,
          "Thank you — your wrap-up was received",
          `<strong>${title}</strong> is now closed. Your photos, numbers and lessons learned have gone to the parish office.`,
        );
        break;
      }

      case "finance_decision": {
        // Finance approving or rejecting is the leader's cue to spend, or not.
        // Previously only "check sent" was announced, so a rejected budget was
        // silent and the leader had to go looking.
        if (submitterEmail) {
          const what = kind_label === "reimbursement" ? "reimbursement" : "budget";
          const ok = outcome === "approved";
          sends.push(send([submitterEmail],
            `${what === "budget" ? "Budget" : "Reimbursement"} ${ok ? "approved" : "not approved"}: ${reqRow.title}`,
            wrap(ok ? `
              <h2 style="color: #2C3E6B;">Your ${what} was approved</h2>
              <p style="color: #444; font-size: 15px;">For <strong>${title}</strong> (${ministryName}).${what === "reimbursement" ? " You'll get another note once the check has been sent." : ""}</p>
              <p style="color: #444; font-size: 15px;">See the details in the <a href="${SITE}/hub/events/${event_request_id}">Ministry Hub</a>.</p>
            ` : `
              <h2 style="color: #2C3E6B;">Your ${what} was not approved</h2>
              <p style="color: #444; font-size: 15px;">For <strong>${title}</strong> (${ministryName}). Please speak with the parish office before spending anything against it.</p>
              <p style="color: #444; font-size: 15px;">The request is on the event's page in the <a href="${SITE}/hub/events/${event_request_id}">Ministry Hub</a>.</p>
            `)));
        }
        break;
      }

      case "event_updated": {
        // A draft hasn't been shown to anyone yet, so editing it is not an
        // "update to a scheduled event" — nobody besides the owner has
        // anything to react to. Decided here, not only in the client.
        if (reqRow.status === "draft") break;

        // "Finance notified (if budget changes)" from the workflow doc. The
        // edit RPC cannot change an amount — it only touches title, dates,
        // location, description and the two links — so the finance-relevant
        // case is the other direction: money is already attached to this
        // event and the thing it was approved for has moved. A budget still
        // in 'draft' has never been sent to finance, so they are not told
        // about changes to an event they have not seen.
        const { data: liveBudget } = await admin
          .from("budget_requests")
          .select("amount_requested, status")
          .eq("event_request_id", event_request_id)
          .neq("status", "draft")
          .order("submitted_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        const staffTo = [...new Set([
          ...(await emailsForRole(admin, "admin")),
          ...(await emailsForRole(admin, "communications")),
        ])];
        const details = `<strong>${title}</strong> (${ministryName}), ${when}${location ? `, at ${location}` : ""}.`;
        sends.push(send(staffTo, `Event updated: ${reqRow.title}`, wrap(`
          <h2 style="color: #2C3E6B;">A scheduled event was updated</h2>
          <p style="color: #444; font-size: 15px;">${details} The parish calendar${reqRow.status === "published" ? " has been updated to match" : " will use these details once approved"}.</p>
          <p style="color: #444; font-size: 15px;">See the current details in the <a href="${SITE}/hub/events/${event_request_id}">Ministry Hub</a>.</p>
        `)));

        // Finance gets its own message, not a seat on the one above: the
        // amount must not reach communications. Same reason the wrap-up mail
        // carries no figures.
        if (liveBudget) {
          const financeTo = await emailsForRole(admin, "finance");
          sends.push(send(financeTo, `Event updated (has a budget): ${reqRow.title}`, wrap(`
            <h2 style="color: #2C3E6B;">An event with a budget request was updated</h2>
            <p style="color: #444; font-size: 15px;">${details} The details this budget covers have changed.</p>
            <p style="color: #444; font-size: 15px;">Budget request: <strong>$${
              Number(liveBudget.amount_requested).toFixed(2)
            }</strong> — ${esc(String(liveBudget.status).replace(/_/g, " "))}.</p>
            <p style="color: #444; font-size: 15px;">Review it in the <a href="${SITE}/hub/finance">Ministry Hub</a>.</p>
          `), { cc: true }));
        }
        confirmToSubmitter(
          `Updated: ${reqRow.title}`,
          "Your event was updated",
          `${details} The parish office${liveBudget ? ", finance" : ""} and communications team have been told.`,
        );
        break;
      }

      default:
        return json({ error: `Unknown kind: ${kind}` }, 400);
    }

    await Promise.all(sends);
    return json({ success: true, sent: sends.length }, 200);
  } catch (err) {
    console.error(err);
    return json({ error: "Failed to send notification" }, 500);
  }
});
