/**
 * GET/POST /apps/:id/test — an Admin sends one SMS as the App, through the
 * App's provider plan or through one chosen provider, to check that its
 * credentials (global, App Credentials or a masking profile) actually work.
 *
 * Dispatch is the same as a Send's (buildDispatchPlan + dispatch), and the
 * result is recorded in the App's history like one, but it is not charged
 * to the Daily Quota. Choosing one provider tries it even when it is off for
 * the App or globally, so a provider can be checked before it is enabled.
 */

import type { Context } from "hono";
import { getAppById, listMaskingProfiles, maskingProfileExists } from "../../db/queries";
import type { Db } from "../../db/queries";
import { errorMessage, log } from "../../shared/log";
import { jobs, messages } from "../../db/schema";
import { buildDispatchPlan } from "../../core/plan";
import { MAX_MESSAGE_LENGTH, MAX_REASON_LENGTH } from "../../shared/constants";
import { PROVIDER_NAMES } from "../../shared/types";
import type { AppEnv, DispatchResultItem, ProviderName } from "../../shared/types";
import { dispatch } from "../../sms/dispatch";
import { isValidPhone } from "../../sms/phone";
import { AppHeader, Kv, NotFoundPage, Panel } from "../components";
import { getAppProviderRows } from "../data";
import type { AppProviderRow } from "../data";
import { readFlash } from "../flash";
import type { Flash } from "../flash";
import { Layout } from "../layout";
import { adminPath, jobPath } from "../paths";
import { PROVIDER_LABELS } from "../provider-order";
import { formStr, parseId } from "../util";

const DEFAULT_MESSAGE = "Test message from SMS Worker.";

interface TestForm {
  /** "" = the App's provider plan, with failover. */
  provider: ProviderName | "";
  /** "" = no masking profile. */
  maskingProfile: string;
  to: string;
  message: string;
}

interface TestOutcome {
  /** Null when the history write failed (the SMS itself was still sent). */
  jobId: string | null;
  result: DispatchResultItem;
  warnings: string[];
}

function isProviderName(value: string): value is ProviderName {
  return (PROVIDER_NAMES as readonly string[]).includes(value);
}

/** Why a provider won't be tried by the App's plan, if it won't. */
function offNote(row: AppProviderRow | undefined): string {
  if (!row) return "";
  if (!row.globallyEnabled) return " (off globally)";
  if (!row.enabled) return " (off for this app)";
  return "";
}

type AppRow = NonNullable<Awaited<ReturnType<typeof getAppById>>>;

