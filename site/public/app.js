const REFRESH_INTERVAL_MINUTES = 10;
const PAGE_SIZE = 25;
const POLL_FOR_NEW_DATA_MS = 60000; // check the small publication pointer every minute
const PUBLISHED_DATA_REQUEST_TIMEOUT_MS = 15000;
const MAX_PUBLISHED_DEALS = 1000;
const MAX_PUBLISHED_RESPONSE_BYTES = 2 * 1024 * 1024;
const FEATURE_VIEW_OWNER_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
// Mirror the publisher's deal contract so a corrupted public object cannot replace valid UI state.
const PUBLISHED_DEAL_FIELDS = [
  "comments",
  "discount_percentage",
  "found_by",
  "image_url",
  "is_new",
  "lifetime_velocity",
  "original_price",
  "posted_label",
  "posted_time",
  "posted_time_source",
  "price",
  "recent_velocity",
  "store",
  "thread_id",
  "title",
  "url",
  "velocity_label",
  "views",
  "vote_delta",
  "votes",
];
const PUBLISHED_VELOCITY_LABELS = new Set(["warming", "hot", "surging", "blazing", "on fire", "inferno"]);
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const POSTED_WINDOW_HOURS = {
  "3h": 3,
  "6h": 6,
  "9h": 9,
  "12h": 12,
  "24h": 24,
};
const LOCAL_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const POST_TIME_FORMAT_OPTIONS = {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
};
if (LOCAL_TIME_ZONE) POST_TIME_FORMAT_OPTIONS.timeZone = LOCAL_TIME_ZONE;
const POST_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, POST_TIME_FORMAT_OPTIONS);
const HAS_DOCUMENT = typeof document !== "undefined";
const VELOCITY_THRESHOLD_KEY = "deal-velocity-thresholds-v1";
const DEFAULT_VELOCITY_THRESHOLDS = Object.freeze({
  warming: 12, hot: 18, surging: 24, blazing: 30, "on fire": 36, inferno: 42,
});
const VELOCITY_TIERS = Object.keys(DEFAULT_VELOCITY_THRESHOLDS);
const velocityThresholdListeners = new Set();
let velocityThresholds = readVelocityThresholds();
let latestPublishedSnapshot = null;
let latestPublication = null;

let allDeals = [];
let scrapedAtIso = null;
let dealsViewState = "loading";
let currentPage = 1;
let countdownTimer = null;
let lastRefreshFailed = false;
let publishedDealsLoader = null;
let currentFeatureSnapshot = null;
let activeFeatureViewOwner = null;
let activeFeatureThreadIds = null;
const featureSnapshotListeners = new Set();
const featureViewOwnerListeners = new Set();
const pendingFeatureViewOwnerNotifications = [];
let dispatchingFeatureViewOwnerNotifications = false;

const els = HAS_DOCUMENT
  ? {
      search: document.getElementById("search"),
      sort: document.getElementById("sort"),
      postedWindow: document.getElementById("posted-window"),
      dealsList: document.getElementById("deals-list"),
      pagination: document.getElementById("pagination"),
      resultsMeta: document.getElementById("results-meta"),
      lastUpdated: document.getElementById("last-updated"),
      nextRefresh: document.getElementById("next-refresh"),
      refreshStatus: document.getElementById("refresh-status"),
    }
  : {};

function validateVelocityThresholds(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== VELOCITY_TIERS.length) {
    throw new TypeError("Enter a threshold for every heat level.");
  }
  let previous = 0;
  const result = {};
  VELOCITY_TIERS.forEach((tier) => {
    const amount = value[tier];
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= previous ||
        amount > Number.MAX_SAFE_INTEGER) {
      throw new TypeError("Use positive numbers that increase from Warming through Inferno.");
    }
    result[tier] = amount;
    previous = amount;
  });
  return result;
}

function readVelocityThresholds() {
  try {
    const stored = window.localStorage.getItem(VELOCITY_THRESHOLD_KEY);
    if (stored) {
      const envelope = JSON.parse(stored);
      if (envelope.version === 1) return validateVelocityThresholds(envelope.thresholds);
    }
  } catch (_error) {
    // Unavailable or malformed optional preferences must not stop deal loading.
  }
  return Object.assign({}, DEFAULT_VELOCITY_THRESHOLDS);
}

function velocityLabelForDeal(deal, thresholds = DEFAULT_VELOCITY_THRESHOLDS) {
  const velocity = deal.recent_velocity === null || deal.recent_velocity === undefined
    ? deal.lifetime_velocity : deal.recent_velocity;
  if (typeof velocity !== "number" || !Number.isFinite(velocity)) return null;
  for (let index = VELOCITY_TIERS.length - 1; index >= 0; index -= 1) {
    const tier = VELOCITY_TIERS[index];
    if (velocity >= thresholds[tier]) return tier;
  }
  return null;
}

function hourlyThresholdFromInput(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return amount;
  // Multiply the decimal digits before converting to binary so 0.1 means exactly 0.6/hour.
  const parts = String(amount).toLowerCase().split("e");
  const decimal = parts[0].split(".");
  const digits = decimal.join("");
  const exponent = Number(parts[1] || 0) - (decimal[1] || "").length;
  let carry = 0;
  let product = "";
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    const digit = Number(digits[index]) * 6 + carry;
    product = String(digit % 10) + product;
    carry = Math.floor(digit / 10);
  }
  return Number(`${carry || ""}${product}e${exponent}`);
}

function applyVelocityThresholds(deals, thresholds) {
  return deals.map((deal) => Object.assign({}, deal, {
    velocity_label: velocityLabelForDeal(deal, thresholds),
  }));
}

function updateVelocityThresholds(next) {
  if (JSON.stringify(next) === JSON.stringify(velocityThresholds)) return;
  velocityThresholds = next;
  if (latestPublishedSnapshot) {
    allDeals = applyVelocityThresholds(latestPublishedSnapshot.deals, velocityThresholds);
    renderDeals();
    publishFeatureSnapshot({ deals: allDeals, scrapedAt: scrapedAtIso }, latestPublication, true);
  }
  notifyFeatureListeners(velocityThresholdListeners, Object.freeze(Object.assign({}, next)), "velocity settings listener");
}

