console.log("StockX Autobid content script loaded");

let currentTask = null;

async function shouldForceStopRunner() {
  const data = await chrome.storage.local.get(["forceStop"]);
  return data.forceStop === true;
}

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "NEW_TASK") {
    currentTask = message.task;
    console.log("Received task:", currentTask);

    chrome.storage.local.set({ currentTask });
  }
});

/*
 * Content scripts are injected at document_idle, which can be after the load
 * event has already fired. A plain load listener then never runs, the task
 * is never handled and the runner sits waiting. So run straight away when
 * the page is already complete.
 */
if (document.readyState === "complete") {
  onPageReady();
} else {
  window.addEventListener("load", onPageReady, { once: true });
}

/*
 * Every stockx.com tab runs this script and sees the same currentTask. Only
 * the runner's own tab may act on it; in any other tab (someone browsing,
 * or a second window) the script stays quiet. If the answer cannot be had,
 * it stays quiet too: a missed page costs a task timeout, a wrong tab can
 * write off a live bid.
 */
async function isRunnerTab() {
  try {
    const response = await chrome.runtime.sendMessage({ type: "IS_RUNNER_TAB" });
    return response?.ok === true && response.isRunnerTab === true;
  } catch (err) {
    console.warn("Could not ask whether this is the runner tab:", err?.message || err);
    return false;
  }
}

async function onPageReady() {
  console.log("Page loaded:", window.location.href);

  if (!(await isRunnerTab())) {
    console.log("Not the runner tab, leaving this page alone");
    return;
  }

  const stored = await chrome.storage.local.get("currentTask");
  currentTask = stored.currentTask || null;

  // The check of all live bids at once, done the same way on the bids page.
  if (currentTask?.type === "BID_LIST_SWEEP") {
    if (window.location.pathname.startsWith("/buying/bids")) {
      setTimeout(async () => {
        if (await stopIfNeeded("bid list sweep")) return;
        chrome.runtime.sendMessage({ type: "RUN_BID_LIST_SWEEP" }, (response) => {
          if (chrome.runtime.lastError) {
            console.warn("Bid list sweep message failed:", chrome.runtime.lastError.message);
            return;
          }
          console.log("Bid list sweep:", response);
        });
      }, 1500);
    } else {
      window.location.href = "https://stockx.com/buying/bids";
    }
    return;
  }

  // The purchase status sweep runs in the page itself; the service worker
  // does the work once this page is up.
  if (currentTask?.type === "PURCHASE_STATUS_SWEEP") {
    if (window.location.pathname.startsWith("/buying/orders")) {
      setTimeout(async () => {
        if (await stopIfNeeded("purchase sweep")) return;
        chrome.runtime.sendMessage({ type: "RUN_PURCHASE_SWEEP" }, (response) => {
          if (chrome.runtime.lastError) {
            console.warn("Purchase sweep message failed:", chrome.runtime.lastError.message);
            return;
          }
          console.log("Purchase sweep:", response);
        });
      }, 2500);
    } else {
      window.location.href = "https://stockx.com/buying/orders";
    }
    return;
  }

  if (
    currentTask &&
    isRemoveTaskType(currentTask.type) &&
    window.location.pathname.includes("/buying/bids")
  ) {
    setTimeout(async () => {
      if (await stopIfNeeded("remove bids page")) return;
      handleRemoveBidsPage();
    }, 1500);
    return;
  }

  if (
    currentTask &&
    needsProductPageTask(currentTask.type) &&
    window.location.pathname.includes("/search")
  ) {
    setTimeout(async () => {
      if (await stopIfNeeded("search fallback page")) return;
      handleSearchFallbackPage();
    }, 1500);
    return;
  }

  const pendingInstant = await getPendingInstantOrderMeta();

  if (pendingInstant?.orderNumber) {
    if (window.location.pathname.includes("/buying/orders")) {
      setTimeout(async () => {
        if (await stopIfNeeded("instant order orders page")) return;
        handleInstantOrderOrdersPage();
      }, 1500);
      return;
    }

    if (/^\/buying\/\d+/.test(window.location.pathname)) {
      setTimeout(async () => {
        if (await stopIfNeeded("instant order detail page")) return;
        handleInstantOrderDetailPage();
      }, 1500);
      return;
    }
  }

  if (!currentTask) {
    console.log("No currentTask in storage");
    return;
  }

  if (isVerifyTaskType(currentTask?.type)) {
    if (window.location.pathname.includes("/buying/bids")) {
      setTimeout(async () => {
        if (await stopIfNeeded("page load verify bids page")) return;
        handleVerifyBidsPage();
      }, 1500);
      return;
    }

    if (window.location.pathname.includes("/buying/orders")) {
      setTimeout(async () => {
        if (await stopIfNeeded("page load verify orders page")) return;
        handleVerifyOrdersPage();
      }, 1500);
      return;
    }

    if (/^\/buying\/\d+/.test(window.location.pathname)) {
      setTimeout(async () => {
        if (await stopIfNeeded("page load verify order detail page")) return;
        handleVerifyOrderDetailPage();
      }, 1500);
      return;
    }
  }

  if (isOrderSyncTaskType(currentTask?.type)) {
    if (window.location.pathname.includes("/buying/orders")) {
      setTimeout(async () => {
        if (await stopIfNeeded("page load order sync orders page")) return;
        handleOrderSyncOrdersPage();
      }, 1500);
      return;
    }

    if (/^\/buying\/\d+/.test(window.location.pathname)) {
      setTimeout(async () => {
        if (await stopIfNeeded("page load order sync detail page")) return;
        handleOrderSyncDetailPage();
      }, 1500);
      return;
    }
  }

  if (window.location.pathname.includes("/buy/")) {
    setTimeout(async () => {
      if (await stopIfNeeded("page load buy page")) return;

      if (currentTask?.type === "CALCULATE_STOCKX_LIMITS") {
        handleCalculateStockXLimitsPage();
        return;
      }

      if (currentTask?.type === "PLACE_OR_BUY_WITH_SECOND_BID_CHECK") {
        handleInitialSecondBidBuyCheckPage();
        return;
      }

      handleBuyPage();
    }, 1500);
    return;
  }

  if (
    currentTask &&
    needsProductPageTask(currentTask.type) &&
    !window.location.pathname.includes("/buy/") &&
    !window.location.pathname.includes("/search")
  ) {
    const ok = await verifyProductPageSkuOrFail();

    if (!ok) return;
  }

  setTimeout(async () => {
    if (await stopIfNeeded("page load")) return;
    handleTask();
  }, 2000);
}

async function stopIfNeeded(context = "") {
  const mustStop = await shouldForceStopRunner();

  if (mustStop) {
    console.log(`🛑 Force stop triggered${context ? ` during ${context}` : ""}`);
    return true;
  }

  return false;
}

function findFirstSearchResultLink() {
  const links = Array.from(document.querySelectorAll("a[href]"));

  const productLinks = links.filter((a) => {
    const href = a.getAttribute("href") || "";
    const text = normalizeText(a.innerText || "");
    const rect = a.getBoundingClientRect();
    const style = window.getComputedStyle(a);

    if (!href) return false;
    if (style.visibility === "hidden" || style.display === "none") return false;
    if (rect.width <= 0 || rect.height <= 0) return false;

    // ❌ exclude logo/home/nav/filter links
    if (href === "/" || href === "https://stockx.com/") return false;
    if (href.includes("/search")) return false;
    if (href.includes("/buying")) return false;
    if (href.includes("/sell")) return false;
    if (href.includes("/news")) return false;
    if (href.includes("/about")) return false;
    if (href.includes("/help")) return false;
    if (href.includes("/login")) return false;
    if (href.includes("/signup")) return false;
    if (href.includes("/category")) return false;
    if (href.includes("/brands")) return false;

    // Alleen links in het product-grid gebied, niet header/sidebar
    if (rect.top < 250) return false;
    if (rect.left < 250) return false;

    const url = new URL(href, window.location.origin);
    const path = url.pathname;

    // Product slug is meestal precies 1 path segment: /asics-gel-kayano-...
    const segments = path.split("/").filter(Boolean);
    if (segments.length !== 1) return false;

    // Product cards bevatten meestal title/lowest ask/price
    const parentText = normalizeText(a.closest("div")?.innerText || "");
    const combinedText = `${text} ${parentText}`;

    return (
      combinedText.includes("lowest ask") ||
      combinedText.includes("€") ||
      combinedText.includes("$")
    );
  });

  if (productLinks.length === 0) return null;

  productLinks.sort((a, b) => {
    const ar = a.getBoundingClientRect();
    const br = b.getBoundingClientRect();

    if (Math.abs(ar.top - br.top) > 20) return ar.top - br.top;
    return ar.left - br.left;
  });

  return productLinks[0];
}

function handleSearchFallbackPage(attempt = 0) {
  if (!currentTask) return;

  if (attempt > 15) {
    reportTaskResult(getSearchFallbackFailureAction(), {
      errorMessage: `Search fallback failed: no product result found for SKU ${getSkuTextFromTask()}`
    });
    return;
  }

  const firstLink = findFirstSearchResultLink();

  if (!firstLink) {
    console.log("Search fallback: first product link not found yet, retrying...");
    setTimeout(() => handleSearchFallbackPage(attempt + 1), 1000);
    return;
  }

  const href = firstLink.getAttribute("href");
  const targetUrl = href.startsWith("http")
    ? href
    : `https://stockx.com${href}`;

  console.log("Search fallback: opening first product result:", targetUrl);

  window.location.href = targetUrl;
}

async function verifyProductPageSkuOrFail(attempt = 0) {
  const expectedSku = getSkuTextFromTask();

  if (!expectedSku) return true;

  const bodyText = String(document.body?.innerText || "").toUpperCase();

  if (bodyText.includes(expectedSku)) {
    console.log("✅ Search fallback SKU verified:", expectedSku);
    return true;
  }

  if (attempt < 12) {
    window.scrollTo(0, document.body.scrollHeight);

    await new Promise((resolve) => setTimeout(resolve, 1000));

    return verifyProductPageSkuOrFail(attempt + 1);
  }

  reportTaskResult(getSearchFallbackFailureAction(), {
    errorMessage: `Search fallback SKU mismatch. Expected SKU ${expectedSku} was not found on product page ${window.location.href}`
  });

  return false;
}

async function handleTask() {
  if (!currentTask) return;

  if (await stopIfNeeded("handleTask")) return;

  console.log("Handling task:", {
    type: currentTask?.type,
    recordId: currentTask?.recordId,
    sku: currentTask?.sku,
    size: currentTask?.size
  });

  if (currentTask.type === "CALCULATE_STOCKX_LIMITS") {
    if (window.location.pathname.includes("/buy/")) {
      handleCalculateStockXLimitsPage();
      return;
    }

    goToOfferPage();
    return;
  }

  if (currentTask.type === "PLACE_OR_UPDATE") {
    if (window.location.pathname.includes("/buy/")) {
      handleBuyPage();
      return;
    }

    goToOfferPage();
    return;
  }

  if (currentTask.type === "PLACE_OR_BUY_WITH_SECOND_BID_CHECK") {
    if (window.location.pathname.includes("/buy/")) {
      handleInitialSecondBidBuyCheckPage();
      return;
    }

    goToOfferPage();
    return;
  }

  if (currentTask.type === "PLACE_SECOND_BID") {
    if (window.location.pathname.includes("/buy/")) {
      handleBuyPage();
      return;
    }

    goToOfferPage();
    return;
  }

  if (isRemoveTaskType(currentTask.type)) {
    handleRemoveFlow();
    return;
  }

  if (isVerifyTaskType(currentTask.type)) {
    handleVerifyFlow();
    return;
  }

  if (isOrderSyncTaskType(currentTask.type)) {
    handleOrderStatusSyncFlow();
    return;
  }

  console.log("Unknown task type, skipping:", currentTask.type);
}

async function handleRemoveFlow() {
  console.log("🧹 Starting REMOVE flow:", {
    recordId: currentTask?.recordId,
    sku: currentTask?.sku,
    size: currentTask?.size
  });

  if (await stopIfNeeded("start remove flow")) return;

  if (window.location.pathname.includes("/buying/bids")) {
    handleRemoveBidsPage();
    return;
  }

  window.location.href = getBidsSearchUrl(getRemoveSearchSku());
}

async function handleVerifyFlow() {
  console.log("🔍 Starting VERIFY flow:", {
    recordId: currentTask?.recordId,
    sku: currentTask?.sku,
    size: currentTask?.size
  });

  if (await stopIfNeeded("start verify flow")) return;

  goToVerifyBidsPage();
}

async function handleOrderStatusSyncFlow() {
  console.log("📦 Starting ORDER STATUS SYNC flow:", {
    recordId: currentTask?.recordId,
    orderNumber: currentTask?.orderNumber
  });

  if (await stopIfNeeded("start order status sync flow")) return;

  goToVerifyOrdersPage();
}

