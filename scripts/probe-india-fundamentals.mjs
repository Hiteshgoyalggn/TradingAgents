#!/usr/bin/env node
// Probe a vendor's Indian equity fundamentals before you pay for them.
//
//   node probe-india-fundamentals.mjs --vendor fmp
//   node probe-india-fundamentals.mjs --vendor eodhd --tickers RELIANCE,TCS,YOURMIDCAP
//   node probe-india-fundamentals.mjs --vendor fmp --json > fmp.json
//
// The key comes from the environment, never from an argument (arguments show up in your shell
// history and in `ps`):
//
//   export PROBE_API_KEY=...        # then run the command above
//
// No dependencies: plain Node (>=20), fetch only. Nothing is written anywhere. The key is never
// printed — every URL this prints has it replaced with REDACTED. Do not paste your key into a
// chat window, including to the assistant that wrote this file.
//
// What it decides, per ticker:
//   resolves          the vendor returns a statement at all for the Indian listing
//   currency          INR, where the vendor says
//   units             revenue in rupees, not crore or lakh — the silent 10^2..10^7 error
//   fiscal            period ends land on 31 March, not a December year-end
//   depth             how many annual and quarterly periods come back
//   statements        income statement, balance sheet and cash flow all present
//   balances          assets within 1% of liabilities + equity
//   basis             whether the vendor says consolidated or standalone at all
//   agrees            price agrees with Yahoo, which is known to serve NSE and BSE
//
// Written 2026-12-26 as a companion to india-provider-spec.md, section 6. The endpoint paths below
// come from each vendor's public documentation and are NOT verified; if a call 404s, read the
// printed URL and fix the path in VENDORS rather than trusting this script's verdict.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const KEY = process.env.PROBE_API_KEY ?? "";

// ---------------------------------------------------------------------------------------------
// Arguments

export function args(argv) {
  const out = { vendor: "fmp", tickers: null, json: false, timeout: 30000 };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--vendor" && value) {
      out.vendor = value.toLowerCase();
      i++;
    } else if (flag === "--tickers" && value) {
      out.tickers = value
        .split(",")
        .map((t) => t.trim().toUpperCase())
        .filter(Boolean);
      i++;
    } else if (flag === "--timeout" && value) {
      out.timeout = Number(value);
      i++;
    } else if (flag === "--json") out.json = true;
    else if (flag === "--help" || flag === "-h") out.help = true;
    else if (flag.startsWith("--")) out.unknown = flag;
  }
  return out;
}

/**
 * The default set is large caps only, on purpose: every vendor covers these, so a failure here
 * means the integration is wrong rather than the coverage thin. Coverage actually breaks on mid
 * and small caps, and only you know which ones you care about — pass them with --tickers.
 */
export const DEFAULT_TICKERS = ["RELIANCE", "TCS", "HDFCBANK", "INFY", "ITC", "MARUTI", "SUNPHARMA"];

/**
 * Revenue below this, for a company of this size, means the vendor reported crore or lakh and
 * called it rupees. India's largest listed revenues are around 10^12-10^13 rupees; the same figure
 * in crore is around 10^5-10^6, in lakh around 10^7-10^8. The bands are orders of magnitude apart,
 * so one coarse threshold separates them without this script claiming to know any company's
 * accounts. It is a unit test, not an accuracy test.
 */
export const RUPEE_FLOOR = 1e11;

// ---------------------------------------------------------------------------------------------
// Vendors. Each returns the same normalised shape, or throws.