function installVelocitySettings() {
  window.DealsVelocityThresholds = Object.freeze({
    get: () => Object.assign({}, velocityThresholds),
    subscribe: (listener) => {
      if (typeof listener !== "function") throw new TypeError("Settings listener must be a function.");
      velocityThresholdListeners.add(listener);
      notifyFeatureListeners(new Set([listener]), Object.freeze(Object.assign({}, velocityThresholds)), "velocity settings listener");
      return () => velocityThresholdListeners.delete(listener);
    },
  });
  const inputs = VELOCITY_TIERS.map((tier) => document.getElementById(`velocity-${tier.replace(/ /g, "-")}`));
  const save = document.getElementById("velocity-save");
  const reset = document.getElementById("velocity-reset");
  const status = document.getElementById("velocity-status");
  if (!save || !reset || !status || inputs.some((input) => !input)) return;
  const fill = () => inputs.forEach((input, index) => {
    const hourly = velocityThresholds[VELOCITY_TIERS[index]];
    const perTenMinutes = hourly / 6;
    const readable = Number(perTenMinutes.toPrecision(15));
    input.value = String(hourlyThresholdFromInput(readable) === hourly ? readable : perTenMinutes);
    input.removeAttribute("aria-invalid");
  });
  const persist = (next) => {
    try {
      window.localStorage.setItem(VELOCITY_THRESHOLD_KEY, JSON.stringify({ version: 1, thresholds: next }));
    } catch (_error) {
      status.textContent = "Thresholds could not be saved. Allow browser storage and try again.";
      return;
    }
    updateVelocityThresholds(next);
    fill();
    status.textContent = "Velocity thresholds saved for this browser. Deal Bell syncs while online.";
  };
  save.addEventListener("click", () => {
    try {
      const next = {};
      inputs.forEach((input, index) => { next[VELOCITY_TIERS[index]] = hourlyThresholdFromInput(input.value); });
      persist(validateVelocityThresholds(next));
    } catch (error) {
      status.textContent = error.message;
      let previous = 0;
      const invalid = inputs.find((input) => {
        const value = Number(input.value);
        const valid = input.value.trim() && Number.isFinite(value) && value > previous && hourlyThresholdFromInput(input.value) <= Number.MAX_SAFE_INTEGER;
        previous = value;
        return !valid;
      });
      if (invalid) {
        invalid.setAttribute("aria-invalid", "true");
        invalid.focus();
      }
    }
  });
  reset.addEventListener("click", () => persist(Object.assign({}, DEFAULT_VELOCITY_THRESHOLDS)));
  const opener = document.getElementById("notification-settings-button");
  if (opener) opener.addEventListener("click", () => { fill(); status.textContent = ""; });
  if (typeof window.addEventListener === "function") window.addEventListener("storage", (event) => {
    if (event.key === VELOCITY_THRESHOLD_KEY || event.key === null) {
      updateVelocityThresholds(readVelocityThresholds());
      fill();
      status.textContent = "Velocity thresholds updated from another tab.";
    }
  });
  fill();
}

function escapeHtml(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/\r/g, "&#13;");
}

function formatRelativeTime(iso) {
  if (!iso) return "unknown";
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  return `${hours}h ${mins % 60}m ago`;
}

