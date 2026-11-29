const assert = require("assert");
const fs = require("fs");
const path = require("path");

const {
  classifyPrice,
  filterDealsByPostedWindow,
  formatDelta,
  formatDiscount,
  formatPostTime,
  getPostTimeMs,
  getDealCondition,
  renderDealHeat,
  renderTallyDelta,
  renderVelocityHeat,
  sortDealsByNewest,
  sortDealsByDiscount,
} = require("../public/app.js");

const discountSorted = sortDealsByDiscount([
  { thread_id: "missing" },
  { thread_id: "medium", discount_percentage: 50 },
  { thread_id: "highest", discount_percentage: 79.6 },
  { thread_id: "null", discount_percentage: null },
  { thread_id: "invalid", discount_percentage: "unknown" },
  { thread_id: "same-discount", discount_percentage: 50 },
]);

assert.deepStrictEqual(
  discountSorted.map((deal) => deal.thread_id),
  ["highest", "medium", "same-discount", "missing", "null", "invalid"],
);

const newestSorted = sortDealsByNewest([
  { thread_id: "missing" },
  { thread_id: "older", posted_time: "2026-07-05T17:04:00Z" },
  { thread_id: "newest", posted_time: "2026-07-05T19:41:00Z" },
  { thread_id: "invalid", posted_time: "not-a-date" },
  { thread_id: "same-time", posted_time: "2026-07-05T17:04:00Z" },
]);

assert.deepStrictEqual(
  newestSorted.map((deal) => deal.thread_id),
  ["newest", "older", "same-time", "missing", "invalid"],
);

assert.strictEqual(getPostTimeMs(null), Number.NEGATIVE_INFINITY);
assert.strictEqual(getPostTimeMs("not-a-date"), Number.NEGATIVE_INFINITY);
assert.strictEqual(getPostTimeMs("2026-07-05T19:41:00Z"), Date.parse("2026-07-05T19:41:00Z"));

assert.strictEqual(formatPostTime(null), "unknown");
assert.notStrictEqual(formatPostTime("2026-07-05T19:41:00Z"), "unknown");

const nowMs = Date.parse("2026-07-06T12:00:00Z");
const dealsByAge = [
  { thread_id: "fresh", posted_time: "2026-07-06T11:30:00Z" },
  { thread_id: "four-hours", posted_time: "2026-07-06T08:00:00Z" },
  { thread_id: "eight-hours", posted_time: "2026-07-06T04:00:00Z" },
  { thread_id: "eleven-hours", posted_time: "2026-07-06T01:00:00Z" },
  { thread_id: "one-day", posted_time: "2026-07-05T13:00:00Z" },
  { thread_id: "two-days", posted_time: "2026-07-04T12:00:00Z" },
  { thread_id: "eight-days", posted_time: "2026-06-28T12:00:00Z" },
  { thread_id: "future", posted_time: "2026-07-06T13:00:00Z" },
  { thread_id: "invalid", posted_time: "not-a-date" },
  { thread_id: "missing" },
];

assert.deepStrictEqual(
  filterDealsByPostedWindow(dealsByAge, "3h", nowMs).map((deal) => deal.thread_id),
  ["fresh"],
);

assert.deepStrictEqual(
  filterDealsByPostedWindow(dealsByAge, "6h", nowMs).map((deal) => deal.thread_id),
  ["fresh", "four-hours"],
);

assert.deepStrictEqual(
  filterDealsByPostedWindow(dealsByAge, "9h", nowMs).map((deal) => deal.thread_id),
  ["fresh", "four-hours", "eight-hours"],
);

assert.deepStrictEqual(
  filterDealsByPostedWindow(dealsByAge, "12h", nowMs).map((deal) => deal.thread_id),
  ["fresh", "four-hours", "eight-hours", "eleven-hours"],
);

assert.deepStrictEqual(
  filterDealsByPostedWindow(dealsByAge, "24h", nowMs).map((deal) => deal.thread_id),
  ["fresh", "four-hours", "eight-hours", "eleven-hours", "one-day"],
);

assert.deepStrictEqual(
  filterDealsByPostedWindow(dealsByAge, "unknown-window", nowMs).map((deal) => deal.thread_id),
  ["fresh", "four-hours", "eight-hours", "eleven-hours"],
);

assert.deepStrictEqual(
  filterDealsByPostedWindow(dealsByAge, undefined, nowMs).map((deal) => deal.thread_id),
  ["fresh", "four-hours", "eight-hours", "eleven-hours"],
);