function goToVerifyBidsPage() {
  console.log("🔍 Navigating to bids page");
  window.location.href = "https://stockx.com/buying/bids";
}

function goToVerifyOrdersPage() {
  console.log("🔍 Navigating to orders page");
  window.location.href = "https://stockx.com/buying/orders";
}

async function storePendingVerifyOrderMeta(meta) {
  await chrome.storage.local.set({
    pendingVerifyOrderMeta: meta
  });
}

async function getPendingVerifyOrderMeta() {
  const data = await chrome.storage.local.get(["pendingVerifyOrderMeta"]);
  return data.pendingVerifyOrderMeta || null;
}

async function clearPendingVerifyOrderMeta() {
  await chrome.storage.local.remove(["pendingVerifyOrderMeta"]);
}

async function getPendingInstantOrderMeta() {
  const data = await chrome.storage.local.get(["pendingInstantOrderMeta"]);
  return data.pendingInstantOrderMeta || null;
}

async function clearPendingInstantOrderMeta() {
  await chrome.storage.local.remove(["pendingInstantOrderMeta"]);
}

function isPlaceBidTaskType(type) {
  return type === "PLACE_OR_UPDATE" || type === "PLACE_SECOND_BID";
}

function isVerifyTaskType(type) {
  return type === "VERIFY_BID_STATUS" || type === "VERIFY_SECOND_BID_STATUS";
}

function isOrderSyncTaskType(type) {
  return type === "SYNC_ORDER_STATUS" || type === "SYNC_SECOND_ORDER_STATUS";
}

function isRemoveTaskType(type) {
  return type === "REMOVE" || type === "REMOVE_SECOND_BID";
}

function needsProductPageTask(type) {
  return (
    type === "PLACE_OR_UPDATE" ||
    type === "PLACE_OR_BUY_WITH_SECOND_BID_CHECK" ||
    type === "PLACE_SECOND_BID" ||
    type === "CALCULATE_STOCKX_LIMITS" ||
    type === "REMOVE" ||
    type === "REMOVE_SECOND_BID"
  );
}

function getSkuTextFromTask() {
  const raw = currentTask?.sku;

  if (Array.isArray(raw)) {
    return String(raw[0] || "").trim().toUpperCase();
  }

  return String(raw || "").trim().toUpperCase();
}

function getSearchFallbackFailureAction() {
  if (currentTask?.type === "CALCULATE_STOCKX_LIMITS") {
    return "STOCKX_LIMITS_CALCULATION_FAILED";
  }

  /*
    The search could not even find the product, so the bid was never looked
    at. Reporting a removal here claimed something nobody checked, and the
    backend then wrote the bid off and stopped asking - with the bid still
    live on StockX. A failure is a failure.
  */
  if (currentTask?.type === "REMOVE_SECOND_BID") {
    return "SECOND_BID_REMOVE_FAILED";
  }

  // second bid place
  if (currentTask?.type === "PLACE_SECOND_BID") {
    return "SECOND_BID_FAILED";
  }

  if (currentTask?.type === "REMOVE") {
    return "BID_REMOVE_NOT_FOUND";
  }

  return "BID_UPDATE_FAILED";
}

function getBidFailureAction() {
  return currentTask?.type === "PLACE_SECOND_BID"
    ? "SECOND_BID_FAILED"
    : "BID_UPDATE_FAILED";
}

function getBidSuccessAction() {
  if (currentTask?.type === "PLACE_SECOND_BID") {
    const currentBid = Number(currentTask?.currentBid);
    return Number.isFinite(currentBid) ? "SECOND_BID_UPDATED" : "SECOND_BID_CREATED";
  }

  return getPlaceOrUpdateSuccessAction();
}

function getVerifyStillLiveAction() {
  return currentTask?.type === "VERIFY_SECOND_BID_STATUS"
    ? "SECOND_BID_VERIFIED_STILL_LIVE"
    : "BID_VERIFIED_STILL_LIVE";
}

function getVerifyMissingNoOrderAction() {
  return currentTask?.type === "VERIFY_SECOND_BID_STATUS"
    ? "SECOND_BID_MISSING_NO_ORDER_FOUND"
    : "BID_MISSING_NO_ORDER_FOUND";
}

function getVerifyOrderPlacedAction() {
  return currentTask?.type === "VERIFY_SECOND_BID_STATUS"
    ? "SECOND_ORDER_PLACED"
    : "ORDER_DETECTED_FROM_ACCEPTED_BID";
}

function getOrderSyncSuccessAction() {
  return currentTask?.type === "SYNC_SECOND_ORDER_STATUS"
    ? "SECOND_ORDER_STATUS_SYNCED"
    : "ORDER_STATUS_SYNCED";
}

function getOrderSyncFailedAction() {
  return currentTask?.type === "SYNC_SECOND_ORDER_STATUS"
    ? "SECOND_ORDER_STATUS_SYNC_FAILED"
    : "ORDER_STATUS_SYNC_FAILED";
}

function getRemoveSuccessAction() {
  return currentTask?.type === "REMOVE_SECOND_BID"
    ? "SECOND_BID_REMOVED"
    : "BID_REMOVED";
}

function getRemoveFailedAction() {
  return currentTask?.type === "REMOVE_SECOND_BID"
    ? "SECOND_BID_REMOVE_FAILED"
    : "BID_REMOVE_FAILED";
}

function getInstantOrderAction() {
  if (currentTask?.type === "PLACE_OR_BUY_WITH_SECOND_BID_CHECK") {
    return "FIRST_ORDER_PLACED";
  }

  if (currentTask?.type === "PLACE_SECOND_BID") {
    return "SECOND_ORDER_PLACED";
  }

  return "ORDER_PLACED_WITH_DETAILS";
}

function parseMoneyValue(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;

  const cleaned = text.replace(/[^\d.,-]/g, "");
  if (!cleaned) return null;

  const hasComma = cleaned.includes(",");
  const hasDot = cleaned.includes(".");

  let normalized = cleaned;

  if (hasComma && hasDot) {
    const lastComma = cleaned.lastIndexOf(",");
    const lastDot = cleaned.lastIndexOf(".");

    if (lastComma > lastDot) {
      normalized = cleaned.replace(/\./g, "").replace(",", ".");
    } else {
      normalized = cleaned.replace(/,/g, "");
    }
  } else if (hasComma || hasDot) {
    // One kind of separator. StockX writes "€2,353" for 2353 euros: three
    // digits after it make it a thousands separator ("1.821" too), one or
    // two make it decimals ("139,29"). A price never has three decimals.
    // Reading "€2,353" as 2.353 bought a pair of 2353 on a max of 1692
    // (ORD-040317, 19-12-2026).
    const sep = hasComma ? "," : ".";
    normalized = /^-?\d{1,3}([.,]\d{3})+$/.test(cleaned)
      ? cleaned.split(sep).join("")
      : cleaned.replace(sep, ".");
  }

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

// No pair on StockX costs this little; a lower price is a misread page.
const MIN_PLAUSIBLE_PRICE = 25;

function extractFinalStockXPriceFromText(text) {
  const raw = String(text || "");

  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  // Amounts of 1000 and more ("€2,458.46") came out as NaN here, so the
  // order got no Final StockX Price.
  const parseDisplayedEuro = parseMoneyValue;

  for (let i = 0; i < lines.length - 1; i++) {
    const label = normalizeText(lines[i]);

    if (label === "total") {
      const candidate = lines[i + 1];
      const match = candidate.match(/€\s*([\d.,]+)/);

      if (match?.[1]) {
        const parsed = parseDisplayedEuro(match[1]);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  }

  const fallbackMatch = raw.match(/Total[\s\S]{0,80}?€\s*([\d.,]+)/i);

  if (fallbackMatch?.[1]) {
    const parsed = parseDisplayedEuro(fallbackMatch[1]);
    if (Number.isFinite(parsed)) return parsed;
  }

  return null;
}

function findMatchingOrderRow(expectedSizeText) {
  const rowCandidates = Array.from(
    document.querySelectorAll("tr, [role='row']")
  ).filter((el) => {
    const text = normalizeText(el.innerText);
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);

    if (!text) return false;
    if (style.visibility === "hidden" || style.display === "none") return false;
    if (rect.width <= 0 || rect.height <= 0) return false;

    if (
      text.includes("item") &&
      text.includes("order number") &&
      text.includes("purchase date") &&
      text.includes("status")
    ) {
      return false;
    }

    return textHasExactEuSize(el.innerText, currentTask.size);
  });

  if (rowCandidates.length === 0) return null;

  return rowCandidates.sort((a, b) => {
    const aRect = a.getBoundingClientRect();
    const bRect = b.getBoundingClientRect();
    return bRect.width * bRect.height - aRect.width * aRect.height;
  })[0];
}

function findMatchingOrderRows(expectedSizeText) {
  const rowCandidates = Array.from(
    document.querySelectorAll("tr, [role='row']")
  ).filter((el) => {
    const text = normalizeText(el.innerText);
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);

    if (!text) return false;
    if (style.visibility === "hidden" || style.display === "none") return false;
    if (rect.width <= 0 || rect.height <= 0) return false;

    if (
      text.includes("item") &&
      text.includes("order number") &&
      text.includes("purchase date") &&
      text.includes("status")
    ) {
      return false;
    }

    return textHasExactEuSize(el.innerText, currentTask.size);
  });

  return rowCandidates.sort((a, b) => {
    const aRect = a.getBoundingClientRect();
    const bRect = b.getBoundingClientRect();
    return aRect.top - bRect.top;
  });
}

function findMatchingOrderRowByOrderNumber(orderNumber) {
  const normalizedOrderNumber = normalizeText(orderNumber);

  const rowCandidates = Array.from(
    document.querySelectorAll("tr, [role='row']")
  ).filter((el) => {
    const text = normalizeText(el.innerText);
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);

    if (!text) return false;
    if (style.visibility === "hidden" || style.display === "none") return false;
    if (rect.width <= 0 || rect.height <= 0) return false;

    if (
      text.includes("item") &&
      text.includes("order number") &&
      text.includes("purchase date") &&
      text.includes("status")
    ) {
      return false;
    }

    return text.includes(normalizedOrderNumber);
  });

  if (rowCandidates.length === 0) return null;

  return rowCandidates.sort((a, b) => {
    const aRect = a.getBoundingClientRect();
    const bRect = b.getBoundingClientRect();
    return bRect.width * bRect.height - aRect.width * aRect.height;
  })[0];
}

/*
 * Clicking an order row is a client-side route change: there is no new page
 * load, so the content script is not started again on the detail page. The
 * old code looked once after 1.5s and, if the URL had not changed yet, did
 * nothing more - leaving the task open until the runner was restarted.
 */
function waitForOrderDetailPage(onArrived, onGaveUp, attempt = 0) {
  if (/^\/buying\/\d+/.test(window.location.pathname)) {
    onArrived();
    return;
  }

  if (attempt >= 20) {
    onGaveUp();
    return;
  }

  setTimeout(() => waitForOrderDetailPage(onArrived, onGaveUp, attempt + 1), 750);
}

function clickOrderRowForDetail(row) {
  if (!row) return false;

  console.log("🔍 Clicking full matching order row");

  row.scrollIntoView({ block: "center", inline: "center" });

  try {
    row.click();
    return true;
  } catch (err) {
    console.log("🔍 Native row click failed, falling back to synthetic click");
    return clickElement(row);
  }
}

function findVerifySearchInput() {
  const inputs = Array.from(document.querySelectorAll("input"));

  const exactMatch = inputs.find((input) => {
    const rect = input.getBoundingClientRect();
    const style = window.getComputedStyle(input);

    if (style.visibility === "hidden" || style.display === "none") return false;
    if (rect.width <= 0 || rect.height <= 0) return false;

    const placeholder = normalizeText(input.getAttribute("placeholder") || "");
    return placeholder.includes("search name, order #");
  });

  if (exactMatch) return exactMatch;

  return inputs.find((input) => {
    const rect = input.getBoundingClientRect();
    const style = window.getComputedStyle(input);

    if (style.visibility === "hidden" || style.display === "none") return false;
    if (rect.width <= 0 || rect.height <= 0) return false;

    const placeholder = normalizeText(input.getAttribute("placeholder") || "");
    const ariaLabel = normalizeText(input.getAttribute("aria-label") || "");

    return (
      placeholder.includes("order #") ||
      placeholder.includes("search name") ||
      ariaLabel.includes("order #")
    );
  });
}

function setInputValue(input, value) {
  input.focus();

  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value"
  )?.set;

  if (nativeSetter) {
    nativeSetter.call(input, value);
  } else {
    input.value = value;
  }

  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
  input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Enter" }));
}

