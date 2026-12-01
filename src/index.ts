import * as core from "@actions/core";
import pkg from "../package.json";

// ── Timing constants ──────────────────────────────────────────
// The whole budget, trigger included, is the timeout-minutes input (default 30).
const DEFAULT_TIMEOUT_MINUTES = 30;
const MAX_TIMEOUT_MINUTES = 360;              // GitHub's own limit on one job
const INITIAL_POLL_MS = 10 * 1000;            // first sleep before poll 1
const MAX_POLL_MS = 60 * 1000;                // backoff cap
const TRIGGER_TIMEOUT_MS = 30 * 1000;         // POST /api/runs timeout
const POLL_TIMEOUT_MS = 15 * 1000;            // GET /api/runs/<id> timeout
// Every sleep and every request timeout is clamped to what is left of the
// budget, and the deadline is rechecked before every request.

// ── Admission-busy retry (POST /api/runs answering 503 admission_busy) ──
// OKShip answers 503 { error: "admission_busy" } with Retry-After when another
// run for the same organisation holds the admission lock. It is raised only from
// the admission transaction, which rolls back, so no run was created and the
// identical request is safe to repeat. NO OTHER POST FAILURE IS RETRIED: a POST
// the server accepted but whose answer was lost would create a duplicate run.
const ADMISSION_BUSY_CODE = "admission_busy";
const ADMISSION_BUSY_MAX_RETRIES = 3;
const ADMISSION_BUSY_MAX_WAIT_MS = 60 * 1000;      // cap on any one Retry-After
const ADMISSION_BUSY_DEFAULT_WAIT_MS = 5 * 1000;   // when Retry-After is absent or unreadable

// Production OKShip. Run links and the API share this origin.
const DEFAULT_API_BASE = "https://okship.dev";

const USER_AGENT = `okship-run-action/${pkg.version}`;

// OKShip owner ruling 129: a run whose POST carries X-OKShip-Source with EXACTLY
// this value (no trimming, no case folding) is recorded as started from GitHub
// Actions, and the dashboard's Actor column says so (app/api/runs/route.ts in the
// OKShip repo). Sent on every request, the poll included, so every request this
// action makes says where it came from.
const SOURCE_HEADER = "X-OKShip-Source";
const SOURCE_VALUE = "github-actions";

// ── Wire types ────────────────────────────────────────────────
// Every value of OKShip's OverallOutcome enum (prisma/schema.prisma).
const VERDICTS = ["pass", "fail", "ambiguous", "mixed"] as const;
type Verdict = (typeof VERDICTS)[number];

function isVerdict(value: unknown): value is Verdict {
  return typeof value === "string" && (VERDICTS as readonly string[]).includes(value);
}

interface TriggerResponse {
  run_id: string;
  status: string;
  scenario_count: number;
  uses_byok: boolean;
  overage_units: number;
  warning?: string;
}

// GET /api/runs/<id>, OKShip's REST read API (lib/api-read/handlers.ts in the
// OKShip repo). Every field is a { value, provenance } fact; only the ones the
// action reads are typed here. overall_result and scenarios are ABSENT, not
// null, for a run whose verdict OKShip is withholding (held or quarantined):
// the missing key is the only signal, and it names neither state.
interface Fact<T> {
  value: T;
}

interface ReadRun {
  status: Fact<string>;
  overall_result?: Fact<string | null>;
  scenarios?: Array<{ label?: Fact<string>; result: Fact<string> }>;
}

const TERMINAL_STATUSES = new Set(["complete", "failed", "cancelled"]);

// OKShip run ids are Postgres uuids (gen_random_uuid). The trigger answer's run_id
// is checked against this BEFORE it is logged, written to an output or put in a
// URL (ruling R138): a malformed answer could carry anything, the API key
// included, and GITHUB_OUTPUT is not masked.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A scenario's own verdict (OKShip's Outcome enum).
const OUTCOMES = ["pass", "fail", "ambiguous"] as const;

// ── Secret redaction ──────────────────────────────────────────
// The API key is registered with core.setSecret as soon as it is read, so the
// runner masks it in the job log. That is not enough on its own: a key with an
// internal newline is masked line by line at best, and an error thrown while
// building the request (fetch's header validation) quotes the raw value. So
// every message this action logs passes through redact() as well.
const secrets: string[] = [];

function addSecret(value: string): void {
  if (!value) return;
  core.setSecret(value);
  const forms = new Set<string>([value, JSON.stringify(value).slice(1, -1)]);
  // Split on any run of CR and/or LF: a lone CR separates pieces too.
  for (const line of value.split(/[\r\n]+/)) {
    if (line.trim().length >= 4) forms.add(line);
  }
  // Longest first, so a whole key is replaced before any of its lines.
  secrets.push(...[...forms].sort((a, b) => b.length - a.length));
}

