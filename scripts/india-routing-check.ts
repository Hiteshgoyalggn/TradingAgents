// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Proves the India provider is routed without taking anything away from the sources that already
 * work: run `bun scripts/india-routing-check.ts`.
 *
 * This is stage 0's whole point. Before any Indian data source is chosen, the risk is not that
 * Indian symbols go unanswered — it is that putting a new provider first in the routing table
 * quietly breaks US coverage, because `no_data` and `invalid` end the router's chain while
 * `unsupported` sends it on (src/data/router.ts, `NEXT`). These checks fail loudly if that
 * happens, and they make no network request at all: the India provider is built with a `fetch`
 * that throws, so a single stray request is itself a failure.
 */

import assert from "node:assert/strict";
import type { DataProvider, Quote } from "../src/data/capabilities.js";
import { DataError } from "../src/data/errors.js";
import type { IndiaClient } from "../src/data/india/client.js";
import { scaleSuspects, statementOf } from "../src/data/india/fundamentals.js";
import { buildProfile, profileOf, suspectZeros } from "../src/data/india/profiles.js";
import { indiaProvider } from "../src/data/india/provider.js";
import { resolve, serves } from "../src/data/india/symbols.js";
import { route } from "../src/data/router.js";
import type { YahooClient } from "../src/data/yahoo/provider.js";
import { yahooProvider } from "../src/data/yahoo/provider.js";

let checks = 0;
let failures = 0;

function check(what: string, run: () => void | Promise<void>): Promise<void> {
  checks++;
  return (async () => {
    try {
      await run();
      console.log(`  ok   ${what}`);
    } catch (error) {
      failures++;
      console.log(`  FAIL ${what}`);
      console.log(`       ${error instanceof Error ? error.message : String(error)}`);
    }
  })();
}

/** The kind of DataError `run` throws, or a description of whatever else happened. */
async function kindOf(run: () => unknown): Promise<string> {
  try {
    await run();
    return "no error";
  } catch (error) {
    return error instanceof DataError ? error.kind : `not a DataError: ${String(error)}`;
  }
}

// A fetch that fails the run if the India provider ever reaches the network in stage 0.
let requests = 0;
const noFetch = Object.assign(
  (input: string | Request | URL): never => {
    requests++;
    throw new Error(`the India provider made a request it should not have: ${String(input)}`);
  },
  { preconnect: () => {} },
) as unknown as typeof globalThis.fetch;

const india = indiaProvider({ apiKey: "x".repeat(32), fetch: noFetch });

/** Stands in for Tauric: answers any symbol, so "did the chain reach it" is observable. */
const QUOTE: Quote = { price: 1, price_basis: "stub" };
const stub: DataProvider = {
  name: "StubTauric",
  capabilities: {
    quotes: {
      quote: async (): Promise<Quote> => QUOTE,
      many: async (instruments) => ({
        quotes: instruments.map((instrument) => ({ instrument, quote: QUOTE })),
        errors: [],
      }),
    },
    profiles: {
      profile: async (symbol) => ({ instrument: { key: symbol }, sector: "StubSector" }),
    },
  },
};

const { capabilities, available } = route({ india, tauric: stub });

console.log("\nsymbols.resolve — what this provider claims");

await check("XNSE:RELIANCE resolves to the NSE listing", () => {
  const listing = resolve("XNSE:RELIANCE");
  assert.equal(listing.venue, "XNSE");
  assert.equal(listing.exchange, "NSE");
  assert.equal(listing.symbol, "RELIANCE");
  assert.equal(listing.yahoo, "RELIANCE.NS");
  assert.equal(listing.key, "XNSE:RELIANCE");
});

await check("XBOM:RELIANCE resolves to the BSE listing", () => {
  const listing = resolve("XBOM:RELIANCE");
  assert.equal(listing.venue, "XBOM");
  assert.equal(listing.exchange, "BSE");
  assert.equal(listing.scripCode, false);
  assert.equal(listing.yahoo, "RELIANCE.BO");
});

