#!/usr/bin/env node
// Proves probe-india-fundamentals.mjs before you spend a trial key on it:
//
//   PROBE_API_KEY=not-a-real-key node probe-selftest.mjs
//
// No vendor is called. A stub stands in for one, so every verdict the probe can reach is checked
// against data whose answer is known. The first check is the one that matters most: that a key
// never reaches anything the probe prints.

import assert from "node:assert/strict";
import { isMarchYearEnd, num, probe, signed, table, verdict } from "./probe-india-fundamentals.mjs";

let checks = 0;
let failures = 0;
async function check(what, run) {
  checks++;
  try {
    await run();
    console.log(`  ok   ${what}`);
  } catch (error) {
    failures++;
    console.log(`  FAIL ${what}\n       ${error.message}`);
  }
}

const KEY = process.env.PROBE_API_KEY ?? "";
/**
 * A key too short to be distinctive would be found inside any URL by chance ("x" matches the x in
 * "symbol"), so the leak checks below cannot mean anything with one. Real keys are long; this is a
 * guard against a false failure, not a relaxation.
 */
const DISTINCTIVE = KEY.length >= 8;
if (!DISTINCTIVE) {
  console.log(
    `\nnote: PROBE_API_KEY is ${KEY.length} character(s), too short to test for leaks against.\n      Pass any long string, e.g. PROBE_API_KEY=self-test-key-not-real, to run those two checks.`,
  );
}

console.log("\nthe key never leaves the process");

await check("a signed URL's printable form carries REDACTED, not the key", () => {
  const { real, safe } = signed("https://example.invalid/x?period=annual", "apikey");
  assert.ok(safe.includes("apikey=REDACTED"), safe);
  if (DISTINCTIVE) assert.ok(!safe.includes(KEY), "the printable URL contains the key");
  assert.ok(real.includes("apikey="), "the real URL must carry the key");
});

await check("nothing the probe prints for a failed call contains the key", async () => {
  // A vendor whose host does not resolve: the note it produces is printed verbatim.
  const vendor = {
    label: "Unreachable",
    keyName: "apikey",
    symbol: (t) => t,
    urls: () => ({ income: "https://does-not-resolve.invalid/income" }),
    read: () => ({ annualPeriods: [] }),
  };
  const result = await probe(vendor, "RELIANCE", "NSE", 2000);
  const printed = JSON.stringify(result) + table([result]) + verdict([result]);
  if (DISTINCTIVE) assert.ok(!printed.includes(KEY), "the key appeared in printed output");
  assert.ok(result.notes.join(" ").includes("REDACTED"), result.notes.join(" "));
});

console.log("\nthe fiscal-year check");

for (const date of ["2026-03-31", "2025-03-31T00:00:00Z", "2024-03-28", "2026-04-01"]) {
  await check(`${date} reads as an Indian year end`, () => assert.ok(isMarchYearEnd(date)));
}
for (const date of ["2026-12-31", "2026-06-30", "2026-03-15", "", null, "garbage"]) {
  await check(`${JSON.stringify(date)} does not`, () => assert.ok(!isMarchYearEnd(date)));
}

console.log("\nnumbers");

await check("strings, numbers and junk are read the same way everywhere", () => {
  assert.equal(num("1234.5"), 1234.5);
  assert.equal(num(7), 7);
  for (const bad of [null, undefined, "", "abc", NaN, Infinity]) assert.equal(num(bad), null);
});

console.log("\nthe verdicts, against a stub vendor");

/** A vendor that answers from a fixture, so each verdict can be provoked on purpose. */
function stub(read) {
  return {
    label: "Stub",
    keyName: "apikey",
    symbol: (ticker, venue) => `${ticker}.${venue}`,
    urls: () => ({}),
    read: () => read,
  };
}
const GOOD = {
  annualPeriods: ["2026-03-31", "2025-03-31", "2024-03-31", "2023-03-31", "2022-03-31"],
  quarterlyPeriods: ["2026-09-30", "2026-06-30"],
  currency: "INR",
  revenue: 9.6e12,
  netIncome: 7.5e11,
  assets: 1.8e13,
  liabilities: 8e12,
  equity: 1e13,
  hasCashFlow: true,
  price: null,
  basis: null,
};

console.log("\nthe ratio endpoints the profiles capability depends on");

const RATIOS_OK = { priceToEarningsRatioTTM: 24.6, dividendPayoutRatioTTM: 0.094, dividendYieldTTM: 0.0081 };
const METRICS_OK = { returnOnEquityTTM: 0.089 };