function getPostTimeMs(iso) {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const time = Date.parse(iso);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

function formatPostTime(iso) {
  const time = getPostTimeMs(iso);
  if (time === Number.NEGATIVE_INFINITY) return "unknown";
  return POST_TIME_FORMATTER.format(new Date(time));
}

function sortDealsByNewest(deals) {
  return deals
    .map((deal, index) => ({ deal, index }))
    .sort((a, b) => {
      const aTime = getPostTimeMs(a.deal.posted_time);
      const bTime = getPostTimeMs(b.deal.posted_time);
      if (aTime !== bTime) return bTime - aTime;
      return a.index - b.index;
    })
    .map(({ deal }) => deal);
}

function filterDealsByPostedWindow(deals, windowKey = "12h", nowMs = Date.now()) {
  const hours = Object.prototype.hasOwnProperty.call(POSTED_WINDOW_HOURS, windowKey)
    ? POSTED_WINDOW_HOURS[windowKey]
    : POSTED_WINDOW_HOURS["12h"];

  const cutoff = nowMs - hours * 60 * 60 * 1000;
  return deals.filter((deal) => {
    const postedMs = getPostTimeMs(deal.posted_time);
    return postedMs !== Number.NEGATIVE_INFINITY && postedMs >= cutoff && postedMs <= nowMs;
  });
}

function formatDiscount(value) {
  if (value == null || Number.isNaN(Number(value)) || Number(value) <= 0) return "";
  const rounded = Math.round(Number(value));
  return rounded > 0 ? `-${rounded}%` : "";
}

function sortDealsByDiscount(deals) {
  return deals
    .map((deal, index) => ({ deal, index }))
    .sort((a, b) => {
      const aValue = a.deal.discount_percentage;
      const bValue = b.deal.discount_percentage;
      const aDiscount = Number(aValue);
      const bDiscount = Number(bValue);
      const aValid = aValue !== null && aValue !== "" && Number.isFinite(aDiscount);
      const bValid = bValue !== null && bValue !== "" && Number.isFinite(bDiscount);
      if (aValid !== bValid) return aValid ? -1 : 1;
      if (aValid && aDiscount !== bDiscount) return bDiscount - aDiscount;
      return a.index - b.index;
    })
    .map(({ deal }) => deal);
}

function classifyPrice(value) {
  const normalized = String(value || "").trim();
  if (!normalized) {
    return { kind: "missing", label: "Price", value: "See deal" };
  }

  const isDollarSavings = /^\$\s*\d[\d,]*(?:\.\d+)?\s*off$/i.test(normalized);
  const isCurrencyPrice = !isDollarSavings && /^(?:(?:from|starting at)\s+)?\$\s*\d|^\d+\s+for\s+\$\s*\d/i.test(
    normalized,
  );
  return {
    kind: isCurrencyPrice ? "price" : "offer",
    label: isCurrencyPrice ? "Price" : "Offer",
    value: normalized,
  };
}

function getDealCondition(deal) {
  const title = String((deal && deal.title) || "").trim();
  const price = String((deal && deal.price) || "").trim();
  const conditions = [];
  const titlePrefix = title.includes(":") ? title.split(":", 1)[0].trim() : "";

  if (
    titlePrefix &&
    /\b(?:accounts?|accts?|members?|membership|customers?|coupon|stores?|in[ -]?stores?|epp|edu)\b/i.test(
      titlePrefix,
    )
  ) {
    conditions.push(titlePrefix);
  }

  const purchaseMatch = price.match(/(?:free\s+)?w\/\s*(\$[\d,.]+\+?)\s+purchase/i);
  if (purchaseMatch) {
    conditions.push(`Requires ${purchaseMatch[1]} purchase`);
  }

  return Array.from(new Set(conditions)).join("; ");
}

function formatDelta(value) {
  if (value == null || Number.isNaN(Number(value))) return "pending";
  const amount = Number(value);
  if (amount > 0) return `+${amount}`;
  return `${amount}`;
}

function renderTallyDelta(d) {
  const hasDelta = d.vote_delta != null && !Number.isNaN(Number(d.vote_delta));
  const tallyWord = Math.abs(Number(d.vote_delta)) === 1 ? "tally" : "tallies";
  const label = hasDelta
    ? `${formatDelta(d.vote_delta)} ${tallyWord} since last count`
    : "pending next count";
  const visibleLabel = hasDelta
    ? `<span class="ticket-rate-value" aria-hidden="true">${formatDelta(d.vote_delta)}</span>
    <span class="ticket-rate-caption" aria-hidden="true">since last count</span>`
    : `<span class="ticket-rate-pending" aria-hidden="true">${label}</span>`;

  return `<span class="ticket-rate" aria-label="${label}">
    ${visibleLabel}
  </span>`;
}

function renderVelocityHeat(label) {
  if (label === "inferno") {
    return `<span class="badge-heat badge-inferno" aria-label="Inferno heat">&#x1F525;&#x1F525; INFERNO</span>`;
  }
  if (label === "on fire") {
    return `<span class="badge-heat badge-on-fire" aria-label="On fire heat">&#x1F525; ON FIRE</span>`;
  }
  if (label === "blazing") {
    return `<span class="badge-heat badge-blazing">BLAZING</span>`;
  }
  if (label === "surging") {
    return `<span class="badge-heat badge-surging">SURGING</span>`;
  }
  if (label === "hot") {
    return `<span class="badge-heat badge-hot">HOT</span>`;
  }
  if (label === "warming") {
    return `<span class="badge-heat badge-warming">WARMING</span>`;
  }
  return "";
}

function renderDealHeat(d) {
  return renderVelocityHeat(d.velocity_label);
}

function renderPriceLine(d, discount, includeCondition = true) {
  const display = classifyPrice(d.price);
  const currentPrice = escapeHtml(display.value);
  const referencePrice = display.kind === "price" && d.original_price
    ? escapeHtml(d.original_price)
    : "";
  const condition = includeCondition ? renderConditionLine(d) : "";

  return `
    <div class="ticket-price-row ticket-price-row-${display.kind}">
      ${display.kind === "offer" ? '<span class="ticket-offer-label">Offer</span>' : ""}
      <span class="ticket-price">${currentPrice}</span>
      ${referencePrice ? `<span class="ticket-reference-price">${referencePrice}</span>` : ""}
      ${display.kind === "price" && discount ? `<span class="ticket-discount">${discount}</span>` : ""}
      ${condition}
    </div>`;
}

function renderConditionLine(d) {
  const condition = getDealCondition(d);
  if (!condition) return "";
  return `<span class="ticket-condition"><span class="sr-only">Condition: </span>${escapeHtml(condition)}</span>`;
}

function renderPostedTime(d) {
  const formatted = formatPostTime(d.posted_time);
  if (formatted === "unknown") {
    return "posted unknown";
  }

  return `<time datetime="${escapeHtml(d.posted_time)}">${escapeHtml(formatted)}</time>`;
}

function renderVoteMetric(d) {
  const votes = Number.isFinite(Number(d.votes)) ? Number(d.votes) : 0;
  const voteWord = Math.abs(votes) === 1 ? "vote" : "votes";
  return `<span class="tally" aria-label="${votes} ${voteWord}">
    <svg viewBox="0 0 20 14" aria-hidden="true">
      <g fill="none" stroke="currentColor" stroke-width="1.6">
        <line x1="2" y1="2" x2="2" y2="12" />
        <line x1="6" y1="2" x2="6" y2="12" />
        <line x1="10" y1="2" x2="10" y2="12" />
        <line x1="14" y1="2" x2="14" y2="12" />
        <line x1="1" y1="12" x2="15" y2="1" />
      </g>
    </svg>
    ${votes}
  </span>`;
}

function applyFiltersAndSort() {
  const q = els.search.value.trim().toLowerCase();
  const sort = els.sort.value;
  const postedWindow = els.postedWindow.value;

  let filtered = filterDealsByPostedWindow(allDeals, postedWindow);
  if (q) {
    filtered = filtered.filter(
      (d) => d.title.toLowerCase().includes(q) || (d.store || "").toLowerCase().includes(q)
    );
  }
  if (activeFeatureThreadIds !== null) {
    filtered = filtered.filter((d) => activeFeatureThreadIds.has(d.thread_id));
  }
  let sorted = [...filtered];
  if (sort === "discount") sorted = sortDealsByDiscount(filtered);
  else if (sort === "votes") sorted.sort((a, b) => b.votes - a.votes);
  else if (sort === "posted") sorted = sortDealsByNewest(filtered);
  // "velocity" (default) keeps the server-computed order from the published snapshot

  return sorted;
}

function renderDeals() {
  if (dealsViewState !== "ready") return;

  const focusedElement = document.activeElement;
  const replacingFocusedRetry = focusedElement && focusedElement === els.dealsList.querySelector(".retry-button");
  const focusedCard = focusedElement && els.dealsList.contains(focusedElement) && focusedElement.closest
    ? focusedElement.closest(".ticket")
    : null;
  const focusedThreadId = focusedCard ? focusedCard.getAttribute("data-thread-id") : null;
  const filtered = applyFiltersAndSort();
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  currentPage = Math.min(currentPage, totalPages);
  const start = (currentPage - 1) * PAGE_SIZE;
  const pageItems = filtered.slice(start, start + PAGE_SIZE);
  const end = Math.min(start + pageItems.length, filtered.length);

  els.resultsMeta.textContent = filtered.length
    ? `Showing ${start + 1}-${end} of ${filtered.length} tickets`
    : "No tickets match that search yet";

  if (pageItems.length === 0) {
    els.dealsList.innerHTML = `<p class="ticket-state">No tickets match that search yet.</p>`;
  } else {
    els.dealsList.innerHTML = pageItems.map(renderDealCard).join("");
    Array.from(els.dealsList.querySelectorAll(".ticket")).forEach((card, index) => {
      const threadId = pageItems[index].thread_id;
      // HTML parsing replaces null characters; DOM assignment preserves validated identities.
      if (card.getAttribute("data-thread-id") !== threadId) card.setAttribute("data-thread-id", threadId);
    });
    Array.from(els.dealsList.querySelectorAll(".ticket-photo img")).forEach((image) => {
      image.addEventListener("error", () => { image.hidden = true; });
    });
  }

  els.dealsList.setAttribute("aria-busy", "false");

  renderPagination(totalPages);
  if (focusedThreadId !== null) {
    const replacement = Array.from(els.dealsList.querySelectorAll(".ticket")).find(
      (card) => card.getAttribute("data-thread-id") === focusedThreadId,
    );
    const focusTarget = replacement ? replacement.querySelector(".ticket-name") : els.resultsMeta;
    if (focusTarget) focusTarget.focus({ preventScroll: true });
  } else if (replacingFocusedRetry && !els.dealsList.contains(focusedElement)) {
    els.resultsMeta.focus({ preventScroll: true });
  }
}

function renderDealCard(d) {
  const discount = formatDiscount(d.discount_percentage);
  const condition = renderConditionLine(d);
  const title = typeof d.title === "string" && d.title.trim() ? d.title : "Untitled deal";
  const imageSource = typeof d.image_url === "string" ? d.image_url.trim() : "";
  const imageMarkup = imageSource ? `<img src="${escapeHtml(imageSource)}" alt="" loading="lazy" />` : "";

  return `
    <article class="ticket" data-thread-id="${escapeHtml(d.thread_id)}">
      ${renderDealHeat(d)}
      <div class="ticket-tear" aria-hidden="true"></div>
      <div class="ticket-photo">
        ${imageMarkup}
      </div>
      <div class="ticket-body">
        <div class="ticket-ledger">
          <div class="ticket-ledger-copy">
            <a href="${escapeHtml(d.url)}" target="_blank" rel="noopener" class="ticket-name">
              ${escapeHtml(title)}
            </a>
            ${condition}
            <span class="ticket-source">${escapeHtml(d.store || "Unknown store")} · ${renderPostedTime(d)}</span>
          </div>
          <div class="ticket-ledger-summary">
            ${renderPriceLine(d, discount, false)}
            ${renderVoteMetric(d)}
          </div>
        </div>
        <div class="ticket-foot">
          <div class="ticket-rate-row">
            ${renderTallyDelta(d)}
          </div>
        </div>
      </div>
    </article>`;
}

function renderPagination(totalPages) {
  const focusedPaginationControl = (
    HAS_DOCUMENT &&
    document.activeElement &&
    els.pagination.contains(document.activeElement)
  ) ? document.activeElement : null;
  const focusedPaginationLabel = focusedPaginationControl
    ? focusedPaginationControl.getAttribute("aria-label")
    : null;

  if (totalPages <= 1) {
    els.pagination.innerHTML = "";
    if (focusedPaginationControl) els.resultsMeta.focus();
    return;
  }
  const buttons = [
    `<button data-page="${currentPage - 1}" class="pagination-button pagination-direction" ${
      currentPage === 1 ? "disabled" : ""
    } aria-label="Previous page">Previous</button>`,
  ];
  for (let p = 1; p <= totalPages; p++) {
    buttons.push(
      `<button data-page="${p}" class="pagination-button" ${
        p === currentPage ? 'aria-current="page"' : ""
      } aria-label="Page ${p}">${p}</button>`
    );
  }
  buttons.push(
    `<button data-page="${currentPage + 1}" class="pagination-button pagination-direction" ${
      currentPage === totalPages ? "disabled" : ""
    } aria-label="Next page">Next</button>`,
  );
  els.pagination.innerHTML = buttons.join("");
  const enabledButtons = Array.from(els.pagination.querySelectorAll("button:not(:disabled)"));
  enabledButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      currentPage = Number(btn.dataset.page);
      renderDeals();
      els.resultsMeta.focus();
      const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.scrollTo({ top: 0, behavior: reduceMotion ? "auto" : "smooth" });
    });
  });
  if (focusedPaginationLabel) {
    const replacement = enabledButtons.find(
      (button) => button.getAttribute("aria-label") === focusedPaginationLabel,
    ) || enabledButtons.find((button) => button.getAttribute("aria-current") === "page");
    if (replacement) replacement.focus();
  }
}

