// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Indian financial statements, over FMP's `stable` API.
 *
 * This is the capability Tauric cannot serve for an Indian listing, and the reason this provider
 * exists. The endpoint shapes and field names below were read off FMP's own documentation on
 * 2026-12-26; its older `/api/v3` paths are retired and answer 403 to current keys, so nothing here
 * uses them.
 *
 * What this module does NOT claim:
 *
 *   - **Consolidated or standalone.** Indian companies file both, and FMP states neither. Every
 *     period carries a `field_states` note saying so. Do not read a margin from this without
 *     settling that question with the vendor.
 *   - **A filing to cite.** FMP's own FAQ says `filingDate` is SEC-sourced and therefore absent for
 *     international symbols, where it is mapped to the report date instead. There is no accession
 *     number, so `sources` is null rather than invented, and `acceptedDate` is reported as a note
 *     rather than as a filing time.
 *   - **A registrant.** `registrants` is empty for an Indian company: FMP returns a `cik`, which is
 *     an SEC identifier that an Indian filer does not have. A CIN is not a CIK and is not put in
 *     its place.
 *
 * What it does guard: FMP acknowledges in its FAQ that statements are sometimes returned scaled by
 * a thousand or a million. `scaleSuspects` finds that, because a scaling slip shows up as a
 * thousandfold step between neighbouring periods of the same line, and marks both periods rather
 * than silently passing a figure that is wrong by three orders of magnitude.
 */

import type { FieldStates, Instrument, Statement } from "../capabilities.js";
import { DataError } from "../errors.js";
import type { IndiaClient } from "./client.js";
import { type IndiaListing, NAME } from "./symbols.js";

/** One row of any FMP statement: the envelope every statement shares, plus its own lines. */
type FmpRow = {
  date?: string | null;
  symbol?: string | null;
  reportedCurrency?: string | null;
  cik?: string | null;
  filingDate?: string | null;
  acceptedDate?: string | null;
  fiscalYear?: string | number | null;
  period?: string | null;
  [field: string]: unknown;
};

type FmpProfile = {
  companyName?: string | null;
  currency?: string | null;
  exchange?: string | null;
  exchangeFullName?: string | null;
  isin?: string | null;
  country?: string | null;
};

/** What the contract asks for, and which FMP field answers it. */
type LineSpec = {
  /** The name the agents read. */
  line: string;
  field: string;
  /** money: the reported currency. shares: a count. per_share: currency per share. */
  kind: "money" | "shares" | "per_share";
};

/**
 * Only fields seen in FMP's own documented example responses are mapped. A field FMP does not
 * return reads as a null value, which is honest; a field this table spelled wrongly would read the
 * same way, which is why the list is short rather than exhaustive.
 */
const LINES: Record<Statement_Kind, readonly LineSpec[]> = {
  income_statement: [
    { line: "Revenue", field: "revenue", kind: "money" },
    { line: "Cost of revenue", field: "costOfRevenue", kind: "money" },
    { line: "Gross profit", field: "grossProfit", kind: "money" },
    { line: "Operating expenses", field: "operatingExpenses", kind: "money" },
    { line: "Operating income", field: "operatingIncome", kind: "money" },
    { line: "EBITDA", field: "ebitda", kind: "money" },
    { line: "Income before tax", field: "incomeBeforeTax", kind: "money" },
    { line: "Income tax expense", field: "incomeTaxExpense", kind: "money" },
    { line: "Net income", field: "netIncome", kind: "money" },
    { line: "Bottom line net income", field: "bottomLineNetIncome", kind: "money" },
    { line: "Earnings per share", field: "eps", kind: "per_share" },
    { line: "Earnings per share, diluted", field: "epsDiluted", kind: "per_share" },
    { line: "Weighted average shares outstanding", field: "weightedAverageShsOut", kind: "shares" },
  ],
  balance_sheet: [
    { line: "Cash and cash equivalents", field: "cashAndCashEquivalents", kind: "money" },
    { line: "Total current assets", field: "totalCurrentAssets", kind: "money" },
    { line: "Total non-current assets", field: "totalNonCurrentAssets", kind: "money" },
    { line: "Total assets", field: "totalAssets", kind: "money" },
    { line: "Total current liabilities", field: "totalCurrentLiabilities", kind: "money" },
    { line: "Short-term debt", field: "shortTermDebt", kind: "money" },
    { line: "Long-term debt", field: "longTermDebt", kind: "money" },
    { line: "Total liabilities", field: "totalLiabilities", kind: "money" },
    { line: "Retained earnings", field: "retainedEarnings", kind: "money" },
    { line: "Minority interest", field: "minorityInterest", kind: "money" },
    { line: "Total shareholders' equity", field: "totalStockholdersEquity", kind: "money" },
    { line: "Total liabilities and equity", field: "totalLiabilitiesAndTotalEquity", kind: "money" },
  ],
  cash_flow: [
    {
      line: "Net cash from operating activities",
      field: "netCashProvidedByOperatingActivities",
      kind: "money",
    },
    { line: "Free cash flow", field: "freeCashFlow", kind: "money" },
  ],
};

