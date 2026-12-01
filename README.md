# OKShip Run Action

Start OKShip runs from CI with the official OKShip GitHub Action.

## Requirements

CI runs need two things set up in your OKShip organisation first: your own Anthropic key, saved under **Settings → Bring your own Anthropic key (BYOK)**, and a connected **GitHub Actions** integration, under **Settings → GitHub Actions**.

## Quick Start

```yaml
name: OKShip CI run
on: [push]
jobs:
  okship:
    runs-on: ubuntu-latest
    steps:
      - uses: okship-dev/run-action@v0.1.0
        with:
          api-key: ${{ secrets.OKSHIP_API_KEY }}
          app-id: <your-app-uuid>
```

## What it does

The action posts to OKShip's `/api/runs` endpoint with the supplied app and (optional) scenarios or scenario group. With neither, OKShip runs the app's Everyday tests. By default it stops there: a green step means OKShip accepted the run, not that the scenarios worked.

With `wait: true`, it then reads the run through OKShip's read API (`GET /api/runs/<id>`, with the same API key) until the run finishes (`complete`, `failed`, or `cancelled`), and passes or fails the job on the result:

- **Any scenario didn't work:** the job fails, and the log names the scenarios. This holds even if the run then failed or was cancelled.
- **No scenario failed, but one came back not sure:** a warning, and the job passes. Set `fail-on-not-sure: true` to fail it instead.
- **No result at all** (the run failed or was cancelled before it could check, or OKShip is withholding the result): treated like not sure.
- **Every scenario worked:** the job passes.
- **No answer within `timeout-minutes`:** the job fails. The run keeps going; the log links to it.

## Inputs