function renderCountdown() {
  if (!scrapedAtIso) return;
  const nextRefresh = new Date(new Date(scrapedAtIso).getTime() + REFRESH_INTERVAL_MINUTES * 60000);

  clearInterval(countdownTimer);
  function tick() {
    const msLeft = nextRefresh - Date.now();
    els.lastUpdated.textContent = `● Counter updated ${formatRelativeTime(scrapedAtIso)}`;
    if (lastRefreshFailed) {
      els.nextRefresh.textContent = "Refresh unavailable. Keeping the last count; retrying…";
      return;
    }
    if (msLeft <= 0) {
      els.nextRefresh.textContent = "Waiting for the next count…";
      return;
    }
    const mins = Math.floor(msLeft / 60000);
    const secs = Math.floor((msLeft % 60000) / 1000);
    els.nextRefresh.textContent = `Next count in ${mins}m ${secs}s`;
  }
  tick();
  countdownTimer = setInterval(tick, 1000);
}

function normalizeDataConfig(value) {
  const config = value && typeof value === "object" ? value : {};
  const publicationUrl = String(config.publicationUrl || "").trim();
  const snapshotBaseUrl = String(config.snapshotBaseUrl || "").trim();
  const publishableKey = String(config.publishableKey || "").trim();

  if (!publicationUrl || !snapshotBaseUrl || !publishableKey) {
    throw new Error("Published deal data is not configured.");
  }

  return {
    publicationUrl,
    snapshotBaseUrl,
    publishableKey,
  };
}

