# AI Agent Trading I

## What this project is

Building an **agentic equity research terminal for Indian markets** — NSE and BSE. It is explicitly
**not a trading system**: no order execution, no backtesting, no position sizing. The user decided
this deliberately. Do not add execution, and do not treat a well-cited research answer as a
validated trading signal.

The work is an extension of `TauricResearch/TradingAgents` (Apache-2.0), which serves US listings
only, to cover Indian listings.

## Layout

This is a fork of upstream TradingAgents, cut from **`d25ed95` (v1.0.4)** as a shallow clone.
`origin` is `Hiteshgoyalggn/TradingAgents`; `upstream` is `TauricResearch/TradingAgents`. Never push
to `upstream`. The history is one commit deep: run `git fetch --unshallow` before anything that needs
it.

| Path                                   | What                                                                                                                                                              |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/data/india/`                      | The India provider: `symbols.ts` (which keys it serves), `client.ts` (transport), `fundamentals.ts` (`statements` over FMP), `profiles.ts` (`profiles` over FMP). |
| `docs/india-provider-spec.md`          | The design: provider contract, wiring, capability-by-capability mapping, source survey, build order. Read this before touching `src/data/india/`.                 |
| `scripts/india-routing-check.ts`       | The offline proof of the provider: 50 checks, no network.                                                                                                         |
| `scripts/probe-india-fundamentals.mjs` | Tests a data vendor's Indian fundamentals before paying for it. Zero deps, plain `node`.                                                                          |
| `scripts/probe-selftest.mjs`           | Proves the probe offline, no key, no network.                                                                                                                     |

## Commands

Run from the repository root.

```bash
npm run typecheck && npm run lint                            # the repo's CI gate minus compile
./node_modules/.bin/bun scripts/india-routing-check.ts       # 50 checks, offline
PROBE_API_KEY=self-test-key-not-real node scripts/probe-selftest.mjs          # 37 checks, offline
PROBE_API_KEY=<fmp-key> node scripts/probe-india-fundamentals.mjs --vendor fmp  # needs a real key
```

Run all three before saying anything works. The routing check is network-free by design — if it ever
makes a request, that is itself a failure.

## State

| Stage | Capability                                   | State                                                             |
| ----- | -------------------------------------------- | ----------------------------------------------------------------- |
| 0     | routing, venue resolution, provider skeleton | built, verified                                                   |
| 1     | `corporateActions`                           | built in the **Yahoo** provider, **live-checked**                 |
| 2     | `quotes`, `priceHistory`                     | **already work** through Yahoo for `.NS`/`.BO`, live-checked      |
| 3     | `statements`                                 | built (`src/data/india/fundamentals.ts`), **fixture-tested only** |
| 4     | `profiles`                                   | built (`src/data/india/profiles.ts`), **fixture-tested only**     |

Stages 3 and 4 have never run against a live key. Say "written and tested against fixtures",
not "working".

Not built, and deliberately so: `filings.section` (hardcoded to US 10-K structure), `ownership`
(Form 4 / 13F schemas), `crossSections` (CIK + GICS + `us-gaap`). See `docs/india-provider-spec.md` section 5.

## Traps — each of these cost a debugging cycle or was caught only by testing

**Router error kinds decide failover.** `unsupported`, `unavailable`, `rate_limited`, `quota`,
`rejected`, `not_configured` → the next provider is asked. `no_data` and `invalid` → **the chain
ends**. The India provider sits first in `ROUTES`, so a US symbol must be refused as `unsupported`
_locally, with no network call_, or US coverage breaks silently. `src/data/india/symbols.ts` is the
load-bearing file for this.

**Yahoo serves BSE by ticker, never by scrip code.** `RELIANCE.BO` answers; `500325.BO` comes back
empty. `resolve()` keeps a scrip code in `symbol`, sets `scripCode: true`, and leaves `yahoo: null`.
The spec originally got this wrong and testing caught it.

**Yahoo reports an Indian bonus issue as a split**, with the right ratio (a 1:1 bonus arrives as
`2:1`), and its dividend amounts are already restated for later splits. Both match what
`CorporateAction.value` asks for, so no special handling is needed. Verified on live data.

**FMP's `/api/v3` is retired** — current keys get `403 Legacy Endpoint no longer supported`. Use
`/stable`. The symbol is a **query parameter**, not a path segment. And the docs page
`/developer/docs/stable/cashflow-statement` documents the endpoint `/stable/cash-flow-statement` —
two different spellings. FMP's docs refuse automated fetches (403); read them in the browser pane.

**FMP auth goes in a header** (`apikey: KEY`), not the query string, so the key never enters a URL,
a log or a shell history. The probe enforces this and tests for leaks.

**FMP admits statements are sometimes scaled by 1,000 or 1,000,000.** `scaleSuspects()` detects it
as a thousandfold step between neighbouring periods — an absolute magnitude threshold would be wrong
inside a provider, since a small company genuinely has small revenue.

**FMP returns `0` for a ratio it did not compute.** Its own documented example gives Apple a
dividend payout ratio of 11.9% beside a dividend yield of 0. `suspectZeros()` in
`src/data/india/profiles.ts` reports such a field missing instead: a ratio with no possible zero
(P/E, PEG, P/B, P/S) that comes back 0, and a zero dividend yield only when the payout ratio or last
dividend is positive — so a company that really pays nothing keeps its zero.

**FMP's sector and industry are not GICS.** They are FMP's own labels. `industry_group` and
`sub_industry` are deliberately left unset, because `crossSections` screens on real GICS codes and a
guessed one misfiles a company silently.

**FMP's docs slug and endpoint path differ more than once.** The company profile is documented at
`/developer/docs/stable/profile-symbol` and served at `/stable/profile`; TTM ratios are documented at
`/developer/docs/stable/metrics-ratios-ttm` and served at `/stable/ratios-ttm`. Guessing the docs URL
from the endpoint gives a 404.

**Tests live in `scripts/`, not `src/`.** `tsconfig.json` sets `"types": ["node"]`, so anything in
`src/` importing `bun:test` fails typecheck; `scripts/tsconfig.json` sets `"types": ["bun"]` and is
covered by `npm run typecheck`. **The upstream repo has no test framework at all** — CI is
typecheck + lint + compile + `scripts/smoke.sh`. Follow that grain: plain `node:assert` run under
the `bun` already in devDependencies. Do not add a test runner.

**Biome reformats on save-equivalent.** Run `./node_modules/.bin/biome check --write <paths>` after
edits, then re-run typecheck. It collapses multi-line imports, which breaks exact-match string edits
made afterwards.

## Honesty rules this codebase follows

The citation system renders every figure with a source reference, so a wrong or invented value is
presented to the user as a sourced fact. Therefore:

- **Never invent an identifier.** An Indian filer has no CIK, so `registrants` is `[]` — a CIN is not
  a CIK. An international symbol has no SEC accession, so `sources` is `null`.
- **Never claim a basis you do not have.** FMP states neither consolidated nor standalone; Indian
  companies file both. Carry the caveat on the answer.
- **A missing field is `null`, never `0`.** `Number("")` is `0` — this exact bug was caught by the
  probe self-test.
- **A transport failure is never a fact about the market.** That is `unavailable`, not `no_data`.
- Use `field_states` and `notes` to make absence visible rather than returning a confident null.

## Open questions

- **FMP's Indian coverage depth is unverified.** No key has been reachable from any session so far
  (no `env` block in `~/.claude/settings.json`, nothing in the environment). One live probe run
  settles it.
- Before trusting stage 3 in anger, spot-check two companies' revenue and net profit against their
  own filed results. A fixture test proves the mapping is faithful to FMP's documented shape, not
  that FMP's numbers are right.
- NSE/BSE announcement feeds are undocumented and may conflict with the exchanges' terms of use,
  which have not been reviewed. Prefer a licensed vendor for anything continuous or distributed.

## Rejected

`swcstudiospace/PumpDesk` — reviewed and rejected for this purpose. A Solana memecoin paper desk:
no equity concepts, no execution, toy strategies. Its governance ideas are worth knowing (evidence
grading, promotion ladder, look-ahead canary tests) but none of its code is reusable here.
