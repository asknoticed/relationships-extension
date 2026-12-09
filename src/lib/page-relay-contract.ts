/**
 * Page relay protocol v1 (NT-379). Keep this file identical in noticed and
 * relationships-extension.
 *
 * From 1.6.0 the extension never calls a noticed URL itself. A signed-in
 * noticed page does the authenticated work with its own session and hands the
 * results back over `externally_connectable` messaging, which needs no host
 * permission. Pages use these messages only when `ping` answers `pageRelay: 1`.
 */
export const PAGE_RELAY_CAPABILITIES = { pageRelay: 1 } as const;

/** A signed-in page tells the extension at most this often that a session exists. */
export const SESSION_AVAILABLE_INTERVAL_MS = 10 * 60 * 1000;

/** After a blocked handoff, no sync tab reopens for this long without a new session signal. */
export const HANDOFF_BLOCK_MS = 24 * 60 * 60 * 1000;

export const HANDOFF_BLOCKED_REASONS = ["signed_out", "account_mismatch"] as const;
export type HandoffBlockedReason = (typeof HANDOFF_BLOCKED_REASONS)[number];

/** The body a page posts to `POST /api/connectors/scan-failure`. */
export type RelayFailureReport = {
  id: string;
  accountId: string;
  source: string;
  startedAt: number;
  failedAt: number;
  reason?: string;
};

export type SessionAvailableRequest = { type: "sessionAvailable"; accountId: string };
export type SessionAvailableResponse =
  | {
      ok: true;
      pendingFailureReports: number;
      pendingScans: string[];
      needsRecipe: boolean;
    }
  | { ok: false; error: "account_mismatch" };

export type GetRelayWorkRequest = { type: "getRelayWork"; accountId: string };
export type GetRelayWorkResponse = {
  failureReports: RelayFailureReport[];
  needsRecipe: boolean;
};

export type RelayDoneRequest = {
  type: "relayDone";
  accountId: string;
  /** Reports noticed accepted (or refused as malformed): the extension deletes them. */
  failureReportIds: string[];
  /** Reports the page could not deliver. The extension keeps them for a later page. */
  failed?: Array<{ id: string; status: number }>;
};
export type RelayDoneResponse = { ok: boolean };

export type HandoffBlockedRequest = {
  type: "handoffBlocked";
  source: string;
  reason: HandoffBlockedReason;
};

/**
 * Whether a scan-failure POST finished the report. 204 records it; 400 means
 * it can never be accepted, so keeping it would only resend it forever.
 * Anything else (signed out, another account, offline, a server error) keeps
 * it for the next signed-in page.
 */
export function relayDelivered(status: number): boolean {
  return status === 204 || status === 400;
}

/** A getRelayWork reply, or null for a malformed one. */
export function parseGetRelayWorkResponse(value: unknown): GetRelayWorkResponse | null {
  if (!value || typeof value !== "object") return null;
  const reply = value as Record<string, unknown>;
  if (!Array.isArray(reply.failureReports) || typeof reply.needsRecipe !== "boolean") return null;
  const failureReports: RelayFailureReport[] = [];
  for (const item of reply.failureReports) {
    if (!item || typeof item !== "object") return null;
    const report = item as Record<string, unknown>;
    if (
      typeof report.id !== "string" ||
      typeof report.accountId !== "string" ||
      typeof report.source !== "string" ||
      typeof report.startedAt !== "number" ||
      typeof report.failedAt !== "number" ||
      (report.reason !== undefined && typeof report.reason !== "string")
    )
      return null;
    failureReports.push({
      id: report.id,
      accountId: report.accountId,
      source: report.source,
      startedAt: report.startedAt,
      failedAt: report.failedAt,
      ...(report.reason !== undefined ? { reason: report.reason } : {}),
    });
  }
  return { failureReports, needsRecipe: reply.needsRecipe };
}