type Statement_Kind = "income_statement" | "balance_sheet" | "cash_flow";

/** The endpoint each statement lives at. Note the path, which the docs page's own slug does not match. */
const PATHS: Record<Statement_Kind, string> = {
  income_statement: "income-statement",
  balance_sheet: "balance-sheet-statement",
  cash_flow: "cash-flow-statement",
};

/** Where neighbouring periods of one line differ by about this much, one of them is mis-scaled. */
const SCALE_STEPS = [1e3, 1e6] as const;
/** How far from an exact thousandfold still counts as one (a real move is nothing like this). */
const SCALE_TOLERANCE = 0.25;

function value(row: FmpRow, field: string): number | null {
  const raw = row[field];
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() && Number.isFinite(Number(raw))) return Number(raw);
  return null;
}

/** The unit of one line, in the words the contract asks for ("INR", "shares", "INR/shares"). */
function unitOf(kind: LineSpec["kind"], currency: string | null): string | null {
  if (kind === "shares") return "shares";
  if (!currency) return null;
  return kind === "per_share" ? `${currency}/shares` : currency;
}

/**
 * The period ends whose value of `line` sits a thousandfold or a millionfold away from a neighbour's.
 *
 * FMP's FAQ: "Why are some fields in the Income Statement scaled (e.g., appearing 1,000 or
 * 1,000,000 times larger) compared to the values reported in SEC filings?" — it happens, it can
 * affect one field or a whole statement, and nothing in the payload marks it. A genuine year on
 * year move is never a clean thousandfold, so a step that size is the scaling slip and not the
 * business.
 */
export function scaleSuspects(rows: readonly FmpRow[], field: string): ReadonlySet<string> {
  const flagged = new Set<string>();
  for (let i = 1; i < rows.length; i++) {
    const older = rows[i];
    const newer = rows[i - 1];
    if (!older || !newer) continue;
    const a = value(newer, field);
    const b = value(older, field);
    if (a === null || b === null || a === 0 || b === 0) continue;
    const ratio = Math.abs(a / b);
    for (const step of SCALE_STEPS) {
      const off = Math.abs(Math.log(ratio) / Math.log(step) - Math.round(Math.log(ratio) / Math.log(step)));
      const near =
        Math.abs(ratio - step) / step <= SCALE_TOLERANCE ||
        Math.abs(ratio - 1 / step) * step <= SCALE_TOLERANCE;
      if (near && off < 1) {
        if (newer.date) flagged.add(newer.date);
        if (older.date) flagged.add(older.date);
      }
    }
  }
  return flagged;
}

