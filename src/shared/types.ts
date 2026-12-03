/**
 * Shared contracts. Vocabulary follows CONTEXT.md; every module codes against
 * these types, so changes here ripple everywhere — extend, don't reshape.
 */

import type { RequestEnv } from "../services";

export const PROVIDER_NAMES = ["bulksmsbd", "mimsms", "whiteinfobd"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

/**
 * Why one provider attempt did not accept a recipient (CONTEXT.md "Failure
 * kind"):
 *  - "transport": no definitive answer — network error, timeout, 5xx/408/429,
 *    unparseable body. The SMS may or may not have gone out.
 *  - "provider": the provider answered but refused for a reason on its side
 *    (credentials, balance, sender config, a batch rejection it doesn't
 *    attribute to a recipient). Not sent.
 *  - "recipient": the provider rejected this recipient specifically (e.g. an
 *    invalid number). Not sent, and retrying through it won't help.
 */
export type FailureKind = "transport" | "provider" | "recipient";

/** Per-recipient outcome of one provider attempt (ported from acadion). */
export interface SmsSendOutcome {
  accepted: boolean;
  reason?: string;
  /** Provider's own id for the accepted message, when it reports one. */
  trackingId?: string;
  /** Set on every declined outcome an adapter produces. */
  failure?: FailureKind;
}

export interface SmsDynamicMessage {
  to: string;
  message: string;
}

/**
 * Credentials a provider adapter dispatches with. Resolved per request:
 * masking profile (named by the request) → App Credentials → global provider
 * settings, field by field (API keys encrypted at rest at every level).
 */
export interface ProviderCredentials {
  apiKey: string;
  /** bulksmsbd: numeric sender id. whiteinfobd: approved sender id (masking or non-masking). */
  senderId?: string;
  /** mimsms only. */
  username?: string;
  /** mimsms only. */
  senderName?: string;
}

/** Transport adapter for one SMS gateway. Stateless; creds via constructor. */
export interface ISmsProvider {
  readonly name: ProviderName | "fake";
  /** One body, many recipients. Returns one outcome per recipient, in order. */
  send(recipients: string[], message: string): Promise<SmsSendOutcome[]>;
  /** Per-recipient bodies. Returns one outcome per message, in order. */
  sendDynamic(messages: SmsDynamicMessage[]): Promise<SmsSendOutcome[]>;
}

/** A provider plus the credentials to use for this dispatch, in priority order. */
export interface DispatchPlanEntry {
  provider: ISmsProvider;
  /** Circuit-breaker key (health.ts): the provider name plus a short,
   *  non-reversible fingerprint of the account's API key, so one App's
   *  failing account does not demote the provider for every App. Absent
   *  (FakeSms), the provider name is the key. */
  healthKey?: string;
}

export interface DispatchResultItem extends SmsSendOutcome {
  to: string;
  /** Which provider finally accepted (or null when every provider declined). */
  provider: ProviderName | "fake" | null;
  /** A later attempt could still succeed: some provider failed this
   *  recipient for a transport or provider-side reason rather than rejecting
   *  the recipient itself. Always false when accepted. */
  retryable: boolean;
}

/** Input to the failover dispatch loop: uniform or per-recipient bodies. */
export type DispatchInput =
  | { kind: "uniform"; message: string; recipients: string[] }
  | { kind: "dynamic"; messages: SmsDynamicMessage[] };

/** One recipient inside a job payload / send request. */
export interface JobRecipient {
  to: string;
  /** Pre-rendered per-recipient body (dynamic sends). */
  message?: string;
  /** Template variables, used when the job references a template. */
  vars?: Record<string, string>;
}

/** Job-level fields every chunk of a Job's payload carries. */
export interface JobPayloadHeader {
  jobId: string;
  appId: number;
  /** Request-level body, used for any recipient without its own message
   *  when no template is referenced. */
  message?: string;
  templateId?: number;
  /** Template body as it was when the Job was accepted, so later edits or
   *  deletes never change an in-flight Job. */
  templateBody?: string;
  /** Masking profile label; resolved per provider at dispatch time. */
  maskingProfile?: string;
  /** Only dispatch through providers that have the masking profile. */
  maskingStrict?: boolean;
}

/** One Chunk's payload as stored in job_chunk_payloads: self-contained, so
 *  running a round reads only its own row (ADR 0005, 0007). */
export interface ChunkPayload extends JobPayloadHeader {
  chunkIndex: number;
  recipients: JobRecipient[];
}

export type MessageStatus = "sent" | "failed";
export type JobStatus =
  | "queued"
  | "running"
  | "completed"
  | "completed_with_errors"
  | "failed";

/** App identity attached to authenticated API requests. */
export interface AuthedApp {
  id: number;
  name: string;
  isActive: boolean;
  /** Max recipients per UTC day; null/absent = unlimited. */
  dailyQuota?: number | null;
}

/** Hono context bindings shared by all routes. */
export type AppEnv = {
  Bindings: RequestEnv;
  Variables: {
    app: AuthedApp;
    adminId: number;
  };
};