function redact(message: string): string {
  let out = message;
  for (const s of secrets) out = out.split(s).join("***");
  return out;
}

const log = {
  info: (message: string) => core.info(redact(message)),
  warning: (message: string) => core.warning(redact(message)),
  fail: (message: string) => core.setFailed(redact(message)),
};

// ── HTTP error ────────────────────────────────────────────────
class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    public readonly retryAfter: string | null,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

// ── HTTP helpers ──────────────────────────────────────────────
async function postJson<T>(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    const parsed = text ? safeParseJson(text) : null;
    if (!res.ok) {
      throw new HttpError(
        res.status,
        parsed,
        res.headers.get("retry-after"),
        `POST ${url} returned ${res.status}: ${describeBody(parsed)}`,
      );
    }
    return parsed as T;
  } finally {
    clearTimeout(timer);
  }
}

async function getJson<T>(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    const text = await res.text();
    const parsed = text ? safeParseJson(text) : null;
    if (!res.ok) {
      throw new HttpError(
        res.status,
        parsed,
        res.headers.get("retry-after"),
        `GET ${url} returned ${res.status}: ${describeBody(parsed)}`,
      );
    }
    return parsed as T;
  } finally {
    clearTimeout(timer);
  }
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function describeBody(body: unknown): string {
  if (body && typeof body === "object" && "error" in body) {
    const err = (body as { error: unknown }).error;
    return typeof err === "string" ? err : JSON.stringify(body);
  }
  return typeof body === "string" ? body : JSON.stringify(body ?? null);
}

function isAdmissionBusy(err: unknown): err is HttpError {
  return (
    err instanceof HttpError &&
    err.status === 503 &&
    typeof err.body === "object" &&
    err.body !== null &&
    (err.body as { error?: unknown }).error === ADMISSION_BUSY_CODE
  );
}

// Retry-After is either delay-seconds or an HTTP-date (RFC 9110 §10.2.3).
function retryAfterMs(header: string | null): number {
  if (header !== null) {
    const trimmed = header.trim();
    if (/^\d+$/.test(trimmed)) {
      return Math.min(Number(trimmed) * 1000, ADMISSION_BUSY_MAX_WAIT_MS);
    }
    const at = Date.parse(trimmed);
    if (!Number.isNaN(at)) {
      return Math.min(Math.max(0, at - Date.now()), ADMISSION_BUSY_MAX_WAIT_MS);
    }
  }
  return ADMISSION_BUSY_DEFAULT_WAIT_MS;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class BudgetExhausted extends Error {
  constructor(minutes: number) {
    super(`The ${minutes}-minute budget ran out before OKShip accepted the run.`);
    this.name = "BudgetExhausted";
  }
}

// POST /api/runs, retried ONLY on 503 admission_busy (see the constants above).
async function triggerRun(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  deadline: number,
  minutes: number,
): Promise<TriggerResponse> {
  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new BudgetExhausted(minutes);
    try {
      return await postJson<TriggerResponse>(
        url,
        body,
        headers,
        Math.min(TRIGGER_TIMEOUT_MS, remaining),
      );
    } catch (err) {
      if (!isAdmissionBusy(err) || attempt >= ADMISSION_BUSY_MAX_RETRIES) throw err;
      const waitMs = retryAfterMs(err.retryAfter);
      if (Date.now() + waitMs >= deadline) throw err;
      log.info(
        `OKShip is busy starting another run for this organisation (503 admission_busy). ` +
          `Retry ${attempt + 1} of ${ADMISSION_BUSY_MAX_RETRIES} in ${Math.ceil(waitMs / 1000)}s.`,
      );
      await sleep(waitMs);
    }
  }
}

// ── Inputs ────────────────────────────────────────────────────
class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

// "true" or "false" (any case), or empty for the default. Anything else is
// refused BEFORE the run is started, so a typo never silently picks a mode.
function booleanInput(name: string, fallback: boolean): boolean {
  const raw = core.getInput(name).trim();
  if (raw === "") return fallback;
  if (/^true$/i.test(raw)) return true;
  if (/^false$/i.test(raw)) return false;
  throw new InputError(`The ${name} input must be true or false, not '${raw}'. No run was started.`);
}

function timeoutMinutesInput(): number {
  const raw = core.getInput("timeout-minutes").trim();
  if (raw === "") return DEFAULT_TIMEOUT_MINUTES;
  const n = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= 1 && n <= MAX_TIMEOUT_MINUTES)) {
    throw new InputError(
      `The timeout-minutes input must be a whole number from 1 to ${MAX_TIMEOUT_MINUTES}, not '${raw}'. No run was started.`,
    );
  }
  return n;
}

