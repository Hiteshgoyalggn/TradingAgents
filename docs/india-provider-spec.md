# Spec: an `india` data provider for TradingAgents

Target: `TauricResearch/TradingAgents` @ `d25ed95` (v1.0.4, TypeScript, Apache-2.0).
Goal: light up the Equity Research / Macro / Quant / Risk agents on NSE- and BSE-listed
companies, which Tauric's API does not serve ("The securities served are a set of US listings";
a listing outside that set returns `404 not_supported`).

Written 2026-12-26, revised the same day after stages 0 and 1 were built and run. Every claim
about the codebase below was read off the source; claims marked **checked** were run against the
live source on 2026-12-26. Everything else carries a confidence level and needs re-checking before
you build against it.

**Built so far:** stage 0 (routing, venue resolution, the provider skeleton,
`scripts/india-routing-check.ts`), stage 1 (`corporateActions`, from Yahoo, no key) and stage 3
(`statements`) and stage 4 (`profiles`), both over FMP's stable API — written and tested against
fixtures, neither yet run against a live key. 50/50 checks pass; `npm run typecheck` and `npm run lint` are clean.

---

## 1. Why this is a bounded job

The repo was built for exactly this. Three facts make it cheap:

1. **One interface per capability.** `src/data/capabilities.ts` (890 lines) declares 15
   capability interfaces and the result types. Nothing above `src/data/` knows which provider
   answered except through `source` and `notes` on each result.
2. **One routing table.** `src/data/routes.ts` is, in its own words, "The one place that says
   which providers serve each capability, in order."
3. **Every method is optional.** The `Implementation<C>` mapped type makes each method a `?:`
   field, and the router skips "a provider that is not configured, or does not implement the
   method asked." You implement only what you can actually serve, and ship in stages.

The provider contract is the whole surface you must satisfy:

```ts
export type DataProvider = {
  name: string;
  syncs?: true; // may its data be copied to a synced session?
  capabilities: { [Name in Capability]?: Implementation<Capabilities[Name]> };
};
```

Note `Implementation<C>` strips the `Sourced<>` wrapper: **your methods return bare data**, and
the router adds `source`, `notes`, `after` and `syncs`. Do not wrap results yourself.

---

## 2. Wiring (4 edits, all small)

### 2.1 `src/data/routes.ts`

Add the provider name and put it **first** on every capability it serves:

```ts
export type ProviderName = "tauric" | "yahoo" | "polymarket" | "india";

export const ROUTES = {
  quotes: ["india", "tauric", "yahoo"],
  priceHistory: ["india", "tauric", "yahoo"],
  statements: ["india", "tauric"],
  filings: ["india", "tauric"],
  news: ["india", "tauric"],
  profiles: ["india", "tauric"],
  corporateActions: ["india", "tauric"],
  technicals: ["tauric"], // leave: compute locally instead, see 4.9
  macroSeries: ["india", "tauric"],
  instruments: ["india", "tauric"],
  markets: ["india", "tauric"],
  ownership: ["tauric"], // see 5.2
  crossSections: ["tauric"], // see 5.3
  syntheses: ["tauric"],
  predictionMarkets: ["polymarket"],
} as const;
```

**India first is deliberate, and it is safe only if §3 is obeyed.** Putting it first means an
Indian symbol is answered by the right source even when a Tauric key is present; a US symbol
must fall through to Tauric with no network call wasted.

### 2.2 `src/data/capabilities.ts`

No change needed unless you extend `Instrument.venue` handling. The `Instrument` type already
carries `currency`, `price_scale`, `venue` and `classification`, which is all INR/NSE needs.

### 2.3 `src/engine/factory.ts`

In `dataProviders()` (line ~262), register it alongside Yahoo:

```ts
import { indiaProvider } from "../data/india/provider.js";
// ...
return {
  ...(settings.tauricKey ? { tauric: tauricProvider(/* ... */) } : {}),
  ...(settings.indiaKey ? { india: indiaProvider({ apiKey: settings.indiaKey, now: clock,
       ...(settings.fetch ? { fetch: settings.fetch } : {}) }) } : {}),
  yahoo: yahooProvider({ now: clock, ...(settings.fetch ? { fetch: settings.fetch } : {}) }),
  polymarket: polymarketProvider(new PolymarketClient(settings.fetch ?? fetch)),
};
```

### 2.4 `src/config/`

Add `indiaKey` to `EngineSettings` and to the credential store (`src/config/credentials.ts`),
following how `tauricKey` is threaded. Also add it to the `/login` flow in
`src/cli/setup/setup-flows.ts` if you want interactive setup.