assert.strictEqual(formatDiscount(49.4), "-49%");
assert.strictEqual(formatDiscount(null), "");
for (const [value, expected] of [
  [0.1, ""], [0.49, ""], [0.5, "-1%"], [99.4, "-99%"], [99.6, "-100%"], [100, "-100%"],
  [undefined, ""], [0, ""], [-0.1, ""], [-50, ""], [NaN, ""],
]) {
  assert.strictEqual(formatDiscount(value), expected, `discount ${value} follows the whole-percent badge boundary`);
}
assert.strictEqual(formatDelta(2), "+2");
assert.strictEqual(formatDelta(-1), "-1");
assert.deepStrictEqual(classifyPrice("$56"), { kind: "price", label: "Price", value: "$56" });
assert.deepStrictEqual(classifyPrice("from $10.20"), {
  kind: "price",
  label: "Price",
  value: "from $10.20",
});
assert.deepStrictEqual(classifyPrice("5 for $15"), {
  kind: "price",
  label: "Price",
  value: "5 for $15",
});
assert.deepStrictEqual(classifyPrice("Extra 10% Off"), {
  kind: "offer",
  label: "Offer",
  value: "Extra 10% Off",
});
["$10 off", "$10off", "$ 10.50 OFF", "Save $10"].forEach((value) => {
  assert.deepStrictEqual(classifyPrice(value), { kind: "offer", label: "Offer", value });
});
assert.deepStrictEqual(classifyPrice("$10 after $5 rebate"), {
  kind: "price",
  label: "Price",
  value: "$10 after $5 rebate",
});
assert.deepStrictEqual(classifyPrice("Free w/ $30+ Purchase"), {
  kind: "offer",
  label: "Offer",
  value: "Free w/ $30+ Purchase",
});
assert.deepStrictEqual(classifyPrice(""), {
  kind: "missing",
  label: "Price",
  value: "See deal",
});
assert.strictEqual(
  getDealCondition({ title: "Prime Members: Wireless Mouse", price: "$28" }),
  "Prime Members",
);
assert.strictEqual(
  getDealCondition({
    title: "Harbor Freight 3-Days In-Stores Only: Bucket Offer",
    price: "Free w/ $30+ Purchase",
  }),
  "Harbor Freight 3-Days In-Stores Only; Requires $30+ purchase",
);
assert.strictEqual(
  getDealCondition({ title: "Wireless Mouse w/ Light", price: "$28" }),
  "",
);
assert.strictEqual(
  getDealCondition({ title: "Select Home Depot Stores: 52-Pc Tool Kit", price: "$11" }),
  "Select Home Depot Stores",
);
assert.strictEqual(
  renderVelocityHeat("inferno"),
  '<span class="badge-heat badge-inferno" aria-label="Inferno heat">&#x1F525;&#x1F525; INFERNO</span>',
);
assert.strictEqual(
  renderVelocityHeat("on fire"),
  '<span class="badge-heat badge-on-fire" aria-label="On fire heat">&#x1F525; ON FIRE</span>',
);
assert.strictEqual(
  renderVelocityHeat("blazing"),
  '<span class="badge-heat badge-blazing">BLAZING</span>',
);
assert.strictEqual(
  renderVelocityHeat("surging"),
  '<span class="badge-heat badge-surging">SURGING</span>',
);
assert.strictEqual(
  renderVelocityHeat("hot"),
  '<span class="badge-heat badge-hot">HOT</span>',
);
assert.strictEqual(
  renderVelocityHeat("warming"),
  '<span class="badge-heat badge-warming">WARMING</span>',
);
assert.strictEqual(renderVelocityHeat(null), "");
assert.strictEqual(
  renderDealHeat({ vote_delta: 5, velocity_label: "inferno" }),
  '<span class="badge-heat badge-inferno" aria-label="Inferno heat">&#x1F525;&#x1F525; INFERNO</span>',
);
assert.strictEqual(
  renderDealHeat({ vote_delta: 4, velocity_label: "surging" }),
  '<span class="badge-heat badge-surging">SURGING</span>',
);
assert.strictEqual(
  renderDealHeat({ vote_delta: null, velocity_label: "warming" }),
  '<span class="badge-heat badge-warming">WARMING</span>',
);

const tallyDelta = renderTallyDelta({ vote_delta: 2 });
assert.ok(tallyDelta.includes('aria-label="+2 tallies since last count"'));
assert.ok(tallyDelta.includes('<span class="ticket-rate-value" aria-hidden="true">+2</span>'));
assert.ok(tallyDelta.includes('<span class="ticket-rate-caption" aria-hidden="true">since last count</span>'));
assert.ok(renderTallyDelta({ vote_delta: 2, recent_velocity: 12.06 }).includes("/hr") === false);
assert.ok(renderTallyDelta({ vote_delta: null }).includes('class="ticket-rate-pending"'));
assert.ok(renderTallyDelta({ vote_delta: null }).includes("pending next count"));

const browserSource = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
assert.ok(!browserSource.includes("?."), "TV browser bundle must not use optional chaining");
assert.ok(!browserSource.includes("??"), "TV browser bundle must not use nullish coalescing");
assert.ok(!/\d_\d/.test(browserSource), "TV browser bundle must not use numeric separators");

const workerSource = fs.readFileSync(path.join(__dirname, "../public/service-worker.js"), "utf8");
assert.ok(workerSource.includes('self.addEventListener("push"'));
assert.ok(workerSource.includes('self.addEventListener("notificationclick"'));
assert.ok(workerSource.includes("clients.openWindow(url)"));
assert.ok(workerSource.includes('badge: "/icons/notification-badge.png"'));
assert.ok(workerSource.includes('payload.title || "Order Up!"'));

const htmlSource = fs.readFileSync(path.join(__dirname, "../src/index.html"), "utf8");
assert.match(htmlSource, />\s*Deal Bell\s*</);
assert.ok(htmlSource.includes('id="notification-title">Choose when the bell rings'));
assert.match(htmlSource, /id="velocity-settings-button"[^>]*aria-label="Velocity settings"/);
assert.match(htmlSource, /id="notification-panel"/);
assert.ok(htmlSource.includes("Velocity thresholds"));
assert.ok(htmlSource.includes("per 10 minutes"));
assert.ok(htmlSource.includes("Get one notification when a deal first reaches any heat level you select."));
assert.equal(htmlSource.includes(">Alerts<"), false);
assert.equal(htmlSource.includes("Ticket alerts"), false);

const notificationsSource = fs.readFileSync(path.join(__dirname, "../public/notifications.js"), "utf8");
assert.ok(notificationsSource.includes("Notification.requestPermission()"));
assert.ok(notificationsSource.includes("applicationServerKey"));
assert.ok(notificationsSource.includes("Select at least one heat level first."));
assert.ok(notificationsSource.includes("Deal Bell change pending"));
assert.ok(notificationsSource.includes("Deal Bell is on for this device."));

console.log("app helper tests passed");