/*
 * Whether the bid is still out is asked of StockX itself (bid-lookup.js): all
 * live bids and open orders for this SKU. Reading the search results on the
 * page wrote off live bids whenever the page was slow, and a record marked
 * missing drops out of verifying - an accepted bid would then go unnoticed.
 *
 *   live bid in this size            -> still live
 *   no bid, open order in this size  -> orders page, which reads the order
 *   no bid, no order, lists complete -> missing
 *   anything else                    -> VERIFY_FAILED (LastAction stays)
 */
async function handleVerifyBidsPage() {
  console.log("🔍 Looking up bids and orders for", currentTask?.sku, currentTask?.size);

  if (!currentTask) {
    reportTaskResult("VERIFY_FAILED", {
      errorMessage: "No currentTask available on bids page"
    });
    return;
  }

  let lookup = null;

  try {
    lookup = await chrome.runtime.sendMessage({ type: "RUN_BID_LOOKUP", sku: currentTask.sku });
  } catch (err) {
    lookup = { ok: false, error: err?.message || String(err) };
  }

  if (await stopIfNeeded("after bid lookup")) return;

  if (!lookup?.ok) {
    reportTaskResult("VERIFY_FAILED", {
      errorMessage: `Bid lookup failed: ${lookup?.error || "no answer"}`
    });
    return;
  }

  const inSize = (row) => {
    const size = String(row?.size || "");
    return textHasExactEuSize(/^eu\s/i.test(size) ? size : `EU ${size}`, currentTask.size);
  };

  const liveBids = (lookup.bids || []).filter(inSize);

  if (liveBids.length) {
    console.log("✅ Verify: bid still live", liveBids);
    reportTaskResult(getVerifyStillLiveAction());
    return;
  }

  const firstOrderNumber = String(currentTask.firstStockxOrderNumber || "").trim();
  const openOrders = (lookup.orders || []).filter(
    (order) =>
      inSize(order) &&
      !(currentTask.type === "VERIFY_SECOND_BID_STATUS" && order.orderNumber === firstOrderNumber)
  );

  if (openOrders.length) {
    console.log("🔍 Verify: no live bid but an open order in this size, reading it", openOrders);
    goToVerifyOrdersPage();
    return;
  }

  if (!lookup.complete) {
    reportTaskResult("VERIFY_FAILED", {
      errorMessage: `Bid lookup did not get the full list of bids and orders from StockX${lookup.ordersError ? `: ${lookup.ordersError}` : ""}`
    });
    return;
  }

  console.log("❌ Verify: no live bid and no open order in this size");
  reportTaskResult(getVerifyMissingNoOrderAction(), {
    checkedBy: "bid-lookup",
    errorMessage: `No live bid or open order for ${currentTask.sku} ${currentTask.size} ` +
      `(${(lookup.bids || []).length} bids, ${(lookup.orders || []).length} orders on this SKU)`
  });
}

function extractOrderNumberFromText(text) {
  const raw = String(text || "");

  const explicitStockxMatch = raw.match(/\b\d{2}-[A-Z0-9-]{6,}\b/i);
  if (explicitStockxMatch?.[0]) {
    return explicitStockxMatch[0].trim();
  }

  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  for (let i = 0; i < lines.length - 1; i++) {
    const label = normalizeText(lines[i]);

    if (
      label === "order number" ||
      label === "order #" ||
      label === "ordernumber"
    ) {
      const candidate = lines[i + 1]?.trim();

      if (candidate && /^[A-Za-z0-9-]{6,}$/.test(candidate)) {
        return candidate;
      }
    }
  }

  for (const line of lines) {
    const tokenMatches = line.match(/\b[A-Za-z0-9-]{6,}\b/g) || [];

    for (const token of tokenMatches) {
      const normalized = normalizeText(token);

      if (
        normalized === "purchase" ||
        normalized === "pending" ||
        normalized === "status" ||
        normalized === "number" ||
        normalized === "order"
      ) {
        continue;
      }

      return token;
    }
  }

  return null;
}

function extractOrderStatusFromDetailPageText(text) {
  const raw = String(text || "");

  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) return null;

  const statusKeywords = [
    "order confirmed",
    "order received",
    "awaiting stockx verification",
    "order on its way to stockx",
    "verified",
    "shipped",
    "delivered"
  ];

  const match = lines.find((line) => {
    const normalized = normalizeText(line);
    return statusKeywords.some((keyword) => normalized.includes(keyword));
  });

  if (match) return match;

  for (let i = 0; i < lines.length; i++) {
    const normalized = normalizeText(lines[i]);

    if (normalized === "status" || normalized.includes("order status")) {
      const next = lines[i + 1];
      if (next) return next;
    }
  }

  const ignored = [
    "skip to main content",
    "back",
    "track order",
    "summary",
    "shipping",
    "total"
  ];

  const fallback = lines.find((line) => {
    const normalized = normalizeText(line);
    if (!normalized) return false;
    return !ignored.includes(normalized);
  });

  return fallback || null;
}

function findTrackOrderHref() {
  const candidates = Array.from(
    document.querySelectorAll("a, button, [role='button']")
  );

  const trackEl = candidates.find((el) => {
    const text = normalizeText(el.innerText || "");
    return text.includes("track order");
  });

  if (!trackEl) return null;

  const anchor =
    trackEl.closest("a") ||
    trackEl.querySelector?.("a") ||
    null;

  const href =
    anchor?.href ||
    trackEl.getAttribute?.("href") ||
    null;

  return href || null;
}

function extractTrackingNumberFromUrl(url) {
  if (!url) return null;

  try {
    const parsed = new URL(url, window.location.origin);

    const directParams = [
      "parcelNumber",
      "trackingNumber",
      "tracking_number",
      "tracking",
      "awb",
      "AWB"
    ];

    for (const key of directParams) {
      const value = parsed.searchParams.get(key);
      if (value) return value.trim();
    }

    const fullUrl = parsed.toString();

    const queryMatch = fullUrl.match(
      /[?&](?:parcelNumber|trackingNumber|tracking_number|tracking)=([^&]+)/i
    );
    if (queryMatch?.[1]) {
      return decodeURIComponent(queryMatch[1]).trim();
    }

    const dhlAwbMatch = fullUrl.match(/[?&]AWB=([A-Z0-9]+)/i);
    if (dhlAwbMatch?.[1]) {
      return decodeURIComponent(dhlAwbMatch[1]).trim();
    }

    const genericQueryMatch = fullUrl.match(
      /[?&](?:parcelNumber|trackingNumber|tracking_number|tracking)=([^&]+)/i
    );
    if (genericQueryMatch?.[1]) {
      return decodeURIComponent(genericQueryMatch[1]).trim();
    }

    const upsMatch = fullUrl.match(/\b1Z[0-9A-Z]{16}\b/i);
    if (upsMatch?.[0]) {
      return upsMatch[0].trim();
    }

    return null;
  } catch {
    return null;
  }
}

async function handleVerifyOrdersPage(attempt = 0) {
  console.log("🔍 Checking orders page...");

  if (!currentTask) {
    reportTaskResult("VERIFY_FAILED", {
      errorMessage: "No currentTask available on orders page"
    });
    return;
  }

  if (attempt > 12) {
    reportTaskResult("VERIFY_FAILED", {
      errorMessage: "Could not search orders page"
    });
    return;
  }

  const searchInput = findVerifySearchInput();

  if (!searchInput) {
    console.log("🔍 Orders search input not found yet, retrying...");
    setTimeout(() => handleVerifyOrdersPage(attempt + 1), 1000);
    return;
  }

  const currentValue = normalizeText(searchInput.value || "");
  const targetSku = normalizeText(currentTask.sku);
  const expectedSizeText = getExpectedEuSizeText(currentTask.size);

  console.log("🔍 Expected size text:", expectedSizeText);

  if (currentValue !== targetSku) {
    setInputValue(searchInput, currentTask.sku);

    setTimeout(() => {
      handleVerifyOrdersPage(attempt + 1);
    }, 2000);
    return;
  }

  const rawPageText = document.body?.innerText || "";
  const pageText = normalizeText(rawPageText);

  if (
    pageText.includes("you don't have any pending orders") ||
    pageText.includes("items that are being shipped to you will show up here")
  ) {
    // A page still loading its search results shows this too.
    if (attempt < 6) {
      setTimeout(() => handleVerifyOrdersPage(attempt + 1), 1000);
      return;
    }

    // The bid lookup saw an open order for this SKU and size; the page not
    // showing it says nothing about the bid.
    reportTaskResult("VERIFY_FAILED", {
      errorMessage: "StockX lists an open order for this size, but the orders page showed none"
    });
    return;
  }

  const matchingRows = findMatchingOrderRows(expectedSizeText);

  let matchingRow = null;
  
  if (currentTask.type === "VERIFY_SECOND_BID_STATUS") {
    const firstOrderNumber = String(currentTask.firstStockxOrderNumber || "").trim();
  
    matchingRow = matchingRows.find((row) => {
      const rowOrderNumber = extractOrderNumberFromText(row.innerText || "");
      return rowOrderNumber && rowOrderNumber !== firstOrderNumber;
    }) || null;
  } else {
    matchingRow = matchingRows[0] || null;
  }
  
  if (!matchingRow) {
    if (attempt < 12) {
      console.log("🔍 Matching order row not found yet, retrying...");
      setTimeout(() => {
        handleVerifyOrdersPage(attempt + 1);
      }, 1000);
      return;
    }

    reportTaskResult("VERIFY_FAILED", {
      errorMessage: "StockX lists an open order for this size, but its row was not found on the orders page"
    });
    return;
  }

  console.log("🔍 Matching order row text:", matchingRow.innerText);

  const orderNumber = extractOrderNumberFromText(matchingRow.innerText || rawPageText);

  if (!orderNumber) {
    reportTaskResult("VERIFY_FAILED", {
      errorMessage: "Matching order found but could not extract order number"
    });
    return;
  }

  console.log("✅ Verify: matching order found, clicking order row for detail page", {
    orderNumber
  });

  await storePendingVerifyOrderMeta({
    orderNumber,
    recordId: currentTask.recordId
  });

  clickOrderRowForDetail(matchingRow);

  waitForOrderDetailPage(
    async () => {
      console.log("✅ Verify navigated to order detail page");

      if (await stopIfNeeded("after order detail navigation")) return;

      handleVerifyOrderDetailPage();
    },
    async () => {
      await clearPendingVerifyOrderMeta();
      reportTaskResult("VERIFY_FAILED", {
        errorMessage: `Order ${orderNumber} found but its detail page did not open`
      });
    }
  );
}

async function handleOrderSyncOrdersPage(attempt = 0) {
  console.log("📦 Checking orders page for order sync...");

  if (!currentTask?.orderNumber) {
    reportTaskResult(getOrderSyncFailedAction(), {
      errorMessage: "No orderNumber available for order sync"
    });
    return;
  }

  if (attempt > 12) {
    reportTaskResult(getOrderSyncFailedAction(), {
      errorMessage: "Could not search orders page for order sync"
    });
    return;
  }

  const searchInput = findVerifySearchInput();

  if (!searchInput) {
    console.log("📦 Orders search input not found yet, retrying...");
    setTimeout(() => handleOrderSyncOrdersPage(attempt + 1), 1000);
    return;
  }

  const currentValue = normalizeText(searchInput.value || "");
  const targetOrderNumber = normalizeText(currentTask.orderNumber);

  if (currentValue !== targetOrderNumber) {
    setInputValue(searchInput, currentTask.orderNumber);

    setTimeout(() => {
      handleOrderSyncOrdersPage(attempt + 1);
    }, 2000);
    return;
  }

  const matchingRow = findMatchingOrderRowByOrderNumber(currentTask.orderNumber);

  if (!matchingRow) {
    if (attempt < 12) {
      console.log("📦 Matching order row not found yet, retrying...");
      setTimeout(() => {
        handleOrderSyncOrdersPage(attempt + 1);
      }, 1000);
      return;
    }

    reportTaskResult(getOrderSyncFailedAction(), {
      errorMessage: `Could not find order row for ${currentTask.orderNumber}`
    });
    return;
  }

  console.log("📦 Matching order row found, opening detail page");
  clickOrderRowForDetail(matchingRow);

  waitForOrderDetailPage(
    async () => {
      console.log("✅ Order sync navigated to detail page");

      if (await stopIfNeeded("after order sync detail navigation")) return;

      handleOrderSyncDetailPage();
    },
    () => {
      reportTaskResult(getOrderSyncFailedAction(), {
        errorMessage: `Order ${currentTask.orderNumber} found but its detail page did not open`
      });
    }
  );
}