### 2.5 New files

```
src/data/india/
  provider.ts      # the DataProvider object; thin, delegates to the modules below
  client.ts        # HTTP transport, auth, retry, rate limiting
  symbols.ts       # ticker <-> venue resolution, see §3.2
  quotes.ts        # quotes + priceHistory
  fundamentals.ts  # statements + profiles
  filings.ts       # filings (announcements) + corporateActions
  news.ts          # news
  macro.ts         # macroSeries
  markets.ts       # markets (indices, movers, sectors)
  normalise.ts     # Ind AS line-item -> canonical statement line mapping, see §4.3
```

---

## 3. The two rules that make or break it

### 3.1 Throw the right error kind

Read `src/data/errors.ts` and `src/data/router.ts` before writing a line. The router's failover
set is:

```ts
const NEXT = new Set(["unsupported", "unavailable", "rate_limited", "quota", "rejected", "not_configured"]);
```

Everything else **stops the chain**: `no_data` and `invalid` are treated as answers about the
market and the next provider is never asked.

Therefore:

- A US ticker reaching the india provider → `throw new DataError("unsupported", "...", { source: "India" })`.
  Tauric then answers. **Decide this locally in `symbols.ts` with no HTTP call** — otherwise
  every US lookup pays an Indian round trip.
- An Indian ticker your source genuinely has no data for → `no_data`. Correct: it stops the
  chain, and Tauric would not have it either.
- Never report a transport failure as `no_data`. The file says it outright: "A failure of the
  source or its transport is never reported as a fact about the market." Use `unavailable`.
- Ambiguous symbol (e.g. bare `INFY`, which exists on both NSE and BSE) → `invalid` with
  `details.candidates: [{ symbol, name }]`, so the model can ask again precisely. This mirrors
  Tauric's `409 ambiguous_instrument`.

### 3.2 Symbol convention

`src/data/instrument-key.ts` parses a **bare ticker as a security with no venue**, uppercased.
Venue-qualified form is `MIC:SYMBOL`. Yahoo already maps `XNSE` → `.NS` and `XBOM` → `.BO`
(`src/data/yahoo/provider.ts`, the `VENUES` table), so follow it:

| Input               | Meaning                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| `XNSE:RELIANCE`     | NSE listing, unambiguous — serve it                                                                |
| `XBOM:RELIANCE`     | BSE listing by symbol — serve it                                                                   |
| `XBOM:500325`       | BSE listing by scrip code — a valid BSE identifier, but **Yahoo does not serve it** (see below)    |
| `RELIANCE`          | ambiguous → `invalid` + candidates, **or** default to NSE if you prefer ergonomics; document which |
| `AAPL`, `XNAS:AAPL` | not ours → `unsupported`, no network call                                                          |

`symbols.ts` needs a local resolver: a bundled symbol table (NSE and BSE both publish full
equity lists as CSV) refreshed on a schedule, mapping symbol ⇄ scrip code ⇄ ISIN ⇄ company name.
ISIN is the only stable join key across NSE, BSE and most vendors — key your internal cache on
ISIN, not on ticker.

**Checked 2026-12-26.** Yahoo answers `RELIANCE.NS` (exchange `NSI`, INR, `Asia/Kolkata`) and
`RELIANCE.BO` (exchange `BSE`), but a quote for `500325.BO` comes back **empty** — Yahoo serves a
BSE listing by its ticker, never by its scrip code. So `resolve()` keeps a scrip code in `symbol`,
sets `scripCode: true`, and leaves `yahoo: null`; translating a scrip code to a ticker needs the
symbol table. The Nifty 50 (`^NSEI`) and the Sensex (`^BSESN`) both answer, which is what the
`markets` capability will want later.

Set on every `Instrument` you return: `currency: "INR"`, `venue: "XNSE"` or `"XBOM"`,
`price_scale: 1`, `classification: { instrument_type: "stock" }`.

---

## 4. Capability-by-capability

Priority: **P0** = without it the India mode is pointless. **P1** = the Equity Research agent
needs it to be useful. **P2** = nice to have.

### 4.1 `priceHistory` — P0

```ts
daily(instrument, { from, to }): Promise<DailyBars>
dailyPair(symbols, { from, to }): Promise<[DailyBars, DailyBars]>
intraday(symbol, { interval: "15m" | "1h", start, end? }): Promise<IntradayBars>
referenceRates(pair, { from, to }): Promise<ReferenceRates>   // skip; FX, not ours
```