await check("a BSE scrip code is kept but has no Yahoo spelling", () => {
  // Checked against Yahoo on 2026-12-26: RELIANCE.BO answers, 500325.BO comes back empty.
  const listing = resolve("XBOM:500325");
  assert.equal(listing.symbol, "500325");
  assert.equal(listing.scripCode, true);
  assert.equal(listing.yahoo, null);
});

await check("a lowercase key still resolves", () => {
  assert.equal(resolve("xnse:infy").key, "XNSE:INFY");
});

for (const key of ["AAPL", "XNAS:AAPL", "XNYS:BRK.B", "BRK-B"]) {
  await check(`${key} is refused as unsupported, so the chain goes on`, async () => {
    assert.equal(await kindOf(() => resolve(key)), "unsupported");
  });
}

await check("a bare ticker is never claimed in stage 0", async () => {
  // KNOWN_INDIAN is empty until the symbol table lands, so RELIANCE is somebody else's.
  assert.equal(await kindOf(() => resolve("RELIANCE")), "unsupported");
});

for (const key of ["fx:EURUSD", "crypto:BTC-USDT", "series:us.equity_index.sp500", "future:XCME:ES"]) {
  await check(`${key} is not a security, so it is unsupported`, async () => {
    assert.equal(await kindOf(() => resolve(key)), "unsupported");
  });
}

await check("serves() names exactly NSE and BSE", () => {
  assert.ok(serves("XNSE") && serves("xbom"));
  assert.ok(!serves("XNAS") && !serves("XLON"));
});

console.log("\nrouting — US coverage must be untouched");

await check("the routing table offers quotes and corporate actions", () => {
  assert.ok(available.has("quotes"));
  assert.ok(available.has("corporateActions"));
});

await check("AAPL is answered by the next provider, not by India", async () => {
  const answer = await capabilities.quotes.quote("AAPL");
  assert.equal(answer.source, "StubTauric");
  // The router records who was asked and refused first.
  assert.deepEqual(answer.after, ["India"]);
});

await check("a bare ticker is answered by the next provider", async () => {
  assert.equal((await capabilities.quotes.quote("RELIANCE")).source, "StubTauric");
});

await check("an Indian listing reaches India and falls through while unbuilt", async () => {
  // Stage 0 refuses with `unavailable`, which is also in NEXT: Yahoo keeps serving Indian bars
  // while the rest of this provider is written. The point is that India was asked at all.
  const answer = await capabilities.quotes.quote("XNSE:RELIANCE");
  assert.deepEqual(answer.after, ["India"]);
});

await check("a batch answers per instrument, not as a whole", async () => {
  const answer = await capabilities.quotes.many(["AAPL", "XNSE:RELIANCE"]);
  assert.equal(answer.data.errors.length, 0);
  assert.deepEqual(answer.data.quotes.map((row) => row.instrument).sort(), ["AAPL", "XNSE:RELIANCE"]);
});

await check("with no later provider, an Indian listing says India could not serve it", async () => {
  const alone = route({ india }).capabilities;
  assert.equal(await kindOf(() => alone.quotes.quote("XNSE:RELIANCE")), "unavailable");
  // A US symbol with nobody else to ask is still India's refusal, not an answer about the market.
  assert.equal(await kindOf(() => alone.quotes.quote("AAPL")), "unsupported");
});

console.log("\ncorporate actions — Yahoo's mapping, against a stub");

/** Yahoo's answer for one Indian listing, in the shape the provider reads. */
const chart = {
  meta: {
    symbol: "RELIANCE.NS",
    currency: "INR",
    exchangeName: "NSI",
    fullExchangeName: "NSE",
    longName: "Reliance Industries Limited",
    exchangeTimezoneName: "Asia/Kolkata",
  },
  quotes: [{ date: new Date("2026-12-18T03:45:00.000Z"), close: 1246, adjclose: 1246 }],
  events: {
    // A 1:1 bonus issue is reported as a 2:1 split, which is the shape `value` asks for.
    splits: [{ date: new Date("2024-10-28T03:45:00.000Z"), numerator: 2, denominator: 1 }],
    dividends: [
      { date: new Date("2026-06-05T03:45:00.000Z"), amount: 6 },
      { date: new Date("2025-08-14T03:45:00.000Z"), amount: 5.5 },
    ],
  },
};
const yahooStub = {
  quote: async () => {
    throw new Error("the actions check asks for no quote");
  },
  chart: async (symbol: string, options: { events?: string }) => {
    assert.equal(symbol, "RELIANCE.NS", "the BSE/NSE suffix must reach Yahoo");
    assert.ok(options.events?.includes("split"), "events must be asked for, or Yahoo sends none");
    return chart;
  },
};
const withYahoo = route({
  india,
  yahoo: yahooProvider({ client: yahooStub as unknown as YahooClient }),
}).capabilities;