| Name | Required | Default | Description |
|---|---|---|---|
| `api-key` | yes | — | OKShip API key. An organisation owner generates one in the OKShip dashboard under Settings → API keys. Store it in repo secrets. |
| `app-id` | yes | — | OKShip app UUID to run scenarios against. |
| `scenarios` | no | (the app's Everyday tests) | Comma-separated scenario UUIDs. Leave it and `group` empty to run the app's Everyday tests. Do not set it together with `group`. |
| `group` | no | — | The name of one of the app's scenario groups, exactly as it appears on the app's page under By group (capital letters count). OKShip runs the group's scenarios as they are when the run starts, so adding a scenario to the group adds it to the next run. Do not set it together with `scenarios`. |
| `wait` | no | `false` | If `true`, wait for the result and fail the job if any scenario didn't work. If `false`, the step only starts the run. Waiting needs a key with the **Read** scope as well as **Start runs**. |
| `fail-on-not-sure` | no | `false` | Only with `wait`. If `true`, also fail the job when a scenario came back not sure, or when there is no result. |
| `timeout-minutes` | no | `30` | Only with `wait`. How long to wait, in whole minutes from 1 to 360. When it runs out, the job fails. |
| `okship-api-base` | no | `https://okship.dev` | OKShip API base URL. Set it only to point the action at a different OKShip deployment. |

## Outputs

| Name | When set | Description |
|---|---|---|
| `run_id` | After successful trigger | The OKShip run UUID. |
| `run_url` | After successful trigger | Direct link to the run in the OKShip dashboard. |
| `verdict` | When `wait: true` AND the run finished with a verdict OKShip returned | `pass`, `fail`, `mixed`, or `ambiguous`. The job passes or fails on the scenario results, not on this value. |

What each verdict means:

- `pass`: every scenario's goal was reached.
- `fail`: no scenario's goal was reached.
- `mixed`: the scenarios got different verdicts. That includes some goals passing while others are "not sure" (`ambiguous`), with none failing.
- `ambiguous`: OKShip couldn't tell whether the goals were reached. Review the run.

No verdict at all is also possible: the run failed, the run was cancelled, OKShip is withholding the verdict, or the wait timed out.

## Behavior

- **Polling cadence:** 10s initial delay, exponential backoff up to 60s cap, within `timeout-minutes` (default 30). The budget includes starting the run.
- **Timeout:** If the run hasn't finished within `timeout-minutes`, the step fails with `run_id` and `run_url` set. `verdict` is not set. The run keeps going; check the dashboard link.
- **Trigger failures:** Non-2xx response from `POST /api/runs` fails the workflow step. The one exception is `503 admission_busy`, below. A 2xx answer whose `run_id` is not a UUID also fails the step, before any output is set; the message does not repeat the value.
- **Busy retry:** If OKShip answers `503 admission_busy` (it is starting another run for your organisation and created nothing), the action waits for the `Retry-After` time (at most 60s) and tries again, up to 3 times, within the `timeout-minutes` budget. Each retry is logged. No other trigger failure is retried, so a retry can never create a second run.
- **Poll failures:** Transient errors (5xx, 429, network, timeout) retry with backoff. A refusal fails the step at once: `run_not_found`, a key without the Read scope (`insufficient_scope`), or the read API being off (see below).
- **Run created but not started:** If OKShip returns `warning: run_created_but_enqueue_failed`, the step fails, with or without `wait`, and does not poll. `run_id` and `run_url` are set. Nothing was checked.
- **Finished without a result:** The action stops polling, leaves `verdict` unset and surfaces a warning (or, with `fail-on-not-sure: true`, fails the step) that names the reason: the run failed, the run was cancelled, or OKShip is withholding the run's result (open the run to see why).
- **Bad input:** A `wait` or `fail-on-not-sure` that isn't `true` or `false`, or a `timeout-minutes` that isn't a whole number from 1 to 360, fails the step before any run is started.
- **Your API key stays out of the log:** The action registers the key as a secret as soon as it reads it, and removes it from every message it writes.
- **Unrecognised verdict:** If OKShip returns a verdict this version of the action doesn't know, the step fails and asks you to update the action.

## Common errors

These are the errors `POST /api/runs` can return to this action. The error code is the `error` field of the response body. Errors while waiting are listed after this table.

| Error code | HTTP status | Cause | Fix |
|---|---|---|---|
| `invalid_api_key` | 401 | The API key is malformed, revoked, or doesn't match an active key. | Have an organisation owner create a new key under Settings → API keys, then update the repo secret. |
| `api_key_creator_not_member` | 403 | The person who created the API key is no longer a member of the organisation. | Have a current organisation owner create a new key, then update the repo secret. |
| `insufficient_role` | 403 | The person who created the API key no longer has a role that can start runs. The key acts with its creator's current role, and starting a run needs `editor` or above. | Give that member back a role of `editor` or above, or have a current organisation owner create a new key. Only owners can create API keys. |
| `invalid_app_id` | 400 | `app-id` isn't a well-formed UUID. | Copy the app's UUID from your OKShip dashboard. |
| `invalid_scenario_ids` | 400 | One of the `scenarios` values isn't a well-formed UUID. One bad ID refuses the whole request. | Check the `scenarios` input. |
| `app_not_found` | 404 | `app-id` doesn't exist or doesn't belong to your organisation. | Verify the UUID via your OKShip dashboard. |
| `scenario_not_in_app` | 400 | One or more of the `scenarios` you supplied aren't on this app. | Check the `scenarios` input against the app's scenarios. |
| `scenarios_conflict` | 400 | Both `scenarios` and `group` are set. | Set one of them. |
| `invalid_group` | 400 | `group` isn't a usable group name. | Set `group` to the name of one of the app's scenario groups. |
| `unknown_group` | 400 | The app has no scenario group with that name. The match is exact, capital letters included. A group that was renamed or deleted after the workflow was written is the usual cause. | Check the name on the app's page, under By group. |
| `group_empty` | 400 | The group has no scenarios in it. | Add scenarios to the group, or use the `scenarios` input. |
| `no_scenarios` | 422 | There are no scenarios to run. With `scenarios` and `group` both empty, OKShip runs the app's Everyday tests, and this app has none. | On the app's page, switch on **Include in Everyday tests** for at least one scenario, or set `scenarios` or `group`. |
| `target_auth_host_mismatch` | 409 | A connection attached to the app or a scenario is for a different host than the app's URL. | Correct the app's URL or the connection. |
| `password_connections_manual_only` | 409 | The app or a scenario uses a password connection, and those runs can only be started from the dashboard. | Start this run from the dashboard, or detach the connection. |
| `session_connections_disabled` | 409 | The app or a scenario uses a saved browser session connection, which isn't available. | Detach the connection. |
| `free_lifetime_run_limit` | 402 | The Free plan includes 2 runs for the lifetime of the account, and both have been used. This doesn't renew. | Upgrade your plan. |
| `free_lifetime_exec_limit` | 402 | The Free plan includes 6 executions (one per scenario per run) for the lifetime of the account, and this run needs more than are left. This doesn't renew. | Run fewer scenarios with the `scenarios` input, or upgrade your plan. |
| `hosted_exec_limit_no_byok` | 403 | Your plan's hosted executions for this billing cycle are used up, and runs above that need your own Anthropic key. | Save your Anthropic key under Settings → Bring your own Anthropic key (BYOK), wait for the next billing cycle, or upgrade. |
| `total_exec_limit` | 403 | This run would go over your plan's monthly execution cap. | Wait for the next billing cycle, run fewer scenarios, or upgrade. |
| `org_not_found` | 403 | The organisation the key belongs to no longer exists. | Create a new key in an active organisation. |
| `admission_busy` | 503 | OKShip is busy starting another run for your organisation. Nothing was created. | The action retries this on its own (see Behavior). If it still fails, re-run the job. |

### Errors while waiting

| What the log says | Cause | Fix |
|---|---|---|
| `Waiting for the result needs OKShip's read API, which is off on …` | The OKShip deployment answered `GET /api/runs/<id>` with an empty 404: its read API is turned off. The run was started. | Set `wait: false`, or ask OKShip to turn the read API on. |
| `OKShip refused to read the run (insufficient_scope): …` | The key can start runs but not read them. | Have an organisation owner create a key with both **Start runs** and **Read**, then update the repo secret. |
| `Run … not found during poll.` | OKShip has no run with that ID that this key can see. | Check that the key belongs to the same organisation as the app. |

## Gating workflows on the verdict

Turn on `wait`. The step itself then fails when a scenario didn't work, so no extra step is needed:

```yaml
- uses: okship-dev/run-action@v0.1.0
  id: okship_run
  with:
    api-key: ${{ secrets.OKSHIP_API_KEY }}
    app-id: <your-app-uuid>
    wait: true
    # Optional: also fail on "not sure" or on no result.
    fail-on-not-sure: false
    timeout-minutes: 30
```

## Versioning

This action uses [semantic versioning](https://semver.org/). Pin to a tag in your workflows (`@v0.1.0`), not a branch (`@main`), so breaking changes don't break your workflows automatically. A full commit SHA (`@<40-character SHA>`) is the strictest pin.

## License

MIT — see [LICENSE](./LICENSE).