export const VENDORS = {
  fmp: {
    label: "Financial Modeling Prep",
    keyName: "apikey",
    /**
     * The key goes in a header. FMP's docs offer both: "Include your API key in the request header
     * as: apikey: YOUR_API_KEY" or "?apikey=YOUR_API_KEY". The header keeps it out of every URL.
     */
    auth: "header",
    /** FMP spells an NSE listing RELIANCE.NS and a BSE listing RELIANCE.BO. */
    symbol: (ticker, venue) => `${ticker}${venue === "BSE" ? ".BO" : ".NS"}`,
    /**
     * The `stable` API, read off FMP's own documentation on 2026-12-26. The older `/api/v3` paths
     * are retired: current keys are reported to get 403 "Legacy Endpoint no longer supported" on
     * them, which would read here as missing coverage rather than as a wrong path.
     *
     * Note the two spellings: the docs page is `/developer/docs/stable/cashflow-statement`, while
     * the endpoint it documents is `/stable/cash-flow-statement`.
     *
     * `period` accepts Q1, Q2, Q3, Q4, FY, annual, quarter. `limit` and `period` are both marked
     * "Limited Access", so a free key may ignore them and return its own depth (4 years).
     */
    urls: (symbol) => ({
      income: `https://financialmodelingprep.com/stable/income-statement?symbol=${symbol}&period=annual&limit=6`,
      incomeQ: `https://financialmodelingprep.com/stable/income-statement?symbol=${symbol}&period=quarter&limit=8`,
      balance: `https://financialmodelingprep.com/stable/balance-sheet-statement?symbol=${symbol}&period=annual&limit=2`,
      cash: `https://financialmodelingprep.com/stable/cash-flow-statement?symbol=${symbol}&period=annual&limit=2`,
      profile: `https://financialmodelingprep.com/stable/profile?symbol=${symbol}`,
      // The two the `profiles` capability reads beside the company profile. Without them a profile
      // carries nine fields instead of twenty-four, so whether they cover Indian names matters.
      ratios: `https://financialmodelingprep.com/stable/ratios-ttm?symbol=${symbol}`,
      metrics: `https://financialmodelingprep.com/stable/key-metrics-ttm?symbol=${symbol}`,
      // Where else the same ticker is listed: the cleanest test of whether NSE and BSE are served.
      variants: `https://financialmodelingprep.com/stable/search-exchange-variants?symbol=${symbol.split(".")[0]}`,
    }),
    read: (raw) => {
      const annual = asArray(raw.income);
      const first = annual[0] ?? {};
      const balance = asArray(raw.balance)[0] ?? {};
      const profile = asArray(raw.profile)[0] ?? {};
      const variants = asArray(raw.variants);
      return {
        annualPeriods: annual.map((row) => row.date).filter(Boolean),
        quarterlyPeriods: asArray(raw.incomeQ)
          .map((row) => row.date)
          .filter(Boolean),
        currency: first.reportedCurrency ?? profile.currency ?? null,
        revenue: num(first.revenue),
        netIncome: num(first.netIncome ?? first.bottomLineNetIncome),
        assets: num(balance.totalAssets),
        liabilities: num(balance.totalLiabilities),
        equity: num(balance.totalStockholdersEquity ?? balance.totalEquity),
        hasCashFlow: asArray(raw.cash).length > 0,
        price: num(profile.price),
        country: profile.country ?? null,
        isin: profile.isin ?? null,
        // FMP states neither consolidated nor standalone anywhere in these payloads.
        basis: null,
        venues: variants.map((row) => row.exchangeShortName ?? row.exchange ?? null).filter(Boolean),
        ratios: asArray(raw.ratios)[0] ?? null,
        metrics: asArray(raw.metrics)[0] ?? null,
      };
    },
  },

  eodhd: {
    label: "EODHD",
    keyName: "api_token",
    auth: "query",
    /** EODHD spells the venue in full: RELIANCE.NSE, RELIANCE.BSE. */
    symbol: (ticker, venue) => `${ticker}.${venue === "BSE" ? "BSE" : "NSE"}`,
    urls: (symbol) => ({
      fundamentals: `https://eodhd.com/api/fundamentals/${symbol}?fmt=json`,
      realtime: `https://eodhd.com/api/real-time/${symbol}?fmt=json`,
    }),
    read: (raw) => {
      const f = raw.fundamentals ?? {};
      const fin = f.Financials ?? {};
      const incomeYearly = Object.values(fin.Income_Statement?.yearly ?? {});
      const incomeQuarterly = Object.values(fin.Income_Statement?.quarterly ?? {});
      const balanceYearly = Object.values(fin.Balance_Sheet?.yearly ?? {});
      const first = incomeYearly[0] ?? {};
      const balance = balanceYearly[0] ?? {};
      return {
        annualPeriods: incomeYearly.map((row) => row.date).filter(Boolean),
        quarterlyPeriods: incomeQuarterly.map((row) => row.date).filter(Boolean),
        currency: first.currency_symbol ?? f.General?.CurrencyCode ?? null,
        revenue: num(first.totalRevenue),
        netIncome: num(first.netIncome),
        assets: num(balance.totalAssets),
        liabilities: num(balance.totalLiab),
        equity: num(balance.totalStockholderEquity),
        hasCashFlow: Object.keys(fin.Cash_Flow?.yearly ?? {}).length > 0,
        price: num(raw.realtime?.close),
        basis: null,
      };
    },
  },
};