async function handleVerifyOrderDetailPage(attempt = 0) {
  console.log("🔍 Checking order detail page...");

  if (!currentTask) {
    reportTaskResult("VERIFY_FAILED", {
      errorMessage: "No currentTask available on order detail page"
    });
    return;
  }

  const pendingMeta = await getPendingVerifyOrderMeta();

  if (!pendingMeta?.orderNumber) {
    reportTaskResult("VERIFY_FAILED", {
      errorMessage: "Missing pending verify order metadata on detail page"
    });
    return;
  }

  if (attempt > 12) {
    await clearPendingVerifyOrderMeta();
    reportTaskResult("VERIFY_FAILED", {
      errorMessage: "Could not extract final StockX price from order detail page"
    });
    return;
  }

  const rawPageText = document.body?.innerText || "";
  const pageText = normalizeText(rawPageText);

  if (!pageText.includes("summary") || !pageText.includes("total")) {
    console.log("🔍 Order detail page not ready yet, retrying...");
    setTimeout(() => {
      handleVerifyOrderDetailPage(attempt + 1);
    }, 1000);
    return;
  }

  const finalStockXPrice = extractFinalStockXPriceFromText(rawPageText);

  if (!Number.isFinite(finalStockXPrice)) {
    console.log("🔍 Could not parse final StockX price yet, retrying...");
    setTimeout(() => {
      handleVerifyOrderDetailPage(attempt + 1);
    }, 1000);
    return;
  }

  console.log("✅ Verify: extracted final StockX price", {
    orderNumber: pendingMeta.orderNumber,
    finalStockXPrice
  });

  await clearPendingVerifyOrderMeta();

  reportTaskResult(getVerifyOrderPlacedAction(), {
    orderNumber: pendingMeta.orderNumber,
    finalStockXPrice
  });
}

async function handleOrderSyncDetailPage(attempt = 0) {
  console.log("📦 Checking order detail page for status sync...");

  if (!currentTask?.orderNumber) {
    reportTaskResult(getOrderSyncFailedAction(), {
      errorMessage: "No orderNumber available on order detail page"
    });
    return;
  }

  if (attempt > 12) {
    reportTaskResult(getOrderSyncFailedAction(), {
      errorMessage: "Could not extract order status from detail page"
    });
    return;
  }

  const rawPageText = document.body?.innerText || "";
  const pageText = normalizeText(rawPageText);

  if (!pageText.includes("summary")) {
    console.log("📦 Order detail page not ready yet, retrying...");
    setTimeout(() => {
      handleOrderSyncDetailPage(attempt + 1);
    }, 1000);
    return;
  }

  const stockxOrderStatus = extractOrderStatusFromDetailPageText(rawPageText);
  const stockxTrackingUrl = findTrackOrderHref();
  const stockxTrackingNumber = extractTrackingNumberFromUrl(stockxTrackingUrl);

  if (!stockxOrderStatus) {
    console.log("📦 Could not parse order status yet, retrying...");
    setTimeout(() => {
      handleOrderSyncDetailPage(attempt + 1);
    }, 1000);
    return;
  }

  console.log("✅ Order status synced", {
    orderNumber: currentTask.orderNumber,
    stockxOrderStatus,
    stockxTrackingUrl,
    stockxTrackingNumber
  });

  reportTaskResult(getOrderSyncSuccessAction(), {
    orderNumber: currentTask.orderNumber,
    stockxOrderStatus,
    stockxTrackingUrl,
    stockxTrackingNumber
  });
}

/*
 * By the time these pages run the order has been placed and we hold its
 * number; only the final price is still missing. The old fallbacks reported
 * VERIFY_FAILED, which drops BID_IN_PROGRESS and puts the record straight
 * back in the queue - where Buy Now is still under the max, so the next run
 * bought the same pair again. Report the order itself, just without a price.
 */
async function reportInstantOrderWithoutPrice(meta, reason) {
  await clearPendingInstantOrderMeta();

  currentTask = {
    ...(currentTask || {}),
    recordId: meta.recordId,
    type: meta.resultAction === "FIRST_ORDER_PLACED"
      ? "PLACE_OR_BUY_WITH_SECOND_BID_CHECK"
      : (currentTask?.type || "PLACE_OR_UPDATE"),
    maxBid: null
  };

  reportTaskResult(meta.resultAction || "ORDER_PLACED_WITH_DETAILS", {
    orderNumber: meta.orderNumber,
    firstBuyNowPrice: meta.firstBuyNowPrice || null,
    errorMessage: `Order placed; final price not read (${reason})`
  });
}

async function handleInstantOrderOrdersPage(attempt = 0) {
  console.log("🔥 Handling instant order - orders page");

  const meta = await getPendingInstantOrderMeta();

  if (!meta?.orderNumber) {
    reportTaskResult("VERIFY_FAILED", {
      errorMessage: "Missing instant order meta"
    });
    return;
  }

  if (attempt > 12) {
    await reportInstantOrderWithoutPrice(meta, "order not found on orders page");
    return;
  }

  const searchInput = findVerifySearchInput();

  if (!searchInput) {
    setTimeout(() => handleInstantOrderOrdersPage(attempt + 1), 1000);
    return;
  }

  const currentValue = normalizeText(searchInput.value || "");
  const target = normalizeText(meta.orderNumber);

  if (currentValue !== target) {
    setInputValue(searchInput, meta.orderNumber);

    setTimeout(() => {
      handleInstantOrderOrdersPage(attempt + 1);
    }, 2000);
    return;
  }

  const row = findMatchingOrderRowByOrderNumber(meta.orderNumber);

  if (!row) {
    setTimeout(() => {
      handleInstantOrderOrdersPage(attempt + 1);
    }, 1000);
    return;
  }

  console.log("🔥 Instant order row found, opening detail page");
  clickOrderRowForDetail(row);

  waitForOrderDetailPage(
    async () => {
      console.log("✅ Instant order navigated to detail page");

      if (await stopIfNeeded("after instant order detail navigation")) return;

      handleInstantOrderDetailPage();
    },
    () => reportInstantOrderWithoutPrice(meta, "detail page did not open")
  );
}

async function handleInstantOrderDetailPage(attempt = 0) {
  console.log("🔥 Handling instant order - detail page");

  const meta = await getPendingInstantOrderMeta();

  if (!meta?.orderNumber) {
    reportTaskResult("VERIFY_FAILED", {
      errorMessage: "Missing instant order meta on detail page"
    });
    return;
  }

  if (attempt > 12) {
    await reportInstantOrderWithoutPrice(meta, "price not readable on detail page");
    return;
  }

  const rawText = document.body?.innerText || "";
  const pageText = normalizeText(rawText);

  if (!pageText.includes("summary") || !pageText.includes("total")) {
    setTimeout(() => {
      handleInstantOrderDetailPage(attempt + 1);
    }, 1000);
    return;
  }

  const finalStockXPrice = extractFinalStockXPriceFromText(rawText);

  if (!Number.isFinite(finalStockXPrice)) {
    setTimeout(() => {
      handleInstantOrderDetailPage(attempt + 1);
    }, 1000);
    return;
  }

  console.log("✅ Instant order complete:", {
    orderNumber: meta.orderNumber,
    finalStockXPrice
  });

  currentTask = {
    ...(currentTask || {}),
    recordId: meta.recordId,
    type: meta.resultAction === "FIRST_ORDER_PLACED"
      ? "PLACE_OR_BUY_WITH_SECOND_BID_CHECK"
      : "PLACE_OR_UPDATE",
    maxBid: null
  };

  await chrome.storage.local.set({ currentTask });

  await clearPendingInstantOrderMeta();

  reportTaskResult(meta.resultAction || "ORDER_PLACED_WITH_DETAILS", {
    orderNumber: meta.orderNumber,
    finalStockXPrice,
    firstBuyNowPrice: meta.firstBuyNowPrice || null
  });

  return;
}

function normalizeText(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(",", ".");
}

function isReviewOfferButtonText(value) {
  const text = normalizeText(value);

  return (
    text.includes("review bid") ||
    text.includes("review offer") ||
    text.includes("review order") ||
    text.includes("review purchase")
  );
}

/*
 * What was on screen when a button step gave up. "Not found" alone could
 * mean a different label, a button that stayed disabled, or a checkbox to
 * tick first - and that differs between accounts. Written into the error
 * message so it can be read from Airtable.
 */
