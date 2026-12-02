# Working agreement

For humans and agents alike. `CLAUDE.md` is a byte-identical copy — change both.

`aiusage` reports token usage and cost from remote LLM platform billing APIs — optionally
fused with local agent usage via ccusage — in a ccusage-compatible shape. It is a reporting tool over other people's money: the cost of a
wrong number here is someone budgeting, charging back, or choosing a model on a fiction.
The rules below exist to make that impossible to do quietly.

## Golden rules

1. **Absent is not zero.** A source without credentials is `skipped`; one that fails is
   `error`; one with no usage API is `unsupported`. Every one of those appears in
   `meta.providers` with a notice. Never let a missing source silently shrink a total.
2. **Label every cost with its provenance.** `reported` (the platform billed this row) >
   `allocated` (billed coarser, distributed by derived cost) > `imported` (another tool
   stated it and calculated it itself — ccusage) > `calculated` (tokens × unit price) >
   `unavailable`. New cost paths pick one of these or add a documented sixth; they never
   inherit a stronger label than they earned.
3. **Never invent a number.** No default prices, no assumed exchange rates, no parsing an
   undocumented string into a model id. Where the platform is silent, return `null` and add
   a diagnostic. `null` means "not reported"; `0` means "reported as zero".
4. **Report the capabilities of the run, not of the docs.** `DECLARED_CAPABILITIES` is the
   ceiling; what `collect` returns must reflect the credentials actually in hand (an
   OpenRouter inference key reports `splitByApiKey: false`).
5. **Money is integer micro-USD** (`money.ts`) everywhere inside the package; float USD only
   at the JSON/table boundary. Allocation must sum back to the billed total exactly —
   `allocateProportionally` is the only way to split an amount.
6. **The ccusage JSON shape is a contract.** Shared keys keep their names and meanings;
   additions are additive. [tests/report.test.ts](tests/report.test.ts) pins the key sets
   against real `ccusage --json` output — if you change a shared key, that test should stop
   you.
7. **All HTTP goes through `HttpClient`.** One retry policy, one timeout, one redaction
   pass. Secrets never reach an error message or a log line. `fetchImpl` is injected so no
   test ever touches the network.
8. **Verify API shapes against the provider's docs before coding them.** Every endpoint,
   parameter and field in `src/providers/` was read off the platform's own reference. Cite
   the source in a comment when it is not obvious, and date claims about what an API lacks.
9. **One diagnostic per real problem, with a stable `code`.** Codes are greppable and
   effectively public API (`not-configured`, `group-by-reduced`, `cost-unattributed`,
   `costs-unavailable`, `names-unavailable`, `local-tool-unavailable`,
   `model-id-canonicalized`, `price-missing`, `timezone-approximation`, …). Reuse before
   inventing.
10. **Comments explain why, not what.** Especially: why a platform is queried the way it is,
    and which decisions are assumptions rather than documented behaviour.
11. **Say when a number may be double-counted.** Sources can overlap — local agent logs
    against the platform that billed the same session, one API key visible to two
    management keys. Deduplicate on evidence (a key hash, a masked label); where no
    evidence exists, warn (`local-overlap-possible`) rather than quietly adding or
    dropping.
12. **A shape the grain cannot support is not drawn.** `statistics.ts` reads records a
    second time; it never invents resolution the source did not report. A whole-day bucket
    is excluded from a time-of-day statistic, not spread across 24 hours, and the excluded
    magnitude is stated (`time-of-day-partial`). A derived statistic is `null` when it
    cannot be computed, and a panel is absent rather than flat. Consequence, accepted and
    documented: those panels do not reconcile with the report's totals on a mixed run.
13. **The figure carries its own provenance.** `chart/` output travels without the table,
    so its caption states the window, the cost provenance, the price sources and every
    source that did not fully report. Visual language follows maurice-frank.com, where the
    page is published: white surface, flat, hairline rules, Atkinson Hyperlegible Next,
    monochrome ink, a monochrome sequential ramp for ordered token classes, vendor brand
    colours as the only hues (a colour under 3:1 on white keeps its fill and takes a darker
    edge from `inkOf`). Projections are dashed and labelled as estimates. Vendor
    marks are the vendor's own logo, inlined as SVG (LobeHub's MIT set, source and licence
    in `brand/vendor-marks/`) and drawn in the palette's colour, and a name that does not
    identify a vendor gets the neutral mark rather than a guess.

## Layout

