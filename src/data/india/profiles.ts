// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The company behind an Indian listing, from FMP's stable API.
 *
 * Three calls make one profile: `profile` for what the company is, `ratios-ttm` for the valuation
 * and margin ratios, and `key-metrics-ttm` for the returns on assets and equity. The last two are
 * optional — if either fails the profile still answers, and the fields it would have filled say
 * why they are missing. One profile therefore costs up to three requests.
 *
 * What this mapping will not claim:
 *
 *   - **No GICS.** The contract asks for sector, industry group, industry and sub-industry, a GICS
 *     hierarchy. FMP returns one sector label and one industry label, of its own classification.
 *     Those two are passed through under their own names; the hierarchy is left empty rather than
 *     fabricated, because `crossSections` screens on real GICS codes and a guessed one would quietly
 *     put a company in the wrong screen.
 *   - **No market-cap basis.** FMP states neither the share count behind its market cap nor the
 *     price date, so both of those fields stay empty even though the figure itself is given.
 *   - **No zero standing in for a missing ratio.** FMP returns 0 for ratios it did not compute. Its
 *     own documented example shows Apple with a dividend payout ratio of 11.9% and a dividend yield
 *     of 0, which cannot both be true. `suspectZeros` finds these and the fields are reported
 *     missing instead, since a 0 price-to-book or a 0 dividend yield reads as a fact.
 */

import type { FieldStates, Instrument, PROFILE_FIELDS, Profile } from "../capabilities.js";
import { DataError } from "../errors.js";
import type { IndiaClient } from "./client.js";
import { type IndiaListing, NAME } from "./symbols.js";

type ProfileField = (typeof PROFILE_FIELDS)[number];

/** FMP's company profile, as its documented example returns it. */
export type FmpCompany = {
  symbol?: string | null;
  companyName?: string | null;
  currency?: string | null;
  exchange?: string | null;
  exchangeFullName?: string | null;
  isin?: string | null;
  country?: string | null;
  sector?: string | null;
  industry?: string | null;
  website?: string | null;
  description?: string | null;
  marketCap?: number | null;
  beta?: number | null;
  lastDividend?: number | null;
  fullTimeEmployees?: string | number | null;
  isActivelyTrading?: boolean | null;
  isEtf?: boolean | null;
  isFund?: boolean | null;
  [field: string]: unknown;
};

/** A row of `ratios-ttm` or `key-metrics-ttm`: every value a number, keyed by FMP's own names. */
export type FmpMetrics = { [field: string]: unknown };

type Source = "company" | "ratios" | "metrics";

type FieldSpec = {
  field: ProfileField;
  from: Source;
  key: string;
  /** A ratio for which 0 is not a possible value, so a 0 means FMP did not compute it. */
  zeroIsAbsent?: true;
};

/**
 * Only fields seen in FMP's own documented example responses are mapped. A key spelled wrongly here
 * would read exactly like a field FMP does not return, so the list is short and checked rather than
 * exhaustive and hopeful.
 */
const FIELDS: readonly FieldSpec[] = [
  { field: "sector", from: "company", key: "sector" },
  { field: "industry", from: "company", key: "industry" },
  { field: "country", from: "company", key: "country" },
  { field: "financial_currency", from: "company", key: "currency" },
  { field: "market_cap", from: "company", key: "marketCap" },
  { field: "beta", from: "company", key: "beta" },
  { field: "employees", from: "company", key: "fullTimeEmployees" },
  { field: "website", from: "company", key: "website" },
  { field: "description", from: "company", key: "description" },

  { field: "pe_ratio", from: "ratios", key: "priceToEarningsRatioTTM", zeroIsAbsent: true },
  { field: "peg_ratio", from: "ratios", key: "priceToEarningsGrowthRatioTTM", zeroIsAbsent: true },
  { field: "price_to_book", from: "ratios", key: "priceToBookRatioTTM", zeroIsAbsent: true },
  { field: "price_to_sales", from: "ratios", key: "priceToSalesRatioTTM", zeroIsAbsent: true },
  { field: "profit_margin", from: "ratios", key: "netProfitMarginTTM" },
  { field: "operating_margin", from: "ratios", key: "operatingProfitMarginTTM" },
  { field: "debt_to_equity", from: "ratios", key: "debtToEquityRatioTTM" },
  { field: "current_ratio", from: "ratios", key: "currentRatioTTM" },
  { field: "quick_ratio", from: "ratios", key: "quickRatioTTM" },
  { field: "dividend_rate", from: "ratios", key: "dividendPerShareTTM" },
  { field: "dividend_yield", from: "ratios", key: "dividendYieldTTM" },
  { field: "payout_ratio", from: "ratios", key: "dividendPayoutRatioTTM" },
  { field: "enterprise_value", from: "ratios", key: "enterpriseValueTTM" },

  { field: "return_on_assets", from: "metrics", key: "returnOnAssetsTTM" },
  { field: "return_on_equity", from: "metrics", key: "returnOnEquityTTM" },
];