Already works through Yahoo for `.NS`/`.BO`, so this is the one capability you may legitimately
leave alone at first. Implement it only to get better adjustment quality or intraday bars
(Yahoo's intraday history for Indian listings is short).

Hard requirements, copied from how the Yahoo provider behaves:

- **Completed sessions only.** Never emit the session under way. Yahoo filters on
  exchange-local date vs `currentTradingPeriod.regular.end`; do the same against IST and the
  NSE session close (15:30 IST), and account for the post-close window.
- **`price_basis` must be honest.** Yahoo returns `"split_dividend_adjusted"` and drops any bar
  without an adjusted close rather than showing it unadjusted. If your source gives unadjusted
  closes, either adjust them yourself from the corporate-actions feed or state
  `price_basis: "unadjusted"` — do not mislabel. `src/compute/risk.ts` has a `SPLIT_LIKE =
  -0.45` guard that will flag a suspected unadjusted split, but do not rely on it.
- `revision`: `"final"` once a later completed session exists, `"provisional"` otherwise.
- Dates are **exchange-local** (`Asia/Kolkata`), formatted `YYYY-MM-DD`. Use
  `Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" })` as the repo does.

### 4.2 `quotes` — P0

```ts
quote(instrument): Promise<Quote>
many(instruments): Promise<QuoteBatch>
```

`many` must be partial-tolerant: unresolvable instruments go in `errors[]` with a `kind`, not
thrown. The router re-asks later providers for just those (`BATCHES` contains `quotes.many`).

Populate `price_time`, `session_date`, `market_state`, `previous_close`, `change`,
`change_percent`, `day` (`{ open, high, low, volume }`), `range_52w`, `market_cap`. Where a
field is absent, set it `null` and explain it in `field_states`, which the agents surface.

### 4.3 `statements` — **P1, and this is the whole point of the exercise**

```ts
statement(symbol, { statement: "income_statement" | "balance_sheet" | "cash_flow",
                    periodType: "quarterly" | "annual", limit, cursor? }): Promise<Statement>
```

This is the capability whose absence blinds the Equity Research agent. It is also the hardest,
because of a taxonomy mismatch:

- Tauric serves `us-gaap:` XBRL concepts from SEC filings.
- Indian companies file **Ind AS** results to the exchanges, in the exchange's own XBRL taxonomy,
  on a quarterly (`Reg 33`) and annual basis.

So `normalise.ts` must map Ind AS tags to the canonical `StatementLine.line` names the rest of
the app and the agents expect. Budget real time for this — it is the main engineering cost of
the whole provider, and it is where correctness errors will hide. Specific traps:

- **Standalone vs consolidated.** Indian results come in both. Pick consolidated by default,
  state which in `field_states`, and never silently mix them across periods.
- **Units.** Indian filings are usually in ₹ lakh or ₹ crore. `StatementLine.unit` is "the unit
  as filed", and `CrossSectionRow` wants "the value in base units (the unit's multiplier
  applied)". Normalise to base INR and set `unit: "INR"`; a crore/lakh slip is a 10²–10⁷ error
  that will sail straight through to a DCF.
- **Fiscal year.** Indian FY ends 31 March. The `periods[].period_end` field carries this
  correctly, but anything that assumes a December year-end will mis-align comparisons.
- **`registrants`.** The type is SEC-shaped (`cik`, `complete`, `complete_reason`). Put the
  CIN (Corporate Identity Number) in `cik` and document the substitution, or leave the array
  empty. Do not invent CIKs.
- **`sources[]` per line.** Each value should cite the filing it came from. Use the exchange
  announcement id in `accession`, the result type in `form`, and the exchange's dissemination
  time in `accepted_at`.

**Point-in-time.** Tauric's equivalent endpoint supports `known_at` and
`as_first_reported` vs `latest` assertions, which is what prevents restatement look-ahead bias.
The `Statements` interface here has no `knownAt` parameter, so you cannot express it through
this capability. Store `accepted_at` per value anyway — if you later want point-in-time, the
data will be there and the interface can be widened.

### 4.4 `filings` — P1

```ts
list(symbol, { limit, forms?, cursor? }): Promise<FilingList>
section(target: { symbol, accession, section }, { cursor? }): Promise<FilingSectionText>
```

Map "filings" to **exchange corporate announcements** (NSE/BSE `Reg 30` disclosures, results
intimations, board-meeting outcomes, investor presentations).

- `form`: use the exchange's announcement category (`"Results"`, `"Board Meeting"`,
  `"Corp. Action"`, `"Investor Presentation"`).