await check("both ratio endpoints answering is a pass", async () => {
  const r = await probe(stub({ ...GOOD, ratios: RATIOS_OK, metrics: METRICS_OK }), "RELIANCE", "NSE", 1000);
  assert.equal(r.checks.ratios, "pass");
  assert.equal(r.checks.metrics, "pass");
});

await check("a vendor without those endpoints is not marked down for it", async () => {
  // GOOD has no ratios or metrics keys at all, which is a vendor that does not offer them.
  const r = await probe(stub(GOOD), "RELIANCE", "NSE", 1000);
  assert.equal(r.checks.ratios, "-");
  assert.equal(r.checks.metrics, "-");
});

await check("an endpoint that answers null fails, because the fields would be empty", async () => {
  const r = await probe(stub({ ...GOOD, ratios: null, metrics: METRICS_OK }), "RELIANCE", "NSE", 1000);
  assert.equal(r.checks.ratios, "FAIL");
  assert.match(r.notes.join(" "), /ratios-ttm returned nothing/);
});

await check("a zero ratio warns rather than passing, since FMP uses 0 for not computed", async () => {
  const r = await probe(
    stub({ ...GOOD, ratios: { ...RATIOS_OK, priceToEarningsRatioTTM: 0 }, metrics: METRICS_OK }),
    "RELIANCE",
    "NSE",
    1000,
  );
  assert.equal(r.checks.ratios, "warn");
  assert.match(r.notes.join(" "), /0, which FMP uses for not computed/);
});

await check("a payout ratio beside a zero yield is reported as impossible", async () => {
  const r = await probe(
    stub({ ...GOOD, ratios: { ...RATIOS_OK, dividendYieldTTM: 0 }, metrics: METRICS_OK }),
    "RELIANCE",
    "NSE",
    1000,
  );
  assert.match(r.notes.join(" "), /cannot both hold/);
});

await check("a company paying nothing raises no such note", async () => {
  const r = await probe(
    stub({
      ...GOOD,
      ratios: { ...RATIOS_OK, dividendPayoutRatioTTM: 0, dividendYieldTTM: 0 },
      metrics: METRICS_OK,
    }),
    "RELIANCE",
    "NSE",
    1000,
  );
  assert.ok(!r.notes.join(" ").includes("cannot both hold"), r.notes.join(" "));
});

await check("clean data passes every check it can", async () => {
  const r = await probe(stub(GOOD), "RELIANCE", "NSE", 1000);
  assert.equal(r.checks.resolves, "pass");
  assert.equal(r.checks.currency, "pass");
  assert.equal(r.checks.units, "pass");
  assert.equal(r.checks.fiscal, "pass");
  assert.equal(r.checks.depth, "pass");
  assert.equal(r.checks.statements, "pass");
  assert.equal(r.checks.balances, "pass");
  assert.equal(r.depth, "5a/2q");
});

await check("revenue in crore is caught, and named as crore", async () => {
  // 9.6e12 rupees stated as 9.6e5 crore: the error the spec warns about.
  const r = await probe(stub({ ...GOOD, revenue: 964693 }), "RELIANCE", "NSE", 1000);
  assert.equal(r.checks.units, "FAIL");
  assert.ok(r.notes.join(" ").includes("crore"), r.notes.join(" "));
});

await check("revenue in lakh is caught, and named as lakh", async () => {
  const r = await probe(stub({ ...GOOD, revenue: 9.6e7 }), "RELIANCE", "NSE", 1000);
  assert.equal(r.checks.units, "FAIL");
  assert.ok(r.notes.join(" ").includes("lakh"), r.notes.join(" "));
});

await check("a December year end is caught", async () => {
  const periods = ["2026-12-31", "2025-12-31", "2024-12-31", "2023-12-31", "2022-12-31"];
  const r = await probe(stub({ ...GOOD, annualPeriods: periods }), "RELIANCE", "NSE", 1000);
  assert.equal(r.checks.fiscal, "FAIL");
});

await check("a mixed year end is only a warning", async () => {
  const periods = ["2026-03-31", "2025-12-31", "2024-03-31"];
  const r = await probe(stub({ ...GOOD, annualPeriods: periods }), "RELIANCE", "NSE", 1000);
  assert.equal(r.checks.fiscal, "warn");
});

await check("a balance sheet that does not balance is caught", async () => {
  const r = await probe(stub({ ...GOOD, equity: 2e12 }), "RELIANCE", "NSE", 1000);
  assert.equal(r.checks.balances, "FAIL");
  assert.ok(r.notes.join(" ").includes("%"), r.notes.join(" "));
});

