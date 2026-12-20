import { supabase } from './supabase';

/**
 * Fire-and-forget: a failed notification should never block or surface as
 * an error on the action that triggered it (submitting, approving, etc).
 * The edge function resolves its own recipients server-side from
 * `user_roles` — nothing sensitive is passed from here.
 */
export function notifyHub(
  kind: 'event_submitted' | 'event_decision' | 'budget_submitted' | 'reimbursement_submitted'
      | 'reimbursement_processed' | 'comms_submitted' | 'wrapup_submitted' | 'event_updated'
      | 'finance_decision',
  eventRequestId: string,
  // The reviewer's note is read from event_requests.review_notes server-side,
  // so it is deliberately not a parameter here. `kind_label` and `outcome`
  // carry no authority — they only say WHICH of the caller's own rows was
  // decided, and the recipient is still resolved server-side from the event.
  extra?: {
    decision?: 'approved' | 'changes_requested';
    outcome?: 'approved' | 'rejected';
    kind_label?: 'budget' | 'reimbursement';
  },
): void {
  void supabase.functions
    .invoke('send-hub-notification', { body: { kind, event_request_id: eventRequestId, ...extra } })
    .catch(err => console.warn('hub notification failed', kind, err));
}