- `accession`: the announcement id. `cik`: CIN or empty. `predecessor`: always `false`.
- `accepted_at`: the exchange dissemination timestamp — the thing that actually matters for
  timing analysis. Preserve it to the second, in IST, as an ISO instant with offset.
- `url`: the attachment URL.

**`section()` does not map.** `FILING_SECTIONS` is `["business", "risk_factors", "mdna",
"market_risk", "financial_statements"]` — the section structure of a US 10-K. Indian annual
reports have an MD&A and a business-overview section but no fixed machine-readable sectioning,
and announcements are PDFs. Options, in order of honesty:

1. Omit `section` entirely. The router skips an unimplemented method; the agent is told the
   text is unavailable. **Recommended for v1.**
2. Implement `section` for `mdna` and `business` only, from annual-report PDF extraction, and
   return `field_states.content` explaining the absence for the other three.

Do not fabricate a section mapping. A `risk_factors` that is really a random PDF page is worse
than nothing, because the citation system will make it look sourced.

### 4.5 `profiles` — **BUILT** (`src/data/india/profiles.ts`, FMP, fixture-tested)

```ts
profile(symbol): Promise<Profile>      // 40 declared fields
analyst(symbol): Promise<Record<string, unknown>>
calendar(symbol): Promise<Record<string, unknown>>
```

`PROFILE_FIELDS` is a flat list of 40 fields (sector, industry, market cap, PE, margins, ROE,
debt/equity, dividend yield, shares outstanding, float, beta, institutional/insider ownership,
description…). Most are computable from statements + price history once §4.3 works; fill what
you have and mark the rest in `field_states` with a reason. `financial_currency: "INR"`.

Sector/industry: Indian sources use their own classifications, not GICS. The `SECTORS` const
used by `crossSections` is GICS-based — if you want sector screens to work later, map to GICS
now and keep the source's own label alongside it.

`analyst` and `calendar` return untyped records, so they are permissive. `calendar` is worth
doing early: the next board-meeting / results date is available from the exchanges and is
directly useful to the Equity Research agent.

**As built.** Three FMP stable calls make one profile, so a profile costs up to three requests:
`/stable/profile` (sector, industry, country, currency, market cap, beta, employees, website,
description), `/stable/ratios-ttm` (P/E, PEG, P/B, P/S, net and operating margin, debt/equity,
current and quick ratio, dividend rate and yield, payout ratio, enterprise value) and
`/stable/key-metrics-ttm` (return on assets, return on equity). The company call must succeed; the
two metric calls may fail without taking the profile with them, and the fields they would have
filled carry the reason in `field_states`. 24 of the contract's 46 fields are filled; each of the
other 22 has an entry in `ABSENT` saying what would be needed.

**GICS is left empty, not guessed.** FMP returns one sector label and one industry label of its own
classification. `industry_group` and `sub_industry` stay unset and `dataset_status.complete` is
`false` with that as the reason, because `crossSections` screens on real GICS codes and a guessed
code would put a company in the wrong screen silently.

**A zero is not an answer.** FMP returns `0` for ratios it did not compute. Its own documented
example shows Apple with `dividendPayoutRatioTTM` 0.1189 and `dividendYieldTTM` 0, which cannot both
be true. `suspectZeros()` applies two rules: a ratio with no possible zero (P/E, PEG, P/B, P/S) that
comes back 0 is reported missing; and a zero dividend yield or per-share dividend is reported
missing only when the payout ratio or last dividend is positive, so a company that genuinely pays
nothing keeps its zero. Both branches are tested, and the probe reports the inconsistency when it
sees it live.

`analyst` and `calendar` are implemented and refuse with `unavailable`. FMP's analyst coverage and
earnings calendar are built on US estimate and filing feeds and nothing confirms either carries
Indian listings; the next board-meeting and results dates come from the exchanges, which this
provider does not read.

### 4.6 `corporateActions` — **BUILT** (from Yahoo, no key)

```ts
list(symbol): Promise<CorporateActionList>
```

Smallest high-value capability: one method, a simple type.

**This turned out not to need an Indian vendor at all.** `yahoo-finance2` — already a dependency —
returns split and dividend events for Indian listings when `chart()` is called with
`events: "div|split"`. So this is implemented in the **Yahoo** provider rather than the India one,
and `ROUTES.corporateActions` is `["india", "tauric", "yahoo"]`. The effect: an Indian listing is
refused by India (unbuilt) and by Tauric (US only) and answered by Yahoo, which reports
`source: "Yahoo"` honestly; a US listing is still answered by Tauric first, with Yahoo now a
fallback it did not have before.