await check("an Indian listing's actions come back from Yahoo, not India", async () => {
  const answer = await withYahoo.corporateActions.list("XNSE:RELIANCE");
  assert.equal(answer.source, "Yahoo");
  assert.deepEqual(answer.after, ["India"]);
  assert.equal(answer.data.instrument?.currency, "INR");
  assert.equal(answer.data.instrument?.venue, "NSE");
});

await check("a bonus issue arrives as a split with its ratio", async () => {
  const { actions } = (await withYahoo.corporateActions.list("XNSE:RELIANCE")).data;
  const split = actions.find((action) => action.action_type === "split");
  assert.equal(split?.ex_date, "2024-10-28");
  assert.equal(split?.value, 2);
  assert.equal(split?.unit, "ratio");
  assert.equal(split?.revised, false);
});

await check("a cash distribution carries the listing's currency per share", async () => {
  const { actions } = (await withYahoo.corporateActions.list("XNSE:RELIANCE")).data;
  const dividend = actions.find((action) => action.action_type === "dividend");
  assert.equal(dividend?.unit, "INR");
  assert.equal(dividend?.value, 5.5);
});

await check("actions are ordered oldest first, whatever order Yahoo sent", async () => {
  const { actions } = (await withYahoo.corporateActions.list("XNSE:RELIANCE")).data;
  assert.deepEqual(
    actions.map((action) => action.ex_date),
    [...actions.map((action) => action.ex_date)].sort(),
  );
});

await check(
  "`through` is the newest session the bars hold, and nothing is claimed about staleness",
  async () => {
    const { through, stale } = (await withYahoo.corporateActions.list("XNSE:RELIANCE")).data;
    assert.equal(through, "2026-12-18");
    assert.equal(stale, null);
  },
);

console.log("\nstatements — FMP's stable shape mapped to the contract");

/**
 * An Indian annual income statement in FMP's documented envelope. The field names are those in
 * FMP's own example response; the figures are invented and deliberately round.
 */
function fmpRow(date: string, revenue: number, netIncome: number) {
  return {
    date,
    symbol: "RELIANCE.NS",
    reportedCurrency: "INR",
    cik: "",
    filingDate: date,
    acceptedDate: `${date} 00:00:00`,
    fiscalYear: date.slice(0, 4),
    period: "FY",
    revenue,
    costOfRevenue: Math.round(revenue * 0.7),
    grossProfit: Math.round(revenue * 0.3),
    operatingIncome: Math.round(revenue * 0.12),
    ebitda: Math.round(revenue * 0.16),
    incomeBeforeTax: Math.round(netIncome * 1.3),
    incomeTaxExpense: Math.round(netIncome * 0.3),
    netIncome,
    bottomLineNetIncome: netIncome,
    eps: 50.5,
    epsDiluted: 50.1,
    weightedAverageShsOut: 13_500_000_000,
  };
}

/** A client whose answers are fixtures: no network, and every request is recorded. */
function fmpStub(
  rows: unknown,
  profile: unknown = [
    { companyName: "Reliance Industries Limited", currency: "INR", isin: "INE002A01018", country: "IN" },
  ],
) {
  const asked: { path: string; query: Record<string, unknown> }[] = [];
  const client = {
    get: async (path: string, query: Record<string, unknown>) => {
      asked.push({ path, query });
      return path === "profile" ? profile : rows;
    },
  } as unknown as IndiaClient;
  return { client, asked };
}

