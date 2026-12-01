// Local tests for the BUILT action (dist/index.js), run as a child process the
// way the Actions runner runs it: inputs as INPUT_* env vars, outputs written to
// the file named by GITHUB_OUTPUT. A small mock HTTP server stands in for
// OKShip. Real timings and no test-only switches in the action; the one test
// that needs a 30-minute budget to pass quickly preloads test/fast-clock.cjs.
// The cases run concurrently, so the suite takes about as long as its slowest
// case (the 60-second Retry-After cap).
//
//   pnpm test           (after pnpm build)
//
// Each case prints one PASS/FAIL line.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, "..", "dist", "index.js");
const RECORDER = path.join(here, "fetch-recorder.cjs");
const FAST_CLOCK = path.join(here, "fast-clock.cjs");
const API_KEY = "ok_live_TESTKEY_never_printed_0123456789";
const APP_ID = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "22222222-2222-4222-8222-222222222222";

const accepted = { run_id: RUN_ID, status: "pending", scenario_count: 2, uses_byok: true, overage_units: 0 };

// A mock OKShip. `script.post` and `script.poll` are arrays of responses served
// in order (the last one repeats). `{ drop: true }` destroys the connection
// after the request body has been received, with no response. Every request is
// recorded with its arrival time.
async function mockOkship(script) {
  const requests = [];
  let posts = 0;
  let polls = 0;
  const server = http.createServer((req, res) => {
    const at = Date.now();
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body, at });
      let r;
      if (req.method === "POST" && req.url === "/api/runs") {
        r = script.post[Math.min(posts++, script.post.length - 1)];
      } else if (req.method === "GET" && req.url === `/api/runs/${RUN_ID}`) {
        // A function poll is called with the action's own elapsed time, from
        // the x-fake-elapsed header test/fast-clock.cjs adds.
        r =
          typeof script.poll === "function"
            ? script.poll(Number(req.headers["x-fake-elapsed"]))
            : script.poll[Math.min(polls++, script.poll.length - 1)];
      } else {
        r = { status: 404, body: { error: "not_found" } };
      }
      if (r.drop) {
        req.socket.destroy();
        return;
      }
      // `raw` is sent verbatim (null = an empty body, as OKShip's read API
      // answers when API_READ_ENABLED is off); otherwise `body` as JSON.
      const answer = () => {
        if (res.destroyed) return;
        if ("raw" in r) {
          res.writeHead(r.status, r.headers ?? {});
          res.end(r.raw ?? undefined);
          return;
        }
        res.writeHead(r.status, { "content-type": "application/json", ...(r.headers ?? {}) });
        res.end(JSON.stringify(r.body));
      };
      // delayMs is REAL milliseconds.
      if (r.delayMs) setTimeout(answer, r.delayMs);
      else answer();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const posted = () => requests.filter((q) => q.method === "POST");
  const close = () =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    });
  return { base, requests, posted, close };
}

function runAction({ base, apiKey = API_KEY, extraEnv = {}, nodeArgs = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okship-run-action-"));
  const outputFile = path.join(dir, "output");
  fs.writeFileSync(outputFile, "");
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot ?? "",
    GITHUB_OUTPUT: outputFile,
    // The runner passes input "api-key" as INPUT_API-KEY: it upper-cases the name
    // and replaces spaces only, so a hyphen stays a hyphen.
    "INPUT_API-KEY": apiKey,
    "INPUT_APP-ID": APP_ID,
    INPUT_WAIT: "true",
    ...(base ? { "INPUT_OKSHIP-API-BASE": base } : {}),
    ...extraEnv,
  };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...nodeArgs, DIST], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => {
      const outputs = {};
      const outputText = fs.readFileSync(outputFile, "utf8");
      const re = /^(\w+)<<(\S+)\r?\n([\s\S]*?)\r?\n\2$/gm;
      for (const m of outputText.matchAll(re)) outputs[m[1]] = m[3];
      fs.rmSync(dir, { recursive: true, force: true });
      resolve({ code, stdout: stdout + stderr, stdoutOnly: stdout, stderr, outputText, outputs });
    });
  });
}

// One PASS/FAIL line per case.
function check(name, fn) {
  return test(name, async () => {
    try {
      await fn();
      console.log(`[test] PASS ${name}`);
    } catch (err) {
      console.log(`[test] FAIL ${name}`);
      throw err;
    }
  });
}

// The key must appear nowhere: not in stdout, stderr, or the outputs file. The
// only exception is the runner's own `::add-mask::` command, which is how
// core.setSecret registers the value for masking (the runner consumes that
// line; it never reaches the job log). Checked in every form a log line could
// carry it: raw, as the workflow-command escaping writes it (%0A, %0D, %25),
// and line by line.
function assertNoKey(r, key = API_KEY) {
  const forms = new Set([
    key,
    key.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A"),
    ...key.split(/[\r\n]+/).filter((l) => l.length >= 4),
  ]);
  const streams = {
    stdout: r.stdoutOnly.split(/\r?\n/).filter((l) => !l.startsWith("::add-mask::")).join("\n"),
    stderr: r.stderr,
    outputs: r.outputText,
  };
  for (const [where, text] of Object.entries(streams)) {
    for (const f of forms) {
      assert.ok(!text.includes(f), `the API key (form ${JSON.stringify(f)}) appeared in ${where}`);
    }
  }
}