Checked against live data on 2026-12-26: NSE Reliance returns 35 actions (4 splits, 31 dividends),
BSE Reliance 32, NSE TCS 93. Two findings worth keeping:

- **A bonus issue arrives as a split, with the right ratio.** Reliance's 2017 and 2024 1:1 bonuses
  both come back as `2:1`, which is exactly what `value` asks for (shares after ÷ shares before).
  The spec's guess here was right, and no special handling is needed.
- **Dividend amounts are already restated for later splits** — Reliance's 2017 ₹11 dividend reads
  as `2.724` after two subsequent 2:1 splits. That is precisely what `CorporateAction.value` asks
  for ("the amount per share after later splits"), so Yahoo's convention and the contract agree.
- **NSE and BSE histories differ.** BSE Reliance is missing the 1997 split and has a different
  dividend series. Neither listing's list is authoritative for the other; do not merge them, and
  remember the type's own warning that "an empty list does not establish that there were none."

What is still worth an Indian source later: rights issues (no slot in this type), and the exchange's
own announcement of an action before Yahoo reflects it.

NSE and BSE both publish corporate actions (ex-dates for dividends, bonuses, splits, rights).

- `action_type`: `"split"` or `"dividend"`. A **bonus issue** has no slot in this type — map it
  to `"split"` with the equivalent ratio (`value` = shares after ÷ shares before) and say so in
  `field_states`. A rights issue does not map; leave it out.
- `value` for a split is the ratio (4 for 4:1); for cash it is INR per share **after later
  splits**. Read that comment in `capabilities.ts` carefully; getting it backwards corrupts
  every adjusted series you derive.
- The type's own docstring is the right posture: "an empty list does not establish that there
  were none." Set `stale` and `through` truthfully.

If you implement §4.1's own adjusted prices, this feed is the input to that adjustment, so build
it first.

### 4.7 `news` — P2

```ts
articles(query): Promise<ArticlePage>
article(id): Promise<ArticleDetail>
```

`articles` is straightforward. `article` is demanding: `ArticleDetail` wants extracted `events`,
`figures` and `quotations`. Tauric fills these with its own extraction pipeline. You have three
choices: skip `article` (router skips it), fill it with empty arrays (honest but low value), or
run your own extraction. **Skip it in v1.**

The `NEWS_TOPICS` / `NEWS_EVENT_TYPES` / `NEWS_SENTIMENTS` / `NEWS_IMPACTS` consts are closed
enums the tool filters on — map your source's categories into them or ignore the filters, but
never emit a value outside the enum.

### 4.8 `macroSeries` — P2

```ts
search(query): Promise<SeriesMeta[]>
observations(key, { limit, end? }): Promise<SeriesObservations>
```

Needed for the Macro Strategy agent to say anything about India. Series keys are dotted
lowercase (`series:us.equity_index.sp500`), so use `in.cpi.combined`, `in.policy.repo_rate`,
`in.gdp.real_yoy`, `in.iip.general`.

`SeriesObservation` has a `known_from` field — populate it with the release date, not the
reference period. Indian CPI and IIP are revised, and `known_from` is what keeps a backtest or
a historical claim honest.

### 4.9 `technicals` — skip on purpose

`INDICATORS` lists 22 indicators with pinned definitions (RSI 14 Wilder, MACD 12/26/9, Bollinger
20/2, ATR 14 and 5). But `src/compute/indicators.ts` (698 lines) **already computes all of them
locally from daily bars**. Once `priceHistory` works for Indian listings, the agent's compute
path covers technicals without a provider. Leave `technicals` routed to Tauric and let it
return unsupported.

Same logic for the whole of `src/compute/` — `risk.ts`, `correlation.ts`, `optimize.ts`,
`portfolio.ts`, `valuation.ts`, `screen.ts` are all venue-agnostic and work off price series and
statement lines. **This is why `priceHistory` and `statements` are the only two capabilities
that truly matter.** Get those right and roughly 70% of the terminal's analytical surface
starts working on Indian names.

One thing to set: `PriceSeries.perYear` in `src/compute/risk.ts` defaults to 252, which is also
roughly right for NSE (≈250 sessions). No change needed, but confirm nothing hardcodes a US
holiday calendar — check `src/engine/calendar.ts` before trusting annualized figures.

