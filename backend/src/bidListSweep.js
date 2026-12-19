import { fetchActiveBids } from "./airtable.js";

/*
 * Every live bid checked in one go.
 *
 * A bid used to be verified one at a time, each at most once an hour, so an
 * accepted bid was noticed up to an hour late. StockX gives the whole list of
 * live bids in a few requests, so the runner now reads that list every couple
 * of minutes and posts it here.
 *
 * This decides nothing about a purchase. A record whose bid is no longer on
 * the list is only moved to the front of the verify queue; the verify itself
 * still finds the order and writes it, exactly as before. A record whose bid
 * is on the list needs no verify of its own for a while.
 *
 * Kept in memory: after a restart every bid simply falls back to the hourly
 * verify until the next list comes in.
 */
const EVERY_MS = (Number(process.env.BID_LIST_SWEEP_MINUTES) || 2) * 60 * 1000;
const SEEN_LIVE_FOR_MS = 10 * 60 * 1000;
// StockX's list can lag a bid we only just placed or raised. An order in the
// list is proof enough to skip this wait.
const JUST_PLACED_MS = 5 * 60 * 1000;
// A verify that could not settle it is not repeated on every sweep.
const RETRY_AFTER_MS = 15 * 60 * 1000;

const lastHandedOut = new Map();
const lastResults = new Map();
const seenLiveAt = new Map();
const suspects = new Map(); // record id -> runner key
const handedOutAt = new Map();
const offListAt = new Map();

const one = (value) => (Array.isArray(value) ? value[0] : value);
const runnerKey = (runnerName, accountGroupKey) =>
  `${String(runnerName || "").toLowerCase()}|${String(accountGroupKey || "-").toLowerCase()}`;

export function takeBidListSweepIfDue(runnerName, accountGroupKey, now = Date.now()) {
  const key = runnerKey(runnerName, accountGroupKey);
  if (now - (lastHandedOut.get(key) || 0) < EVERY_MS) return null;
  lastHandedOut.set(key, now);
  return { type: "BID_LIST_SWEEP", recordId: null };
}

function skuParts(value) {
  return String(one(value) || "")
    .split("/")
    .map((part) => part.toUpperCase().replace(/[\s-]/g, ""))
    .filter(Boolean);
}

const plain = (value) => String(one(value) || "").toUpperCase().replace(/,/g, ".").replace(/\s+/g, " ").trim();
const sizeKey = (value) => plain(value).replace(/^EU\s*/, "");

// Same rule as the verify in the extension: the size as a whole word after
// "EU", so 42 does not match 42.5 and "EU 42 / US 8.5" still matches 42.
function sameSize(listed, wanted) {
  const escaped = sizeKey(wanted).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const text = /^EU\s/.test(plain(listed)) ? plain(listed) : `EU ${plain(listed)}`;
  return new RegExp(`(^|[^0-9.])EU ${escaped}([^0-9.]|$)`).test(text);
}

function sameVariant(row, fields) {
  const wanted = skuParts(fields["SKU (Soft)"] || fields["SKU"]);
  if (!sameSize(row.size, fields["Size"])) return false;
  return skuParts(row.style).some((part) => wanted.includes(part));
}

/*
 * Which records still have their bid on the list, and which do not. Pure, so
 * it can be tested. `complete` false means the list may be missing rows: then
 * nothing is suspected without an order to show for it.
 */
export function compareBidList({ records, bids, orders, complete, now = Date.now() }) {
  const live = [];
  const missing = [];

  for (const record of records) {
    const fields = record.fields;
    if (!skuParts(fields["SKU (Soft)"] || fields["SKU"]).length || !sizeKey(fields["Size"])) continue;

    if (bids.some((bid) => sameVariant(bid, fields))) {
      live.push(record.id);
      continue;
    }

    const synced = Date.parse(fields.LastSyncAt || "") || 0;
    const bought = orders.some(
      (order) => sameVariant(order, fields) && now - (Date.parse(order.purchaseDate || "") || 0) < 24 * 60 * 60 * 1000
    );

    if (bought || (complete && now - synced >= JUST_PLACED_MS)) missing.push(record.id);
  }

  return { live, missing };
}

export async function applyBidListSweep({ runnerName, accountGroupKey, bids, orders, complete, belongs }) {
  if (!Array.isArray(bids)) throw new Error("bids must be a list");

  const now = Date.now();
  const key = runnerKey(runnerName, accountGroupKey);
  const records = (await fetchActiveBids()).filter(
    (record) => one(record.fields.BidPlaced) === true && belongs(record.fields)
  );
  const { live, missing } = compareBidList({ records, bids, orders: orders || [], complete: complete === true, now });

  // An account with no bids at all while we hold several is a bad read (other
  // login, empty page), not a sale of everything.
  const implausible = records.length >= 5 && live.length === 0;

  for (const id of live) {
    seenLiveAt.set(id, now);
    suspects.delete(id);
    offListAt.delete(id);
  }

  let urgent = 0;
  if (!implausible) {
    for (const id of missing) {
      seenLiveAt.delete(id);
      offListAt.set(id, now);
      if (now - (handedOutAt.get(id) || 0) < RETRY_AFTER_MS) continue;
      suspects.set(id, key);
      urgent++;
    }
  }

  const result = {
    at: new Date(now).toISOString(),
    runnerName,
    accountGroupKey,
    listedByStockX: bids.length,
    complete: complete === true,
    ourBids: records.length,
    stillLive: live.length,
    notOnList: missing.length,
    offList: records
      .filter((record) => missing.includes(record.id))
      .map((record) => `${one(record.fields["Order ID"])} ${one(record.fields.SKU)} EU ${one(record.fields.Size)}`),
    toVerifyNow: urgent,
    ...(implausible ? { ignored: "none of our bids on the list" } : {})
  };
  lastResults.set(key, result);
  return result;
}

export function hasSuspects(runnerName, accountGroupKey) {
  const key = runnerKey(runnerName, accountGroupKey);
  return [...suspects.values()].includes(key);
}

// The next suspect of this runner as a record, or null. Handed out once.
export function takeSuspect(runnerName, accountGroupKey, records, now = Date.now()) {
  const key = runnerKey(runnerName, accountGroupKey);

  for (const [id, owner] of suspects) {
    if (owner !== key) continue;
    suspects.delete(id);

    const record = records.find((r) => r.id === id);
    if (!record || one(record.fields.BidPlaced) !== true) continue;

    handedOutAt.set(id, now);
    return record;
  }

  return null;
}

export function wasSeenLive(recordId, now = Date.now()) {
  return now - (seenLiveAt.get(recordId) || 0) < SEEN_LIVE_FOR_MS;
}

/*
 * Not on StockX's list at the last look. Raising such a bid would place a new
 * one, and buy a second pair when the first was accepted. A failed verify
 * leaves "verified still live" standing with a fresh time, so that alone does
 * not stop the raise.
 */
export function isOffList(recordId, now = Date.now()) {
  return now - (offListAt.get(recordId) || 0) < 60 * 60 * 1000;
}

export function getBidListSweepStatus() {
  return { everyMinutes: EVERY_MS / 60000, waiting: suspects.size, runners: [...lastResults.values()] };
}
