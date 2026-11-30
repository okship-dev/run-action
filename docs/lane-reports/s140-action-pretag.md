# s140 lane report: run-action pre-tag fixes (N73)

Branch `cloud/s140-action-pretag`, cut from `cloud/s140-ci-wait` at `1691e85`. Pushed to that
branch only. No tag, no release, no PR, `main` untouched.

Owner rulings applied: items 3, 6 and 8 of the N38 report (`docs/lane-reports/s140-ci-wait.md`
in deonprovost/okship at `94620a8`).

**Zone 1: the Action sends the API key. The owner reads the diff.** The key-handling code is not
changed (`addSecret`, `redact` and the `X-API-Key` header are as they were). What changed is that
the request headers are built once as `requestHeaders`, and the POST and the poll both use that
object. Before, each built its own copy inline.

## What changed

1. **Inputs renamed, no aliases.** `api_key` -> `api-key`, `app_id` -> `app-id`,
   `okship_api_base` -> `okship-api-base`, in `action.yml`, `src/index.ts`, `README.md`,
   `examples/sample-workflow.yml` and the tests. The old names are not read anywhere.
   Unchanged on purpose: the wire field `app_id` in the POST body, the server error codes
   (`invalid_api_key`, `invalid_app_id`, `api_key_creator_not_member`), and the outputs
   (`run_id`, `run_url`, `verdict`), because the ruling named inputs only.
   - The runner passes input `api-key` as the env var `INPUT_API-KEY`. It upper-cases the
     name and replaces spaces only, so the hyphen stays. That is why the tests can tell the
     old names from the new ones.
2. **`group` input ported from `4de7d36`, and only that input.** In `action.yml`, the
   description is the s139 text, verbatim. In `src/index.ts`, `core.getInput("group")`; when
   it is non-empty, the body carries `group: <name>`. In the README, the input row and the
   four refusal rows (`scenarios_conflict`, `invalid_group`, `unknown_group`, `group_empty`)
   are the s139 text, verbatim. The name was already hyphen-safe (`group`).
   - **One difference from s139, stated because it changes a test.** s139's `unknown_group`
     test asserted that OKShip's `message` is quoted. On this base, `describeBody` logs only
     the `error` code when there is one (it was not changed, since the port covers only the
     input), so the ported test asserts the code (`returned 400: unknown_group`) and not the
     message. The README rows describe each code and do not promise the message.
3. **`X-OKShip-Source: github-actions` on every request.** That means the POST, each
   `admission_busy` retry of it, and every poll.
   - Confirmed in okship `origin/main` (`94620a8`, read-only).
     `app/api/runs/route.ts`: `req.headers.get("x-okship-source") === "github-actions"`.
     The check is EXACT: no trimming, no case folding. It runs on the API-key branch only and
     records `clientSource = "github-actions"`. `lib/runs/create-run.ts` records it on
     run.created as `source`, and the Actor column reads it (ruling 129). Header names are
     case-insensitive in HTTP; the value is sent exactly as `github-actions`.
   - The server reads it on the POST only. Sending it on the polls is what the brief asked
     for, and it does no harm: `GET /api/runs/<id>` ignores it.
4. **`scenarios` description corrected.** It said *"Defaults to all scenarios on the app"*.
   Confirmed in `app/api/runs/route.ts` (the WHICH SCENARIOS RUN block, rulings 121/124/128:
   *"neither, or scenario_ids: [] — the Everyday tests. NOT every scenario"*;
   `let defaultSet: DefaultScenarioSet = "everyday"`) and `lib/runs/create-run.ts`
   (`default_set` "everyday" means the scenarios marked `in_everyday` and not hidden,
   ADR-0049). An app with none gets 422 `no_scenarios`, with the message *"This app has no
   Everyday tests…"*, and is never widened to every scenario. The README `no_scenarios` row
   said *"The app has no scenarios"*, which is wrong for that same case, so it is corrected
   too (COPY PROPOSAL 11). The UI label it points to, *Include in Everyday tests*, is the
   switch in `app/dashboard/apps/[appId]/page.tsx`.

## COPY PROPOSALS (old -> new -> reason)

Applied with the okship-copy skill. All of these are in the diff now, pending owner approval
as one batch.