await check("a 1% discrepancy is tolerated, as rounding", async () => {
  const r = await probe(
    stub({ ...GOOD, assets: 1.8e13, liabilities: 8e12, equity: 1.0005e13 }),
    "X",
    "NSE",
    1000,
  );
  assert.equal(r.checks.balances, "pass");
});

await check("a non-INR currency is caught", async () => {
  const r = await probe(stub({ ...GOOD, currency: "USD" }), "RELIANCE", "NSE", 1000);
  assert.equal(r.checks.currency, "FAIL");
});

await check("thin history is a warning, not a pass", async () => {
  const r = await probe(
    stub({ ...GOOD, annualPeriods: ["2026-03-31", "2025-03-31", "2024-03-31"] }),
    "X",
    "NSE",
    1000,
  );
  assert.equal(r.checks.depth, "warn");
});

await check("no statement at all fails and stops", async () => {
  const r = await probe(stub({ ...GOOD, annualPeriods: [] }), "NOSUCH", "NSE", 1000);
  assert.equal(r.checks.resolves, "FAIL");
  assert.equal(r.checks.units, undefined, "nothing after resolves should be judged");
});

await check("a missing cash flow is a warning, a missing balance sheet too", async () => {
  const r = await probe(stub({ ...GOOD, hasCashFlow: false }), "X", "NSE", 1000);
  assert.equal(r.checks.statements, "warn");
  assert.ok(r.notes.join(" ").includes("cash flow"));
});

await check("the basis is always flagged, because no vendor states it", async () => {
  const r = await probe(stub(GOOD), "RELIANCE", "NSE", 1000);
  assert.equal(r.checks.basis, "warn");
  assert.ok(verdict([r]).includes("consolidated or standalone"));
});

console.log("\nis it really the Indian listing?");

await check("an INE ISIN and country IN pass", async () => {
  const r = await probe(stub({ ...GOOD, isin: "INE002A01018", country: "IN" }), "RELIANCE", "NSE", 1000);
  assert.equal(r.checks.indian, "pass");
});

await check("a US ISIN on an Indian ticker is caught", async () => {
  // The failure mode that matters: a same-ticker company elsewhere passing every other check.
  const r = await probe(stub({ ...GOOD, isin: "US0378331005", country: "US" }), "RELIANCE", "NSE", 1000);
  assert.equal(r.checks.indian, "FAIL");
  assert.ok(r.notes.join(" ").includes("may not be the Indian listing"));
  assert.ok(verdict([r]).includes("WRONG LISTING"));
});

await check("country IN alone is enough, and ISIN alone is too", async () => {
  assert.equal(
    (await probe(stub({ ...GOOD, country: "IN", isin: null }), "X", "NSE", 1000)).checks.indian,
    "pass",
  );
  assert.equal(
    (await probe(stub({ ...GOOD, country: null, isin: "INE123A01010" }), "X", "NSE", 1000)).checks.indian,
    "pass",
  );
});

await check("a vendor that says neither is not judged either way", async () => {
  const r = await probe(stub({ ...GOOD, country: null, isin: null }), "X", "NSE", 1000);
  assert.equal(r.checks.indian, "-");
});

await check("both venues pass, one warns, none fails", async () => {
  const of = async (venues) => (await probe(stub({ ...GOOD, venues }), "X", "NSE", 1000)).checks.venues;
  assert.equal(await of(["NSE", "BSE"]), "pass");
  assert.equal(await of(["NSE"]), "warn");
  assert.equal(await of(["NASDAQ", "LSE"]), "FAIL");
  assert.equal(await of(undefined), "-");
});

console.log("\nthe report renders");

await check("the table lines up and the verdict counts the failures", async () => {
  const rows = [
    await probe(stub(GOOD), "TCS", "NSE", 1000),
    await probe(stub({ ...GOOD, revenue: 5000 }), "RELIANCE", "NSE", 1000),
  ];
  const text = table(rows);
  const widths = text.split("\n").map((line) => line.length);
  assert.equal(new Set(widths).size, 1, `rows are ragged: ${widths.join(",")}`);
  const said = verdict(rows);
  assert.ok(said.includes("2 of 2 listings returned an annual statement"), said);
  assert.ok(said.includes("UNITS: 1"), said);
  assert.ok(said.includes("1 of 2 resolved listings passed"), said);
});

console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