const YEARS = [
  fmpRow("2026-03-31", 9_600_000_000_000, 750_000_000_000),
  fmpRow("2025-03-31", 9_000_000_000_000, 700_000_000_000),
  fmpRow("2024-03-31", 8_700_000_000_000, 690_000_000_000),
];

await check("the endpoint, symbol and period are the ones FMP documents", async () => {
  const { client, asked } = fmpStub(YEARS);
  await statementOf(client, resolve("XNSE:RELIANCE"), {
    statement: "income_statement",
    periodType: "annual",
    limit: 6,
  });
  const statement = asked.find((a) => a.path === "income-statement");
  assert.ok(
    statement,
    `income-statement was not asked for; asked ${JSON.stringify(asked.map((a) => a.path))}`,
  );
  assert.equal(statement.query.symbol, "RELIANCE.NS");
  // FMP's period parameter takes "quarter", not "quarterly" as the contract spells it.
  assert.equal(statement.query.period, "annual");
  assert.equal(statement.query.limit, 6);
});

await check("the contract's quarterly becomes FMP's quarter", async () => {
  const { client, asked } = fmpStub(YEARS);
  await statementOf(client, resolve("XNSE:RELIANCE"), {
    statement: "income_statement",
    periodType: "quarterly",
    limit: 8,
  });
  assert.equal(asked.find((a) => a.path === "income-statement")?.query.period, "quarter");
});

await check("a BSE listing asks for the .BO symbol", async () => {
  const { client, asked } = fmpStub(YEARS);
  await statementOf(client, resolve("XBOM:RELIANCE"), {
    statement: "income_statement",
    periodType: "annual",
    limit: 3,
  });
  assert.equal(asked.find((a) => a.path === "income-statement")?.query.symbol, "RELIANCE.BO");
});

await check("periods and lines come back in the contract's shape", async () => {
  const { client } = fmpStub(YEARS);
  const answer = await statementOf(client, resolve("XNSE:RELIANCE"), {
    statement: "income_statement",
    periodType: "annual",
    limit: 6,
  });
  assert.deepEqual(
    answer.periods.map((p) => p.period_end),
    ["2026-03-31", "2025-03-31", "2024-03-31"],
  );
  const lines = answer.periods[0]?.lines ?? [];
  const revenue = lines.find((l) => l.line === "Revenue");
  assert.equal(revenue?.value, 9_600_000_000_000);
  assert.equal(revenue?.unit, "INR");
  assert.equal(answer.instrument?.currency, "INR");
  assert.equal(answer.instrument?.venue, "XNSE");
  assert.equal(answer.instrument?.name, "Reliance Industries Limited");
});

await check("a per-share line and a share count carry their own units", async () => {
  const { client } = fmpStub(YEARS);
  const lines =
    (
      await statementOf(client, resolve("XNSE:RELIANCE"), {
        statement: "income_statement",
        periodType: "annual",
        limit: 6,
      })
    ).periods[0]?.lines ?? [];
  assert.equal(lines.find((l) => l.line === "Earnings per share")?.unit, "INR/shares");
  assert.equal(lines.find((l) => l.line === "Weighted average shares outstanding")?.unit, "shares");
});

await check("no registrant and no filing are invented", async () => {
  const { client } = fmpStub(YEARS);
  const answer = await statementOf(client, resolve("XNSE:RELIANCE"), {
    statement: "income_statement",
    periodType: "annual",
    limit: 6,
  });
  // FMP's `cik` is an SEC identifier; an Indian filer has none, and a CIN is not one.
  assert.deepEqual(answer.registrants, []);
  // No accession exists for an international symbol, so no filing is cited.
  assert.equal(answer.periods[0]?.lines[0]?.sources, null);
  assert.equal(answer.next_cursor, null);
});

await check("a thousandfold step between periods is flagged, not passed on", async () => {
  // The middle year in crore rather than rupees: FMP's own FAQ says this happens.
  const broken = [YEARS[0], { ...YEARS[1], revenue: 9_000_000_000 }, YEARS[2]];
  const flagged = scaleSuspects(broken as never, "revenue");
  assert.ok(flagged.has("2025-03-31"), `flagged ${JSON.stringify([...flagged])}`);
  const { client } = fmpStub(broken);
  const answer = await statementOf(client, resolve("XNSE:RELIANCE"), {
    statement: "income_statement",
    periodType: "annual",
    limit: 6,
  });
  const suspect = answer.periods.find((p) => p.period_end === "2025-03-31");
  const note = suspect?.lines.find((l) => l.line === "Revenue")?.field_states;
  assert.ok(note && "value" in note, "the mis-scaled period carries no note");
});