// ── Main ──────────────────────────────────────────────────────
async function run(): Promise<void> {
  const startedAt = Date.now();

  // Input names are hyphenated throughout (s140 owner ruling, before the first
  // tag). The old underscore names are NOT read: no tag ever shipped them.
  const apiKey = core.getInput("api-key", { required: true });
  addSecret(apiKey);
  const appId = core.getInput("app-id", { required: true });
  const scenariosRaw = core.getInput("scenarios");
  const group = core.getInput("group");
  // OPT-IN (OKShip ruling 123 / C1): off, the step only starts the run.
  const wait = booleanInput("wait", false);
  const failOnNotSure = booleanInput("fail-on-not-sure", false);
  const timeoutMinutes = timeoutMinutesInput();
  const apiBaseRaw = core.getInput("okship-api-base") || DEFAULT_API_BASE;
  const apiBase = apiBaseRaw.replace(/\/+$/, "");
  const deadline = startedAt + timeoutMinutes * 60 * 1000;

  const triggerBody: Record<string, unknown> = { app_id: appId };
  if (scenariosRaw) {
    triggerBody.scenario_ids = scenariosRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  // Passed through as the group's NAME (OKShip owner ruling 152). OKShip resolves it
  // to the group's current scenarios when the run starts, and refuses a request that
  // also names scenarios (400 scenarios_conflict), so the action does not
  // second-guess either rule.
  if (group) {
    triggerBody.group = group;
  }

  const requestHeaders = {
    "X-API-Key": apiKey,
    "User-Agent": USER_AGENT,
    [SOURCE_HEADER]: SOURCE_VALUE,
  };

  const trigger = await triggerRun(
    `${apiBase}/api/runs`,
    triggerBody,
    requestHeaders,
    deadline,
    timeoutMinutes,
  );

  // The refusal never quotes the value (R138).
  if (typeof trigger?.run_id !== "string" || !UUID_PATTERN.test(trigger.run_id)) {
    log.fail(
      `OKShip's answer has no run ID this version of the action recognises. ` +
        `A run may have started: check the OKShip dashboard. Update okship-dev/run-action.`,
    );
    return;
  }

  const runUrl = `${apiBase}/dashboard/runs/${trigger.run_id}`;
  core.setOutput("run_id", trigger.run_id);
  core.setOutput("run_url", runUrl);

  // Fails the job whatever wait says (ruling R137): the run exists but nothing
  // will check it.
  if (trigger.warning === "run_created_but_enqueue_failed") {
    log.fail("OKShip couldn't start this run because of a problem on our side. Nothing was checked.");
    return;
  }

  if (!wait) {
    log.info(`Run ${trigger.run_id} started. Not waiting for the result (wait is off). Run: ${runUrl}`);
    return;
  }

  log.info(`Run ${trigger.run_id} started. Waiting up to ${timeoutMinutes} minutes for the result...`);
  let nextDelayMs = INITIAL_POLL_MS;

  for (;;) {
    let remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(nextDelayMs, remaining));

    remaining = deadline - Date.now();
    if (remaining <= 0) break;

    let read: ReadRun;
    try {
      read = await getJson<ReadRun>(
        `${apiBase}/api/runs/${trigger.run_id}`,
        requestHeaders,
        Math.min(POLL_TIMEOUT_MS, remaining),
      );
    } catch (err) {
      const refusal = readRefusal(err, apiBase, trigger.run_id);
      if (refusal !== null) {
        log.fail(refusal);
        return;
      }
      log.info(
        `Poll attempt failed (${err instanceof Error ? err.message : String(err)}); retrying.`,
      );
      nextDelayMs = Math.min(nextDelayMs * 2, MAX_POLL_MS);
      continue;
    }

    const status = read?.status?.value;
    if (typeof status !== "string") {
      log.fail(
        `OKShip's answer for run ${trigger.run_id} has no status, which this version of the action does not recognise. ` +
          `Update okship-dev/run-action. Run: ${runUrl}`,
      );
      return;
    }
    if (TERMINAL_STATUSES.has(status)) {
      reportFinished(trigger.run_id, runUrl, read, failOnNotSure);
      return;
    }

    log.info(`Run ${trigger.run_id} status: ${status}. Continuing poll.`);
    nextDelayMs = Math.min(nextDelayMs * 2, MAX_POLL_MS);
  }

  // A timeout ALWAYS fails the job (ruling C1), whatever fail-on-not-sure says.
  log.fail(`No answer from OKShip within ${timeoutMinutes} minutes. The run keeps going: ${runUrl}`);
}