### 4.10 `markets` — P2

```ts
view(view: MarketViewName): Promise<MarketView>
```

22 views are declared. Realistically serve: `indices` (Nifty 50, Nifty 500, Sensex, sectoral
indices), `gainers`, `losers`, `most_active`, `sectors`, `equity_summary`. Throw `unsupported`
for the rest (`yield_curve`, `central_banks`, `credit_spreads`, commodities, `crypto`, `fx`) and
Tauric will serve its US/global versions, which is the correct outcome — an Indian investor
still wants the US curve.

---

## 5. What deliberately does not port

| Capability          | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ownership`         | `transactions` is Form 4 shaped (`accession`, transaction codes, `owned_following`); `holders` is 13F shaped, down to "`value_unit`: dollars for filings since 2023, thousands before". India's SAST/insider disclosures and quarterly shareholding patterns are a different schema. A faithful mapping needs its own capability, not this one. Indian shareholding-pattern data is valuable — consider adding a new capability rather than distorting this one. |
| `crossSections`     | `financials()` keys on `ciks` and GICS `SECTORS`, reads `us-gaap` lines, and uses SEC `accession`/`form` attribution. Possible after §4.3 and a GICS mapping, but it is a v2 item.                                                                                                                                                                                                                                                                               |
| `syntheses`         | `digest`, `thesis`, `themes`, `research` are Tauric AI's own written output. Not data. Leave routed to Tauric.                                                                                                                                                                                                                                                                                                                                                   |
| `filings.section`   | US 10-K section structure. See §4.4.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `predictionMarkets` | Polymarket. Unrelated.                                                                                                                                                                                                                                                                                                                                                                                                                                           |

---

## 6. Candidate sources — verify before building

**Confidence levels are mine, from a search on 2026-12-26. None of this is confirmed against
official vendor documentation, and all of it needs a live test on real tickers before you
commit.**

| Capability                             | Candidate                                                                                                 | Confidence                                 | Note                                                                                                                                                                                                                                                                        |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| quotes, priceHistory, corporateActions | Yahoo (already wired)                                                                                     | **Checked**                                | `.NS` / `.BO` answer live: INR, `Asia/Kolkata`, `split_dividend_adjusted` daily bars, and split/dividend events. Free, no key. BSE by ticker only, never by scrip code.                                                                                                     |
| quotes, intraday                       | Broker APIs — Kite Connect, Upstox, AngelOne SmartAPI, Dhan, Fyers                                        | **High**                                   | All offer quotes + historical OHLC. Requires a funded broking account; historical data may be a paid add-on. No fundamentals.                                                                                                                                               |
| statements, profiles                   | Financial Modeling Prep                                                                                   | **API checked, coverage unchecked**        | Endpoints read off FMP's own docs 2026-12-26 — see below. International symbols are explicitly supported (its FAQ explains that `filingDate` is SEC-sourced and so unavailable for them). Indian _depth_ still unverified: run `probe-india-fundamentals.mjs --vendor fmp`. |
| statements, profiles                   | EODHD                                                                                                     | **Medium**                                 | Reported NSE/BSE fundamentals via `.NSE` tickers; depth unverified. Fundamentals plan quoted around $59.99/mo by a third-party comparison — confirm directly.                                                                                                               |
| statements, profiles                   | IndianAPI.in, TrueData Corporate Data API                                                                 | **Low**                                    | Mentioned as offering Indian financial statements. Unverified.                                                                                                                                                                                                              |
| filings, corporateActions              | NSE / BSE website JSON endpoints                                                                          | **Medium on existence, low on legitimacy** | Neither exchange offers an official free developer API. The filing pages read undocumented JSON endpoints that answer a plain GET; these change (the results endpoint moved in early 2025). **Both exchanges sell licensed data products — that is the supportable route.** |
| filings, corporateActions              | Apify actors (`foxlabs/india-listed-company-filings`, `data_daemon/nse-corporate-announcements`), FinEdge | **Medium**                                 | Third-party scrapers/vendors covering announcements, results with XBRL parsing, and corporate actions. Paid. Inherits the ToS question below.                                                                                                                               |
| macroSeries                            | RBI DBIE, MoSPI eSankhyiki, data.gov.in                                                                   | **Low**                                    | Both RBI and MoSPI publish extensive series (DBIE holds 11,000+ via the RBIDATA app) but **no documented public developer API was found**. Browser-oriented portals; third-party wrappers exist.                                                                            |
| markets                                | Broker APIs + NSE/BSE index feeds                                                                         | **Medium**                                 | Index levels and movers. Same sourcing question as filings.                                                                                                                                                                                                                 |

### FMP's stable API, as of 2026-12-26

Read off FMP's own documentation in a browser (its docs refuse automated fetches). The older
`/api/v3/...` paths are retired — current keys are reported to get 403 "Legacy Endpoint no longer
supported" — so code written against v3 will read as missing coverage rather than as a wrong path.

| Purpose                 | Endpoint                                                                     |
| ----------------------- | ---------------------------------------------------------------------------- |
| Income statement        | `https://financialmodelingprep.com/stable/income-statement?symbol=X`         |
| Balance sheet           | `https://financialmodelingprep.com/stable/balance-sheet-statement?symbol=X`  |
| Cash flow               | `https://financialmodelingprep.com/stable/cash-flow-statement?symbol=X`      |
| Company profile         | `https://financialmodelingprep.com/stable/profile?symbol=X`                  |
| Where else it is listed | `https://financialmodelingprep.com/stable/search-exchange-variants?symbol=X` |