| # | Where | Old | New | Reason |
|---|---|---|---|---|
| 1 | `action.yml` input name; README Inputs table, Quick start, gating example; `examples/sample-workflow.yml` | `api_key` | `api-key` | Ruling (item 6): one naming style, renamed before the first tag. |
| 2 | same places | `app_id` | `app-id` | Same. |
| 3 | `action.yml` input name; README Inputs table | `okship_api_base` | `okship-api-base` | Same. |
| 4 | README `invalid_app_id` and `app_not_found` rows, Cause | `` `app_id` isn't… `` / `` `app_id` doesn't… `` | `` `app-id` isn't… `` / `` `app-id` doesn't… `` | They name the input, which was renamed. |
| 5 | `action.yml` `scenarios` description | Optional comma-separated scenario UUIDs. Defaults to all scenarios on the app. | Optional comma-separated scenario UUIDs. Leave it and group empty to run the app's Everyday tests. Do not set it together with group. | Ruling (item 8): the server runs the Everyday tests, not every scenario. The last sentence is there because both together are refused (`scenarios_conflict`). |
| 6 | README Inputs table, `scenarios` row | Default `(all)`; "Comma-separated scenario UUIDs. Defaults to all scenarios on the app." | Default `(the app's Everyday tests)`; "Comma-separated scenario UUIDs. Leave it and `group` empty to run the app's Everyday tests. Do not set it together with `group`." | Same as 5. |
| 7 | `action.yml` `group` description | (new) | Optional name of one of the app's scenario groups. OKShip runs the group's scenarios as they are when the run starts. Do not set it together with scenarios. | Port of `4de7d36`, verbatim. |
| 8 | README Inputs table, `group` row | (new) | The name of one of the app's scenario groups, exactly as it appears on the app's page under By group (capital letters count). OKShip runs the group's scenarios as they are when the run starts, so adding a scenario to the group adds it to the next run. Do not set it together with `scenarios`. | Port of `4de7d36`, verbatim. |
| 9 | README Common errors | (new) four rows: `scenarios_conflict`, `invalid_group`, `unknown_group`, `group_empty` | as in `4de7d36`, verbatim | Port of `4de7d36`. All four codes confirmed in okship `app/api/runs/route.ts`. |
| 10 | README What it does, first sentence | …with the supplied app and (optional) scenarios. By default it stops there… | …with the supplied app and (optional) scenarios or scenario group. With neither, OKShip runs the app's Everyday tests. By default it stops there… | The first half is s139's wording. The added sentence is item 8: say what runs when neither is set. |
| 11 | README `no_scenarios` row | Cause: "The app has no scenarios." Fix: "Add scenarios to the app." | Cause: "There are no scenarios to run. With `scenarios` and `group` both empty, OKShip runs the app's Everyday tests, and this app has none." Fix: "On the app's page, switch on **Include in Everyday tests** for at least one scenario, or set `scenarios` or `group`." | The old cause was false for the default request: an app with scenarios but no Everyday tests gets this code. |

**Seen and NOT changed: outside this brief, and flagged for the owner.** `README.md` line 3
(*"trigger evidence-generation runs from CI"*), `package.json` `description` (same phrase) and
`examples/sample-workflow.yml` line 3 (*"an OKShip evidence-generation run"*) use
"evidence generation". The okship-copy skill bans that phrase in customer copy. One possible
new wording is *"start OKShip runs from CI"*, but it is not applied here.

## Verification

All of this ran in `/home/user/run-action`: Node v22.23.5, pnpm 10.28.0, `pnpm install
--frozen-lockfile`.

| Check | Result |
|---|---|
| Base `dist/` reproduces: `pnpm build` at `1691e85`, then `git status --porcelain` | empty: the committed base dist is byte-identical to a fresh build |
| `pnpm exec tsc --noEmit` | exit 0 |
| `pnpm build`, branch tip | `dist/index.js` sha256 `eed24a94562cae7f5567d4b21912fd6c3d38bb1bfbfcd46484bf955f000c11ab` |
| dist byte-identical to a fresh rebuild | rebuilt after the red controls restored `src/index.ts`; `cmp` against the earlier build: identical |
| `node --test test/run-action.test.mjs` | **46 tests, 46 pass, 0 fail**: 37 existing (env names renamed) + 9 new |
| **Red control, header**: `[SOURCE_HEADER]: SOURCE_VALUE,` deleted from `src/index.ts`, rebuilt | **44 pass, 2 fail**, exactly the two header tests: *"source header: X-OKShip-Source: github-actions on the POST and on every poll"* and *"source header: also sent on each admission_busy retry"* |
| **Red control, base source** (`1691e85` `src/index.ts`, rebuilt, new tests) | **0 pass, 46 fail**. The output carries "Input required and not supplied: api_key" 57 times: the base build does not read the new names. This control is coarse: it shows the rename is load-bearing for the whole harness, not which single test discriminates. |
| Source restored after both controls, rebuilt | `cmp` identical to the pre-control build |

The nine new tests:

- **Renamed inputs.** `api-key`, `app-id` and `okship-api-base` are read: the POST goes to
  that base, with that key, and the body is `{app_id}`.
- **Old names, three tests.** Each sets an old underscore name and leaves the new one empty:
  - `api_key` only: fails *"Input required and not supplied: api-key"* with zero requests.
  - `app_id` only: fails *"…: app-id"* with zero requests.
  - `okship_api_base` set to a local port: ignored, and the request goes to
    `https://okship.dev/api/runs`.
- **Source header, two tests.** It is checked on the POST and on all three polls, and on both
  POSTs of an `admission_busy` retry.
- **group, three tests.**
  - The group name reaches the POST body, with no `scenario_ids`, and then the poll runs.
  - With no `group` input, the body has no `group` key.
  - `unknown_group` fails the step, names the code, sends one POST, never polls, and sets
    no `run_id`.

## `/codex-review`: BLOCKED, NOT RUN

`/codex-review` was invoked on `src/index.ts action.yml README.md examples/sample-workflow.yml
test/run-action.test.mjs`. **It could not run.** `which codex` finds nothing in this container,
`~/.codex` does not exist, and no `OPENAI_API_KEY` is set. There is no Codex output to quote. No
substitute review was written in its place. **The independent review is still owed.** Run
`/codex-review` on the five files above from a machine with Codex before the tag.

## Not done, by the rules of this lane

- No tag, no release, no PR, no push to `main`.
- No OKShip database, Railway, R2, Stripe, log or `.env` read.
- okship was read at `origin/main` (`94620a8`) only, with `git show` and `git grep`.