function instrumentOf(
  listing: IndiaListing,
  profile: FmpProfile | undefined,
  currency: string | null,
): Instrument {
  return {
    key: listing.key,
    name: profile?.companyName ?? listing.symbol,
    venue: listing.venue,
    currency: currency ?? profile?.currency ?? null,
    price_scale: 1,
    classification: { instrument_type: "stock" },
  };
}

/**
 * One statement of one Indian listing.
 *
 * `cursor` is accepted and ignored: FMP pages by `limit`, not by cursor, so `next_cursor` is always
 * null. Asking for more periods means a larger limit, which FMP marks "Limited Access" — a free key
 * returns its own depth (four years) whatever is asked.
 */
export async function statementOf(
  client: IndiaClient,
  listing: IndiaListing,
  query: { statement: Statement_Kind; periodType: "quarterly" | "annual"; limit: number },
  call: { signal?: AbortSignal } = {},
): Promise<Statement> {
  if (listing.yahoo === null && listing.scripCode) {
    // FMP keys on a ticker, so a BSE scrip code cannot be asked for until the symbol table lands.
    throw new DataError("unsupported", `${NAME} needs a ticker, not the scrip code ${listing.symbol}`, {
      source: NAME,
      retry: "change_request",
    });
  }
  const symbol = `${listing.symbol}${listing.venue === "XBOM" ? ".BO" : ".NS"}`;
  const period = query.periodType === "annual" ? "annual" : "quarter";
  const [rows, profiles] = await Promise.all([
    client.get<FmpRow[]>(PATHS[query.statement], { symbol, period, limit: query.limit }, call),
    client
      .get<FmpProfile[]>("profile", { symbol }, call)
      // A missing profile costs a company name, never the statement.
      .catch(() => [] as FmpProfile[]),
  ]);
  if (!Array.isArray(rows)) {
    throw new DataError("unavailable", `${NAME} answered in a form this provider does not read`, {
      source: NAME,
    });
  }
  if (!rows.length) {
    throw new DataError("no_data", `no ${query.statement.replace("_", " ")} for ${listing.key}`, {
      source: NAME,
    });
  }

  const profile = Array.isArray(profiles) ? profiles[0] : undefined;
  const currency = rows[0]?.reportedCurrency ?? profile?.currency ?? null;
  const specs = LINES[query.statement];
  const suspect = new Map(specs.map((spec) => [spec.field, scaleSuspects(rows, spec.field)]));

  return {
    instrument: instrumentOf(listing, profile, currency),
    // An Indian filer has no CIK; FMP's `cik` field is an SEC identifier and a CIN is not one.
    registrants: [],
    periods: rows
      .filter((row) => typeof row.date === "string" && row.date)
      .map((row) => ({
        period_end: row.date as string,
        lines: specs.map((spec) => {
          const states: Record<string, { reason: string }> = {};
          if (suspect.get(spec.field)?.has(row.date as string)) {
            states.value = {
              reason:
                "this line steps by about a thousandfold against a neighbouring period, which is how a vendor scaling slip looks rather than a business move; check it against the company's own filed result before using it",
            };
          }
          return {
            line: spec.line,
            value: value(row, spec.field),
            unit: unitOf(spec.kind, currency),
            // FMP gives no period start for a statement, so none is claimed.
            period_start: null,
            field_states: (Object.keys(states).length ? states : null) as FieldStates,
            // No accession exists for an international symbol, so no filing is cited.
            sources: null,
          };
        }),
      })),
    next_cursor: null,
  };
}

/**
 * What a reader must know about every period here, carried on the answer rather than buried.
 * The router puts these on `notes`.
 */
export function statementCaveats(rows: readonly { acceptedDate?: string | null }[]): string[] {
  const notes = [
    "FMP does not state whether these figures are consolidated or standalone; Indian companies file both.",
    "There is no filing to cite: an international symbol has no SEC accession, and FMP maps its filing date to the report date.",
  ];
  if (rows.some((row) => row.acceptedDate)) {
    notes.push("Dates shown are report dates as the vendor gives them, not exchange dissemination times.");
  }
  return notes;
}