- **Auth:** either the header `apikey: YOUR_API_KEY` or `?apikey=`. Prefer the header: the key then
  never enters a URL, a log or a shell history.
- **Symbol is a query parameter**, not a path segment, which is the other way round from v3.
- `period` accepts `Q1`, `Q2`, `Q3`, `Q4`, `FY`, `annual`, `quarter`. Both `period` and `limit` are
  marked "Limited Access", and a free key returns four years of income statements.
- **Watch the two spellings:** the docs page is `/developer/docs/stable/cashflow-statement`; the
  endpoint it documents is `/stable/cash-flow-statement`.
- Statement fields: `date` (period end), `reportedCurrency`, `fiscalYear`, `period`, `revenue`,
  `netIncome`, `bottomLineNetIncome`; balance sheet adds `totalAssets`, `totalLiabilities`,
  `totalStockholdersEquity`, `totalLiabilitiesAndTotalEquity`, `minorityInterest`. Responses are
  JSON arrays, newest period first.
- Profile fields: `price`, `currency`, `exchange`, `exchangeFullName`, `marketCap`, `isin`,
  `country`, `sector`, `industry`, `isActivelyTrading`. **`isin` and `country` are how you confirm
  you have the Indian listing** and not a same-ticker company elsewhere.
- Two FAQ answers matter here. International symbols do not report to the SEC, so `filingDate` is
  mapped to the report date — do not read it as a filing date for an Indian company. And FMP
  acknowledges that statements are sometimes returned scaled by 1,000 or 1,000,000, asking users to
  report it: the units check in section 8 is therefore not hypothetical.
- `/stable/profile?symbol=RELIANCE.NS` answers `401 Invalid API KEY` without a key, which confirms
  the path resolves; everything past that needs a key.

### Legal note, read it

Scraping undocumented exchange endpoints works until it doesn't, and **may conflict with NSE's
and BSE's terms of use**. I have not reviewed those terms. Before you build a dependency on
them: read each source's ToS, and prefer a licensed vendor or the exchanges' own data products
for anything you intend to run continuously, share, or build a product on. A personal research
tool and a distributed product are different legal situations. If in doubt, pay a vendor — the
cost is lower than the rework.

---

## 7. Build order

| Stage  | Work                                                                                      | Unlocks                                                                                                                                                                                                                                                         |
| ------ | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **0**  | `symbols.ts` + `client.ts` + the 4 wiring edits + a provider that implements nothing      | Fall-through proven: Indian symbols routed, US symbols untouched. Test this before anything else.                                                                                                                                                               |
| **1**  | ~~`corporateActions`~~ **done**                                                           | Built in the Yahoo provider, no key, live-checked. Validates the whole shape end to end.                                                                                                                                                                        |
| **2**  | `priceHistory` + `quotes`                                                                 | **Already working through Yahoo for `.NS`/`.BO`** — live-checked. Build an Indian source here only for intraday depth or better adjustment. Quant Research and Risk agents, all of `src/compute/`, all 22 technical indicators: ~70% of the analytical surface. |
| **3**  | `statements` **written** (`src/data/india/fundamentals.ts`)                               | **Equity Research agent.** Mapped to FMP's stable API and tested against fixtures. What remains is one live run with a key to confirm coverage and depth. Valuation, DCF, relative valuation, earnings review.                                                  |
| **4**  | `profiles` **written** (`src/data/india/profiles.ts`), `calendar` + `filings.list` remain | Company snapshot built: sector, valuation, margins and returns. Filing review and earnings preview still need a source.                                                                                                                                         |
| **5**  | `news.articles`, `macroSeries`, `markets.view`                                            | Macro Strategy agent, market brief, sector review.                                                                                                                                                                                                              |
| **v2** | `crossSections`, a new India-native `shareholding` capability, `filings.section`          | Screens, ownership analysis.                                                                                                                                                                                                                                    |