// ---------------------------------------------------------------------------------------------
// Fetching

/**
 * The URL to call, the same URL as it may be printed, and the headers to send.
 *
 * A vendor that accepts the key in a header gets it there and nowhere else, so it cannot leak
 * through a log, a shell history or an error message. For one that only takes a query parameter,
 * the key goes in `real` and `safe` carries REDACTED in its place; only `safe` is ever printed.
 */
export function signed(url, keyName, auth = "query") {
  if (auth === "header") {
    return { real: url, safe: url, headers: KEY ? { [keyName]: KEY } : {} };
  }
  const safe = `${url}${url.includes("?") ? "&" : "?"}${keyName}=REDACTED`;
  const real = KEY ? `${url}${url.includes("?") ? "&" : "?"}${keyName}=${encodeURIComponent(KEY)}` : url;
  return { real, safe, headers: {} };
}

export async function getJSON(url, keyName, timeout, auth = "query") {
  const { real, safe, headers } = signed(url, keyName, auth);
  let response;
  try {
    response = await fetch(real, {
      signal: AbortSignal.timeout(timeout),
      headers: { accept: "application/json", ...headers },
    });
  } catch (cause) {
    throw new Error(
      `unreachable (${cause?.name === "TimeoutError" ? "timed out" : (cause?.message ?? "failed")}): ${safe}`,
    );
  }
  if (!response.ok) {
    // The body often says why (a plan limit, a bad path); keep a little of it, never the key.
    const body = (await response.text().catch(() => "")).slice(0, 200).replace(/\s+/g, " ");
    throw new Error(`HTTP ${response.status}: ${safe}${body ? ` — ${body}` : ""}`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error(`not JSON: ${safe}`);
  }
}

/** Yahoo, with no key, as the independent check that the vendor's price is about right. */
export async function yahooPrice(ticker, venue, timeout) {
  const symbol = `${ticker}${venue === "BSE" ? ".BO" : ".NS"}`;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeout),
      headers: { accept: "application/json", "user-agent": "india-fundamentals-probe" },
    });
    if (!response.ok) return null;
    const body = await response.json();
    const meta = body?.chart?.result?.[0]?.meta;
    return {
      price: num(meta?.regularMarketPrice),
      currency: meta?.currency ?? null,
      venue: meta?.fullExchangeName ?? null,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Checks

export function asArray(value) {
  return Array.isArray(value) ? value : [];
}
export function num(value) {
  // Number("") and Number(" ") are 0, so an empty vendor field would read as a real zero.
  if (typeof value === "string" && !value.trim()) return null;
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}
/** A period end within a few days of 31 March, which is the Indian fiscal year. */
export function isMarchYearEnd(date) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(date ?? ""));
  if (!match) return false;
  const month = Number(match[2]);
  const day = Number(match[3]);
  return (month === 3 && day >= 25) || (month === 4 && day <= 5);
}

const PASS = "pass";
const FAIL = "FAIL";
const WARN = "warn";
const NONE = "-";