/** Why a field the contract asks for is not here. Every field FIELDS does not fill has an entry. */
const ABSENT: Partial<Record<ProfileField, string>> = {
  industry_group:
    "FMP returns one sector and one industry label of its own classification, not a GICS hierarchy",
  sub_industry:
    "FMP returns one sector and one industry label of its own classification, not a GICS hierarchy",
  market_cap_basis: "FMP does not say which share count its market cap uses",
  market_cap_price_date: "FMP does not say which price date its market cap uses",
  forward_pe: "needs analyst estimates, which this provider does not fetch",
  revenue_growth: "needs two periods of statements; ask the statements capability",
  earnings_growth: "needs two periods of statements; ask the statements capability",
  total_cash: "a balance sheet line; ask the statements capability",
  total_debt: "a balance sheet line; ask the statements capability",
  shares_outstanding: "needs FMP's shares-float endpoint, which this provider does not fetch",
  float_shares: "needs FMP's shares-float endpoint, which this provider does not fetch",
  shares_short: "Indian listings have no equivalent of US short-interest disclosure in FMP's data",
  days_to_cover: "Indian listings have no equivalent of US short-interest disclosure in FMP's data",
  short_interest_of_float: "Indian listings have no equivalent of US short-interest disclosure in FMP's data",
  institutional_ownership:
    "FMP's ownership data is 13F-shaped; Indian shareholding patterns are filed to the exchanges instead",
  insider_ownership:
    "FMP's ownership data is Form 4-shaped; Indian insider holdings are filed to the exchanges instead",
  fund_yield: "a fund field; this provider serves listed equities",
  nav_price: "a fund field; this provider serves listed equities",
  avg_return_5y: "FMP does not return it",
  beta_3y: "FMP does not return it",
};

/** A number, or null for anything that is not one. An empty string is not 0 (see `Number("")`). */
function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

const STRING_FIELDS = new Set<ProfileField>([
  "sector",
  "industry",
  "country",
  "financial_currency",
  "website",
  "description",
]);

/**
 * The ratio fields whose 0 cannot be believed.
 *
 * Two rules, and nothing beyond them. A ratio marked `zeroIsAbsent` has no real zero: a company with
 * a price-to-book of 0 would have to be worth nothing. And a dividend yield or per-share dividend of
 * 0 is genuinely possible for a company that pays nothing — but not alongside a positive payout
 * ratio or a last dividend, so that combination marks it instead of reporting it.
 */
export function suspectZeros(
  ratios: FmpMetrics | undefined,
  company: FmpCompany | undefined,
): ReadonlySet<ProfileField> {
  const suspect = new Set<ProfileField>();
  if (!ratios) return suspect;

  for (const spec of FIELDS) {
    if (spec.from === "ratios" && spec.zeroIsAbsent && num(ratios[spec.key]) === 0) {
      suspect.add(spec.field);
    }
  }

  const payout = num(ratios.dividendPayoutRatioTTM);
  const lastDividend = num(company?.lastDividend);
  const paysSomething = (payout !== null && payout > 0) || (lastDividend !== null && lastDividend > 0);
  if (paysSomething) {
    if (num(ratios.dividendYieldTTM) === 0) suspect.add("dividend_yield");
    if (num(ratios.dividendPerShareTTM) === 0) suspect.add("dividend_rate");
  }
  return suspect;
}