// The REST read API's run (AgentRun): every field a { value, provenance } fact.
const fact = (value, provenance = "runner") => ({ value, provenance });
const readRun = (status, extra = {}) => ({ status: 200, body: { id: fact(RUN_ID), status: fact(status), ...extra } });
const inFlightRun = (status = "pass1_running") => readRun(status);
// A finished run with these scenario outcomes. overall_result is the one value
// they share, otherwise "mixed", as OKShip computes it.
const finished = (...outcomes) =>
  readRun("complete", {
    overall_result: fact(outcomes.every((o) => o === outcomes[0]) ? outcomes[0] : "mixed", "model"),
    scenarios: outcomes.map((o, i) => ({ label: fact(`Scenario ${i + 1}`, "customer"), result: fact(o, "model") })),
  });


describe("okship run-action", { concurrency: true }, () => {
  // ── The waiting mode (OKShip ruling C1) ──
  // One helper: start, poll once (or as scripted), and return the result.
  async function waitRun(poll, extraEnv = {}) {
    const ok = await mockOkship({ post: [{ status: 202, body: accepted }], poll });
    try {
      const r = await runAction({ base: ok.base, extraEnv });
      return { r, ok, gets: ok.requests.filter((q) => q.method === "GET") };
    } finally {
      await ok.close();
    }
  }

  check("PASS: every scenario worked -> exit 0, verdict pass, the poll reads GET /api/runs/<id> with the key", async () => {
    const { r, gets } = await waitRun([inFlightRun(), finished("pass", "pass")]);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.outputs.verdict, "pass");
    assert.equal(r.outputs.run_id, RUN_ID);
    assert.match(r.outputs.run_url, new RegExp(`^http://127\\.0\\.0\\.1:\\d+/dashboard/runs/${RUN_ID}$`));
    assert.match(r.stdout, /All 2 scenarios worked\. Run: http/);
    assert.doesNotMatch(r.stdout, /::(warning|error)::/);
    assert.equal(gets.length, 2);
    for (const g of gets) {
      assert.equal(g.url, `/api/runs/${RUN_ID}`);
      assert.equal(g.headers["x-api-key"], API_KEY, "the poll did not send the action's own key");
    }
    assert.match(r.stdoutOnly, /^::add-mask::/m, "core.setSecret was not called");
    assertNoKey(r);
  });

  check("FAIL: one scenario didn't work (overall mixed) -> the job fails, naming it", async () => {
    const { r } = await waitRun([finished("pass", "fail", "ambiguous")]);
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.outputs.verdict, "mixed");
    assert.match(r.stdout, /Didn't work: Scenario 2/);
    assert.match(r.stdout, /Not sure: Scenario 3/);
    assert.match(r.stdout, /::error::1 of 3 scenarios didn't work\. Run: http/);
    assertNoKey(r);
  });

  check("FAIL: a fail fails the job even with fail-on-not-sure false", async () => {
    const { r } = await waitRun([finished("fail", "fail")], { "INPUT_FAIL-ON-NOT-SURE": "false" });
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.outputs.verdict, "fail");
    assert.match(r.stdout, /::error::2 of 2 scenarios didn't work/);
  });

  check("NOT SURE: default -> a warning, and the job passes", async () => {
    const { r } = await waitRun([finished("pass", "ambiguous")]);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.outputs.verdict, "mixed");
    assert.match(r.stdout, /::warning::1 of 2 scenarios came back not sure\. Run: http/);
    assert.doesNotMatch(r.stdout, /::error::/);
  });

  check("NOT SURE: fail-on-not-sure true -> the job fails", async () => {
    const { r } = await waitRun([finished("ambiguous", "ambiguous")], { "INPUT_FAIL-ON-NOT-SURE": "true" });
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.outputs.verdict, "ambiguous");
    assert.match(r.stdout, /::error::2 of 2 scenarios came back not sure/);
  });

  for (const [label, poll] of [
    ["withheld (scenarios and overall_result absent)", readRun("complete")],
    ["failed before a result", readRun("failed", { overall_result: fact(null, "model") })],
    ["cancelled", readRun("cancelled", { overall_result: fact(null, "model") })],
    ["complete with no scenario results", readRun("complete", { overall_result: fact(null, "model"), scenarios: [] })],
  ]) {
    check(`NO RESULT, ${label}: a warning and exit 0 by default; exit 1 with fail-on-not-sure`, async () => {
      const off = await waitRun([poll]);
      assert.equal(off.r.code, 0, off.r.stdout);
      assert.equal(off.r.outputs.verdict, undefined);
      assert.match(off.r.stdout, /::warning::/);
      assert.doesNotMatch(off.r.stdout, /::error::/);
      const on = await waitRun([poll], { "INPUT_FAIL-ON-NOT-SURE": "true" });
      assert.equal(on.r.code, 1, on.r.stdout);
      assert.match(on.r.stdout, /::error::/);
    });
  }

  check("withheld run: the message names neither held nor quarantined", async () => {
    const { r } = await waitRun([inFlightRun("pass2_running"), readRun("complete")]);
    assert.match(r.stdout, /::warning::OKShip is withholding this run's result\. Open the run to see why: http/);
    assert.doesNotMatch(r.stdout, /held|quarantin/i);
  });

  check("an unrecognised scenario result fails the job", async () => {
    const { r } = await waitRun([finished("pass", "skipped")]);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stdout, /::error::Run .* has a scenario result 'skipped', which this version of the action does not recognise/);
  });

  for (const [label, poll] of [
    ["an empty body (API_READ_ENABLED off)", { status: 404, raw: null }],
    ["an HTML page", { status: 404, raw: "<!DOCTYPE html><title>404</title>", headers: { "content-type": "text/html" } }],
  ]) {
    check(`READ API OFF, 404 with ${label}: fails at once with the read-API message, one poll, no retries`, async () => {
      const { r, gets } = await waitRun([poll]);
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stdout, /::error::Waiting for the result needs OKShip's read API, which is off on http/);
      assert.equal(gets.length, 1, `polled ${gets.length} times`);
      assert.equal(r.outputs.run_id, RUN_ID, "run_id must be set: the run was started");
      assertNoKey(r);
    });
  }

  check("a key without the Read scope (403 insufficient_scope) fails at once, quoting OKShip's message", async () => {
    const { r, gets } = await waitRun([
      { status: 403, body: { error: "insufficient_scope", required: "read", granted: ["run"], message: "This key can't read." } },
    ]);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stdout, /::error::OKShip refused to read the run \(insufficient_scope\): This key can't read\. The run was started; waiting for its result needs a key with the Read scope\./);
    assert.equal(gets.length, 1);
    assertNoKey(r);
  });

  check("a 500 on a poll is retried, then the result is read", async () => {
    const { r, gets } = await waitRun([{ status: 500, body: { error: "internal" } }, finished("pass")]);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(gets.length, 2);
    assert.match(r.stdout, /Poll attempt failed \(GET .* returned 500: internal\); retrying\./);
  });

  check("WAIT OFF (the default): starts the run and finishes, with no poll", async () => {
    for (const value of [undefined, "false", "FALSE"]) {
      const ok = await mockOkship({ post: [{ status: 202, body: accepted }], poll: [finished("fail")] });
      try {
        const env = value === undefined ? { INPUT_WAIT: "" } : { INPUT_WAIT: value };
        const r = await runAction({ base: ok.base, extraEnv: env });
        assert.equal(r.code, 0, r.stdout);
        assert.equal(ok.requests.filter((q) => q.method === "GET").length, 0, `wait=${value} polled`);
        assert.equal(r.outputs.run_id, RUN_ID);
        assert.match(r.stdout, /Not waiting for the result \(wait is off\)/);
      } finally {
        await ok.close();
      }
    }
  });

  for (const [name, value, pattern] of [
    ["INPUT_WAIT", "yes", /::error::The wait input must be true or false, not 'yes'\. No run was started\./],
    ["INPUT_FAIL-ON-NOT-SURE", "1", /::error::The fail-on-not-sure input must be true or false, not '1'\. No run was started\./],
    ["INPUT_TIMEOUT-MINUTES", "0", /::error::The timeout-minutes input must be a whole number from 1 to 360, not '0'\. No run was started\./],
    ["INPUT_TIMEOUT-MINUTES", "361", /::error::The timeout-minutes input must be a whole number from 1 to 360, not '361'/],
    ["INPUT_TIMEOUT-MINUTES", "1.5", /::error::The timeout-minutes input must be a whole number/],
  ]) {
    check(`a bad input (${name}=${value}) is refused before any run is started`, async () => {
      const ok = await mockOkship({ post: [{ status: 202, body: accepted }], poll: [finished("pass")] });
      try {
        const r = await runAction({ base: ok.base, extraEnv: { [name]: value } });
        assert.equal(r.code, 1, r.stdout);
        assert.match(r.stdout, pattern);
        assert.equal(ok.requests.length, 0, "a request was made");
      } finally {
        await ok.close();
      }
    });
  }

  check("TIMEOUT: timeout-minutes 2 fails the job at 2 minutes on the action's clock", async () => {
    const ok = await mockOkship({ post: [{ status: 202, body: accepted }], poll: [inFlightRun()] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okship-run-action-clock-"));
    const record = path.join(dir, "requests");
    try {
      const r = await runAction({
        base: ok.base,
        nodeArgs: ["--require", FAST_CLOCK],
        extraEnv: { FETCH_RECORD_PATH: record, "INPUT_TIMEOUT-MINUTES": "2", "INPUT_FAIL-ON-NOT-SURE": "false" },
      });
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stdout, /::error::No answer from OKShip within 2 minutes\. The run keeps going: http/);
      const lines = fs.readFileSync(record, "utf8").trim().split("\n");
      const exit = Number(lines.find((l) => l.endsWith(" EXIT")).split(" ")[0]);
      assert.ok(exit >= 120_000 && exit <= 121_000, `action finished at ${exit} ms; budget is 120000`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await ok.close();
    }
  });

  check("503 admission_busy with Retry-After 1 is retried after ~1s, then succeeds", async () => {
    const busy = { status: 503, headers: { "retry-after": "1" }, body: { error: "admission_busy", message: "busy" } };
    const ok = await mockOkship({ post: [busy, { status: 202, body: accepted }], poll: [finished("pass", "pass")] });
    try {
      const r = await runAction({ base: ok.base });
      assert.equal(r.code, 0, r.stdout);
      const [first, second] = ok.posted();
      assert.equal(ok.posted().length, 2);
      const gap = second.at - first.at;
      // >= 1s: Retry-After was honoured. < 4s: it was READ (absent or unreadable
      // falls back to 5s).
      assert.ok(gap >= 950 && gap < 4000, `gap between POSTs was ${gap} ms`);
      assert.match(r.stdout, /503 admission_busy\)\. Retry 1 of 3 in 1s/);
      assert.equal(r.outputs.verdict, "pass");
      assertNoKey(r);
    } finally {
      await ok.close();
    }
  });

  check("503 admission_busy with Retry-After 300 waits 60s (the cap), not 300s", async () => {
    const busy = { status: 503, headers: { "retry-after": "300" }, body: { error: "admission_busy" } };
    const ok = await mockOkship({ post: [busy, { status: 202, body: accepted }], poll: [finished("pass", "pass")] });
    try {
      const r = await runAction({ base: ok.base });
      assert.equal(r.code, 0, r.stdout);
      const [first, second] = ok.posted();
      const gap = second.at - first.at;
      assert.ok(gap >= 59_500 && gap < 63_000, `gap between POSTs was ${gap} ms`);
      assert.match(r.stdout, /Retry 1 of 3 in 60s/);
    } finally {
      await ok.close();
    }
  });

  check("503 admission_busy is retried at most 3 times, then fails the step", async () => {
    const busy = { status: 503, headers: { "retry-after": "0" }, body: { error: "admission_busy" } };
    const ok = await mockOkship({ post: [busy], poll: [finished("pass", "pass")] });
    try {
      const r = await runAction({ base: ok.base });
      assert.equal(r.code, 1, r.stdout);
      assert.equal(ok.posted().length, 4);
      assert.match(r.stdout, /::error::POST .* returned 503: admission_busy/);
    } finally {
      await ok.close();
    }
  });

  check("500 on POST is NOT retried and fails the step", async () => {
    const ok = await mockOkship({ post: [{ status: 500, body: { error: "internal" } }], poll: [finished("pass", "pass")] });
    try {
      const r = await runAction({ base: ok.base });
      assert.equal(r.code, 1, r.stdout);
      assert.equal(ok.posted().length, 1);
      assert.match(r.stdout, /::error::POST .* returned 500/);
      assertNoKey(r);
    } finally {
      await ok.close();
    }
  });

  check("503 that is NOT admission_busy is NOT retried", async () => {
    const ok = await mockOkship({
      post: [{ status: 503, headers: { "retry-after": "1" }, body: { error: "unavailable" } }],
      poll: [finished("pass", "pass")],
    });
    try {
      const r = await runAction({ base: ok.base });
      assert.equal(r.code, 1, r.stdout);
      assert.equal(ok.posted().length, 1);
    } finally {
      await ok.close();
    }
  });

  check("connection dropped after the POST was received is NOT retried", async () => {
    const ok = await mockOkship({ post: [{ drop: true }, { status: 202, body: accepted }], poll: [finished("pass", "pass")] });
    try {
      const r = await runAction({ base: ok.base });
      assert.equal(r.code, 1, r.stdout);
      assert.equal(ok.posted().length, 1);
      assert.match(r.stdout, /::error::/);
      assertNoKey(r);
    } finally {
      await ok.close();
    }
  });

  check("404 run_not_found during poll fails the step", async () => {
    const ok = await mockOkship({ post: [{ status: 202, body: accepted }], poll: [{ status: 404, body: { error: "run_not_found" } }] });
    try {
      const r = await runAction({ base: ok.base });
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stdout, /::error::Run .* not found during poll\./);
    } finally {
      await ok.close();
    }
  });

  check("no okship-api-base input uses https://okship.dev", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okship-run-action-rec-"));
    const record = path.join(dir, "urls");
    try {
      const r = await runAction({ base: null, nodeArgs: ["--require", RECORDER], extraEnv: { FETCH_RECORD_PATH: record } });
      const urls = fs.readFileSync(record, "utf8").trim().split("\n");
      assert.deepEqual(urls, ["https://okship.dev/api/runs"]);
      assert.equal(r.code, 1, r.stdout); // the recorder answers 401
      assert.match(r.stdout, /invalid_api_key/);
      assertNoKey(r);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  check("deadline: no request starts after the 30-minute budget, and the step FAILS with the timeout message", async () => {
    const ok = await mockOkship({
      post: [{ status: 202, body: accepted }],
      poll: [inFlightRun()],
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okship-run-action-clock-"));
    const record = path.join(dir, "requests");
    try {
      const r = await runAction({ base: ok.base, nodeArgs: ["--require", FAST_CLOCK], extraEnv: { FETCH_RECORD_PATH: record } });
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stdout, /::error::No answer from OKShip within 30 minutes\. The run keeps going: http/);
      const lines = fs.readFileSync(record, "utf8").trim().split("\n");
      const gets = lines.filter((l) => / GET http/.test(l));
      assert.ok(gets.length > 5, `only ${gets.length} polls recorded`);
      const starts = lines.filter((l) => / (GET|POST) http/.test(l));
      const last = Math.max(...starts.map((l) => Number(l.split(" ")[0])));
      // 30 min = 1,800,000 ms, on the action's virtual clock. The old loop
      // started a request after the deadline.
      assert.ok(last <= 1_802_000, `a request started at ${last} ms on the action's clock`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await ok.close();
    }
  });

  for (const [label, key] of [
    ["a key containing a newline", "ok_live_abc_first_line\ndef_second_line_secret"],
    ["a key that triggers fetch's header error (carriage return)", "ok_live_header\rbreaker_secret_value"],
  ]) {
    check(`${label} appears in no output, stdout or stderr`, async () => {
      const ok = await mockOkship({ post: [{ status: 202, body: accepted }], poll: [finished("pass", "pass")] });
      try {
        const r = await runAction({ base: ok.base, apiKey: key });
        assert.equal(r.code, 1, r.stdout); // the header is invalid, so the POST never leaves
        assert.equal(ok.posted().length, 0);
        assert.match(r.stdout, /::error::Headers\.append: "\*\*\*" is an invalid header value/);
        assertNoKey(r, key);
      } finally {
        await ok.close();
      }
    });
  }

  // Each piece of the key, ON ITS OWN, is fed through the action's real logging
  // path: the scripted server answers the first poll with a 500 whose error is
  // piece 1 (logged by info, "Poll attempt failed (...)"), then finishes the run
  // with verdict = piece 2 (logged by setFailed, "unrecognised verdict").
  for (const [label, key, pieces] of [
    ["LF", "ok_live_abc_first_line\ndef_second_line_secret", ["ok_live_abc_first_line", "def_second_line_secret"]],
    ["lone CR", "ok_live_header\rbreaker_secret_value", ["ok_live_header", "breaker_secret_value"]],
  ]) {
    check(`${label}-separated pieces of the key, logged on their own, are redacted`, async () => {
      const script = [
        { status: 202, body: accepted },
        { status: 500, body: { error: pieces[0] } },
        { status: 200, body: { id: { value: RUN_ID }, status: { value: "complete" }, overall_result: { value: pieces[1] }, scenarios: [] } },
      ];
      const r = await runAction({
        base: "http://127.0.0.1:9",
        apiKey: key,
        nodeArgs: ["--require", path.join(here, "fetch-script.cjs")],
        extraEnv: { FETCH_SCRIPT: JSON.stringify(script) },
      });
      assert.equal(r.code, 1, r.stdout);
      // Non-vacuous: both messages were logged, with the piece replaced.
      assert.match(r.stdout, /Poll attempt failed \(GET .* returned 500: \*\*\*\); retrying\./);
      assert.match(r.stdout, /::error::Run .* finished with verdict '\*\*\*'/);
      for (const p of pieces) {
        const visible = r.stdoutOnly.split(/\r?\n/).filter((l) => !l.startsWith("::add-mask::")).join("\n");
        assert.ok(!visible.includes(p) && !r.stderr.includes(p), `piece ${JSON.stringify(p)} survived`);
      }
      assertNoKey(r, key);
    });
  }

  // ── The two budget clamps, each made to bind ──
  // test/fast-clock.cjs gives the action a VIRTUAL clock (20x fast), so its
  // timeline is exact: an answered poll costs no time, a held poll costs exactly
  // its abort timeout, and the action sleeps 10, 20, 40, then 60 s between polls.
  const SCALE = 20;
  const BUDGET = 30 * 60 * 1000;
  const ALLOW = 1000;
  const inFlight = inFlightRun();
  // Answered only after 5 s REAL, far beyond any abort timer at this scale
  // (15 s / 20 = 750 ms), so the action's own timer always ends the request.
  const heldPoll = { ...inFlight, delayMs: 5000 };
  async function clockRun(poll) {
    const ok = await mockOkship({ post: [{ status: 202, body: accepted }], poll });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okship-run-action-clock-"));
    const recordPath = path.join(dir, "requests");
    try {
      const r = await runAction({
        base: ok.base,
        nodeArgs: ["--require", FAST_CLOCK],
        extraEnv: { FETCH_RECORD_PATH: recordPath, FAST_CLOCK_SCALE: String(SCALE) },
      });
      const lines = fs.readFileSync(recordPath, "utf8").trim().split("\n").map((l) => {
        const [t, ...rest] = l.split(" ");
        return { t: Number(t), what: rest.join(" ") };
      });
      return { r, lines };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await ok.close();
    }
  }
  const gets = (lines) => lines.filter((l) => l.what.startsWith("GET "));
  const exitAt = (lines) => lines.find((l) => l.what === "EXIT").t;

  check("deadline, sleep clamp: the last sleep is cut to the remaining budget, so the action finishes on time", async () => {
    // Every poll answered at once: polls at 10, 30, 70, 130, ... 1750 s. The
    // last sleep starts with 50 s left; unclamped, its 60 s would end at 1810 s.
    const { r, lines } = await clockRun(() => inFlight);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stdout, /::error::No answer from OKShip within 30 minutes/);
    const last = Math.max(...gets(lines).map((l) => l.t));
    assert.equal(last, BUDGET - 50_000, `last poll started at ${last} ms`);
    const exit = exitAt(lines);
    assert.ok(exit >= BUDGET && exit <= BUDGET + ALLOW, `action finished at ${exit} ms; budget is ${BUDGET}`);
  });

  check("deadline, request clamp: a poll the server holds near the deadline is aborted at the remaining budget", async () => {
    // Polls 2-4 are held (each costs its 15 s timeout), which moves the
    // schedule so a poll starts 5 s before the deadline; that one is held too.
    // Clamped, it is aborted at 1800 s; with the plain 15 s timeout, at 1810 s.
    let i = 0;
    const { r, lines } = await clockRun((t) => {
      const n = i++;
      return (n >= 1 && n <= 3) || t >= BUDGET - 20_000 ? heldPoll : inFlight;
    });
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stdout, /::error::No answer from OKShip within 30 minutes/);
    const near = gets(lines).filter((l) => l.t >= BUDGET - 20_000);
    assert.deepEqual(near.map((l) => l.t), [BUDGET - 5000], "expected one held poll, 5 s before the deadline");
    const aborts = lines.filter((l) => l.what === "ERROR GET").map((l) => l.t);
    assert.equal(aborts.length, 4, `expected 4 aborted polls, got ${aborts.length}`);
    const lastAbort = aborts[aborts.length - 1];
    assert.ok(lastAbort >= BUDGET && lastAbort <= BUDGET + ALLOW, `held poll aborted at ${lastAbort} ms; budget is ${BUDGET}`);
    const exit = exitAt(lines);
    assert.ok(exit >= BUDGET && exit <= BUDGET + ALLOW, `action finished at ${exit} ms; budget is ${BUDGET}`);
  });

  // ── s140 pre-tag fixes ──
  // Renamed inputs: the hyphenated names are read, the old underscore names are not.
  check("renamed inputs: api-key, app-id and okship-api-base are read (POST to that base, with that key and app)", async () => {
    const ok = await mockOkship({ post: [{ status: 202, body: accepted }], poll: [finished("pass")] });
    try {
      const r = await runAction({ base: ok.base });
      assert.equal(r.code, 0, r.stdout);
      assert.equal(ok.posted().length, 1, "okship-api-base was not used");
      assert.equal(ok.posted()[0].headers["x-api-key"], API_KEY);
      assert.deepEqual(JSON.parse(ok.posted()[0].body), { app_id: APP_ID });
      assertNoKey(r);
    } finally {
      await ok.close();
    }
  });

  check("old underscore name api_key is NOT read: api_key and app_id alone fail as missing api-key, before any request", async () => {
    const ok = await mockOkship({ post: [{ status: 202, body: accepted }], poll: [finished("pass")] });
    try {
      const r = await runAction({
        base: ok.base,
        extraEnv: { "INPUT_API-KEY": "", "INPUT_APP-ID": "", INPUT_API_KEY: API_KEY, INPUT_APP_ID: APP_ID },
      });
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stdout, /::error::Input required and not supplied: api-key/);
      assert.equal(ok.requests.length, 0);
    } finally {
      await ok.close();
    }
  });

  check("old underscore name app_id is NOT read: app-id missing fails before any request", async () => {
    const ok = await mockOkship({ post: [{ status: 202, body: accepted }], poll: [finished("pass")] });
    try {
      const r = await runAction({ base: ok.base, extraEnv: { "INPUT_APP-ID": "", INPUT_APP_ID: APP_ID } });
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stdout, /::error::Input required and not supplied: app-id/);
      assert.equal(ok.requests.length, 0);
      assertNoKey(r);
    } finally {
      await ok.close();
    }
  });

  check("old underscore name okship_api_base is NOT read: the default base is used", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okship-run-action-rec-"));
    const record = path.join(dir, "urls");
    try {
      const r = await runAction({
        base: null,
        nodeArgs: ["--require", RECORDER],
        extraEnv: { FETCH_RECORD_PATH: record, INPUT_OKSHIP_API_BASE: "http://127.0.0.1:9" },
      });
      assert.deepEqual(fs.readFileSync(record, "utf8").trim().split("\n"), ["https://okship.dev/api/runs"]);
      assert.equal(r.code, 1, r.stdout);
      assertNoKey(r);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // OKShip ruling 129: exact header name (case-insensitive on the wire) and exact value.
  check("source header: X-OKShip-Source: github-actions on the POST and on every poll", async () => {
    const { r, ok, gets } = await waitRun([inFlightRun(), inFlightRun("pass2_running"), finished("pass", "pass")]);
    assert.equal(r.code, 0, r.stdout);
    const all = ok.requests;
    assert.equal(all.filter((q) => q.method === "POST").length, 1);
    assert.equal(gets.length, 3);
    for (const q of all) {
      assert.equal(q.headers["x-okship-source"], "github-actions", `${q.method} ${q.url} lacked the source header`);
    }
  });

  check("source header: also sent on each admission_busy retry", async () => {
    const busy = { status: 503, headers: { "retry-after": "0" }, body: { error: "admission_busy" } };
    const ok = await mockOkship({ post: [busy, { status: 202, body: accepted }], poll: [finished("pass")] });
    try {
      const r = await runAction({ base: ok.base });
      assert.equal(r.code, 0, r.stdout);
      assert.equal(ok.posted().length, 2);
      for (const q of ok.requests) assert.equal(q.headers["x-okship-source"], "github-actions");
    } finally {
      await ok.close();
    }
  });

  // The group input (OKShip owner ruling 152), ported from cloud/s139-ci-groups (4de7d36).
  check("group: the POST carries the group name and no scenario_ids, then waits for the result", async () => {
    const ok = await mockOkship({ post: [{ status: 202, body: accepted }], poll: [inFlightRun(), finished("pass", "pass")] });
    try {
      const r = await runAction({ base: ok.base, extraEnv: { INPUT_GROUP: "Release checks" } });
      assert.equal(r.code, 0, r.stdout);
      assert.equal(ok.posted().length, 1);
      assert.deepEqual(JSON.parse(ok.posted()[0].body), { app_id: APP_ID, group: "Release checks" });
      assert.equal(ok.requests.filter((q) => q.method === "GET").length, 2);
      assertNoKey(r);
    } finally {
      await ok.close();
    }
  });

  check("no group input: the POST carries no group key", async () => {
    const ok = await mockOkship({ post: [{ status: 202, body: accepted }], poll: [finished("pass")] });
    try {
      const r = await runAction({ base: ok.base, extraEnv: { INPUT_GROUP: "" } });
      assert.equal(r.code, 0, r.stdout);
      assert.deepEqual(JSON.parse(ok.posted()[0].body), { app_id: APP_ID });
    } finally {
      await ok.close();
    }
  });

  check("group: a 400 unknown_group fails the step, names the code, and never polls", async () => {
    const message = 'This app has no scenario group named "Nope". Check the name on the app\'s page, under By group.';
    const ok = await mockOkship({
      post: [{ status: 400, body: { error: "unknown_group", group: "Nope", message } }],
      poll: [finished("pass")],
    });
    try {
      const r = await runAction({ base: ok.base, extraEnv: { INPUT_GROUP: "Nope" } });
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stdout, /::error::POST .*\/api\/runs returned 400: unknown_group/);
      assert.equal(ok.posted().length, 1, "a refusal is not retried");
      assert.equal(ok.requests.filter((q) => q.method === "GET").length, 0);
      assert.equal(r.outputs.run_id, undefined);
      assertNoKey(r);
    } finally {
      await ok.close();
    }
  });

  // ── s140 pre-tag fixes, round 3 (R136-R138) ──
  // R136: any scenario with result fail fails the job, whatever the run status.
  // Not-sure handling applies only when no scenario failed.
  for (const status of ["cancelled", "failed"]) {
    check(`R136: a ${status} run with a fail scenario fails the job with fail-on-not-sure false`, async () => {
      const poll = readRun(status, {
        overall_result: fact("mixed", "model"),
        scenarios: [
          { label: fact("Sign up", "customer"), result: fact("pass", "model") },
          { label: fact("Checkout", "customer"), result: fact("fail", "model") },
        ],
      });
      const { r } = await waitRun([poll], { "INPUT_FAIL-ON-NOT-SURE": "false" });
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stdout, /Didn't work: Checkout/);
      assert.match(r.stdout, /::error::1 of 2 scenarios didn't work\. Run: http/);
      assert.doesNotMatch(r.stdout, /there is no result/);
      assertNoKey(r);
    });
  }

  check("R136: a cancelled run whose scenarios are only not sure still follows fail-on-not-sure", async () => {
    const poll = readRun("cancelled", {
      overall_result: fact("ambiguous", "model"),
      scenarios: [{ label: fact("Sign up", "customer"), result: fact("ambiguous", "model") }],
    });
    const off = await waitRun([poll]);
    assert.equal(off.r.code, 0, off.r.stdout);
    assert.match(off.r.stdout, /::warning::/);
    assert.doesNotMatch(off.r.stdout, /::error::/);
    const on = await waitRun([poll], { "INPUT_FAIL-ON-NOT-SURE": "true" });
    assert.equal(on.r.code, 1, on.r.stdout);
  });

  // R137: run_created_but_enqueue_failed fails the job, whatever wait says.
  const ENQUEUE_FAILED = "OKShip couldn't start this run because of a problem on our side. Nothing was checked.";
  for (const extraEnv of [
    { INPUT_WAIT: "false" },
    { INPUT_WAIT: "true", "INPUT_FAIL-ON-NOT-SURE": "true" },
    { INPUT_WAIT: "true", "INPUT_FAIL-ON-NOT-SURE": "false" },
  ]) {
    check(`R137: run_created_but_enqueue_failed fails the job (${JSON.stringify(extraEnv)}), and never polls`, async () => {
      const ok = await mockOkship({
        post: [{ status: 202, body: { ...accepted, warning: "run_created_but_enqueue_failed" } }],
        poll: [finished("pass")],
      });
      try {
        const r = await runAction({ base: ok.base, extraEnv });
        assert.equal(r.code, 1, r.stdout);
        assert.ok(r.stdout.includes(`::error::${ENQUEUE_FAILED}`), r.stdout);
        assert.equal(ok.requests.filter((q) => q.method === "GET").length, 0);
        assert.equal(r.outputs.run_id, RUN_ID, "the run exists, so run_id is still set");
        assertNoKey(r);
      } finally {
        await ok.close();
      }
    });
  }

  // R138: run_id is validated as a UUID before it is logged, written to an
  // output or put in a URL, and the refusal does not echo the value.
  for (const [label, runId] of [
    ["the API key itself", API_KEY],
    ["a path", `../../${RUN_ID}`],
    ["not a string", 987654321],
    ["missing", undefined],
  ]) {
    check(`R138: a trigger answer whose run_id is ${label} is refused, no output written, value not echoed`, async () => {
      const body = { ...accepted, run_id: runId };
      if (runId === undefined) delete body.run_id;
      const ok = await mockOkship({ post: [{ status: 202, body }], poll: [finished("pass")] });
      try {
        const r = await runAction({ base: ok.base });
        assert.equal(r.code, 1, r.stdout);
        assert.match(r.stdout, /::error::OKShip's answer has no run ID this version of the action recognises\./);
        assert.equal(r.outputText, "", "something was written to GITHUB_OUTPUT");
        assert.equal(ok.requests.filter((q) => q.method === "GET").length, 0);
        if (runId !== undefined) {
          const visible = r.stdoutOnly.split(/\r?\n/).filter((l) => !l.startsWith("::add-mask::")).join("\n");
          assert.ok(!visible.includes(String(runId)) && !r.stderr.includes(String(runId)), "the run_id value was echoed");
        }
        assertNoKey(r);
      } finally {
        await ok.close();
      }
    });
  }

  check("R138: an empty trigger body is refused the same way", async () => {
    const ok = await mockOkship({ post: [{ status: 202, raw: null }], poll: [finished("pass")] });
    try {
      const r = await runAction({ base: ok.base });
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stdout, /::error::OKShip's answer has no run ID this version of the action recognises\./);
      assert.equal(r.outputText, "");
    } finally {
      await ok.close();
    }
  });

  check("R138: an upper-case UUID run_id is accepted", async () => {
    const ok = await mockOkship({ post: [{ status: 202, body: { ...accepted, run_id: RUN_ID.toUpperCase() } }], poll: [finished("pass")] });
    try {
      const r = await runAction({ base: ok.base, extraEnv: { INPUT_WAIT: "false" } });
      assert.equal(r.code, 0, r.stdout);
      assert.equal(r.outputs.run_id, RUN_ID.toUpperCase());
    } finally {
      await ok.close();
    }
  });
});