function describeVisibleButtons(isTarget) {
  const visible = Array.from(document.querySelectorAll("button")).filter((btn) => {
    const rect = btn.getBoundingClientRect();
    const style = window.getComputedStyle(btn);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  });

  const target = visible.find((btn) => isTarget(btn.innerText));
  const targetState = target
    ? `Target button "${target.innerText.trim()}" is there but ${target.disabled || target.getAttribute("aria-disabled") === "true" ? "disabled" : "enabled"}.`
    : "Target button not on screen.";

  const labels = visible
    .map((btn) => {
      const text = (btn.innerText || btn.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ");
      const disabled = btn.disabled || btn.getAttribute("aria-disabled") === "true";
      return text ? `${text.slice(0, 30)}${disabled ? " (disabled)" : ""}` : null;
    })
    .filter(Boolean)
    .slice(0, 15);

  const uncheckedBoxes = Array.from(document.querySelectorAll('input[type="checkbox"]'))
    .filter((box) => !box.checked && box.getBoundingClientRect().width > 0).length;

  return `${targetState} Buttons: ${labels.join(" | ") || "none"}. Unchecked checkboxes: ${uncheckedBoxes}. Page: ${window.location.pathname}`;
}

function isConfirmOfferButtonText(value) {
  const text = normalizeText(value);

  return (
    text.includes("confirm bid") ||
    text.includes("confirm offer") ||
    text.includes("place order")
  );
}

function getExpectedEuSizeText(size) {
  const normalized = normalizeText(size);
  return `eu ${normalized}`;
}

function textHasExactEuSize(text, size) {
  const normalizedText = normalizeText(text);
  const normalizedSize = normalizeText(size);

  if (!normalizedText || !normalizedSize) return false;

  const escapedSize = normalizedSize.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const regex = new RegExp(`(^|[^0-9.])eu\\s+${escapedSize}([^0-9.]|$)`, "i");

  return regex.test(normalizedText);
}

function scrollSizeDropdownDown() {
  const scrollables = Array.from(document.querySelectorAll("*")).filter((el) => {
    if (el === document.body || el === document.documentElement) return false;

    const style = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const text = normalizeText(el.innerText || "");

    if (style.visibility === "hidden" || style.display === "none") return false;
    if (rect.width < 250 || rect.height < 120) return false;
    if (rect.left < window.innerWidth * 0.45) return false;
    if (el.scrollHeight <= el.clientHeight + 20) return false;

    return (
      text.includes("size and conversions") ||
      text.includes("eu 46") ||
      text.includes("eu 47") ||
      text.includes("eu 48") ||
      text.includes("eu 49")
    );
  });

  const dropdown = scrollables.sort((a, b) => {
    return (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight);
  })[0];

  if (!dropdown) {
    console.log("Size dropdown scroll container not found");
    return false;
  }

  const before = dropdown.scrollTop;

  dropdown.scrollTop = Math.min(
    dropdown.scrollTop + 450,
    dropdown.scrollHeight - dropdown.clientHeight
  );

  dropdown.dispatchEvent(new Event("scroll", { bubbles: true }));

  console.log("Scrolled size dropdown", {
    before,
    after: dropdown.scrollTop,
    clientHeight: dropdown.clientHeight,
    scrollHeight: dropdown.scrollHeight
  });

  return dropdown.scrollTop !== before;
}

function openSizeDropdownAndSelect(targetSize) {
  console.log("Trying to open size dropdown for:", targetSize);

  const buttons = Array.from(document.querySelectorAll("button"));

  const dropdownButton = buttons.find((btn) => {
    const text = normalizeText(btn.innerText);
    return text.includes("eu ") || text === "size:" || text.includes("size");
  });

  if (!dropdownButton) {
    console.log("Size dropdown not found yet, retrying...");
    setTimeout(() => openSizeDropdownAndSelect(targetSize), 1000);
    return;
  }

  const currentText = normalizeText(dropdownButton.innerText);
  const normalizedTarget = normalizeText(targetSize);

  if (
    currentText === normalizedTarget ||
    currentText === `eu ${normalizedTarget}` ||
    currentText.includes(`eu ${normalizedTarget}`)
  ) {
    console.log("Size already selected:", dropdownButton.innerText);

    setTimeout(() => {
      goToOfferPage(targetSize);
    }, 800);

    return;
  }

  console.log("Clicking size dropdown:", dropdownButton.innerText);
  dropdownButton.click();

  setTimeout(() => {
    selectSizeFromDropdown(targetSize);
  }, 1000);
}

function selectSizeFromDropdown(targetSize) {
  const normalizedTarget = normalizeText(targetSize);
  console.log("Trying to select size from dropdown:", normalizedTarget);

  const allButtons = Array.from(document.querySelectorAll("button"));
  const allDivs = Array.from(document.querySelectorAll("div"));
  const allSpans = Array.from(document.querySelectorAll("span"));

  const candidates = [...allButtons, ...allDivs, ...allSpans];

  const match = candidates.find((el) => {
    const text = normalizeText(el.innerText);
    return (
      text === normalizedTarget ||
      text === `eu ${normalizedTarget}` ||
      text.includes(`eu ${normalizedTarget}`)
    );
  });

  if (!match) {
    console.log("Size option not found yet, scrolling dropdown and retrying...");
    scrollSizeDropdownDown();
    setTimeout(() => selectSizeFromDropdown(targetSize), 700);
    return;
  }

  console.log("Clicking size option:", match.innerText);
  match.click();

  setTimeout(() => {
    goToOfferPage(targetSize);
  }, 1200);
}

/*
 * Removing a bid from Offers & Bids.
 *
 * The old flow went through the product page: open the size dropdown, pick
 * the size, wait for an Update control, delete on the edit page. Any step that
 * did not render ended in "not found", and that could not be told apart from a
 * bid that was already gone - two of three stuck removals on 08-10-2026 were
 * bids that no longer existed. Offers & Bids lists our bids directly: search
 * the SKU, find the row with the size, delete it there. And a list that loaded
 * without that row says the bid is gone, which the verify flow already relies
 * on.
 */
const REMOVE_RECHECK_KEY = "pendingRemoveRecheck";

function getRemoveSearchSku() {
  // Combined style IDs ("A / B") are listed under the first one.
  return getSkuTextFromTask().split("/")[0].trim();
}

function getBidsSearchUrl(sku) {
  return `https://stockx.com/buying/bids?q=${encodeURIComponent(sku)}`;
}

function isVisibleElement(el) {
  const rect = el.getBoundingClientRect();
  const style = window.getComputedStyle(el);
  return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
}

function findBidRows() {
  // A live bid has Edit; an expired one shows Renew Offer instead.
  const hasEditButton = (el) =>
    Array.from(el.querySelectorAll("button, a, [role='button']")).some(
      (btn) => btn.classList.contains("edit-button") || normalizeText(btn.innerText) === "edit"
    );

  // StockX marks each row of the table; fall back to the shape of a row.
  const markedRows = Array.from(document.querySelectorAll('tr[data-testid="order-detail-row"]'));

  if (markedRows.length > 0) {
    return markedRows.filter((row) => isVisibleElement(row) && hasEditButton(row));
  }

  const candidates = Array.from(
    document.querySelectorAll("tr, [role='row'], li, div")
  ).filter((el) => isVisibleElement(el) && /\beu\s/i.test(el.innerText || "") && hasEditButton(el));

  // The row is the smallest element holding both the size and an Edit button.
  return candidates.filter((el) => !candidates.some((other) => other !== el && el.contains(other)));
}

function rowHasAmount(row, amount) {
  const wanted = Number(amount);
  if (!Number.isFinite(wanted)) return false;

  const amounts = (String(row.innerText || "").match(/€\s*[\d.,]+/g) || []).map(parseMoneyValue);
  return amounts.some((value) => Number.isFinite(value) && Math.floor(value) === Math.floor(wanted));
}

function findMatchingBidRows() {
  return findBidRows().filter((row) => textHasExactEuSize(row.innerText, currentTask.size));
}

function findTrashButton(row) {
  const marked = row.querySelector('[data-testid="following-delete-cell"]');
  if (marked) return marked;

  const buttons = Array.from(row.querySelectorAll("button, [role='button'], a")).filter(isVisibleElement);

  const labelled = buttons.find((btn) => {
    const label = normalizeText(
      `${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("title") || ""} ${btn.getAttribute("data-testid") || ""}`
    );
    return /delete|remove|trash|cancel/.test(label);
  });

  if (labelled) return labelled;

  // Otherwise the icon-only button after Edit.
  const editIndex = buttons.findIndex((btn) => normalizeText(btn.innerText) === "edit");
  return buttons.slice(editIndex + 1).find((btn) => !normalizeText(btn.innerText)) || null;
}

/*
 * A search that matches nothing may leave the full list of bids on screen
 * (seen with an order number in the box: all 94 bids, with a Next button).
 * Matching on size there would hit another product's bid. One SKU never
 * fills a page, so a Next button means the list is not ours to act on.
 */
function isBidsListFilteredOnSku() {
  return !Array.from(document.querySelectorAll("button")).some(
    (btn) => isVisibleElement(btn) && normalizeText(btn.innerText) === "next"
  );
}

function isBidsListLoaded() {
  const pageText = getPageText();

  return (
    // Any row counts here, expired ones too: they show the list has loaded.
    document.querySelectorAll('tr[data-testid="order-detail-row"]').length > 0 ||
    findBidRows().length > 0 ||
    pageText.includes("you don't have active bids") ||
    pageText.includes("items that you are bidding on will show up here")
  );
}

async function handleRemoveBidsPage(attempt = 0, previousCount = null) {
  if (!currentTask) return;
  if (await stopIfNeeded("remove on bids page")) return;

  const sku = getRemoveSearchSku();
  const query = new URL(window.location.href).searchParams.get("q") || "";

  if (normalizeText(query) !== normalizeText(sku)) {
    window.location.href = getBidsSearchUrl(sku);
    return;
  }

  if (attempt > 20) {
    reportTaskResult(getRemoveFailedAction(), {
      errorMessage: `Offers & Bids did not finish loading for ${sku}. ${describeVisibleButtons((text) => normalizeText(text) === "edit")}`
    });
    return;
  }

  if (!isBidsListLoaded()) {
    setTimeout(() => handleRemoveBidsPage(attempt + 1, null), 1000);
    return;
  }

  const matching = findMatchingBidRows();

  // Results can still be filling in; act on a count seen twice in a row.
  if (previousCount === null || previousCount !== matching.length) {
    setTimeout(() => handleRemoveBidsPage(attempt + 1, matching.length), 1500);
    return;
  }

  if (!isBidsListFilteredOnSku()) {
    reportTaskResult(getRemoveFailedAction(), {
      errorMessage: `Offers & Bids for ${sku} has more than one page, so the search did not filter it; nothing was touched`
    });
    return;
  }

  const recheck = (await chrome.storage.local.get([REMOVE_RECHECK_KEY]))[REMOVE_RECHECK_KEY];
  const isRecheck = recheck?.recordId === currentTask.recordId;

  if (isRecheck) {
    await chrome.storage.local.remove([REMOVE_RECHECK_KEY]);
  }

  if (matching.length === 0) {
    reportTaskResult(getRemoveSuccessAction(), {
      errorMessage: isRecheck
        ? ""
        : `No bid for EU ${currentTask.size} on Offers & Bids for ${sku}; already gone`
    });
    return;
  }

  if (isRecheck) {
    reportTaskResult(getRemoveFailedAction(), {
      errorMessage: `Delete was clicked but the EU ${currentTask.size} bid for ${sku} is still listed`
    });
    return;
  }

  // Two of our bids on one size cannot be told apart by size alone; the
  // amount on the record decides, and if it does not, nobody guesses.
  let row = matching[0];

  if (matching.length > 1) {
    const byAmount = matching.filter((candidate) => rowHasAmount(candidate, currentTask.currentBid));

    if (byAmount.length !== 1) {
      reportTaskResult(getRemoveFailedAction(), {
        errorMessage: `${matching.length} bids for EU ${currentTask.size} on ${sku}; not removing one automatically`
      });
      return;
    }

    row = byAmount[0];
  }

  const trash = findTrashButton(row);

  if (!trash) {
    reportTaskResult(getRemoveFailedAction(), {
      errorMessage: `Bid row for EU ${currentTask.size} found but no delete control. ${describeVisibleButtons(() => false)}`
    });
    return;
  }

  console.log("🧹 Deleting bid from Offers & Bids:", { sku, size: currentTask.size });
  clickElement(trash);

  setTimeout(() => confirmBidDeletion(0, matching.length), 1200);
}

function isDeleteConfirmText(value) {
  const text = normalizeText(value);
  return /^(delete|remove|yes|confirm)\b/.test(text) || text.includes("delete offer") || text.includes("delete bid");
}

function confirmBidDeletion(attempt, countBefore) {
  const dialogs = Array.from(document.querySelectorAll("[role='dialog'], [role='alertdialog'], [aria-modal='true']"));
  const scope = dialogs.length > 0 ? dialogs : [document];

  const confirmButton = scope
    .flatMap((root) => Array.from(root.querySelectorAll("button")))
    .find((btn) => isVisibleElement(btn) && isDeleteConfirmText(btn.innerText));

  if (confirmButton) {
    console.log("🧹 Confirming deletion:", confirmButton.innerText);
    clickElement(confirmButton);
    setTimeout(() => waitForBidRowGone(0, countBefore), 1500);
    return;
  }

  // No confirmation seen: the delete may have gone through without one.
  if (attempt >= 5) {
    waitForBidRowGone(0, countBefore);
    return;
  }

  setTimeout(() => confirmBidDeletion(attempt + 1, countBefore), 800);
}

async function waitForBidRowGone(attempt, countBefore) {
  if (findMatchingBidRows().length < countBefore) {
    reportTaskResult(getRemoveSuccessAction(), { errorMessage: "" });
    return;
  }

  if (attempt < 10) {
    setTimeout(() => waitForBidRowGone(attempt + 1, countBefore), 1000);
    return;
  }

  // The list may not refresh by itself; a fresh load settles it either way.
  await chrome.storage.local.set({
    [REMOVE_RECHECK_KEY]: { recordId: currentTask.recordId, at: Date.now() }
  });

  window.location.href = getBidsSearchUrl(getRemoveSearchSku());
}

function goToOfferPage() {
  const currentUrl = new URL(window.location.href);
  let slug = currentUrl.pathname.replace(/^\/+/, "");

  if (!slug) {
    console.log("Could not determine product slug from URL");
    reportTaskResult(getSearchFallbackFailureAction(), {
      errorMessage: `Could not determine product slug from ${window.location.href}`
    });
    return;
  }

  if (slug.startsWith("buy/")) {
    slug = slug.replace(/^buy\//, "");
  }

  const offerUrl = `https://stockx.com/buy/${slug}?defaultBid=true`;

  console.log("🔥 Navigating directly to buy page:", offerUrl);
  window.location.href = offerUrl;
}

function findTargetSizeTile(targetSize) {
  const normalizedTarget = normalizeText(targetSize);
  const expectedSizeText = `eu ${normalizedTarget}`;

  const candidates = Array.from(
    document.querySelectorAll("button, [role='button'], li")
  ).filter((el) => {
    const rawText = String(el.innerText || "").trim();
    const text = normalizeText(rawText);
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);

    if (!text) return false;
    if (style.visibility === "hidden" || style.display === "none") return false;
    if (rect.width <= 0 || rect.height <= 0) return false;

    // voorkom dat we hele grid/container pakken
    if (rawText.length > 80) return false;

    const lines = rawText
      .split("\n")
      .map((line) => normalizeText(line))
      .filter(Boolean);

    return lines.some((line) => line === expectedSizeText);
  });

  if (candidates.length === 0) return null;

  return candidates.sort((a, b) => {
    const aRect = a.getBoundingClientRect();
    const bRect = b.getBoundingClientRect();

    return (aRect.width * aRect.height) - (bRect.width * bRect.height);
  })[0];
}

function findBuyNowSizeTile(targetSize) {
  const tile = findTargetSizeTile(targetSize);

  if (!tile) return null;

  const buyNowPrice = extractBuyNowFromSizeTile(tile);

  if (!Number.isFinite(buyNowPrice)) return null;

  return tile;
}

function extractBuyNowFromSizeTile(tile) {
  if (!tile) return null;

  const text = tile.innerText || "";
  const match = text.match(/€\s*([\d.,]+)/);

  if (!match?.[1]) return null;

  return parseMoneyValue(match[1]);
}

function handleInitialSecondBidBuyCheckPage(attempt = 0) {
  if (!currentTask) return;

  if (attempt > 20) {
    reportTaskResult("BID_UPDATE_FAILED", {
      errorMessage: "Could not find Buy Now price for second bid flow check"
    });
    return;
  }

  const startBid = Number(currentTask.startBid);
  const maxBid = Number(currentTask.maxBid);

  if (!Number.isFinite(startBid) || !Number.isFinite(maxBid)) {
    reportTaskResult("BID_UPDATE_FAILED", {
      errorMessage: "Missing valid startBid or maxBid for second bid flow check"
    });
    return;
  }

  const tile = findBuyNowSizeTile(currentTask.size);

  if (!tile) {
    console.log("Second flow: size tile with Buy Now price not found yet, retrying...");
    setTimeout(() => handleInitialSecondBidBuyCheckPage(attempt + 1), 800);
    return;
  }

  const buyNowPrice = extractBuyNowFromSizeTile(tile);

  if (!Number.isFinite(buyNowPrice)) {
    console.log("Second flow: Buy Now price not parsed yet, retrying...");
    setTimeout(() => handleInitialSecondBidBuyCheckPage(attempt + 1), 800);
    return;
  }

  console.log("Second flow Buy Now check:", {
    size: currentTask.size,
    buyNowPrice,
    startBid,
    maxBid
  });

  if (buyNowPrice <= maxBid) {
    console.log("✅ Buy Now is within range, buying instantly");

    currentTask.firstBuyNowPrice = buyNowPrice;
    chrome.storage.local.set({ currentTask });

    clickElement(tile);

    setTimeout(() => {
      waitForReviewOrderEnabledForInstantBuy();
    }, 1800);

    return;
  }

  console.log("Buy Now not within range, falling back to normal bid flow");

  currentTask = {
    ...currentTask,
    type: "PLACE_OR_UPDATE",
    maxBid: startBid,
    currentBid: null
  };

  chrome.storage.local.set({ currentTask });

  const url = new URL(window.location.href);
  if (!url.searchParams.get("defaultBid")) {
    url.searchParams.set("defaultBid", "true");
    window.location.href = url.toString();
    return;
  }

  handleBuyPage();
}

function waitForReviewOrderEnabledForInstantBuy(attempt = 0) {
  if (attempt > 25) {
    reportTaskResult("BID_UPDATE_FAILED", {
      errorMessage: "Buy Now option / Review Order button not found for instant Buy Now"
    });
    return;
  }

  const expectedBuyNow = Number(currentTask?.firstBuyNowPrice);

  const buyNowOption = Array.from(
    document.querySelectorAll("button, [role='button'], div")
  ).find((el) => {
    const text = normalizeText(el.innerText);
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);

    if (!text) return false;
    if (style.visibility === "hidden" || style.display === "none") return false;
    if (rect.width <= 0 || rect.height <= 0) return false;

    const price = parseMoneyValue(el.innerText || "");

    return (
      text.includes("buy now") &&
      Number.isFinite(price) &&
      Number.isFinite(expectedBuyNow) &&
      Math.floor(price) === Math.floor(expectedBuyNow)
    );
  });

  if (buyNowOption) {
    console.log("🔥 Clicking Buy Now pricing option:", buyNowOption.innerText);
    clickElement(buyNowOption);

    setTimeout(() => {
      waitForReviewOrderEnabledAfterBuyNowOption(attempt + 1);
    }, 1500);

    return;
  }

  console.log("Buy Now pricing option not found yet, retrying...");
  setTimeout(() => waitForReviewOrderEnabledForInstantBuy(attempt + 1), 1000);
}