function instrumentOf(listing: IndiaListing, company: FmpCompany | undefined): Instrument {
  return {
    key: listing.key,
    name: company?.companyName ?? listing.symbol,
    venue: listing.venue,
    currency: company?.currency ?? null,
    price_scale: 1,
    classification: { instrument_type: "stock" },
  };
}

/** Builds the answer from whatever the three calls returned. Pure, so the mapping can be tested. */
export function buildProfile(
  listing: IndiaListing,
  company: FmpCompany,
  ratios: FmpMetrics | undefined,
  metrics: FmpMetrics | undefined,
  failed: Partial<Record<Source, string>> = {},
): Profile {
  const rows: Record<Source, FmpMetrics | FmpCompany | undefined> = {
    company,
    ratios,
    metrics,
  };
  const suspect = suspectZeros(ratios, company);
  const states: Record<string, { reason: string }> = {};
  const filled: Partial<Record<ProfileField, string | number>> = {};

  for (const spec of FIELDS) {
    const row = rows[spec.from];
    if (!row) {
      states[spec.field] = {
        reason: failed[spec.from] ?? `${NAME} did not get FMP's ${spec.from} answer`,
      };
      continue;
    }
    if (suspect.has(spec.field)) {
      states[spec.field] = {
        reason: `FMP returned 0, which is not a possible value here, so it is read as not computed`,
      };
      continue;
    }
    const raw = row[spec.key];
    const value = STRING_FIELDS.has(spec.field) ? text(raw) : num(raw);
    if (value === null) {
      states[spec.field] = { reason: `FMP's ${spec.from} answer has no ${spec.key}` };
      continue;
    }
    filled[spec.field] = value;
  }

  for (const [field, reason] of Object.entries(ABSENT)) {
    if (!(field in states)) states[field] = { reason };
  }

  const classified = text(company.sector) !== null || text(company.industry) !== null;
  return {
    instrument: instrumentOf(listing, company),
    ...filled,
    field_states: states as FieldStates,
    dataset_status: {
      complete: false,
      complete_reason: classified
        ? "sector and industry are FMP's own labels, not GICS, and the GICS hierarchy is left empty"
        : "FMP returned no sector or industry for this listing",
    },
  };
}

/**
 * The profile of one Indian listing.
 *
 * The company call must succeed. The two metric calls may fail without taking the profile with them,
 * because a company's sector, description and market cap are worth having on their own and the
 * fields they would have filled say what went wrong.
 */
export async function profileOf(
  client: IndiaClient,
  listing: IndiaListing,
  call: { signal?: AbortSignal } = {},
): Promise<Profile> {
  if (listing.scripCode) {
    throw new DataError(
      "unsupported",
      `${NAME} needs a ticker, not the scrip code ${listing.symbol}: FMP keys Indian listings on the ticker`,
      { source: NAME, retry: "change_request" },
    );
  }
  const symbol = `${listing.symbol}${listing.venue === "XBOM" ? ".BO" : ".NS"}`;

  const [companies, ratios, metrics] = await Promise.all([
    client.get<FmpCompany[]>("profile", { symbol }, call),
    client
      .get<FmpMetrics[]>("ratios-ttm", { symbol }, call)
      .then((rows) => ({ ok: true as const, rows }))
      .catch((error: unknown) => ({ ok: false as const, error })),
    client
      .get<FmpMetrics[]>("key-metrics-ttm", { symbol }, call)
      .then((rows) => ({ ok: true as const, rows }))
      .catch((error: unknown) => ({ ok: false as const, error })),
  ]);

  const company = companies?.[0];
  if (!company) {
    throw new DataError("no_data", `FMP has no profile for ${listing.key}`, {
      source: NAME,
      retry: "change_request",
    });
  }

  const why = (answer: { ok: false; error: unknown }): string =>
    answer.error instanceof DataError
      ? `FMP refused the request (${answer.error.kind})`
      : "the request to FMP failed";

  return buildProfile(
    listing,
    company,
    ratios.ok ? ratios.rows?.[0] : undefined,
    metrics.ok ? metrics.rows?.[0] : undefined,
    {
      ...(ratios.ok ? {} : { ratios: why(ratios) }),
      ...(metrics.ok ? {} : { metrics: why(metrics) }),
    },
  );
}
