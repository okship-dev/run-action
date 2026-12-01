# s140 lane report: R116 wording before the tag (N97)

Branch `cloud/s140-action-pretag-2`, cut from `cloud/s140-action-pretag` at `8057fb7`. Pushed to
that branch only. No tag, no release, no PR, `main` untouched.

Owner ruling applied: R116. The phrase "evidence generation" / "evidence-generation" is replaced
with wording built on "start OKShip runs from CI" in the three places the N73 report named.

## The three lines, before and after

1. `README.md` line 3
   - Before: `Official GitHub Action for OKShip — trigger evidence-generation runs from CI.`
   - After: `Start OKShip runs from CI with the official OKShip GitHub Action.`
2. `package.json` `"description"` (line 5)
   - Before: `"description": "OKShip GitHub Action — trigger evidence-generation runs from CI.",`
   - After: `"description": "OKShip GitHub Action — start OKShip runs from CI.",`
3. `examples/sample-workflow.yml` line 3
   - Before: `# This workflow triggers an OKShip evidence-generation run on every push to`
   - After: `# This workflow starts an OKShip run from CI on every push to`

   Line 4 (`# main, waits for the result, and fails the job if a scenario didn't work.`) is
   unchanged and still completes the sentence.

## Why `dist/index.js` also changed

ncc bundles `package.json` into `dist/index.js`, so the old description string was inside the
bundle. A fresh `pnpm build` writes the new description there. That is the only difference:
`git show 8057fb7:dist/index.js`, with the old description string replaced by the new one, is
byte-identical (`cmp`) to the rebuilt `dist/index.js`. No source file under `src/` changed.

## Checks

- `grep -rniI "evidence.generation"` over the repo, excluding `node_modules` and `.git`: the only
  remaining hits are in `docs/lane-reports/s140-action-pretag.md`, the earlier report that quotes
  the old phrase. It is a record and was not edited. `dist/index.js` has 0 hits.
- `pnpm build` run twice: both builds give `dist/index.js` sha256
  `f52bccf6ebd868f2cfe395f301153874610c4f1a744475b47642be4c1baf6b36`, and that is the committed file.
- `node --test test/run-action.test.mjs`: 46 tests, 46 pass, 0 fail.