function waitForReviewOrderEnabledAfterBuyNowOption(attempt = 0) {
  if (attempt > 20) {
    reportTaskResult(getBidFailureAction(), {
      errorMessage: "Review Order button not found after selecting Buy Now option"
    });
    return;
  }

  const buttons = Array.from(document.querySelectorAll("button"));

  const btn = buttons.find((b) => {
    const text = normalizeText(b.innerText);
    return text.includes("review order") || text.includes("review purchase");
  });

  if (!btn) {
    console.log("Review Order button not found yet after Buy Now option, retrying...");
    setTimeout(() => waitForReviewOrderEnabledAfterBuyNowOption(attempt + 1), 1000);
    return;
  }

  const isDisabled =
    btn.disabled ||
    btn.getAttribute("aria-disabled") === "true";

  if (isDisabled) {
    console.log("Review Order button still disabled, waiting...");
    setTimeout(() => waitForReviewOrderEnabledAfterBuyNowOption(attempt + 1), 1000);
    return;
  }

  console.log("✅ Review Order button enabled:", btn.innerText);
  clickElement(btn);

  setTimeout(() => {
    clickConfirmBid();
  }, 2500);
}

function reportCalculationFailure(errorMessage) {
  reportTaskResult("STOCKX_LIMITS_CALCULATION_FAILED", {
    errorMessage
  });
}

// Start bid keeps the full margin, the max bid the minimum one - the same 5
// points apart as Ideal and Minimum Selling Price on Inventory Units.
const LOJIQ_START_MARGIN_PERCENT = 0.10;
const LOJIQ_MAX_MARGIN_PERCENT = 0.05;
const LOJIQ_BASE_COSTS = 5;

// Never less than 10 including VAT on a pair: 8.26 net on the VAT flow.
const LOJIQ_MIN_MARGIN = 10;
const LOJIQ_MIN_MARGIN_NET = 8.26;

// StockX's lowest processing fee. It is charged in another currency, so it
// drifts: 6.17 to 6.48 between 01-11 and 16-12-2026. Kept a little above that.
const STOCKX_MIN_PROCESSING_FEE = 6.6;

function calculateStockXBidFromBudget({
  buyingPrice,
  isMax,
  feePercent,
  vatRate,
  vatFlow,
  vatType,
  lojiqMargin
}) {
  let allowedSubtotal = Number(buyingPrice);

  if (!Number.isFinite(allowedSubtotal)) return null;

  /*
   * On the VAT flow the StockX total is a net amount (reverse charge: bid +
   * fee + shipping, nothing added at checkout), so the budget is brought back
   * to net here. VAT Type comes from the linked Inventory Unit and is still
   * empty while an order is outsourced, so the Airtable buying prices include
   * VAT and this is the only division. Should VAT Type be VAT0/VAT21 already,
   * the formula has divided once and doing it again would underbid.
   */
  const budgetIsNet = ["VAT0", "VAT21"].includes(String(vatType || "").toUpperCase());

  if (String(vatFlow || "").toUpperCase() === "VAT" && !budgetIsNet) {
    allowedSubtotal = allowedSubtotal / (1 + Number(vatRate || 0));
  }

  /*
   * Lojiq margin, built the way Inventory Units price a pair: purchase price
   * plus a percentage plus fixed base costs. Turned around, the most we may
   * spend is (budget - base costs) / (1 + margin). Applied after the VAT step
   * so the base costs come off the net amount, as they do on a unit.
   */
  if (lojiqMargin) {
    const marginPercent = isMax ? LOJIQ_MAX_MARGIN_PERCENT : LOJIQ_START_MARGIN_PERCENT;
    const minimumMargin =
      String(vatFlow || "").toUpperCase() === "VAT" ? LOJIQ_MIN_MARGIN_NET : LOJIQ_MIN_MARGIN;

    allowedSubtotal = Math.min(
      (allowedSubtotal - LOJIQ_BASE_COSTS) / (1 + marginPercent),
      allowedSubtotal - minimumMargin
    );
  }

  const shipping = 10.95;

  /*
   * With our margin in it, the bid pays whichever fee is higher. The split at
   * 69 below took the percentage from there on, while the minimum fee runs to
   * a bid of about 107, so pairs in between cost up to 2 more than planned.
   */
  if (lojiqMargin) {
    const bid = Math.min(
      allowedSubtotal - shipping - STOCKX_MIN_PROCESSING_FEE,
      (allowedSubtotal - shipping) / (1 + feePercent)
    );

    return Math.max(0, Math.floor(bid));
  }

  const fixedFee = 5.95;

  const fixedFeeBid = allowedSubtotal - shipping - fixedFee;

  let bid;

  if (fixedFeeBid <= 69) {
    bid = fixedFeeBid;
  } else {
    bid = (allowedSubtotal - shipping) / (1 + feePercent);
  }

  return Math.max(0, Math.floor(bid));
}