await check("an ordinary year on year move is not flagged", async () => {
  // Nothing here is near a thousandfold, so nothing should be marked.
  assert.equal(scaleSuspects(YEARS as never, "revenue").size, 0);
  const { client } = fmpStub(YEARS);
  const answer = await statementOf(client, resolve("XNSE:RELIANCE"), {
    statement: "income_statement",
    periodType: "annual",
    limit: 6,
  });
  assert.ok(answer.periods.every((p) => p.lines.every((l) => l.field_states === null)));
});

await check("an empty answer is no_data, which ends the chain", async () => {
  const { client } = fmpStub([]);
  await assert.rejects(
    () =>
      statementOf(client, resolve("XNSE:RELIANCE"), {
        statement: "income_statement",
        periodType: "annual",
        limit: 6,
      }),
    (error: unknown) => error instanceof DataError && error.kind === "no_data",
  );
});

await check("a BSE scrip code is refused, because FMP keys on a ticker", async () => {
  const { client } = fmpStub(YEARS);
  await assert.rejects(
    () =>
      statementOf(client, resolve("XBOM:500325"), {
        statement: "income_statement",
        periodType: "annual",
        limit: 6,
      }),
    (error: unknown) => error instanceof DataError && error.kind === "unsupported",
  );
});

await check("a missing profile costs a name, never the statement", async () => {
  const { client } = fmpStub(YEARS, []);
  const answer = await statementOf(client, resolve("XNSE:RELIANCE"), {
    statement: "income_statement",
    periodType: "annual",
    limit: 6,
  });
  assert.equal(answer.instrument?.name, "RELIANCE");
  assert.equal(answer.periods.length, 3);
});

await check("the balance sheet maps the lines its own answer carries", async () => {
  const balance = [
    {
      date: "2026-03-31",
      reportedCurrency: "INR",
      totalAssets: 1.8e13,
      totalLiabilities: 8e12,
      totalStockholdersEquity: 1e13,
      totalLiabilitiesAndTotalEquity: 1.8e13,
      minorityInterest: 0,
    },
  ];
  const { client, asked } = fmpStub(balance);
  const answer = await statementOf(client, resolve("XNSE:RELIANCE"), {
    statement: "balance_sheet",
    periodType: "annual",
    limit: 2,
  });
  assert.equal(asked.find((a) => a.path === "balance-sheet-statement")?.query.symbol, "RELIANCE.NS");
  const lines = answer.periods[0]?.lines ?? [];
  const of = (name: string) => lines.find((l) => l.line === name)?.value;
  assert.equal(of("Total assets"), 1.8e13);
  const liabilities = of("Total liabilities");
  const equity = of("Total shareholders' equity");
  assert.ok(liabilities !== null && liabilities !== undefined);
  assert.ok(equity !== null && equity !== undefined);
  assert.equal(liabilities + equity, 1.8e13);
  // A line FMP did not return reads as null, never as zero.
  assert.equal(of("Cash and cash equivalents"), null);
});

console.log("\nprofiles \u2014 three FMP calls into one company profile");

/** FMP's company profile, in the shape its documented example returns. */
const COMPANY = {
  symbol: "RELIANCE.NS",
  price: 1228.8,
  marketCap: 16_600_000_000_000,
  beta: 0.72,
  lastDividend: 10,
  companyName: "Reliance Industries Limited",
  currency: "INR",
  cik: "",
  isin: "INE002A01018",
  exchangeFullName: "National Stock Exchange of India",
  exchange: "NSE",
  industry: "Oil & Gas Integrated",
  website: "https://www.ril.com",
  description: "Reliance Industries Limited operates across energy, petrochemicals, retail and telecom.",
  sector: "Energy",
  country: "IN",
  fullTimeEmployees: "389000",
  isActivelyTrading: true,
  isEtf: false,
  isFund: false,
};