export async function probe(vendor, ticker, venue, timeout) {
  const symbol = vendor.symbol(ticker, venue);
  const result = { ticker, venue, symbol, checks: {}, notes: [] };
  let raw;
  try {
    const urls = vendor.urls(symbol);
    const entries = await Promise.all(
      Object.entries(urls).map(async ([name, url]) => {
        try {
          return [name, await getJSON(url, vendor.keyName, timeout, vendor.auth)];
        } catch (error) {
          result.notes.push(`${name}: ${error.message}`);
          return [name, null];
        }
      }),
    );
    raw = Object.fromEntries(entries);
  } catch (error) {
    result.notes.push(error.message);
    result.checks.resolves = FAIL;
    return result;
  }

  let read;
  try {
    read = vendor.read(raw);
  } catch (error) {
    result.notes.push(`the answer did not have the shape this probe reads: ${error.message}`);
    result.checks.resolves = FAIL;
    return result;
  }
  result.read = read;

  const { annualPeriods, quarterlyPeriods } = read;
  result.checks.resolves = annualPeriods.length > 0 ? PASS : FAIL;
  if (!annualPeriods.length) {
    result.notes.push("no annual statement came back, so nothing below could be checked");
    return result;
  }

  result.checks.currency =
    read.currency === null ? WARN : /^(INR|₹|Rs)/i.test(String(read.currency)) ? PASS : FAIL;
  if (read.currency !== null && !/^(INR|₹|Rs)/i.test(String(read.currency))) {
    result.notes.push(`currency reported as ${read.currency}, not INR`);
  }

  if (read.revenue === null) {
    result.checks.units = WARN;
    result.notes.push("no revenue line, so units could not be judged");
  } else if (read.revenue >= RUPEE_FLOOR) {
    result.checks.units = PASS;
  } else {
    result.checks.units = FAIL;
    const scale = read.revenue > 1e6 ? "lakh" : "crore";
    result.notes.push(
      `revenue ${read.revenue.toExponential(3)} is far below the rupee range for a company this size — the vendor is probably reporting ${scale}. Multiply before use, or every valuation is wrong by 10^2 to 10^7.`,
    );
  }

  const marchEnds = annualPeriods.filter(isMarchYearEnd).length;
  result.checks.fiscal = marchEnds === annualPeriods.length ? PASS : marchEnds > 0 ? WARN : FAIL;
  if (marchEnds < annualPeriods.length) {
    result.notes.push(
      `${annualPeriods.length - marchEnds} of ${annualPeriods.length} annual periods do not end near 31 March (${annualPeriods.join(", ")}) — check the vendor is not restating the Indian fiscal year`,
    );
  }

  result.checks.depth = annualPeriods.length >= 5 ? PASS : annualPeriods.length >= 3 ? WARN : FAIL;
  result.depth = `${annualPeriods.length}a/${quarterlyPeriods.length}q`;

  result.checks.statements =
    read.assets !== null && read.hasCashFlow ? PASS : read.assets !== null || read.hasCashFlow ? WARN : FAIL;
  if (read.assets === null) result.notes.push("no balance sheet");
  if (!read.hasCashFlow) result.notes.push("no cash flow statement");

  if (read.assets === null || read.liabilities === null || read.equity === null) {
    result.checks.balances = WARN;
  } else {
    const gap = Math.abs(read.assets - (read.liabilities + read.equity));
    const within = read.assets === 0 ? false : gap / Math.abs(read.assets) <= 0.01;
    result.checks.balances = within ? PASS : FAIL;
    if (!within) {
      result.notes.push(
        `assets ${read.assets.toExponential(3)} vs liabilities + equity ${(read.liabilities + read.equity).toExponential(3)} — off by ${((gap / Math.abs(read.assets)) * 100).toFixed(1)}%, so the lines are not what this probe assumed or the data is inconsistent`,
      );
    }
  }

  /**
   * Is this actually the Indian listing, or a same-ticker company somewhere else? An Indian ISIN
   * begins INE (companies), INF (mutual funds) or IN9; a country of IN says the same. A vendor that
   * resolves RELIANCE.NS to a US shell would otherwise pass every check above.
   */
  const indianIsin = typeof read.isin === "string" && /^IN[EF9]/i.test(read.isin);
  const indianCountry = typeof read.country === "string" && /^IN$/i.test(read.country.trim());
  if (read.isin == null && read.country == null) {
    result.checks.indian = NONE;
  } else if (indianIsin || indianCountry) {
    result.checks.indian = PASS;
  } else {
    result.checks.indian = FAIL;
    result.notes.push(
      `the vendor says country ${JSON.stringify(read.country)} and ISIN ${JSON.stringify(read.isin)} — this may not be the Indian listing at all`,
    );
  }

  /** Does the vendor know the ticker trades on both Indian venues? */
  if (!Array.isArray(read.venues)) {
    result.checks.venues = NONE;
  } else {
    const indian = read.venues.filter((v) => /NSE|BSE|NSI|BOM/i.test(String(v)));
    result.venues = read.venues.join(",");
    result.checks.venues = indian.length >= 2 ? PASS : indian.length === 1 ? WARN : FAIL;
    if (indian.length < 2) {
      result.notes.push(
        `exchange variants name ${indian.length} Indian venue(s)${read.venues.length ? ` out of ${read.venues.length} listings (${read.venues.join(", ")})` : ""} — one venue only, or the vendor does not map the other`,
      );
    }
  }

  /**
   * The two endpoints the `profiles` capability reads for its ratios and returns.
   *
   * A zero is not treated as an answer. FMP's own documented example returns Apple with a dividend
   * payout ratio of 11.9% and a dividend yield of 0, so a 0 here means "not computed", and a row of
   * zeroes is worth less than no row at all because it looks like data.
   */
  const ratioCheck = (row, field, label) => {
    if (row === undefined) return NONE;
    if (!row || typeof row !== "object") {
      result.notes.push(`${label} returned nothing, so those profile fields would be empty`);
      return FAIL;
    }
    const value = num(row[field]);
    if (value === null || value === 0) {
      result.notes.push(
        `${label} answered but ${field} is ${value === 0 ? "0, which FMP uses for not computed" : "absent"}`,
      );
      return WARN;
    }
    return PASS;
  };
  result.checks.ratios = ratioCheck(read.ratios, "priceToEarningsRatioTTM", "ratios-ttm");
  result.checks.metrics = ratioCheck(read.metrics, "returnOnEquityTTM", "key-metrics-ttm");

  // The inconsistency that proves a zero cannot be believed, reported where it shows up.
  if (read.ratios && typeof read.ratios === "object") {
    const payout = num(read.ratios.dividendPayoutRatioTTM);
    const yield_ = num(read.ratios.dividendYieldTTM);
    if (payout !== null && payout > 0 && yield_ === 0) {
      result.notes.push(
        `ratios-ttm reports a payout ratio of ${payout} with a dividend yield of 0, which cannot both hold — the provider reports that yield as missing`,
      );
    }
  }

  // Nothing seen so far states it, so this is a reminder rather than a measurement.
  result.checks.basis = read.basis === null ? WARN : PASS;

  const yahoo = await yahooPrice(ticker, venue, timeout);
  if (!yahoo?.price || !read.price) {
    result.checks.agrees = NONE;
    if (!read.price) result.notes.push("the vendor gave no price, so it could not be cross-checked");
  } else {
    const off = Math.abs(read.price - yahoo.price) / yahoo.price;
    result.checks.agrees = off <= 0.05 ? PASS : FAIL;
    result.yahoo = yahoo;
    if (off > 0.05) {
      result.notes.push(
        `price ${read.price} against Yahoo's ${yahoo.price} on ${yahoo.venue} — ${(off * 100).toFixed(1)}% apart, which may mean a different listing, a stale figure, or the wrong currency`,
      );
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Output

export const COLUMNS = [
  "resolves",
  "indian",
  "currency",
  "units",
  "fiscal",
  "depth",
  "statements",
  "balances",
  "venues",
  "ratios",
  "metrics",
  "basis",
  "agrees",
];

export function table(results) {
  const head = ["ticker", "venue", "symbol", ...COLUMNS, "periods", "isin"];
  const rows = results.map((r) => [
    r.ticker,
    r.venue,
    r.symbol,
    ...COLUMNS.map((c) => r.checks[c] ?? NONE),
    r.depth ?? NONE,
    r.read?.isin ?? NONE,
  ]);
  const widths = head.map((_, i) => Math.max(head[i].length, ...rows.map((row) => String(row[i]).length)));
  const line = (cells) => cells.map((cell, i) => String(cell).padEnd(widths[i])).join("  ");
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

export function verdict(results) {
  const counted = results.filter((r) => r.checks.resolves === PASS);
  const failed = (check) => counted.filter((r) => r.checks[check] === FAIL).length;
  const lines = [];
  lines.push(`${counted.length} of ${results.length} listings returned an annual statement.`);
  if (!counted.length) {
    lines.push("Nothing resolved. Check the key, the plan's coverage, and the endpoint paths printed above.");
    return lines.join("\n");
  }
  if (failed("units")) {
    lines.push(
      `UNITS: ${failed("units")} listing(s) came back in crore or lakh. This is the error the spec warns about: it is silent, and it reaches a DCF intact. Normalise in your provider, or do not use this vendor.`,
    );
  }
  if (failed("fiscal")) {
    lines.push(
      `FISCAL YEAR: ${failed("fiscal")} listing(s) do not end near 31 March. A vendor that restates the Indian fiscal year will mis-align every comparison you make.`,
    );
  }
  if (failed("indian")) {
    lines.push(
      `WRONG LISTING: ${failed("indian")} listing(s) do not look Indian by ISIN or country. A same-ticker company elsewhere would pass every other check, so resolve this before reading anything else here.`,
    );
  }
  if (failed("currency")) lines.push(`CURRENCY: ${failed("currency")} listing(s) are not reported in INR.`);
  if (failed("venues"))
    lines.push(`VENUES: ${failed("venues")} listing(s) have no Indian exchange among their variants.`);
  if (failed("balances"))
    lines.push(`BALANCE SHEET: ${failed("balances")} listing(s) do not balance to within 1%.`);
  if (failed("agrees"))
    lines.push(`PRICE: ${failed("agrees")} listing(s) disagree with Yahoo by more than 5%.`);
  const thin = counted.filter((r) => r.checks.depth !== PASS).length;
  if (thin)
    lines.push(
      `DEPTH: ${thin} listing(s) returned fewer than 5 annual periods, which is thin for a valuation history.`,
    );
  lines.push(
    "BASIS: no vendor checked here states whether a figure is consolidated or standalone. Indian companies file both. Establish which you are being given before you trust a margin or a multiple — ask the vendor, in writing.",
  );
  const clean = counted.filter((r) => COLUMNS.every((c) => r.checks[c] !== FAIL)).length;
  lines.push("");
  lines.push(`${clean} of ${counted.length} resolved listings passed every check without a failure.`);
  lines.push(
    "A pass here means the data is shaped right, not that it is accurate. Before you pay, spot-check two companies' revenue and net profit against their own filed results.",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------

// Imported (by the self-test), the file defines its parts and runs nothing.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await main();

async function main() {
  const options = args(process.argv.slice(2));

  if (options.help) {
    console.log(`probe-india-fundamentals — test a vendor's Indian fundamentals before paying for them

  node probe-india-fundamentals.mjs --vendor <${Object.keys(VENDORS).join("|")}> [--tickers A,B,C] [--json] [--timeout ms]

The key is read from PROBE_API_KEY, never from an argument. Add your own mid and small caps with
--tickers: the default set is large caps, which every vendor covers.`);
    process.exit(0);
  }
  if (options.unknown) {
    console.error(`unknown option ${options.unknown}; --help lists them`);
    process.exit(2);
  }
  const vendor = VENDORS[options.vendor];
  if (!vendor) {
    console.error(`unknown vendor ${options.vendor}; this probe knows ${Object.keys(VENDORS).join(", ")}`);
    process.exit(2);
  }
  if (!KEY) {
    console.error("set PROBE_API_KEY in the environment first; this probe takes no key as an argument");
    process.exit(2);
  }

  const tickers = options.tickers ?? DEFAULT_TICKERS;
  // One BSE listing, to see whether the vendor serves the other venue at all.
  const targets = [...tickers.map((t) => [t, "NSE"]), [tickers[0], "BSE"]];

  if (!options.json) {
    console.log(`\n${vendor.label}: ${targets.length} listings, ${new Date().toISOString().slice(0, 10)}`);
    console.log(`Key read from PROBE_API_KEY (${KEY.length} characters, never printed).\n`);
  }

  const results = [];
  for (const [ticker, venue] of targets) {
    // One at a time: a trial plan's rate limit is low, and a 429 would read as missing coverage.
    results.push(await probe(vendor, ticker, venue, options.timeout));
  }

  if (options.json) {
    console.log(JSON.stringify({ vendor: options.vendor, at: new Date().toISOString(), results }, null, 2));
  } else {
    console.log(table(results));
    const noted = results.filter((r) => r.notes.length);
    if (noted.length) {
      console.log("\nnotes");
      for (const r of noted) {
        console.log(`  ${r.symbol}`);
        for (const note of r.notes) console.log(`    - ${note}`);
      }
    }
    console.log(`\nverdict\n${verdict(results)}`);
  }

  const broke = results.some((r) => COLUMNS.some((c) => r.checks[c] === FAIL));
  process.exit(broke ? 1 : 0);
}