function setBidInputValueOnly(input, value) {
  const bidValue = formatBidValue(value);

  input.focus();

  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value"
  )?.set;

  if (nativeSetter) {
    nativeSetter.call(input, "");
  } else {
    input.value = "";
  }

  input.dispatchEvent(new InputEvent("input", {
    bubbles: true,
    inputType: "deleteContentBackward",
    data: null
  }));

  input.dispatchEvent(new Event("change", { bubbles: true }));

  if (nativeSetter) {
    nativeSetter.call(input, bidValue);
  } else {
    input.value = bidValue;
  }

  input.dispatchEvent(new InputEvent("input", {
    bubbles: true,
    inputType: "insertText",
    data: bidValue
  }));

  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function extractSubtotalFromPage() {
  const raw = document.body?.innerText || "";

  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  for (let i = 0; i < lines.length - 1; i++) {
    const label = normalizeText(lines[i]);

    if (label === "subtotal") {
      const candidate = lines[i + 1];
      const match = candidate.match(/€\s*([\d.,]+)/);

      if (match?.[1]) {
        const parsed = parseMoneyValue(match[1]);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  }

  const fallbackMatch = raw.match(/Subtotal[\s\S]{0,80}?€\s*([\d.,]+)/i);

  if (fallbackMatch?.[1]) {
    const parsed = parseMoneyValue(fallbackMatch[1]);
    if (Number.isFinite(parsed)) return parsed;
  }

  return null;
}

function validateCalculationInputs() {
  const targetBuyingPrice = Number(currentTask?.targetBuyingPrice);
  const maximumBuyingPrice = Number(currentTask?.maximumBuyingPrice);
  const vatRate = Number(currentTask?.clientVatRate);
  const vatFlow = String(currentTask?.merchantVatFlow || "").toUpperCase();

  if (!Number.isFinite(targetBuyingPrice)) {
    return "missing Target Buying Price";
  }

  if (!Number.isFinite(maximumBuyingPrice)) {
    return "missing Maximum Buying Price";
  }

  if (!Number.isFinite(vatRate)) {
    return "missing Client VAT Rate";
  }

  if (!["VAT", "MARGIN"].includes(vatFlow)) {
    return "missing Merchant StockX VAT Flow";
  }

  return null;
}

function findVisibleReviewButtonForSafetyCheck() {
  return Array.from(document.querySelectorAll("button")).find((btn) => {
    const text = normalizeText(btn.innerText || "");
    const rect = btn.getBoundingClientRect();
    const style = window.getComputedStyle(btn);

    if (style.visibility === "hidden" || style.display === "none") return false;
    if (rect.width <= 0 || rect.height <= 0) return false;

    return isReviewOfferButtonText(text);
  });
}

function handleCalculateStockXLimitsPage(attempt = 0) {
  if (!currentTask) return;

  if (currentTask.type !== "CALCULATE_STOCKX_LIMITS") {
    console.log("Calculation flow skipped: wrong task type", currentTask.type);
    return;
  }

  const inputError = validateCalculationInputs();

  if (inputError) {
    reportCalculationFailure(inputError);
    return;
  }

  if (attempt > 20) {
    reportCalculationFailure("could not find target size tile");
    return;
  }

  const priceInput = findBidInput();

  if (priceInput) {
    calculateLimitsOnBidInputScreen(0, null);
    return;
  }

  const tile = findTargetSizeTile(currentTask.size);

  if (!tile) {
    console.log("Calculation flow: exact target size tile not found yet, retrying...");
    setTimeout(() => handleCalculateStockXLimitsPage(attempt + 1), 800);
    return;
  }

  const buyNowPrice = extractBuyNowFromSizeTile(tile);

  console.log("🧮 Calculation flow: clicking exact target size tile", {
    size: currentTask.size,
    buyNowPrice: Number.isFinite(buyNowPrice) ? buyNowPrice : null,
    fallbackTestBid: Number.isFinite(buyNowPrice) ? null : 200
  });

  clickElement(tile);

  setTimeout(() => {
    calculateLimitsOnBidInputScreen(0, Number.isFinite(buyNowPrice) ? buyNowPrice : null);
  }, 1500);
}

function calculateLimitsOnBidInputScreen(attempt = 0, knownBuyNowPrice = null) {
  if (!currentTask) return;

  if (currentTask.type !== "CALCULATE_STOCKX_LIMITS") {
    console.log("Calculation input screen skipped: wrong task type", currentTask.type);
    return;
  }

  if (attempt > 25) {
    reportCalculationFailure("could not find bid input");
    return;
  }

  const input = findBidInput();

  if (!input) {
    console.log("Calculation flow: bid input not found yet, retrying...");
    setTimeout(() => {
      calculateLimitsOnBidInputScreen(attempt + 1, knownBuyNowPrice);
    }, 1000);
    return;
  }

  let buyNowPrice =
    knownBuyNowPrice === null || knownBuyNowPrice === undefined
      ? null
      : Number(knownBuyNowPrice);

  if (!Number.isFinite(buyNowPrice)) {
    buyNowPrice = extractBuyNowFromSizeTile(findBuyNowSizeTile(currentTask.size));
  }

  if (!Number.isFinite(buyNowPrice)) {
    const raw = document.body?.innerText || "";
    const buyNowMatch = raw.match(/Buy Now[\s\S]{0,100}?€\s*([\d.,]+)/i);

    if (buyNowMatch?.[1]) {
      buyNowPrice = parseMoneyValue(buyNowMatch[1]);
    }
  }

  if (Number.isFinite(buyNowPrice) && buyNowPrice < MIN_PLAUSIBLE_PRICE) {
    console.log("🧮 Buy Now read as implausibly low; using the fixed test bid", { buyNowPrice });
    buyNowPrice = null;
  }

  const testBidSource = Number.isFinite(buyNowPrice)
    ? "BUY_NOW_MINUS_1"
    : "FALLBACK_200_NO_BUY_NOW";

  const testBid = Number.isFinite(buyNowPrice)
    ? Math.floor(buyNowPrice - 1)
    : 200;

  if (!Number.isFinite(testBid) || testBid <= 0) {
    reportCalculationFailure("invalid test bid");
    return;
  }

  console.log("🧮 Filling test bid for fee calculation only:", {
    buyNowPrice,
    testBid
  });

  setBidInputValueOnly(input, testBid);

  setTimeout(() => {
    verifyCalculationBidInputValue(0, testBid, testBidSource);
  }, 1200);
}

function verifyCalculationBidInputValue(attempt = 0, testBid, testBidSource = null) {
  if (!currentTask) return;

  if (currentTask.type !== "CALCULATE_STOCKX_LIMITS") {
    console.log("Calculation value verify skipped: wrong task type", currentTask.type);
    return;
  }

  if (attempt > 12) {
    reportCalculationFailure("could not keep test bid in bid input");
    return;
  }

  const input = findBidInput();

  if (!input) {
    console.log("Calculation flow: bid input disappeared after fill, retrying...");
    setTimeout(() => {
      verifyCalculationBidInputValue(attempt + 1, testBid, testBidSource);
    }, 1000);
    return;
  }

  const actual = parseMoneyValue(input.value);
  const expected = Number(testBid);

  if (actual !== expected) {
    console.log("Calculation flow: test bid not stable in input yet, refilling...", {
      expected,
      actual,
      rawValue: input.value
    });

    setBidInputValueOnly(input, expected);

    setTimeout(() => {
      verifyCalculationBidInputValue(attempt + 1, testBid, testBidSource);
    }, 1200);

    return;
  }

  console.log("✅ Calculation flow: test bid is stable in input", {
    testBid
  });

  setTimeout(() => {
    waitForSubtotalAndReportStockXLimits(0, testBid, testBidSource);
  }, 1500);
}

function waitForSubtotalAndReportStockXLimits(attempt = 0, testBid, testBidSource = null) {
  if (!currentTask) return;

  if (currentTask.type !== "CALCULATE_STOCKX_LIMITS") {
    console.log("Subtotal wait skipped: wrong task type", currentTask.type);
    return;
  }

  if (attempt > 20) {
    reportCalculationFailure("could not extract subtotal");
    return;
  }

  const subtotal = extractSubtotalFromPage();

  if (!Number.isFinite(subtotal)) {
    console.log("Calculation flow: subtotal not visible yet, retrying...");
    setTimeout(() => {
      waitForSubtotalAndReportStockXLimits(attempt + 1, testBid, testBidSource);
    }, 800);
    return;
  }

  const shipping = 10.95;
  const processingFee = subtotal - Number(testBid) - shipping;
  const feePercent = processingFee / Number(testBid);

  if (
    !Number.isFinite(processingFee) ||
    !Number.isFinite(feePercent) ||
    processingFee < 0 ||
    feePercent < 0
  ) {
    console.log("Calculation flow: invalid processing fee, retrying subtotal parse...", {
      attempt,
      testBid,
      subtotal,
      processingFee,
      feePercent
    });

    if (attempt < 20) {
      setTimeout(() => {
        waitForSubtotalAndReportStockXLimits(attempt + 1, testBid, testBidSource);
      }, 800);
      return;
    }

    reportCalculationFailure("invalid processing fee");
    return;
  }

  const startBid = calculateStockXBidFromBudget({
    buyingPrice: currentTask.targetBuyingPrice,
    isMax: false,
    feePercent,
    vatRate: currentTask.clientVatRate,
    vatFlow: currentTask.merchantVatFlow,
    vatType: currentTask.vatType,
    lojiqMargin: currentTask.lojiqMargin === true
  });

  const maxBid = calculateStockXBidFromBudget({
    buyingPrice: currentTask.maximumBuyingPrice,
    isMax: true,
    feePercent,
    vatRate: currentTask.clientVatRate,
    vatFlow: currentTask.merchantVatFlow,
    vatType: currentTask.vatType,
    lojiqMargin: currentTask.lojiqMargin === true
  });

  if (!Number.isFinite(startBid) || !Number.isFinite(maxBid)) {
    reportCalculationFailure("invalid processing fee");
    return;
  }

  if (feePercent > 0.5) {
    reportCalculationFailure(`processing fee of ${Math.round(feePercent * 100)}% is not real (test bid ${testBid}, subtotal ${subtotal})`);
    return;
  }

  const reviewButton = findVisibleReviewButtonForSafetyCheck();

  if (reviewButton) {
    console.log("🛡️ Review button detected but NOT clicked during calculation flow");
  }

  console.log("✅ StockX limits calculated safely:", {
    startBid,
    maxBid,
    testBid,
    subtotal,
    processingFee,
    feePercent
  });

  reportTaskResult("STOCKX_LIMITS_CALCULATED", {
    startBid,
    maxBid,
    testBid,
    testBidSource,
    subtotal,
    processingFee,
    feePercent
  });
}

function findVisibleBuyNowPricingOption() {
  const candidates = Array.from(
    document.querySelectorAll(
      "button, [role='button'], div, li, article"
    )
  ).filter((el) => {
    const rawText = String(el.innerText || "").trim();
    const text = normalizeText(rawText);

    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);

    if (!text) return false;
    if (style.visibility === "hidden" || style.display === "none") return false;
    if (rect.width <= 0 || rect.height <= 0) return false;

    if (!text.includes("buy now")) return false;

    // Voorkom dat we een enorme parent/container pakken.
    if (rawText.length > 250) return false;

    return true;
  });

  const parsed = candidates
    .map((el) => {
      const rawText = el.innerText || "";

      const match = rawText.match(/€\s*([\d.,]+)/i);

      const price = match?.[1]
        ? parseMoneyValue(match[1])
        : null;

      return {
        el,
        price,
        text: rawText
      };
    })
    .filter((item) => Number.isFinite(item.price));

  if (parsed.length === 0) {
    return null;
  }

  parsed.sort((a, b) => {
    const ar = a.el.getBoundingClientRect();
    const br = b.el.getBoundingClientRect();

    return (ar.width * ar.height) - (br.width * br.height);
  });

  return parsed[0];
}

async function switchToBuyNowIfCheaperOrEqual(attempt = 0) {
  if (!currentTask) return false;

  // Speciale first-order / second-bid setup heeft zijn eigen bestaande flow.
  if (currentTask.type === "PLACE_OR_BUY_WITH_SECOND_BID_CHECK") {
    return false;
  }

  if (
    currentTask.type !== "PLACE_OR_UPDATE" &&
    currentTask.type !== "PLACE_SECOND_BID"
  ) {
    return false;
  }

  // With StockX Instant Buy on the merchant the backend sends Max StockX Bid
  // for a first placement, so anything up to the max is bought outright.
  const offer = Number(currentTask.maxBid);
  const instantBuyCeiling = Number(currentTask.instantBuyCeiling);
  const intendedOffer = Number.isFinite(instantBuyCeiling)
    ? Math.max(offer, instantBuyCeiling)
    : offer;

  if (!Number.isFinite(intendedOffer)) {
    console.log("Buy Now safety check skipped: invalid intended offer");
    return false;
  }

  const buyNow = findVisibleBuyNowPricingOption();

  if (!buyNow || !Number.isFinite(buyNow.price)) {
    // Geef StockX eerst tijd om de pricing options te renderen.
    if (attempt < 10) {
      console.log(
        `💶 Buy Now price not available yet; waiting before Offer flow (${attempt + 1}/10)`
      );

      await new Promise((resolve) => setTimeout(resolve, 500));

      return switchToBuyNowIfCheaperOrEqual(attempt + 1);
    }

    console.log(
      "💶 No Buy Now price found after waiting; continuing normal Offer flow"
    );

    return false;
  }

  console.log("💶 Buy Now safety check:", {
    taskType: currentTask.type,
    intendedOffer,
    buyNowPrice: buyNow.price
  });

  if (buyNow.price < MIN_PLAUSIBLE_PRICE) {
    console.log("🛑 Buy Now price read as implausibly low; not buying, continuing Offer flow", {
      text: buyNow.text
    });
    return false;
  }

  if (buyNow.price > intendedOffer) {
    console.log(
      "✅ Buy Now is above intended Offer; continuing normal Offer flow"
    );

    return false;
  }

  console.log("🔥 Buy Now is <= intended Offer; switching to instant purchase", {
    intendedOffer,
    buyNowPrice: buyNow.price
  });

  currentTask.firstBuyNowPrice = buyNow.price;

  await chrome.storage.local.set({ currentTask });

  clickElement(buyNow.el);

  setTimeout(() => {
    waitForReviewOrderEnabledAfterBuyNowOption();
  }, 1500);

  return true;
}

function handleBuyPage(attempt = 0) {
  if (!currentTask) {
    console.log("No currentTask available on buy page");
    return;
  }

  if (!isPlaceBidTaskType(currentTask.type)) {
    console.log("Buy page skipped: not a place bid task");
    return;
  }

  const priceInput = findBidInput();
  const hasReviewActionButton = Array.from(
    document.querySelectorAll("button")
  ).some((btn) => isReviewOfferButtonText(btn.innerText));

  if (priceInput && hasReviewActionButton) {
    console.log("Offer input screen detected directly");
  
    setTimeout(async () => {
      const switchedToBuyNow = await switchToBuyNowIfCheaperOrEqual();
  
      if (switchedToBuyNow) {
        return;
      }
  
      fillBidPrice();
    }, 800);
  
    return;
  }

  if (attempt > 20) {
    console.log("BUY page size not found after multiple attempts");
    reportTaskResult(getBidFailureAction(), {
      errorMessage: "BUY page size not found after multiple attempts"
    });
    return;
  }

  console.log("📍 On BUY page, selecting size again...");

  const targetSize = normalizeText(currentTask.size);

  const candidates = Array.from(
    document.querySelectorAll("button, [role='button'], li, span, p, div")
  ).filter((el) => {
    const text = normalizeText(el.innerText);
    if (!text) return false;
    if (text.length > 20) return false;

    return text === `eu ${targetSize}` || text === targetSize;
  });

  if (candidates.length === 0) {
    console.log("Buy page size not found yet, retrying...");
    setTimeout(() => handleBuyPage(attempt + 1), 800);
    return;
  }

  const match = candidates[0];

  console.log("🔥 Clicking BUY page size:", match.innerText);
  match.click();

  setTimeout(async () => {
    const switchedToBuyNow = await switchToBuyNowIfCheaperOrEqual();
  
    if (switchedToBuyNow) {
      return;
    }
  
    fillBidPrice();
  }, 1500);
}

function findBidInput() {
  const inputs = Array.from(
    document.querySelectorAll(
      'input[type="text"], input[type="number"], input[inputmode="numeric"], input[inputmode="decimal"], input:not([type])'
    )
  ).filter((input) => {
    const rect = input.getBoundingClientRect();
    const style = window.getComputedStyle(input);

    return (
      style.visibility !== "hidden" &&
      style.display !== "none" &&
      rect.width > 100 &&
      rect.height > 20 &&
      !input.disabled
    );
  });

  const explicitMatch = inputs.find((input) => {
    const type = normalizeText(input.getAttribute("type") || "");
    const inputMode = normalizeText(input.getAttribute("inputmode") || "");
    const placeholder = normalizeText(input.getAttribute("placeholder") || "");
    const ariaLabel = normalizeText(input.getAttribute("aria-label") || "");
    const name = normalizeText(input.getAttribute("name") || "");

    return (
      type === "number" ||
      inputMode === "numeric" ||
      inputMode === "decimal" ||
      placeholder.includes("price") ||
      placeholder.includes("bid") ||
      placeholder.includes("offer") ||
      ariaLabel.includes("price") ||
      ariaLabel.includes("bid") ||
      ariaLabel.includes("offer") ||
      name.includes("price") ||
      name.includes("bid") ||
      name.includes("offer")
    );
  });

  if (explicitMatch) return explicitMatch;

  return inputs.find((input) => {
    const container =
      input.closest("form") ||
      input.closest('[role="dialog"]') ||
      input.parentElement?.parentElement ||
      input.parentElement;

    const surroundingText = normalizeText(container?.innerText || "");

    return (
      surroundingText.includes("name your price") ||
      surroundingText.includes("pricing options") ||
      surroundingText.includes("review offer") ||
      surroundingText.includes("review bid")
    );
  }) || null;
}

function formatBidValue(value) {
  if (value === null || value === undefined || value === "") return "";

  const num = Number(value);
  if (!Number.isFinite(num)) return "";

  return String(Math.floor(num));
}

function getPlaceOrUpdateSuccessAction() {
  const raw = currentTask?.currentBid;

  if (raw === null || raw === undefined || raw === "") {
    return "BID_CREATED";
  }

  const currentBid = Number(raw);
  return Number.isFinite(currentBid) ? "BID_UPDATED" : "BID_CREATED";
}

function normalizeNumericString(value) {
  return String(value || "")
    .replace(/[^\d.,]/g, "")
    .replace(",", ".")
    .trim();
}

function fillBidPrice(attempt = 0) {
  if (!currentTask) {
    console.log("No currentTask for fillBidPrice");
    return;
  }

  if (attempt > 15) {
    reportTaskResult(getBidFailureAction(), {
      errorMessage: "Bid input did not persist expected Current StockX Bid before Review Bid"
    });
    return;
  }

  const bidValue = formatBidValue(currentTask.maxBid);

  if (!bidValue) {
    reportTaskResult(getBidFailureAction(), {
      errorMessage: "No valid bid value available on task"
    });
    return;
  }

  const input = findBidInput();

  if (!input) {
    console.log("Bid input not found yet, retrying...");
    setTimeout(() => fillBidPrice(attempt + 1), 800);
    return;
  }

  console.log("🔥 Filling bid price:", bidValue);

  input.focus();

  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value"
  )?.set;

  if (nativeSetter) {
    nativeSetter.call(input, "");
  } else {
    input.value = "";
  }

  input.dispatchEvent(new InputEvent("input", {
    bubbles: true,
    inputType: "deleteContentBackward",
    data: null
  }));

  input.dispatchEvent(new Event("change", { bubbles: true }));

  if (nativeSetter) {
    nativeSetter.call(input, bidValue);
  } else {
    input.value = bidValue;
  }

  input.dispatchEvent(new InputEvent("input", {
    bubbles: true,
    inputType: "insertText",
    data: bidValue
  }));

  input.dispatchEvent(new Event("change", { bubbles: true }));

  setTimeout(async () => {
    const freshInput = findBidInput();
    const currentVal = normalizeNumericString(freshInput?.value || "");
    const expectedVal = normalizeNumericString(bidValue);

    console.log("Input value after fill attempt:", currentVal);
    console.log("Expected bid value:", expectedVal);

    if (currentVal !== expectedVal) {
      console.log("❌ Bid input does not match expected value, retrying fill...");
      setTimeout(() => fillBidPrice(attempt + 1), 1000);
      return;
    }

    if (await stopIfNeeded("after fillBidPrice")) return;

    console.log("✅ Bid input and page state match expected value");
    setTimeout(() => {
      waitForReviewBidEnabled();
    }, 1200);
  }, 1800);
}