async function renderTestSend(
  c: Context<AppEnv>,
  app: AppRow,
  opts: { form: TestForm; outcome?: TestOutcome; flash?: Flash },
): Promise<Response> {
  const db = c.env.db;
  const [providerRows, profiles] = await Promise.all([getAppProviderRows(db, app.id), listMaskingProfiles(db, app.id)]);
  const rowByProvider = new Map(providerRows.map((row) => [row.provider, row]));
  const labels = [...new Set(profiles.map((profile) => profile.label))].sort();
  const { form, outcome, flash } = opts;

  return c.html(
    <Layout title={`Test send · ${app.name}`} active="apps" flash={flash}>
      <AppHeader app={app} tab="test" />

      {outcome ? <OutcomePanel appId={app.id} outcome={outcome} /> : null}

      <Panel title="Send a test SMS">
        {app.isActive ? null : (
          <p class="muted panel-note" style="margin-bottom:16px">
            This app is inactive: its API key is refused, but an admin test send still goes out.
          </p>
        )}
        {c.env.config.fakeSms ? (
          <p class="muted panel-note" style="margin-bottom:16px">
            FAKE_SMS is on: every send is accepted without reaching a provider, so this checks nothing.
          </p>
        ) : null}
        <form method="post" action={adminPath(`/apps/${app.id}/test`)} data-submit-once>
          <div class="form-row">
            <div class="field">
              <label for="test-provider">Provider</label>
              <select class="select" id="test-provider" name="provider">
                <option value="" selected={form.provider === ""}>
                  This app's provider plan (with failover)
                </option>
                {PROVIDER_NAMES.map((provider) => (
                  <option value={provider} selected={form.provider === provider}>
                    {PROVIDER_LABELS[provider]}
                    {offNote(rowByProvider.get(provider))}
                  </option>
                ))}
              </select>
            </div>
            <div class="field">
              <label for="test-masking">Masking profile</label>
              <select class="select" id="test-masking" name="maskingProfile">
                <option value="" selected={form.maskingProfile === ""}>
                  None
                </option>
                {labels.map((label) => (
                  <option value={label} selected={form.maskingProfile === label}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div class="field">
              <label for="test-to">Recipient</label>
              <input
                class="input mono"
                type="tel"
                id="test-to"
                name="to"
                value={form.to}
                placeholder="01XXXXXXXXX"
                pattern="\+?[0-9]{11,14}"
                required
              />
            </div>
          </div>
          <div class="field">
            <label for="test-message">Message</label>
            <textarea class="input" id="test-message" name="message" rows={3} maxlength={MAX_MESSAGE_LENGTH} required>
              {form.message}
            </textarea>
          </div>
          <p class="hint">
            Sends a real SMS with this app's credentials and records it in its history, marked as a test. Not
            counted toward the daily quota or the volume charts, and not visible through the app's API. A single provider is tried even if it is switched off.
          </p>
          <div class="form-actions" style="margin-top:16px">
            <button type="submit" class="btn btn-primary">
              Send test SMS
            </button>
          </div>
        </form>
      </Panel>
    </Layout>,
  );
}

function OutcomePanel({ appId, outcome }: { appId: number; outcome: TestOutcome }) {
  const { result, warnings, jobId } = outcome;
  return (
    <Panel title="Result">
      <div class="test-result">
        <span class={`badge ${result.accepted ? "badge-on" : "badge-off"}`}>{result.accepted ? "Sent" : "Failed"}</span>
        <Kv
          items={[
            { label: "Recipient", value: <span class="mono">{result.to}</span> },
            { label: "Provider", value: result.provider ? (PROVIDER_LABELS[result.provider as ProviderName] ?? result.provider) : "—" },
            ...(result.trackingId ? [{ label: "Tracking ID", value: <span class="mono">{result.trackingId}</span> }] : []),
            ...(result.reason ? [{ label: "Reason", value: result.reason }] : []),
            {
              label: "History",
              value: jobId ? <a href={jobPath(appId, jobId)}>View send</a> : "Not recorded: the history write failed",
            },
          ]}
        />
        {warnings.length > 0 ? (
          <ul class="test-warnings">
            {warnings.map((warning) => (
              <li>{warning}</li>
            ))}
          </ul>
        ) : null}
      </div>
    </Panel>
  );
}

async function loadApp(c: Context<AppEnv>): Promise<AppRow | Response> {
  const id = parseId(c.req.param("id"));
  const app = id === null ? undefined : await getAppById(c.env.db, id);
  return app ?? c.html(<NotFoundPage flash={readFlash(c)} what="App" />, 404);
}

export async function testSendGet(c: Context<AppEnv>): Promise<Response> {
  const app = await loadApp(c);
  if (app instanceof Response) return app;
  return renderTestSend(c, app, {
    form: { provider: "", maskingProfile: "", to: "", message: DEFAULT_MESSAGE },
    flash: readFlash(c),
  });
}

export async function testSendPost(c: Context<AppEnv>): Promise<Response> {
  const app = await loadApp(c);
  if (app instanceof Response) return app;
  const db = c.env.db;

  const body = await c.req.parseBody();
  const providerRaw = formStr(body.provider);
  const form: TestForm = {
    provider: isProviderName(providerRaw) ? providerRaw : "",
    maskingProfile: formStr(body.maskingProfile),
    to: formStr(body.to),
    // Browsers submit textarea line breaks as CRLF but count them as one
    // character against maxlength; send what the admin typed.
    message: typeof body.message === "string" ? body.message.replace(/\r\n?/g, "\n") : "",
  };
  const invalid = (message: string) => renderTestSend(c, app, { form, flash: { type: "error", message } });

  if (providerRaw !== "" && !isProviderName(providerRaw)) return invalid("Unknown provider.");
  if (!isValidPhone(form.to)) return invalid("Recipient must be 11-14 digits, optionally starting with +.");
  if (form.message.trim().length === 0 || form.message.length > MAX_MESSAGE_LENGTH) {
    return invalid(`Message must be 1-${MAX_MESSAGE_LENGTH} characters.`);
  }
  if (form.maskingProfile !== "" && !(await maskingProfileExists(db, app.id, form.maskingProfile))) {
    return invalid(`Unknown masking profile "${form.maskingProfile}".`);
  }

  const { entries, warnings } = await buildDispatchPlan(c.env, app.id, form.maskingProfile || undefined, {
    only: form.provider || undefined,
  });
  const [result] = await dispatch(entries, { kind: "uniform", message: form.message, recipients: [form.to] });
  if (!result) throw new Error("dispatch returned no result for one recipient");

  // The SMS has gone out: a failed history write must not turn into an
  // error page, which would invite a retry and a second SMS.
  let jobId: string | null = null;
  try {
    jobId = recordTestSend(db, app.id, form, result);
  } catch (err) {
    log("error", "test_send_history_write_failed", { appId: app.id, error: errorMessage(err) });
  }

  return renderTestSend(c, app, { form, outcome: { jobId, result, warnings } });
}

/** Records a test send like a Send (src/api/sms.ts): one jobs row and its
 *  message, in one transaction. Synchronous: the page links to the job. */
/** Recorded like a Send (src/api/sms.ts), but marked as a test send
 *  (`origin: "test"`): hidden from the App's API and the charts. */
function recordTestSend(db: Db, appId: number, form: TestForm, result: DispatchResultItem): string {
  const jobId = crypto.randomUUID();
  const ts = Math.floor(Date.now() / 1000);
  db.transaction((tx) => {
    tx.insert(jobs)
      .values({
        id: jobId,
        appId,
        kind: "sync",
        origin: "test",
        status: result.accepted ? "completed" : "completed_with_errors",
        body: form.message,
        templateId: null,
        maskingProfile: form.maskingProfile || null,
        total: 1,
        sent: result.accepted ? 1 : 0,
        failed: result.accepted ? 0 : 1,
        chunkCount: 0,
        chunksDone: 0,
        completedAt: ts,
        createdAt: ts,
      })
      .run();
    tx.insert(messages)
      .values({
        jobId,
        appId,
        recipient: form.to,
        body: null,
        provider: result.provider,
        status: result.accepted ? "sent" : "failed",
        reason: result.reason ? result.reason.slice(0, MAX_REASON_LENGTH) : null,
        trackingId: result.trackingId ?? null,
        createdAt: ts,
      })
      .run();
  });
  return jobId;
}