Stage 2 alone is a usable Indian quant research terminal — and, as it turns out, Yahoo already
provides it. **Stage 3 is the only stage that truly needs a paid Indian data source,** and it is the
one that justifies the project.

---

## 8. Testing

- **Fall-through test first.** `AAPL` must reach Tauric; assert the india provider makes zero
  HTTP calls. `settings.fetch` is injectable throughout (`dataProviders` threads it), so stub it
  and count.
- **Golden files per capability.** Record one real response per method and assert the mapped
  output. The repo uses Biome and has `scripts/smoke.sh`; follow the existing test layout.
- **Unit sanity on `normalise.ts`.** For 20 known companies, assert mapped revenue and net
  profit against the published results to the rupee. A crore/lakh error is the single most
  likely bug in this whole provider and it is silent.
- **Standalone vs consolidated.** Assert you never mix them within one `Statement.periods[]`.
- **Adjustment check.** For a known split (pick a recent 1:5), assert the daily series has no
  −45%-class jump across the ex-date, i.e. that `SPLIT_LIKE` in `src/compute/risk.ts` would not
  fire.
- **Session boundary.** At 15:45 IST, assert today's bar is absent from `daily()` and present
  the next morning.

---

## 9. Honest scope statement

This provider makes TradingAgents a **research terminal for Indian equities**. It does not make
it a trading system: the repo has zero execution (`placeOrder` 0 hits), zero backtesting
(`backtest` 0 hits) and zero position sizing. Nothing in this spec changes that, and nothing
should — the tool is good at research and should stay in its lane.

The citation system means every figure the agents state will carry a source id back to your
provider. That is a feature and an obligation: **a wrong number from this provider will be
presented to you as a sourced fact.** The `field_states` and `notes` channels exist so that
missing and caveated data stay visible. Use them liberally rather than returning a confident
null.

---

## Sources

- [NSE India Filings Scraper (Apify)](https://apify.com/foxlabs/india-listed-company-filings) · [its OpenAPI](https://apify.com/foxlabs/india-listed-company-filings/api/openapi) · [guide](https://data.foxlabs.com.tr/guides/india-listed-company-filings-guide.html)
- [NSE Corporate Announcements API (Apify)](https://apify.com/data_daemon/nse-corporate-announcements) · [BSE Corporate Announcements API (Apify)](https://apify.com/data_daemon/bse-corporate-announcements)
- [Is there an NSE API for quarterly results? (DEV)](https://dev.to/datadaemon/is-there-an-nse-api-for-quarterly-results-revenue-profit-and-eps-of-indian-companies-as-json-from-3j2o) · [NSE announcements and corporate actions endpoints (DEV)](https://dev.to/datadaemon/is-there-an-nse-india-api-for-corporate-announcements-corporate-actions-and-bulk-deals-json-2d48)
- [FinEdge API documentation](https://www.finedgeapi.com/financial-data-api-documentation)
- [FMP fundamental data listing (Datarade)](https://datarade.ai/data-products/fundamental-data-and-financial-statement-api-financial-modeling-prep) · [FMP API README](https://github.com/FinancialModelingPrepAPI/Financial-Modeling-Prep-API/blob/master/README.md)
- [Fundamental data APIs for NSE (Zerodha Trading Q&A)](https://tradingqna.com/t/what-are-api-for-getting-fundamental-data-for-stocks-trading-in-nse-india-free-or-paid/145292)
- [Best API for Indian Stock Market Data, compared (Tapetide)](https://tapetide.com/compare/best-api-indian-stock-market-data) · [Best Financial Data API for Indian Stocks (DalalAI)](https://dalalai.com/blog/best-financial-data-api-india) — both vendor-authored, treat with caution
- [RBI Statistics](https://www.rbi.org.in/statistics/) · [DBIE brochure](https://dbieold.rbi.org.in/DBIE/doc/Brochure%20on%20DBIE%20-2022%20English.pdf) · [MoSPI Compendium of Datasets 2024](https://mospi.gov.in/sites/default/files/publication_reports/Compendium_of_Datasets_and_Registries_in_India_2024.pdf)