function waitForReviewBidEnabled(attempt = 0) {
  if (attempt > 15) {
    console.log("Review button never became enabled");
    reportTaskResult(getBidFailureAction(), {
      errorMessage: `Review button never became enabled. ${describeVisibleButtons(isReviewOfferButtonText)}`
    });
    return;
  }

  const buttons = Array.from(document.querySelectorAll("button"));

  const btn = buttons.find((b) => {
    return isReviewOfferButtonText(b.innerText);
  });

  if (!btn) {
    console.log("Review button not found yet, retrying...");
    setTimeout(() => waitForReviewBidEnabled(attempt + 1), 1000);
    return;
  }

  const isDisabled =
    btn.disabled ||
    btn.getAttribute("aria-disabled") === "true" ||
    btn.innerText.trim() === "";

  if (isDisabled) {
    console.log("Review button still disabled, waiting...");
    setTimeout(() => waitForReviewBidEnabled(attempt + 1), 1000);
    return;
  }

  console.log("✅ Review button enabled:", btn.innerText);
  clickReviewBid();
}

function clickElement(el) {
  if (!el) return false;

  el.scrollIntoView({ block: "center", inline: "center" });

  ["pointerdown", "mousedown", "mouseup", "click"].forEach((eventName) => {
    el.dispatchEvent(
      new MouseEvent(eventName, {
        bubbles: true,
        cancelable: true,
        view: window
      })
    );
  });

  return true;
}

async function clickReviewBid(attempt = 0) {
  if (attempt > 15) {
    console.log("Review button not found after multiple attempts");
    reportTaskResult(getBidFailureAction(), {
      errorMessage: `Review button not found after multiple attempts. ${describeVisibleButtons(isReviewOfferButtonText)}`
    });
    return;
  }

  const buttons = Array.from(document.querySelectorAll("button"));

  const btn = buttons.find((b) => {
    return isReviewOfferButtonText(b.innerText);
  });

  if (!btn) {
    console.log("Review button not found yet, retrying...");
    setTimeout(() => clickReviewBid(attempt + 1), 1000);
    return;
  }

  if (await stopIfNeeded("before Review click")) return;

  console.log("🔥 Clicking review button:", btn.innerText);
  clickElement(btn);

  setTimeout(() => {
    clickConfirmBid();
  }, 2500);
}

async function clickConfirmBid(attempt = 0) {
  if (attempt > 20) {
    console.log("Confirm/Place button not found after multiple attempts");
    reportTaskResult(getBidFailureAction(), {
      errorMessage: `Confirm/Place button not usable after multiple attempts. ${describeVisibleButtons(isConfirmOfferButtonText)}`
    });
    return;
  }

  const buttons = Array.from(document.querySelectorAll("button"));

  const btn = buttons.find((b) => {
    return isConfirmOfferButtonText(b.innerText);
  });

  if (!btn) {
    console.log("Confirm/Place button not found yet, retrying...");
    setTimeout(() => clickConfirmBid(attempt + 1), 1000);
    return;
  }

  const isDisabled =
    btn.disabled ||
    btn.getAttribute("aria-disabled") === "true";

  if (isDisabled) {
    console.log("Confirm/Place button still disabled, waiting...");
    setTimeout(() => clickConfirmBid(attempt + 1), 1000);
    return;
  }

  const finalButtonText = (btn.innerText || "").trim();

  if (await stopIfNeeded("before final submit")) return;

  console.log("🔥 Clicking final submit button:", finalButtonText);
  clickElement(btn);

  setTimeout(() => {
    waitForFinalOutcome(finalButtonText);
  }, 2500);
}

function getPageText() {
  return (document.body?.innerText || "").toLowerCase();
}

function reportTaskResult(action, extra = {}) {
  if (!currentTask) {
    console.log("No currentTask available to report result");
    return;
  }

  const submittedBid =
    currentTask?.maxBid !== undefined && currentTask?.maxBid !== null
      ? Number(formatBidValue(currentTask.maxBid))
      : null;

  const payload = {
    recordId: currentTask.recordId,
    type: currentTask.type,
    maxBid: submittedBid,
    intendedSecondBid: currentTask?.intendedSecondBid ?? null,
    runId: currentTask?.runId ?? null,
    previousLastAction: currentTask?.previousLastAction ?? null,
    action,
    ...extra
  };

  console.log("✅ Reporting task result:", {
    recordId: payload.recordId,
    type: payload.type,
    action: payload.action,
    errorMessage: payload.errorMessage || ""
  });

  chrome.runtime.sendMessage(
    {
      type: "TASK_COMPLETED",
      payload
    },
    (response) => {
      if (chrome.runtime.lastError) {
        console.warn("TASK_COMPLETED message failed:", chrome.runtime.lastError.message);

        setTimeout(() => {
          chrome.runtime.sendMessage({
            type: "WAKE_RUNNER"
          });
        }, 300);

        return;
      }

      console.log("Backend result response:", response);

      setTimeout(() => {
        chrome.runtime.sendMessage({
          type: "WAKE_RUNNER"
        });
      }, 300);
    }
  );
}

function findVisibleReviewActionButton() {
  return Array.from(document.querySelectorAll("button")).find((btn) => {
    const text = normalizeText(btn.innerText || "");
    const rect = btn.getBoundingClientRect();
    const style = window.getComputedStyle(btn);

    if (style.visibility === "hidden" || style.display === "none") return false;
    if (rect.width <= 0 || rect.height <= 0) return false;
    if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;

    return isReviewOfferButtonText(text);
  });
}

function hasRetryableStockxIssue() {
  const pageText = getPageText();

  return (
    pageText.includes("there was an issue") ||
    pageText.includes("please review and try again") ||
    pageText.includes("try again")
  );
}

async function waitForFinalOutcome(finalButtonText = "", attempt = 0, retryCount = 0) {
  if (attempt > 20) {
    console.log("Final outcome not detected after multiple attempts");

    const normalized = String(finalButtonText || "").trim().toLowerCase();

    if (normalized.includes("place order")) {
      const instantAction = getInstantOrderAction();

      if (instantAction === "ORDER_PLACED_WITH_DETAILS") {
        reportTaskResult("ORDER_PLACED_FALLBACK", {
          errorMessage: "No success/failure screen detected after Place Order"
        });
      } else {
        reportTaskResult(getBidFailureAction(), {
          errorMessage: "No success/failure screen detected after Place Order"
        });
      }

      return;
    }

    if (
      normalized.includes("confirm bid") ||
      normalized.includes("confirm offer")
    ) {
      reportTaskResult(getBidFailureAction(), {
        errorMessage: "No success/failure screen detected after Confirm Bid"
      });
      return;
    }

    reportTaskResult(getBidFailureAction(), {
      errorMessage: `No success/failure screen detected after "${finalButtonText || "unknown button"}"`
    });
    return;
  }

  const pageText = getPageText();

  const normalizedFinalButtonText = String(finalButtonText || "").trim().toLowerCase();

  if (
    (
      normalizedFinalButtonText.includes("confirm bid") ||
      normalizedFinalButtonText.includes("confirm offer")
    ) &&
    hasRetryableStockxIssue()
  ) {
    const reviewBtn = findVisibleReviewActionButton();

    if (reviewBtn && retryCount < 2) {
      console.log("🔁 StockX issue after Confirm Bid; retrying Review Bid", {
        retryCount: retryCount + 1,
        buttonText: reviewBtn.innerText
      });

      if (await stopIfNeeded("before retry Review Bid")) return;

      clickElement(reviewBtn);

      setTimeout(() => {
        clickConfirmBid();
      }, 2500);

      setTimeout(() => {
        waitForFinalOutcome(finalButtonText, 0, retryCount + 1);
      }, 6000);

      return;
    }

    if (retryCount >= 2) {
      reportTaskResult(getBidFailureAction(), {
        errorMessage: "StockX issue after Confirm Bid; retry limit reached"
      });
      return;
    }
  }

  if (
    pageText.includes("your order has been placed successfully") ||
    pageText.includes("congratulations! your order has been placed successfully") ||
    pageText.includes("order confirmed") ||
    (pageText.includes("your order total is") && pageText.includes("order #"))
  ) {
    console.log("✅ Order success page detected");

    const rawText = document.body?.innerText || "";
    const orderNumber = extractOrderNumberFromText(rawText);

    if (!orderNumber) {
      console.log("❌ Could not extract order number from success page");

      const instantAction = getInstantOrderAction();

      if (instantAction === "ORDER_PLACED_WITH_DETAILS") {
        reportTaskResult("ORDER_PLACED_FALLBACK", {
          errorMessage: "Success page but no order number found"
        });
      } else {
        reportTaskResult(getBidFailureAction(), {
          errorMessage: "Success page but no order number found"
        });
      }
      return;
    }

    console.log("📦 Extracted order number from success page:", orderNumber);

    await chrome.storage.local.set({
      pendingInstantOrderMeta: {
        orderNumber,
        recordId: currentTask.recordId,
        resultAction: getInstantOrderAction(),
        firstBuyNowPrice: currentTask.firstBuyNowPrice || null
      }
    });

    window.location.href = "https://stockx.com/buying/orders";
    return;
  }

  if (
    pageText.includes("your bid is live") ||
    pageText.includes("your offer is live") ||
    (pageText.includes("success") && pageText.includes("your bid")) ||
    (pageText.includes("success") && pageText.includes("your offer"))
  ) {
    console.log("✅ Bid/Offer success page detected");
    reportTaskResult(getBidSuccessAction());
    return;
  }

  if (
    pageText.includes("there was an error with your payment method") ||
    pageText.includes("please enter a new payment method and try again") ||
    pageText.includes("payment method")
  ) {
    console.log("❌ Payment failure / no funds detected");
    reportTaskResult(
      currentTask?.type === "PLACE_SECOND_BID" ? "SECOND_BID_FAILED" : "NO_FUNDS",
      {
        errorMessage: "Payment method declined or insufficient balance"
      }
    );
    return;
  }

  console.log("Waiting for final outcome...");
  setTimeout(() => {
    waitForFinalOutcome(finalButtonText, attempt + 1, retryCount);
  }, 1500);
}
