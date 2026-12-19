/**
 * Transactional email boundary. Resend is the provider (decided 2026-11-12,
 * #32); `log` prints emails in development. Callers must still cope with
 * `sent: false`: tickets stay on their page and a team invite's link goes to
 * the organizer, but a nominee's link never does (it proves the inbox).
 */
export interface NomineeInviteEmail {
  to: string
  nomineeName: string
  eventTitle: string
  organizationName: string
  /** `claim`: a new account; the link sets its password. `existing`: sign in to the account with this address, then the link connects it. */
  mode: 'claim' | 'existing'
  claimUrl: string
}

export interface SendResult {
  sent: boolean
  provider: string
  /** Why it was not sent, for the organizer UI. */
  reason?: 'not_configured' | 'failed'
}

export interface TicketEmail {
  to: string
  buyerName: string | null
  eventTitle: string
  organizationName: string
  tierName: string
  /** One public link per ticket, each showing its QR code. */
  ticketUrls: string[]
  /** Lets the provider drop a repeat send for the same purchase. */
  idempotencyKey?: string
}

export interface TeamInviteEmail {
  to: string
  organizationName: string
  role: string
  inviterName: string
  acceptUrl: string
}

export interface EmailProvider {
  readonly name: string
  sendNomineeInvite(email: NomineeInviteEmail): Promise<SendResult>
  sendTickets(email: TicketEmail): Promise<SendResult>
  sendTeamInvite(email: TeamInviteEmail): Promise<SendResult>
}
