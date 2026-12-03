/*
 * StockX buyer mails - part of the after-order service.
 *
 * StockX mails the MAIN account (sales@kickzcaviar.nl) before its order data
 * shows a problem: on 03-12-2026 "We're Finding a New Seller for Your Order"
 * came in for 03-GR0GS7WRMV while the order still read "Order Confirmed".
 * A mail filter in sales@ copies everything from stockx.com to a mailbox of
 * its own (stockx-meldingen@kickzcaviar.nl), which this reads over IMAP, so
 * the backend never holds the password of the real mailbox.
 *
 * Handled now:
 *   "We're Finding a New Seller for Your Order: <product>", body "Order
 *   #03-XXXX": stamps Purchase New Seller Mail At on the order, and the
 *   delay messages turn it into the store's "new pair being sourced".
 * Everything else is marked read and counted per subject in the status, so
 * new kinds of mail can be added when they matter. Cancellations ("Your
 * Recent Order Has Been Canceled") carry no order number and are already
 * seen by the purchase sweep.
 *
 * STOCKX_MAIL_PASSWORD unset: off.
 */
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

const BASE_ID = process.env.AIRTABLE_BASE_ID;
const TABLE_NAME = process.env.AIRTABLE_TABLE_NAME;
const TOKEN = process.env.AIRTABLE_TOKEN;

const HOST = process.env.STOCKX_MAIL_HOST || "imap.mijndomein.nl";
const USER = process.env.STOCKX_MAIL_USER || "stockx-meldingen@kickzcaviar.nl";
const EVERY_MINUTES = Number(process.env.STOCKX_MAIL_EVERY_MINUTES) || 10;

const NEW_SELLER_FIELD = "Purchase New Seller Mail At";

let lastRun = null;
const subjectsSeen = {};
let running = false;

function headers() {
  return { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
}

function tableUrl() {
  return `https://api.airtable.com/v0/${BASE_ID}/${encodeURIComponent(TABLE_NAME)}`;
}

async function airtable(url, options = {}) {
  const res = await fetch(url, { ...options, headers: headers() });
  if (!res.ok) throw new Error(`Airtable ${options.method || "GET"} failed: ${res.status} ${await res.text()}`);
  return res.json();
}

// "We're Finding a New Seller for Your Order: Nike Air Max 1 ..." -> kind.
export function classify(subject) {
  const s = String(subject || "");
  if (/finding (you )?a new seller/i.test(s)) return "new_seller";
  return null;
}

// Subject without the product, to count kinds of mail: "Verification in Progress".
function subjectKind(subject) {
  return String(subject || "")
    .replace(/^[^A-Za-z]+/, "")
    .split(":")[0]
    .replace(/\s*-\s*Order #?\S+$/i, "")
    .trim()
    .slice(0, 80) || "(no subject)";
}

export function orderNumberIn(text) {
  const match = String(text || "").match(/Order\s*(?:number:?\s*|#\s*)(\d{2}-[A-Z0-9]{6,})/i);
  return match ? match[1].toUpperCase() : null;
}

async function markNewSeller(orderNumber, mailDate) {
  const url = new URL(tableUrl());
  url.searchParams.set("filterByFormula", `{StockX Order Number}='${orderNumber.replace(/'/g, "")}'`);
  url.searchParams.append("fields[]", "Order ID");
  url.searchParams.append("fields[]", NEW_SELLER_FIELD);
  const data = await airtable(url.toString());
  const records = data.records || [];
  if (!records.length) return { orderNumber, result: "no order with this StockX number" };

  const out = [];
  for (const record of records) {
    if (record.fields[NEW_SELLER_FIELD]) {
      out.push(`${record.fields["Order ID"]} already marked`);
      continue;
    }
    await airtable(`${tableUrl()}/${record.id}`, {
      method: "PATCH",
      body: JSON.stringify({ fields: { [NEW_SELLER_FIELD]: mailDate.toISOString() } })
    });
    out.push(`${record.fields["Order ID"]} marked`);
  }
  return { orderNumber, result: out.join(", ") };
}

export async function checkStockXMail() {
  const password = process.env.STOCKX_MAIL_PASSWORD;
  const summary = { at: new Date().toISOString(), read: 0, handled: [], errors: [] };
  if (!password) {
    lastRun = { ...summary, off: "STOCKX_MAIL_PASSWORD not set" };
    return lastRun;
  }
  if (running) return lastRun;
  running = true;

  const client = new ImapFlow({
    host: HOST,
    port: 993,
    secure: true,
    auth: { user: USER, pass: password },
    logger: false
  });

  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const uids = (await client.search({ seen: false }, { uid: true })) || [];
      for (const uid of uids) {
        try {
          const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
          const mail = await simpleParser(message.source);
          const subject = mail.subject || "";
          const kindLabel = subjectKind(subject);
          subjectsSeen[kindLabel] = (subjectsSeen[kindLabel] || 0) + 1;
          summary.read++;

          if (classify(subject) === "new_seller") {
            const orderNumber = orderNumberIn(mail.text) || orderNumberIn(mail.html);
            if (!orderNumber) throw new Error(`no order number in "${subject}"`);
            summary.handled.push({ kind: "new_seller", ...(await markNewSeller(orderNumber, mail.date || new Date())) });
          }

          await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
        } catch (err) {
          // Left unread: tried again on the next check.
          summary.errors.push({ uid, error: err.message });
        }
      }
    } finally {
      lock.release();
    }
    await client.logout();
  } catch (err) {
    summary.errors.push({ error: err.message });
    try { client.close(); } catch {}
  } finally {
    running = false;
  }

  lastRun = summary;
  return summary;
}

export function startStockXMailChecks() {
  const run = () => checkStockXMail().catch((err) => console.error("StockX mail check failed:", err));
  setTimeout(run, 20 * 1000);
  setInterval(run, EVERY_MINUTES * 60 * 1000);
}

export function getStockXMailStatus() {
  return {
    mailbox: USER,
    everyMinutes: EVERY_MINUTES,
    enabled: !!process.env.STOCKX_MAIL_PASSWORD,
    subjectsSeenSinceStart: subjectsSeen,
    lastRun
  };
}