// A poll answer that ends the wait at once, or null for one worth retrying
// (5xx, 429, a dropped connection, a timed-out request).
function readRefusal(err: unknown, apiBase: string, runId: string): string | null {
  if (!(err instanceof HttpError)) return null;
  if (err.status >= 500 || err.status === 429) return null;
  const code =
    typeof err.body === "object" && err.body !== null
      ? (err.body as { error?: unknown }).error
      : undefined;
  if (err.status === 404) {
    // OKShip's run_not_found carries a body. With API_READ_ENABLED off the
    // route answers 404 with an EMPTY body, before authentication, as if it did
    // not exist; any other 404 (an HTML page from an older deployment) means
    // the same: there is no read API to wait on.
    if (code === "run_not_found") return `Run ${runId} not found during poll.`;
    return `Waiting for the result needs OKShip's read API, which is off on ${apiBase}. The run was started; turn wait off, or ask OKShip to turn the read API on.`;
  }
  const message =
    typeof err.body === "object" && err.body !== null
      ? (err.body as { message?: unknown }).message
      : undefined;
  const why = typeof code === "string" ? code : String(err.status);
  return `OKShip refused to read the run (${why})${typeof message === "string" ? `: ${message}` : "."} The run was started; waiting for its result needs a key with the Read scope.`;
}

// A finished run (status complete, failed or cancelled).
//
// THE VERDICT IS READ FROM THE SCENARIOS, NOT FROM overall_result. OKShip's
// overall_result is the one outcome every scenario shares and otherwise "mixed",
// so a run with 36 passes and one fail is "mixed". The rule (ruling C1):
//   - any scenario fail                  -> the job fails, WHATEVER THE RUN STATUS
//                                           (ruling R136: a cancelled or failed run
//                                           can still carry a fail);
//   - otherwise any scenario not sure    -> a warning, or a failure with fail-on-not-sure;
//   - otherwise every scenario passed    -> the job passes.
// NO VERDICT AT ALL is treated like not sure (OKShip plan s139, R123.4): a run
// that failed or was cancelled before it could check, a withheld run (held or
// quarantined: the scenarios key is absent), and a complete run with no results.
function reportFinished(runId: string, runUrl: string, read: ReadRun, failOnNotSure: boolean): void {
  const overall = read.overall_result?.value;
  if (overall != null) {
    if (!isVerdict(overall)) {
      log.fail(
        `Run ${runId} finished with verdict '${overall}', which this version of the action does not recognise. ` +
          `Update okship-dev/run-action. Run: ${runUrl}`,
      );
      return;
    }
    core.setOutput("verdict", overall);
  }

  const noVerdict = (message: string) => (failOnNotSure ? log.fail(message) : log.warning(message));
  const status = read.status.value;

  if (status !== "complete") {
    // R136: a fail fails the job before not-sure handling is considered.
    if (Array.isArray(read.scenarios) && reportFailed(read.scenarios, runUrl)) return;
    noVerdict(`OKShip couldn't finish this run (${status}), so there is no result. Run: ${runUrl}`);
    return;
  }
  if (!Array.isArray(read.scenarios)) {
    noVerdict(`OKShip is withholding this run's result. Open the run to see why: ${runUrl}`);
    return;
  }
  if (read.scenarios.length === 0) {
    noVerdict(`This run finished with no scenario results. Run: ${runUrl}`);
    return;
  }

  const total = read.scenarios.length;
  const named = (outcome: string) =>
    read.scenarios!
      .filter((sc) => sc.result?.value === outcome)
      .map((sc) => sc.label?.value ?? "(no label)");
  const unknown = read.scenarios
    .map((sc) => sc.result?.value)
    .filter((v) => !(OUTCOMES as readonly unknown[]).includes(v));
  if (unknown.length > 0) {
    log.fail(
      `Run ${runId} has a scenario result '${String(unknown[0])}', which this version of the action does not recognise. ` +
        `Update okship-dev/run-action. Run: ${runUrl}`,
    );
    return;
  }

  if (reportFailed(read.scenarios, runUrl)) return;
  const unsure = named("ambiguous");
  if (unsure.length > 0) {
    log.info(`Not sure: ${unsure.join(", ")}`);
    noVerdict(`${unsure.length} of ${total} scenarios came back not sure. Run: ${runUrl}`);
    return;
  }
  log.info(`All ${total} scenarios worked. Run: ${runUrl}`);
}

// Fails the job if any scenario's result is fail, naming them; true if it did.
function reportFailed(scenarios: NonNullable<ReadRun["scenarios"]>, runUrl: string): boolean {
  const named = (outcome: string) =>
    scenarios.filter((sc) => sc.result?.value === outcome).map((sc) => sc.label?.value ?? "(no label)");
  const failed = named("fail");
  if (failed.length === 0) return false;
  const unsure = named("ambiguous");
  log.info(`Didn't work: ${failed.join(", ")}`);
  if (unsure.length > 0) log.info(`Not sure: ${unsure.join(", ")}`);
  log.fail(`${failed.length} of ${scenarios.length} scenarios didn't work. Run: ${runUrl}`);
  return true;
}

run().catch((err) => {
  log.fail(err instanceof Error ? err.message : String(err));
});