```
src/
  index.ts          the public entry: the library surface `import 'aiusage'` resolves to
  types.ts          domain vocabulary: UsageRecord, CostRecord, capabilities, diagnostics
  models.ts         canonical model identity (vendor prefix and snapshot date stripped)
  version.ts        the package version, read from package.json at runtime
  config.ts         env → credentials + runtime knobs; no config framework
  dates.ts          windows, timezone-aware period keys, UTC-bucket reality
  money.ts          micro-USD arithmetic and exact proportional allocation
  http.ts           the only fetch path: retries, timeouts, redaction, query encoding
  concurrency.ts    bounded fan-out
  collect.ts        runs the providers, one result per platform including skipped ones
  cost.ts           measurement → money, with provenance (reported/allocated/imported/…)
  aggregate.ts      grouping by period and by dimension (incl. agent)
  statistics.ts     derived shape: time of day, spend concentration — never a total
  report.ts         the JSON contract (ccusage-shaped + additive meta/statistics)
  render.ts         terminal tables, capability matrix, notices
  chart/            the report: tokens.ts (visual vocabulary + vendor marks),
                    figure.ts (the SVG panels), page.ts (printable HTML)
  cli.ts            argument parsing and command dispatch (pure; returns an exit code)
  bin.ts            the executable: process wiring only
  pricing/          price books: platform catalogues, LiteLLM table, disk cache
  providers/        one module per platform, plus ccusage.ts (local agents) and pagination
tests/              vitest; fixtures inline, HTTP stubbed, integration.test.ts spans every source
```

## Conventions

- TypeScript, ESM, **zero runtime dependencies** (Node built-ins only) — `npx aiusage`
  should start fast and pull nothing.
- Platform payload types are declared locally in each provider with every field optional:
  these are untrusted responses, and `noUncheckedIndexedAccess` /
  `exactOptionalPropertyTypes` are on.
- Provider modules export `create<Platform>Provider(credentials)` and
  `<PLATFORM>_CAPABILITIES`; they never read `process.env` themselves.
- Anything with a side effect is injected: `fetchImpl` for HTTP, a `CommandRunner` for the
  ccusage subprocess, `writeFile` on `CliEnvironment` for `--out`. No test spawns a process
  or writes to the real filesystem outside a temp dir.
- Test names state the behaviour and the reason ("reports usage as unsupported and never as
  zero"), not the function name.
- Snake_case only where a platform's wire format demands it.

## Workflow

```bash
mise run setup     # cold start: toolchain, frozen deps, git hooks, verify
mise run check     # lint + format-check + typecheck + tests — the local gate
mise run test      # tests only; also the pre-push hook
mise run build     # tsc → dist/
mise run audit     # osv-scanner against pnpm-lock.yaml
mise run secrets   # gitleaks over the working tree (.gitleaks.toml scopes it)
mise run report    # render the figure into AIUSAGE_REPORT_DIR (the scheduled job)
```

CI reaches the same gates through the prek hooks — one definition of the checks, run
per-file at commit, tests-only at push, whole-repo in the workflow — and adds `build`,
`secrets` and `audit` on top.

Dependencies via `pnpm add`; never hand-edit `pnpm-lock.yaml`. Tool versions live in
`mise.toml` and nowhere else.

## Publishing

This is a published npm package, so **no path, host or account from one machine may reach
the code**. Anything machine-specific is an environment variable with a documented default
that works anywhere (`AIUSAGE_REPORT_DIR` defaults to the working directory) — a personal
path baked into a default is a bug, not a convenience.

The tarball is `dist/` plus `src/`: the sources ship so the emitted source maps and
declaration maps resolve. `npm pack --dry-run` before believing otherwise. Releases run
from [`.github/workflows/release.yml`](.github/workflows/release.yml) on a published
GitHub release tagged `v<version>`; it re-runs CI's gate and publishes with provenance.

## Definition of done

- `mise run check` is green.
- New logic has a direct test; a new provider has a fixture-driven test covering its
  success path, its degraded path (reduced grouping / missing names / failed cost) and its
  auth failure.
- Any new cost or token path carries a provenance label and is reflected in
  `ProviderCapabilities`.
- README's capability matrix and `.env.example` match what the code actually does.
- No machine-specific path, host or account appears outside a gitignored `.env`.
- Assumptions that could not be verified are marked `UNRESOLVED` in the code and listed
  under "Known limits" in the README.

## Shipping

A change is done when it is released and running, not when the files are edited. Unless the
user says otherwise, carry every change through without asking again: `mise run check`, commit
to `main` and push. If the change alters the published package, bump `version` in
`package.json` in that commit and publish a GitHub release tagged `v<version>`
(`gh release create v<version> --generate-notes`); CI publishes to npm. The local install is
this checkout, which the daily LaunchAgent rebuilds through `mise run report`, so pulling
`main` is the update. Force-pushes and history rewrites still need explicit confirmation.