function normalizePublication(value) {
  const rows = Array.isArray(value) ? value : [value];
  if (rows.length !== 1 || !rows[0] || typeof rows[0] !== "object") {
    throw new Error("The latest deal publication is unavailable.");
  }

  const row = rows[0];
  const version = typeof row.version === "string" ? row.version.trim() : "";
  const snapshotPath = String(row.snapshot_path || "").trim();
  const scrapedAt = String(row.scraped_at || "").trim();
  const dealCount = row.deal_count;
  const snapshotPathMatch = snapshotPath.match(
    /^v1\/\d{4}\/\d{2}\/\d{2}\/([0-9a-f]{64})\.json$/,
  );

  if (
    !/^[0-9a-f]{64}$/.test(version) ||
    !snapshotPathMatch ||
    snapshotPathMatch[1] !== version ||
    publicationTimestampKey(scrapedAt) === null ||
    !Number.isInteger(dealCount) ||
    dealCount < 0
  ) {
    throw new Error("The latest deal publication is invalid.");
  }

  return { version, snapshotPath, scrapedAt, dealCount };
}

function buildSnapshotUrl(baseUrl, snapshotPath) {
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  const path = String(snapshotPath || "").trim();
  const segments = path.split("/");

  if (!/^https?:\/\//i.test(base) || !path || segments.some((segment) => (
    !segment || segment === "." || segment === ".."
  ))) {
    throw new Error("The published deal snapshot path is invalid.");
  }

  return `${base}/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPlainObject(value) {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === null) return true;
  if (!Object.prototype.hasOwnProperty.call(prototype, "constructor")) return false;
  return typeof prototype.constructor === "function" && prototype.constructor.name === "Object";
}

function deepFreezeJson(value) {
  if (value === null || typeof value !== "object") return value;

  const pending = [value];
  const visited = new Set();
  while (pending.length > 0) {
    const current = pending.pop();
    if (visited.has(current)) continue;
    visited.add(current);
    Object.keys(current).forEach((key) => {
      const child = current[key];
      if (child !== null && typeof child === "object") pending.push(child);
    });
    Object.freeze(current);
  }
  return value;
}

function cloneJsonCompatible(value, freezeClone = false) {
  if (value === null || typeof value !== "object") return value;

  const rootClone = Array.isArray(value) ? new Array(value.length) : {};
  const clones = new Map([[value, rootClone]]);
  const pending = [{ source: value, target: rootClone }];

  while (pending.length > 0) {
    const pair = pending.pop();
    const keys = Object.keys(pair.source);
    for (const key of keys) {
      const child = pair.source[key];
      let childClone = child;
      if (child !== null && typeof child === "object") {
        if (clones.has(child)) {
          throw new TypeError("Feature snapshot data must be acyclic JSON.");
        }
        childClone = Array.isArray(child) ? new Array(child.length) : {};
        clones.set(child, childClone);
        pending.push({ source: child, target: childClone });
      }
      if (key === "__proto__") {
        Object.defineProperty(pair.target, key, {
          configurable: true,
          enumerable: true,
          value: childClone,
          writable: true,
        });
      } else {
        pair.target[key] = childClone;
      }
    }
    // Child containers can finish independently after their parent is frozen.
    if (freezeClone) Object.freeze(pair.target);
  }

  return rootClone;
}

function createFeatureSnapshotDescriptor(snapshot, version) {
  const clonedDeals = cloneJsonCompatible(snapshot.deals, true);
  return Object.freeze({
    version,
    scrapedAt: snapshot.scrapedAt,
    deals: clonedDeals,
    heatThresholds: Object.freeze(VELOCITY_TIERS.map((tier) => velocityThresholds[tier])),
  });
}

function reportFeatureError(context, error) {
  try {
    console.error(`Deals Velocity ${context} failed`, error);
  } catch (_reportingError) {
    // A broken console must not interrupt the application or future delivery.
  }
}

function notifyFeatureListeners(listeners, value, context) {
  Array.from(listeners).forEach((listener) => {
    try {
      listener(value);
    } catch (error) {
      reportFeatureError(context, error);
    }
  });
}

function queueFeatureViewOwnerNotification(ownerId) {
  pendingFeatureViewOwnerNotifications.push({
    listeners: Array.from(featureViewOwnerListeners),
    ownerId,
  });
  if (dispatchingFeatureViewOwnerNotifications) return;

  dispatchingFeatureViewOwnerNotifications = true;
  try {
    while (pendingFeatureViewOwnerNotifications.length > 0) {
      const notification = pendingFeatureViewOwnerNotifications.shift();
      notification.listeners.forEach((listener) => {
        if (!featureViewOwnerListeners.has(listener)) return;
        try {
          listener(notification.ownerId);
        } catch (error) {
          reportFeatureError("view-owner listener", error);
        }
      });
    }
  } finally {
    dispatchingFeatureViewOwnerNotifications = false;
  }
}

function publishFeatureSnapshot(snapshot, publication, settingsChanged) {
  if (!settingsChanged && currentFeatureSnapshot && currentFeatureSnapshot.version === publication.version) return;

  let descriptor;
  try {
    descriptor = createFeatureSnapshotDescriptor(snapshot, publication.version);
  } catch (error) {
    reportFeatureError("snapshot isolation", error);
    return;
  }

  currentFeatureSnapshot = descriptor;
  notifyFeatureListeners(featureSnapshotListeners, descriptor, "snapshot listener");
}

function subscribeFeatureSnapshots(listener) {
  if (typeof listener !== "function") {
    throw new TypeError("Snapshot listener must be a function.");
  }

  featureSnapshotListeners.add(listener);
  if (currentFeatureSnapshot) {
    try {
      listener(currentFeatureSnapshot);
    } catch (error) {
      reportFeatureError("snapshot listener", error);
    }
  }

  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    featureSnapshotListeners.delete(listener);
  };
}

function validateFeatureOwner(ownerId) {
  if (typeof ownerId !== "string" || !FEATURE_VIEW_OWNER_PATTERN.test(ownerId)) {
    throw new TypeError("Feature view owner is invalid.");
  }
}

function normalizeFeatureThreadIds(threadIds) {
  if (!Array.isArray(threadIds) && !(threadIds instanceof Set)) {
    throw new TypeError("Visible thread IDs must be an array or Set.");
  }

  const values = Array.from(threadIds);
  if (values.length > MAX_PUBLISHED_DEALS) {
    throw new RangeError("Visible thread IDs exceed the supported limit.");
  }

  const normalized = new Set();
  values.forEach((threadId) => {
    if (
      typeof threadId !== "string" ||
      threadId.length === 0 ||
      Array.from(threadId).length > 128
    ) {
      throw new TypeError("Visible thread ID is invalid.");
    }
    if (normalized.has(threadId)) {
      throw new TypeError("Visible thread IDs must be unique.");
    }
    normalized.add(threadId);
  });
  return normalized;
}

function normalizeFeatureViewOptions(options) {
  if (options === undefined) return { resetPage: false };
  if (!isPlainObject(options)) {
    throw new TypeError("Feature view options must be a plain object.");
  }

  const keys = Object.getOwnPropertyNames(options);
  const symbolKeys = typeof Object.getOwnPropertySymbols === "function"
    ? Object.getOwnPropertySymbols(options)
    : [];
  if (symbolKeys.length > 0 || keys.some((key) => key !== "resetPage")) {
    throw new TypeError("Feature view options contain an unknown property.");
  }
  if (
    Object.prototype.hasOwnProperty.call(options, "resetPage") &&
    typeof options.resetPage !== "boolean"
  ) {
    throw new TypeError("resetPage must be a Boolean.");
  }
  return { resetPage: options.resetPage === true };
}

function featureThreadIdsEqual(left, right) {
  if (left === null || right === null || left.size !== right.size) return false;
  for (const threadId of left) {
    if (!right.has(threadId)) return false;
  }
  return true;
}

function setFeatureVisibleThreadIds(ownerId, threadIds, options) {
  validateFeatureOwner(ownerId);
  const normalizedThreadIds = normalizeFeatureThreadIds(threadIds);
  const normalizedOptions = normalizeFeatureViewOptions(options);
  const ownerChanged = activeFeatureViewOwner !== ownerId;

  if (!ownerChanged && featureThreadIdsEqual(activeFeatureThreadIds, normalizedThreadIds)) return;

  activeFeatureViewOwner = ownerId;
  activeFeatureThreadIds = normalizedThreadIds;
  if (ownerChanged || normalizedOptions.resetPage) currentPage = 1;
  renderDeals();

  if (ownerChanged) {
    queueFeatureViewOwnerNotification(ownerId);
  }
}

function clearFeatureVisibleThreadIds(ownerId) {
  validateFeatureOwner(ownerId);
  if (activeFeatureViewOwner !== ownerId) return;

  activeFeatureViewOwner = null;
  activeFeatureThreadIds = null;
  currentPage = 1;
  renderDeals();
  queueFeatureViewOwnerNotification(null);
}

function subscribeFeatureViewOwner(listener) {
  if (typeof listener !== "function") {
    throw new TypeError("View-owner listener must be a function.");
  }

  featureViewOwnerListeners.add(listener);
  try {
    listener(activeFeatureViewOwner);
  } catch (error) {
    reportFeatureError("view-owner listener", error);
  }

  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    featureViewOwnerListeners.delete(listener);
  };
}

function installFeatureApi() {
  if (!HAS_DOCUMENT || typeof window === "undefined") return null;
  const api = Object.freeze({
    subscribeSnapshots: subscribeFeatureSnapshots,
    getCurrentSnapshot: () => currentFeatureSnapshot,
    setVisibleThreadIds: setFeatureVisibleThreadIds,
    clearVisibleThreadIds: clearFeatureVisibleThreadIds,
    subscribeViewOwner: subscribeFeatureViewOwner,
  });
  window.DealsVelocityApp = api;
  return api;
}

function hasPublishedDealFields(deal) {
  return PUBLISHED_DEAL_FIELDS.every(
    (field) => Object.prototype.hasOwnProperty.call(deal, field),
  );
}

function isNullableString(value) {
  return value === null || typeof value === "string";
}

function isNullableFiniteNumber(value) {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function isValidUtcTimestamp(value) {
  if (typeof value !== "string" || !ISO_UTC_PATTERN.test(value) || value.slice(0, 4) === "0000") return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

function publicationTimestampKey(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || !isValidUtcTimestamp(match[1] + "Z")) return null;
  const utcTime = Date.parse(match[1] + match[3]);
  if (!Number.isFinite(utcTime)) return null;
  const utcSecond = new Date(utcTime).toISOString().slice(0, 19);
  if (!isValidUtcTimestamp(utcSecond + "Z")) return null;
  // Interpret offsets on whole seconds so Date cannot discard fractional precision.
  return utcSecond + "." + ((match[2] || "") + "000000000").slice(0, 9);
}

function isHttpUrl(value) {
  if (typeof value !== "string" || /[\u0000-\u0020\u007f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && Boolean(url.hostname);
  } catch (_error) {
    return false;
  }
}

function isValidPublishedDeal(deal) {
  if (!isRecord(deal) || !hasPublishedDealFields(deal)) return false;
  if (typeof deal.thread_id !== "string" || !deal.thread_id || Array.from(deal.thread_id).length > 128) return false;
  if (!["title", "url", "store"].every((field) => typeof deal[field] === "string")) return false;
  if (!isHttpUrl(deal.url)) return false;
  if (![
    "price",
    "original_price",
    "posted_label",
    "posted_time_source",
    "found_by",
    "image_url",
  ].every((field) => isNullableString(deal[field]))) return false;
  if (deal.posted_time !== null && !isValidUtcTimestamp(deal.posted_time)) return false;
  if (!Number.isSafeInteger(deal.votes)) return false;
  if (!Number.isSafeInteger(deal.comments) || deal.comments < 0) return false;
  if (!Number.isSafeInteger(deal.views) || deal.views < 0) return false;
  if (typeof deal.is_new !== "boolean") return false;
  if (!["discount_percentage", "recent_velocity", "lifetime_velocity"].every(
    (field) => isNullableFiniteNumber(deal[field]),
  )) return false;
  if (deal.vote_delta !== null && !Number.isSafeInteger(deal.vote_delta)) return false;
  return deal.velocity_label === null || PUBLISHED_VELOCITY_LABELS.has(deal.velocity_label);
}

function normalizeSnapshot(value, publication) {
  if (
    !value ||
    typeof value !== "object" ||
    !Array.isArray(value.deals) ||
    !Number.isInteger(value.count) ||
    value.count < 0
  ) {
    throw new Error("The published deal snapshot is invalid.");
  }

  const snapshotScrapedAt = String(value.scraped_at || "").trim();
  const snapshotTime = publicationTimestampKey(snapshotScrapedAt);
  const publicationTime = publicationTimestampKey(publication.scrapedAt);
  if (
    !isValidUtcTimestamp(snapshotScrapedAt) ||
    snapshotTime === null ||
    snapshotTime !== publicationTime ||
    value.count !== value.deals.length ||
    value.count !== publication.dealCount
  ) {
    throw new Error("The published deal snapshot does not match its publication.");
  }

  if (value.deals.length > MAX_PUBLISHED_DEALS) {
    throw new Error("The published deal snapshot contains an invalid deal.");
  }
  const threadIds = new Set();
  for (const deal of value.deals) {
    if (!isValidPublishedDeal(deal) || threadIds.has(deal.thread_id)) {
      throw new Error("The published deal snapshot contains an invalid deal.");
    }
    threadIds.add(deal.thread_id);
  }

  return {
    scrapedAt: snapshotScrapedAt,
    deals: value.deals,
    count: value.count,
  };
}

function cancelPublishedBody(body) {
  if (!body || typeof body.cancel !== "function") return;
  try {
    // Cancellation must not delay overflow or timeout rejection.
    Promise.resolve(body.cancel()).catch(() => {});
  } catch (_error) {
    // The request's original failure remains authoritative.
  }
}

function publishedTextByteLength(text) {
  if (typeof TextEncoder === "function") return new TextEncoder().encode(text).byteLength;
  if (typeof Blob === "function") return new Blob([text]).size;

  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length &&
      text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
    if (bytes > MAX_PUBLISHED_RESPONSE_BYTES) return bytes;
  }
  return bytes;
}

async function readPublishedJson(response, label, captureReader) {
  const tooLarge = new Error(`${label} response is too large.`);
  const headers = response.headers;
  if (headers && typeof headers.get === "function") {
    const encoding = String(headers.get("content-encoding") || "").trim().toLowerCase();
    const declaredBytes = Number(headers.get("content-length"));
    // Content-Length can describe compressed bytes while fetch exposes decoded bytes.
    if ((!encoding || encoding === "identity") && declaredBytes > MAX_PUBLISHED_RESPONSE_BYTES) {
      cancelPublishedBody(response.body);
      throw tooLarge;
    }
  }

  if (response.body && typeof response.body.getReader === "function" && typeof TextDecoder === "function") {
    const reader = response.body.getReader();
    captureReader(reader);
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = "";
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > MAX_PUBLISHED_RESPONSE_BYTES) {
          cancelPublishedBody(reader);
          throw tooLarge;
        }
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
      return JSON.parse(text);
    } finally {
      captureReader(null);
      try { reader.releaseLock(); } catch (_error) { /* Keep the read failure. */ }
    }
  }

  if (response.body && typeof response.body.getReader === "function" && typeof Response === "function") {
    const reader = response.body.getReader();
    captureReader(reader);
    const chunks = [];
    let length = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > MAX_PUBLISHED_RESPONSE_BYTES) {
          cancelPublishedBody(reader);
          throw tooLarge;
        }
        chunks.push(chunk.value);
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      // Native Response decoding also handles UTF-8 sequences split across chunks.
      return JSON.parse(await new Response(bytes).text());
    } finally {
      captureReader(null);
      try { reader.releaseLock(); } catch (_error) { /* Keep the read failure. */ }
    }
  }

  if (typeof response.text === "function") {
    const text = await response.text();
    if (publishedTextByteLength(text) > MAX_PUBLISHED_RESPONSE_BYTES) throw tooLarge;
    return JSON.parse(text);
  }
  // Older adapters and test doubles may expose only their existing JSON method.
  return await response.json();
}

async function fetchJson(fetchImpl, url, options, label, timeoutOptions) {
  const configuredTimeoutMs = Number(timeoutOptions && timeoutOptions.requestTimeoutMs);
  const timeoutMs = Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0
    ? configuredTimeoutMs
    : PUBLISHED_DATA_REQUEST_TIMEOUT_MS;
  const setTimeoutImpl = timeoutOptions && timeoutOptions.setTimeoutImpl
    ? timeoutOptions.setTimeoutImpl
    : setTimeout;
  const clearTimeoutImpl = timeoutOptions && timeoutOptions.clearTimeoutImpl
    ? timeoutOptions.clearTimeoutImpl
    : clearTimeout;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const requestOptions = controller
    ? Object.assign({}, options, { signal: controller.signal })
    : options;
  const timeoutError = new Error(`${label} request timed out.`);
  let timedOut = false;
  let bodyReader = null;
  let timeoutId;
  const timeoutPromise = new Promise((_resolve, reject) => {
    timeoutId = setTimeoutImpl(() => {
      timedOut = true;
      cancelPublishedBody(bodyReader);
      if (controller) controller.abort();
      reject(timeoutError);
    }, timeoutMs);
  });
  const requestPromise = (async () => {
    try {
      const response = await fetchImpl(url, requestOptions);
      if (timedOut) {
        cancelPublishedBody(response.body);
        throw timeoutError;
      }
      if (!response.ok) {
        cancelPublishedBody(response.body);
        throw new Error(`${label} request failed (HTTP ${response.status}).`);
      }
      return await readPublishedJson(response, label, (reader) => { bodyReader = reader; });
    } catch (error) {
      if (timedOut) throw timeoutError;
      throw error;
    }
  })();

  try {
    return await Promise.race([requestPromise, timeoutPromise]);
  } finally {
    clearTimeoutImpl(timeoutId);
  }
}

function createPublishedDealsLoader(options) {
  const fetchImpl = options.fetchImpl;
  const onSnapshot = options.onSnapshot;
  const timeoutOptions = {
    requestTimeoutMs: options.requestTimeoutMs,
    setTimeoutImpl: options.setTimeoutImpl,
    clearTimeoutImpl: options.clearTimeoutImpl,
  };
  let currentVersion = null;
  let currentScrapedAtKey = null;
  let requestSequence = 0;
  let latestAppliedRequest = 0;
  let inFlight = null;
  let lastFailedSnapshotUrl = null;

  async function loadOnce(requestId) {
    const config = normalizeDataConfig(options.config);
    const publicationValue = await fetchJson(
      fetchImpl,
      config.publicationUrl,
      {
        cache: "no-store",
        headers: {
          Accept: "application/json",
          apikey: config.publishableKey,
        },
      },
      "Deal publication",
      timeoutOptions,
    );
    const publication = normalizePublication(publicationValue);
    const publicationTime = publicationTimestampKey(publication.scrapedAt);

    if (publication.version === currentVersion) {
      return { updated: false, version: currentVersion };
    }
    if (currentScrapedAtKey !== null && publicationTime <= currentScrapedAtKey) {
      return { updated: false, version: currentVersion, superseded: true };
    }

    const snapshotUrl = buildSnapshotUrl(config.snapshotBaseUrl, publication.snapshotPath);
    let snapshot;
    try {
      const snapshotValue = await fetchJson(
        fetchImpl,
        snapshotUrl,
        { cache: snapshotUrl === lastFailedSnapshotUrl ? "reload" : "force-cache" },
        "Deal snapshot",
        timeoutOptions,
      );
      snapshot = normalizeSnapshot(snapshotValue, publication);
    } catch (error) {
      // A complete HTTP response can be cached before its contents are validated.
      lastFailedSnapshotUrl = snapshotUrl;
      throw error;
    }
    lastFailedSnapshotUrl = null;

    // The in-flight guard serializes normal polling. The sequence check also
    // prevents a superseded response from being committed if loading behavior
    // changes to allow replacement requests in the future.
    if (requestId < latestAppliedRequest || currentScrapedAtKey !== null && publicationTime <= currentScrapedAtKey) {
      return { updated: false, version: currentVersion, superseded: true };
    }

    onSnapshot(snapshot, publication);
    currentVersion = publication.version;
    currentScrapedAtKey = publicationTime;
    latestAppliedRequest = requestId;
    return { updated: true, version: currentVersion };
  }

  function load() {
    if (inFlight) return inFlight;

    const requestId = ++requestSequence;
    const request = loadOnce(requestId);
    inFlight = request;
    const clearInFlight = () => {
      if (inFlight === request) inFlight = null;
    };
    request.then(clearInFlight, clearInFlight);
    return request;
  }

  return {
    load,
    getCurrentVersion: () => currentVersion,
  };
}

function getPublishedDealsLoader() {
  if (!publishedDealsLoader) {
    const dataConfig = typeof window !== "undefined" ? window.DATA_CONFIG : null;
    publishedDealsLoader = createPublishedDealsLoader({
      config: dataConfig,
      fetchImpl: (url, options) => fetch(url, options),
      onSnapshot: (snapshot, publication) => {
        // Validate the complete snapshot before swapping either piece of UI state.
        latestPublishedSnapshot = snapshot;
        latestPublication = publication;
        allDeals = applyVelocityThresholds(snapshot.deals, velocityThresholds);
        scrapedAtIso = snapshot.scrapedAt;
        dealsViewState = "ready";
        renderDeals();
        renderCountdown();
        publishFeatureSnapshot({ deals: allDeals, scrapedAt: snapshot.scrapedAt }, publication);
      },
    });
  }
  return publishedDealsLoader;
}

function renderLoadingState(focusLoading) {
  dealsViewState = "loading";
  els.resultsMeta.textContent = "";
  els.dealsList.setAttribute("aria-busy", "true");
  els.dealsList.innerHTML = '<p class="ticket-state" role="status">Counting the latest tickets...</p>';
  els.pagination.innerHTML = "";
  if (focusLoading) els.dealsList.focus();
}

async function loadDeals(options) {
  const silent = Boolean(options && options.silent);
  const focusLoading = Boolean(options && options.focusLoading);
  if (!silent) renderLoadingState(focusLoading);
  try {
    const result = await getPublishedDealsLoader().load();
    const recoveringRefresh = lastRefreshFailed;
    lastRefreshFailed = false;
    if (recoveringRefresh) {
      renderCountdown();
      if (els.refreshStatus) els.refreshStatus.textContent = "Refresh is available again.";
    }
    // Posted-time filters advance with the clock even between publications.
    if (silent && !result.updated) renderDeals();
    return result;
  } catch (err) {
    if (silent && scrapedAtIso) {
      if (!lastRefreshFailed && els.refreshStatus) {
        els.refreshStatus.textContent = "Refresh unavailable. Keeping the last count; retrying.";
      }
      lastRefreshFailed = true;
      renderCountdown();
    }
    if (!silent) {
      dealsViewState = "error";
      els.resultsMeta.textContent = "Counter unavailable";
      els.dealsList.setAttribute("aria-busy", "false");
      els.dealsList.innerHTML = `<div class="ticket-state ticket-state-error" role="alert">
        <p>Couldn't pull the latest tickets.</p>
        <button type="button" class="retry-button">Try again</button>
      </div>`;
      const retryButton = els.dealsList.querySelector(".retry-button");
      if (retryButton) retryButton.addEventListener("click", () => loadDeals({ focusLoading: true }));
    }
    console.error("Failed to load published deals", err);
    return { updated: false, error: err };
  }
}

if (HAS_DOCUMENT) {
  installFeatureApi();
  installVelocitySettings();
  els.search.addEventListener("input", () => {
    currentPage = 1;
    renderDeals();
  });
  els.sort.addEventListener("change", () => {
    currentPage = 1;
    renderDeals();
  });
  els.postedWindow.addEventListener("change", () => {
    currentPage = 1;
    renderDeals();
  });

  loadDeals();
  setInterval(() => loadDeals({ silent: true }), POLL_FOR_NEW_DATA_MS);
}

if (typeof module !== "undefined") {
  module.exports = {
    DEFAULT_VELOCITY_THRESHOLDS,
    validateVelocityThresholds,
    velocityLabelForDeal,
    hourlyThresholdFromInput,
    applyVelocityThresholds,
    classifyPrice,
    formatDelta,
    formatDiscount,
    formatPostTime,
    filterDealsByPostedWindow,
    getDealCondition,
    getPostTimeMs,
    renderDealCard,
    renderDealHeat,
    renderTallyDelta,
    renderVelocityHeat,
    renderVoteMetric,
    sortDealsByNewest,
    sortDealsByDiscount,
    buildSnapshotUrl,
    createPublishedDealsLoader,
    createFeatureSnapshotDescriptor,
    cloneJsonCompatible,
    deepFreezeJson,
    featureThreadIdsEqual,
    normalizeDataConfig,
    normalizeFeatureThreadIds,
    normalizeFeatureViewOptions,
    normalizePublication,
    normalizeSnapshot,
  };
}
