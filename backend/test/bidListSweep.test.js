import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

process.env.AIRTABLE_BASE_ID ||= "appTest";
process.env.AIRTABLE_TABLE_NAME ||= "Orders";
process.env.AIRTABLE_TOKEN ||= "test";

const { compareBidList, applyBidListSweep, hasSuspects, takeSuspect, wasSeenLive, isOffList, takeBidListSweepIfDue } =
  await import("../src/bidListSweep.js");

const now = Date.now();
const ago = (minutes) => new Date(now - minutes * 60000).toISOString();
const rec = (id, sku, size, minutes = 30) => ({ id, fields: { SKU: sku, Size: size, BidPlaced: true, LastSyncAt: ago(minutes) } });
const compare = (o) => compareBidList({ bids: [], orders: [], complete: true, now, ...o });

test("a bid on the list is live, one that left it is suspect", () => {
  const out = compare({
    records: [rec("a", "DD1391-100", "42"), rec("b", "DD1391-100", "42.5")],
    bids: [{ style: "DD1391-100", size: "EU 42" }]
  });
  assert.deepEqual(out, { live: ["a"], missing: ["b"] });
});

test("combined styles, thirds, commas and extra size text still match", () => {
  const out = compare({
    records: [rec("a", "L41395000", "42 2/3"), rec("b", "B75806", "36,5"), rec("c", "X1", "42"), rec("d", "X1", "42 2/3")],
    bids: [{ style: "L47305800/L41395000", size: "EU 42 2/3" }, { style: "B75806", size: "EU 36.5" }, { style: "X1", size: "EU 42 / US 8.5" }]
  });
  assert.deepEqual(out.live, ["a", "b", "c"]);
  assert.deepEqual(out.missing, ["d"]);
});

test("a bid just placed is left alone, unless there is already an order for it", () => {
  const records = [rec("a", "X1", "42", 1)];
  assert.deepEqual(compare({ records }).missing, []);
  assert.deepEqual(compare({ records, orders: [{ style: "X1", size: "EU 42", purchaseDate: ago(1) }] }).missing, ["a"]);
});

test("an incomplete list suspects nothing without an order", () => {
  const records = [rec("a", "X1", "42")];
  assert.deepEqual(compare({ records, complete: false }).missing, []);
});

function airtableReturns(records) {
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ records }) });
}

test("a suspect goes out once, to its own runner, and not again right away", async () => {
  const records = [rec("s1", "X1", "42"), rec("s2", "X2", "43")];
  airtableReturns(records);
  const sweep = () =>
    applyBidListSweep({ runnerName: "r", accountGroupKey: "main", bids: [{ style: "X1", size: "EU 42" }], orders: [], complete: true, belongs: () => true });

  const result = await sweep();
  assert.equal(result.toVerifyNow, 1);
  assert.equal(wasSeenLive("s1"), true);
  assert.equal(wasSeenLive("s2"), false);
  assert.equal(isOffList("s1"), false);
  assert.equal(isOffList("s2"), true);
  assert.equal(hasSuspects("other", "x"), false);
  assert.equal(takeSuspect("r", "main", records).id, "s2");
  assert.equal(takeSuspect("r", "main", records), null);
  assert.equal((await sweep()).toVerifyNow, 0);
});

test("an empty list while we hold several bids is ignored", async () => {
  const records = ["1", "2", "3", "4", "5"].map((n) => rec(`e${n}`, `Y${n}`, "42"));
  airtableReturns(records);
  const result = await applyBidListSweep({ runnerName: "r2", accountGroupKey: "m", bids: [], orders: [], complete: true, belongs: () => true });
  assert.ok(result.ignored);
  assert.equal(hasSuspects("r2", "m"), false);
});

test("handed out every two minutes", () => {
  assert.equal(takeBidListSweepIfDue("q", "m", now).type, "BID_LIST_SWEEP");
  assert.equal(takeBidListSweepIfDue("q", "m", now + 60000), null);
  assert.equal(takeBidListSweepIfDue("q", "m", now + 121000).type, "BID_LIST_SWEEP");
});

test("the page script reads every page of bids and one page of orders", async () => {
  // The extension folder is no npm package, so its module is read as text.
  const source = await readFile(new URL("../../extension/bid-lookup.js", import.meta.url), "utf8");
  const { stockxBidLookupInPage } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
  const asked = [];
  const row = (n) => ({ node: { productVariant: { product: { styleId: `S${n}` } }, localizedSizeTitle: "EU 42", amount: 50, orderNumber: `03-${n}` } });
  const real = async (url, init) => {
    const { variables } = JSON.parse(init.body);
    if (variables.q) return { json: async () => ({}) };
    asked.push(variables.state + (variables.after || ""));
    return { json: async () => ({ data: { viewer: { buying: { edges: [row(asked.length)], pageInfo: variables.after ? { hasNextPage: false } : { hasNextPage: true, endCursor: "2" } } } } }) };
  };
  class Input { set value(v) { this.v = v; } getAttribute() { return "Search name, order #"; } dispatchEvent(e) {
    if (e.type === "keydown" && this.v) window.fetch("https://gateway.stockx.com/api/graphql", { headers: { authorization: "x" }, body: JSON.stringify({ operationName: "GetBuyingTableData", variables: { q: this.v } }) });
  } }
  globalThis.HTMLInputElement = Input;
  globalThis.KeyboardEvent = class extends Event { constructor(t) { super(t); } };
  globalThis.window = { fetch: real };
  const box = new Input();
  globalThis.document = { querySelectorAll: (q) => (q === "input" ? [box] : []) };
  const out = await stockxBidLookupInPage({ all: true });
  assert.equal(out.ok, true);
  assert.equal(out.complete, true);
  assert.deepEqual(asked, ["CURRENT", "CURRENT2", "PENDING"]);
  assert.equal(out.bids.length, 2);

  // StockX refusing pages over 10: smaller ones, from the same point on.
  const sizes = [];
  window.fetch = async (url, init) => {
    const { variables } = JSON.parse(init.body);
    if (variables.state === "PENDING") {
      sizes.push(variables.first);
      if (variables.first > 10) return { json: async () => ({ errors: [{ message: "Failed to fetch from Subgraph" }] }) };
    }
    return real(url, init);
  };
  const smaller = await stockxBidLookupInPage({ sku: "S1" });
  assert.equal(smaller.ordersError, null);
  assert.equal(smaller.complete, true);
  assert.deepEqual(sizes, [50, 50, 20, 20, 10, 10]);
  window.fetch = real;

  asked.length = 0;
  const single = await stockxBidLookupInPage({ sku: "S1" });
  assert.deepEqual(asked, ["CURRENT", "CURRENT2", "PENDING", "PENDING2"]);
  assert.equal(single.bids.length, 1);
});
