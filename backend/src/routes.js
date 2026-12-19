import express from "express";
import {
  fetchOrders,
  fetchActiveBids,
  fetchOrdersPlaced,
  fetchSecondActiveBids,
  fetchSecondOrdersPlaced
} from "./airtable.js";
import { buildTask, buildVerifyTask, belongsToRunner, debugRecords } from "./tasks.js";
import {
  takeBidListSweepIfDue,
  applyBidListSweep,
  hasSuspects,
  takeSuspect,
  getBidListSweepStatus
} from "./bidListSweep.js";
import { submitTaskResult } from "./results.js";
import { recordHeartbeat, getRunnerHealth } from "./runnerHealth.js";
import { takeSweepIfDue, applyPurchaseSweep, getPurchaseSweepStatus } from "./purchaseSweep.js";
import { runPurchaseAlerts, getPurchaseAlertsStatus } from "./purchaseAlerts.js";
import { runPurchaseCancels, getPurchaseCancelsStatus } from "./purchaseCancels.js";
import { getStockXMailStatus } from "./stockxMail.js";

const router = express.Router();

function parseMinOrderDate(raw) {
  if (!raw) return null;

  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

router.get("/orders", async (req, res) => {
  try {
    const records = await fetchOrders();

    res.json({
      ok: true,
      count: records.length,
      records
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err.message
    });
  }
});

router.post("/tasks/next", async (req, res) => {
  try {
    const runnerNameRaw = req.body.runnerName;
    const accountGroupKeyRaw = req.body.accountGroupKey || null;

    if (!runnerNameRaw) {
      return res.status(400).json({
        ok: false,
        error: "runnerName is required"
      });
    }

    const runnerName = String(runnerNameRaw).trim().toLowerCase();
    const accountGroupKey = accountGroupKeyRaw
      ? String(accountGroupKeyRaw).trim().toLowerCase()
      : null;
    
    const minOrderDate = parseMinOrderDate(req.body.minOrderDate);

    // Only runners that say they can run the sweep get it; older extensions
    // keep receiving bid tasks exactly as before.
    const capabilities = Array.isArray(req.body.capabilities) ? req.body.capabilities : [];

    if (capabilities.includes("bid-list-sweep")) {
      // A bid that left StockX's list is probably a purchase: first of all.
      if (hasSuspects(runnerName, accountGroupKey)) {
        const suspect = takeSuspect(runnerName, accountGroupKey, await fetchActiveBids());
        if (suspect) return res.json({ ok: true, task: buildVerifyTask(suspect) });
      }

      const bidList = takeBidListSweepIfDue(runnerName, accountGroupKey);
      if (bidList) return res.json({ ok: true, task: bidList });
    }

    if (capabilities.includes("purchase-sweep")) {
      const sweep = takeSweepIfDue(runnerName, accountGroupKey);
      if (sweep) return res.json({ ok: true, task: sweep });
    }

    const records = await fetchOrders();
    const activeBidRecords = await fetchActiveBids();
    const orderSyncRecords = await fetchOrdersPlaced();
    const secondActiveBidRecords = await fetchSecondActiveBids();
    const secondOrderSyncRecords = await fetchSecondOrdersPlaced();

    const task = await buildTask(
      records,
      runnerName,
      activeBidRecords,
      accountGroupKey,
      orderSyncRecords,
      secondActiveBidRecords,
      secondOrderSyncRecords,
      minOrderDate
    );

    res.json({
      ok: true,
      task
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err.message
    });
  }
});

router.post("/tasks/debug", async (req, res) => {
  try {
    const runnerNameRaw = req.body.runnerName;

    if (!runnerNameRaw) {
      return res.status(400).json({
        ok: false,
        error: "runnerName is required"
      });
    }

    const runnerName = String(runnerNameRaw).trim().toLowerCase();

    const records = await fetchOrders();
    const debug = debugRecords(records, runnerName);

    res.json({
      ok: true,
      count: debug.length,
      debug
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err.message
    });
  }
});

router.post("/tasks/:recordId/result", async (req, res) => {
  try {
    const result = await submitTaskResult(req.params.recordId, req.body);

    res.json({
      ok: true,
      result
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err.message
    });
  }
});

router.post("/runner/heartbeat", (req, res) => {
  try {
    recordHeartbeat(req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post("/purchase-sweep", async (req, res) => {
  try {
    const result = await applyPurchaseSweep({
      runnerName: String(req.body.runnerName || "").trim().toLowerCase(),
      accountGroupKey: String(req.body.accountGroupKey || "").trim().toLowerCase() || null,
      orders: req.body.orders
    });

    res.json({ ok: true, result });

    // The fields are fresh now; check for delays and cancellations without
    // holding the runner. Cancels after alerts, one at a time: both read the
    // same orders.
    runPurchaseAlerts()
      .catch((err) => console.error("Purchase alerts failed:", err))
      .then(() => runPurchaseCancels())
      .catch((err) => console.error("Purchase cancels failed:", err));
  } catch (err) {
    console.error("Purchase sweep failed:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post("/bid-list-sweep", async (req, res) => {
  try {
    const runnerName = String(req.body.runnerName || "").trim().toLowerCase();
    const accountGroupKey = String(req.body.accountGroupKey || "").trim().toLowerCase() || null;

    const result = await applyBidListSweep({
      runnerName,
      accountGroupKey,
      bids: req.body.bids,
      orders: req.body.orders,
      complete: req.body.complete,
      belongs: (fields) => belongsToRunner(fields, runnerName, accountGroupKey)
    });

    res.json({ ok: true, result });
  } catch (err) {
    console.error("Bid list sweep failed:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get("/bid-list-sweep/status", (req, res) => {
  res.json({ ok: true, ...getBidListSweepStatus() });
});

router.get("/purchase-sweep/status", (req, res) => {
  res.json({ ok: true, ...getPurchaseSweepStatus(), alerts: getPurchaseAlertsStatus(), cancels: getPurchaseCancelsStatus(), mail: getStockXMailStatus() });
});

router.get("/runner/health", (req, res) => {
  res.json({ ok: true, runners: getRunnerHealth() });
});

export default router;