const RATIOS = {
  symbol: "RELIANCE.NS",
  netProfitMarginTTM: 0.078,
  operatingProfitMarginTTM: 0.112,
  currentRatioTTM: 1.18,
  quickRatioTTM: 0.74,
  priceToEarningsRatioTTM: 24.6,
  priceToBookRatioTTM: 2.1,
  priceToSalesRatioTTM: 1.74,
  priceToEarningsGrowthRatioTTM: 1.4,
  debtToEquityRatioTTM: 0.41,
  dividendPayoutRatioTTM: 0.094,
  dividendYieldTTM: 0.0081,
  dividendPerShareTTM: 10,
  enterpriseValueTTM: 18_900_000_000_000,
};

const METRICS = {
  symbol: "RELIANCE.NS",
  returnOnAssetsTTM: 0.044,
  returnOnEquityTTM: 0.089,
};

/** A client whose answers are fixtures, recording every path asked for. */
function fmpProfileStub(answers: Record<string, unknown>) {
  const asked: { path: string; query: Record<string, unknown> }[] = [];
  const client = {
    get: async (path: string, query: Record<string, unknown>) => {
      asked.push({ path, query });
      const answer = answers[path];
      if (answer instanceof DataError) throw answer;
      return answer;
    },
  } as unknown as IndiaClient;
  return { client, asked };
}

const ALL_THREE = { profile: [COMPANY], "ratios-ttm": [RATIOS], "key-metrics-ttm": [METRICS] };

await check("all three FMP endpoints are asked, each for the .NS symbol", async () => {
  const { client, asked } = fmpProfileStub(ALL_THREE);
  await profileOf(client, resolve("XNSE:RELIANCE"));
  assert.deepEqual(asked.map((a) => a.path).sort(), ["key-metrics-ttm", "profile", "ratios-ttm"]);
  assert.ok(
    asked.every((a) => a.query.symbol === "RELIANCE.NS"),
    "a call used the wrong symbol",
  );
});

await check("a BSE listing asks for the .BO symbol", async () => {
  const { client, asked } = fmpProfileStub(ALL_THREE);
  await profileOf(client, resolve("XBOM:RELIANCE"));
  assert.ok(asked.every((a) => a.query.symbol === "RELIANCE.BO"));
});

await check("the fields the three answers carry are mapped", async () => {
  const { client } = fmpProfileStub(ALL_THREE);
  const answer = await profileOf(client, resolve("XNSE:RELIANCE"));
  assert.equal(answer.sector, "Energy");
  assert.equal(answer.industry, "Oil & Gas Integrated");
  assert.equal(answer.financial_currency, "INR");
  assert.equal(answer.market_cap, 16_600_000_000_000);
  assert.equal(answer.pe_ratio, 24.6);
  assert.equal(answer.return_on_equity, 0.089);
  // fullTimeEmployees arrives as a string and must not stay one.
  assert.equal(answer.employees, 389_000);
  assert.equal(answer.instrument?.name, "Reliance Industries Limited");
  assert.equal(answer.instrument?.venue, "XNSE");
});

await check("every field the contract asks for and FMP lacks says why", async () => {
  const { client } = fmpProfileStub(ALL_THREE);
  const answer = await profileOf(client, resolve("XNSE:RELIANCE"));
  const states = answer.field_states ?? {};
  for (const field of [
    "industry_group",
    "sub_industry",
    "shares_outstanding",
    "institutional_ownership",
    "market_cap_basis",
  ]) {
    const reason = states[field]?.reason;
    assert.ok(reason, `${field} is neither filled nor explained`);
  }
  // A field that was filled carries no excuse.
  assert.equal(states.pe_ratio, undefined);
});

await check("the GICS hierarchy is left empty rather than guessed", async () => {
  const { client } = fmpProfileStub(ALL_THREE);
  const answer = await profileOf(client, resolve("XNSE:RELIANCE"));
  assert.equal(answer.industry_group, undefined);
  assert.equal(answer.sub_industry, undefined);
  assert.equal(answer.dataset_status?.complete, false);
  assert.match(String(answer.dataset_status?.complete_reason), /not GICS/);
});

await check("a zero price-to-book is read as not computed, not as a fact", () => {
  const suspect = suspectZeros({ ...RATIOS, priceToBookRatioTTM: 0 }, COMPANY);
  assert.ok(suspect.has("price_to_book"));
  const answer = buildProfile(
    resolve("XNSE:RELIANCE"),
    COMPANY,
    { ...RATIOS, priceToBookRatioTTM: 0 },
    METRICS,
  );
  assert.equal(answer.price_to_book, undefined);
  assert.match(String(answer.field_states?.price_to_book?.reason), /not a possible value/);
});

await check("FMP's own Apple case is caught: a zero yield beside a positive payout", () => {
  // From FMP's documented example: dividendPayoutRatioTTM 0.1189 with dividendYieldTTM 0, which
  // cannot both be true. The yield is reported missing rather than as zero.
  const broken = { ...RATIOS, dividendYieldTTM: 0, dividendPerShareTTM: 0 };
  const suspect = suspectZeros(broken, COMPANY);
  assert.ok(suspect.has("dividend_yield"), "a zero yield beside a positive payout was believed");
  assert.ok(suspect.has("dividend_rate"));
  const answer = buildProfile(resolve("XNSE:RELIANCE"), COMPANY, broken, METRICS);
  assert.equal(answer.dividend_yield, undefined);
});

await check("a company that truly pays nothing keeps its zero", () => {
  const nonPayer = { ...RATIOS, dividendPayoutRatioTTM: 0, dividendYieldTTM: 0, dividendPerShareTTM: 0 };
  const suspect = suspectZeros(nonPayer, { ...COMPANY, lastDividend: 0 });
  assert.equal(suspect.has("dividend_yield"), false, "a real zero was thrown away");
  const answer = buildProfile(resolve("XNSE:RELIANCE"), { ...COMPANY, lastDividend: 0 }, nonPayer, METRICS);
  assert.equal(answer.dividend_yield, 0);
});

await check("a failed ratios call costs its fields, never the profile", async () => {
  const { client } = fmpProfileStub({
    profile: [COMPANY],
    "ratios-ttm": new DataError("rate_limited", "too many requests", { source: "India" }),
    "key-metrics-ttm": [METRICS],
  });
  const answer = await profileOf(client, resolve("XNSE:RELIANCE"));
  assert.equal(answer.sector, "Energy");
  assert.equal(answer.return_on_equity, 0.089);
  assert.equal(answer.pe_ratio, undefined);
  assert.match(String(answer.field_states?.pe_ratio?.reason), /rate_limited/);
});

await check("an empty profile answer is no_data, which ends the chain", async () => {
  const { client } = fmpProfileStub({ profile: [], "ratios-ttm": [RATIOS], "key-metrics-ttm": [METRICS] });
  await assert.rejects(
    () => profileOf(client, resolve("XNSE:RELIANCE")),
    (error: unknown) => error instanceof DataError && error.kind === "no_data",
  );
});

await check("a BSE scrip code is refused before any request", async () => {
  const { client, asked } = fmpProfileStub(ALL_THREE);
  await assert.rejects(
    () => profileOf(client, resolve("XBOM:500325")),
    (error: unknown) => error instanceof DataError && error.kind === "unsupported",
  );
  assert.equal(asked.length, 0, "a scrip code reached FMP");
});

await check("a US symbol still falls past India to the next provider", async () => {
  // India must refuse it locally, with `unsupported`, so the router goes on and US coverage is
  // untouched by putting India first. The stub standing in for Tauric is what proves it arrived.
  const answer = await capabilities.profiles.profile("AAPL");
  assert.deepEqual(answer.after, ["India"]);
  assert.equal(answer.source, "StubTauric");
  assert.equal(answer.data.sector, "StubSector");
  assert.equal(requests, 0, "India reached for the network on a US symbol");
});

console.log("\nno network");

await check("the India provider made no request", () => {
  assert.equal(requests, 0, `${requests} request(s) made`);
});

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures) process.exit(1);
