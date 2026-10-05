import assert from "node:assert/strict";
import fs from "node:fs";
import {
  ALLOWED_THRESHOLDS,
  classifyPushError,
  deliveriesForTransitions,
  enteredHigherHeat,
  isJsonbCompatibleText,
  matchingRadarRuleCount,
  MAX_PUSH_PAYLOAD_BYTES,
  normalizeThresholds,
  notificationPayload,
  payloadByteLength,
  PUSH_DELIVERY_OPTIONS,
  processNotificationSnapshot,
  remoteRuleMatchesDeal,
  validateRemoteRadarEnvelope,
  validNotificationSnapshot,
} from "../../supabase/functions/notifications/logic.mjs";

assert.deepEqual(ALLOWED_THRESHOLDS, ["warming", "hot", "surging", "blazing", "on fire", "inferno"]);
assert.deepEqual(
  PUSH_DELIVERY_OPTIONS,
  { TTL: 24 * 60 * 60, urgency: "high" },
  "Android delivery requests immediate delivery and one-day retention for Doze",
);
assert.deepEqual(normalizeThresholds(["inferno", "bogus", "warming", "inferno"]), ["warming", "inferno"]);
assert.deepEqual(normalizeThresholds(null), []);

for (const scraped_at of [
  "0001-01-01T00:00:00Z", "9999-12-31T23:59:59Z", "2024-02-29T12:00:00.123456789Z",
  "2026-10-03T12:00:00+00:00", "2026-10-03T13:00:00.123456+01:00", "2026-10-03T07:00:00.1-05:00",
]) {
  assert.equal(validNotificationSnapshot({ scraped_at, deals: [{}] }), true, scraped_at);
}
for (const scraped_at of [
  "2026-02-29T12:00:00Z", "2026-02-30T12:00:00+00:00", "2026-07-18T24:00:00Z",
  "0000-01-01T00:00:00Z", "0001-01-01T00:00:00+01:00", "9999-12-31T23:59:59-01:00",
  "not-time", 1, null, true, { toString: "date" },
]) {
  assert.equal(validNotificationSnapshot({ scraped_at, deals: [] }), false, JSON.stringify(scraped_at));
}
for (const deal of [null, [], false, 0, "deal"]) {
  assert.equal(validNotificationSnapshot({ scraped_at: "2026-10-03T12:00:00Z", deals: [deal] }), false);
}
for (const field of ["thread_id", "velocity_label", "title", "store", "price", "url", "image_url"]) {
  for (const value of [{}, [], { toString: 1 }, { valueOf: 1 }]) {
    assert.equal(validNotificationSnapshot({ scraped_at: "2026-10-03T12:00:00Z", deals: [{}, { [field]: value }] }),
      false, `${field} cannot contain an object or array`);
  }
  for (const value of [undefined, null, "", "Café \u{1f6d2}", false, true, 0, 1, 1.5]) {
    assert.equal(validNotificationSnapshot({ scraped_at: "2026-10-03T12:00:00Z", deals: [{ [field]: value }] }),
      true, `${field} preserves existing missing, null and primitive compatibility`);
  }
}
assert.equal(validNotificationSnapshot({ scraped_at: "2026-10-03T12:00:00Z", deals: [
  { thread_id: "partial", velocity_label: "hot", extra: { toString: 1 } },
] }), true, "unconsumed extra metadata does not impose a full publication shape");
for (const velocity_label of ["hot\u0000", "hot\uD800", "hot\uDC00"]) {
  assert.equal(validNotificationSnapshot({ scraped_at: "2026-10-03T12:00:00Z", deals: [
    { thread_id: "valid", velocity_label: "hot" }, { thread_id: "invalid-heat", velocity_label },
  ] }), false, "malformed persisted heat rejects the complete request before processing neighbors");
}

const sanitizedPayload = notificationPayload({
  thread_id: "pair-\u{1f600}", velocity_label: "hot", title: "raw\u0000\uD800title\uDC00 \u{1f600} \uFFFD",
  store: "Store\u0000", price: "$10\uD800", url: "https://slickdeals.net/raw\uD800path", image_url: "image\uDC00",
}, { source: "both", matched_rule_count: 2 });
assert.equal(sanitizedPayload.title, "HOT: raw\uFFFD\uFFFDtitle\uFFFD \u{1f600} \uFFFD");
assert.equal(sanitizedPayload.body, "Store\uFFFD · $10\uFFFD");
assert.equal(sanitizedPayload.url, "https://slickdeals.net/raw\uFFFDpath");
assert.equal(sanitizedPayload.icon, "image\uFFFD");
assert.equal(sanitizedPayload.tag, "pair-\u{1f600}:hot");
assert.equal(sanitizedPayload.source, "both");
assert.equal(sanitizedPayload.matched_rule_count, 2);
assert.ok(Object.values(sanitizedPayload).every((value) => typeof value !== "string" || isJsonbCompatibleText(value)));
assert.ok(payloadByteLength(sanitizedPayload) <= MAX_PUSH_PAYLOAD_BYTES);
const primitivePayload = notificationPayload({ thread_id: 12, velocity_label: "hot", title: 2, url: 3, image_url: true });
assert.equal(primitivePayload.title, "HOT: 2");
assert.equal(primitivePayload.tag, "12:hot");
assert.equal(primitivePayload.url, 3);
assert.equal(primitivePayload.icon, true);
for (const [message, expected] of [
  ["x".repeat(999) + "\u{1f600}", "x".repeat(999)],
  ["x".repeat(998) + "\u{1f600}", "x".repeat(998) + "\u{1f600}"],
  ["raw\u0000\uD800error\uDC00", "raw\uFFFD\uFFFDerror\uFFFD"],
  ["Café \u{1f600} \uFFFD error", "Café \u{1f600} \uFFFD error"],
]) {
  const result = classifyPushError(new Error(message));
  assert.equal(result.errorMessage, expected);
  assert.ok(result.errorMessage.length <= 1000);
  assert.equal(isJsonbCompatibleText(result.errorMessage), true);
  assert.equal(result.status, "failed_transient");
  assert.equal(result.retry, true);
  assert.equal(result.deleteSubscription, false);
}
for (const [statusCode, errorMessage, deleteSubscription] of [
  [404, "endpoint_invalid", true], [410, "endpoint_invalid", true], [413, "payload_too_large", false],
]) {
  assert.deepEqual(classifyPushError({ statusCode, message: "unused\u0000\uD800" }), {
    status: "failed_permanent", errorMessage, deleteSubscription, retry: false,
  });
}

for (const threshold of ALLOWED_THRESHOLDS) {
  assert.equal(enteredHigherHeat(undefined, threshold), true, `first observation at ${threshold} notifies`);
}
assert.equal(enteredHigherHeat(undefined, null), false, "first observation without heat is silent");
assert.equal(enteredHigherHeat(null, "warming"), true);
assert.equal(enteredHigherHeat("warming", "hot"), true);
assert.equal(enteredHigherHeat("warming", "inferno"), true, "skips notify only the observed heat");
assert.equal(enteredHigherHeat("hot", "hot"), false);
assert.equal(enteredHigherHeat("inferno", "hot"), false, "downward movement does not notify");
assert.equal(enteredHigherHeat("hot", null), false);

const radarParity = JSON.parse(fs.readFileSync(new URL("fixtures/deal-radar-parity.json", import.meta.url), "utf8"));
for (const fixture of radarParity.matchCases) {
  assert.deepEqual(radarParity.remoteEnvelope.rules.map((rule) => remoteRuleMatchesDeal(rule, fixture.deal)),
    fixture.contentMatches, fixture.name);
  assert.equal(matchingRadarRuleCount(fixture.deal, radarParity.remoteEnvelope),
    fixture.notificationMatches.filter(Boolean).length, fixture.name);
  const deal = { ...fixture.deal, thread_id: "parity-deal", url: "/parity", image_url: null };
  const subscriptions = radarParity.remoteEnvelope.rules.map((rule, index) => ({
    id: "parity-" + index, thresholds: ["hot", "inferno"], radar_rules: { version: 1, rules: [rule] },
  }));
  const expected = subscriptions.flatMap((subscription, index) => {
    const broad = subscription.thresholds.includes(deal.velocity_label);
    const count = fixture.notificationMatches[index] ? 1 : 0;
    if (!broad && !count) return [];
    return [{ subscription_id: subscription.id, thread_id: deal.thread_id, velocity_label: deal.velocity_label,
      payload: notificationPayload(deal, { source: broad && count ? "both" : count ? "radar" : "threshold", matched_rule_count: count }),
      status: "pending", attempts: 0 }];
  });
  assert.deepEqual(deliveriesForTransitions([deal], subscriptions), expected, fixture.name);
}

const fanoutRules = Array.from({ length: 5 }, (_value, index) => ({
  id: `${index + 1}0000000-0000-4000-8000-000000000000`, keywords: ["deal"], stores: [], excludeTerms: [],
  maxSimplePriceCents: null, minDiscountTenths: null, notifyAt: ["hot"],
}));
const fanoutSubscriptions = Array.from({ length: 100 }, (_value, index) => ({
  id: "subscription-" + index, thresholds: [],
  radar_rules: validateRemoteRadarEnvelope({ version: 1, rules: fanoutRules }),
}));
const fanoutDeals = Array.from({ length: 200 }, (_value, index) => ({
  thread_id: "deal-" + index, title: "Synthetic deal " + index, store: "Example", price: "$10",
  discount_percentage: 25, velocity_label: "hot", url: "/deal/" + index, image_url: null,
}));
const nativeNormalize = String.prototype.normalize;
const nativeStringify = JSON.stringify;
let normalizationCalls = 0;
let serializationCalls = 0;
let fanout;
try {
  String.prototype.normalize = function (...args) {
    normalizationCalls += 1;
    return nativeNormalize.apply(this, args);
  };
  JSON.stringify = function (...args) {
    serializationCalls += 1;
    return nativeStringify.apply(this, args);
  };
  fanout = deliveriesForTransitions(fanoutDeals, fanoutSubscriptions);
} finally {
  String.prototype.normalize = nativeNormalize;
  JSON.stringify = nativeStringify;
}
assert.equal(fanout.length, 20000);
assert.ok(normalizationCalls <= 2000, "text preparation must be bounded by input deals and rules, not recipient-rule comparisons");
assert.ok(serializationCalls <= 400, "identical per-deal payloads must not be serialized once per recipient");
assert.equal(new Set(fanout.map((delivery) => delivery.payload)).size, fanout.length,
  "every delivery retains an independently mutable payload");
assert.deepEqual(fanout.slice(0, 3).map(deliveryKey), ["subscription-0:deal-0:hot", "subscription-1:deal-0:hot", "subscription-2:deal-0:hot"]);
assert.equal(deliveryKey(fanout[100]), "subscription-0:deal-1:hot", "deal-first recipient order is preserved");
fanout[0].payload.title = "Changed by one recipient";
assert.equal(fanout[1].payload.title, "HOT: Synthetic deal 0");

const unicodeDeal = { ...fanoutDeals[0], title: "Café deal " + "🧑‍💻 CAFE\u0301　電器 ".repeat(200) };
const variantSubscriptions = [];
const expectedVariants = [];
for (const source of ["threshold", "radar", "both"]) {
  for (const count of source === "threshold" ? [0] : [1, 2, 3, 4, 5]) {
    variantSubscriptions.push({ id: source + count, thresholds: source === "radar" ? [] : ["hot"],
      radar_rules: validateRemoteRadarEnvelope({ version: 1, rules: fanoutRules.slice(0, count) }) });
    expectedVariants.push(notificationPayload(unicodeDeal, { source, matched_rule_count: count }));
  }
}
const variantDeliveries = deliveriesForTransitions([unicodeDeal], variantSubscriptions);
assert.deepEqual(variantDeliveries.map((delivery) => delivery.payload), expectedVariants,
  "large Unicode payload fallback retains each source/count variant");
assert.ok(variantDeliveries.every((delivery) => payloadByteLength(delivery.payload) <= MAX_PUSH_PAYLOAD_BYTES));
assert.equal(new Set(variantDeliveries.map((delivery) => delivery.payload)).size, variantDeliveries.length);

const mutableRule = { ...fanoutRules[0], keywords: ["café"], stores: ["Example"], maxSimplePriceCents: 1000, minDiscountTenths: 200 };
const mutableDeal = { ...fanoutDeals[0], title: "CAFE\u0301 deal" };
const mutableSubscriptions = [{ id: "mutable", thresholds: [], radar_rules: { version: 1, rules: [mutableRule] } }];
assert.equal(deliveriesForTransitions([mutableDeal], mutableSubscriptions).length, 1);
mutableDeal.price = "$11";
assert.equal(deliveriesForTransitions([mutableDeal], mutableSubscriptions).length, 0, "prices are freshly parsed each call");
mutableRule.maxSimplePriceCents = 1100;
mutableDeal.title = "Camera bundle";
assert.equal(deliveriesForTransitions([mutableDeal], mutableSubscriptions).length, 0, "normalized deal text is not retained across calls");
mutableRule.keywords = ["camera"];
mutableDeal.store = "Other Store";
assert.equal(deliveriesForTransitions([mutableDeal], mutableSubscriptions).length, 0);
mutableRule.stores = ["other store"];
assert.equal(deliveriesForTransitions([mutableDeal], mutableSubscriptions).length, 1, "rule criteria are freshly prepared each call");
mutableRule.excludeTerms = ["bundle"];
assert.equal(deliveriesForTransitions([mutableDeal], mutableSubscriptions).length, 0);
mutableRule.excludeTerms = [];
mutableDeal.discount_percentage = 10;
assert.equal(deliveriesForTransitions([mutableDeal], mutableSubscriptions).length, 0);
mutableRule.minDiscountTenths = 100;
mutableDeal.velocity_label = "blazing";
assert.equal(deliveriesForTransitions([mutableDeal], mutableSubscriptions).length, 0);
mutableRule.notifyAt = ["blazing"];
mutableSubscriptions[0].thresholds = ["blazing"];
const changedDelivery = deliveriesForTransitions([mutableDeal], mutableSubscriptions)[0];
assert.equal(changedDelivery.payload.title, "BLAZING: Camera bundle");
assert.equal(changedDelivery.payload.source, "both");
assert.equal(changedDelivery.payload.matched_rule_count, 1);

const uninterestedDeal = { ...fanoutDeals[0], title: "Café" + "🛒".repeat(4096), store: "Unique shop" };
const uninterestedSubscription = {
  id: "uninterested", thresholds: [],
  radar_rules: { version: 1, rules: [{ ...fanoutRules[0], notifyAt: ["inferno"] }] },
};
let uninterestedTextPreparations = 0;
let broadOnlyDelivery;
try {
  String.prototype.normalize = function (...args) {
    if (String(this) === uninterestedDeal.title || String(this) === uninterestedDeal.store) uninterestedTextPreparations += 1;
    return nativeNormalize.apply(this, args);
  };
  assert.deepEqual(deliveriesForTransitions([uninterestedDeal], [uninterestedSubscription]), []);
  broadOnlyDelivery = deliveriesForTransitions([uninterestedDeal], [{ ...uninterestedSubscription, thresholds: ["hot"] }]);
} finally {
  String.prototype.normalize = nativeNormalize;
}
assert.equal(uninterestedTextPreparations, 0, "inactive rule heat levels do not normalize deal content");
assert.deepEqual(broadOnlyDelivery[0].payload, notificationPayload(uninterestedDeal), "broad alerts retain their bounded payload");

const migrationSource = fs.readFileSync(
  new URL("../../supabase/migrations/202607190002_durable_notification_outbox.sql", import.meta.url),
  "utf8",
);
const payloadColumnOffset = migrationSource.indexOf("add column if not exists payload jsonb not null default");
const legacyRpcOffset = migrationSource.indexOf("create or replace function public.claim_notification_delivery(");
const dropDefaultOffset = migrationSource.indexOf("alter column payload drop default");
assert.ok(payloadColumnOffset >= 0, "payload is valid and non-null from its first schema statement");
assert.ok(legacyRpcOffset > payloadColumnOffset, "the bridge default exists before replacing the legacy RPC");
assert.ok(dropDefaultOffset > legacyRpcOffset, "the bridge default remains until producers explicitly store payloads");

function deliveryKey(delivery) {
  return `${delivery.subscription_id}:${delivery.thread_id}:${delivery.velocity_label}`;
}

class FakeOutbox {
  constructor(subscriptions) {
    this.subscriptions = subscriptions;
    this.heat = new Map();
    this.deliveries = new Map();
    this.enqueueFailureAfter = null;
    this.sendResults = [];
    this.sendErrors = [];
    this.attemptedPayloads = [];
  }

  async loadHeatState(threadIds) {
    return threadIds.flatMap((threadId) => this.heat.has(threadId)
      ? [{ thread_id: threadId, velocity_label: this.heat.get(threadId) }]
      : []);
  }

  async loadActiveSubscriptions() {
    return this.subscriptions;
  }

  async enqueueDeliveries(deliveries) {
    let processed = 0;
    for (const delivery of deliveries) {
      const key = deliveryKey(delivery);
      if (!this.deliveries.has(key)) this.deliveries.set(key, { ...delivery });
      processed += 1;
      if (this.enqueueFailureAfter === processed) {
        this.enqueueFailureAfter = null;
        throw new Error("injected partial enqueue failure");
      }
    }
  }

  async advanceHeatState(deals) {
    for (const deal of deals) this.heat.set(String(deal.thread_id), String(deal.velocity_label || ""));
  }

  async claimDeliveries() {
    const claimed = [];
    for (const delivery of this.deliveries.values()) {
      if (delivery.status !== "pending" && delivery.status !== "failed_transient") continue;
      delivery.status = "processing";
      claimed.push({ ...delivery });
    }
    return claimed;
  }

  async sendDelivery(delivery) {
    this.attemptedPayloads.push(structuredClone(delivery.payload));
    if (this.sendErrors.length) {
      const error = this.sendErrors.shift();
      if (error) throw error;
    }
    const succeeded = this.sendResults.length ? this.sendResults.shift() : true;
    this.deliveries.get(deliveryKey(delivery)).status = succeeded ? "accepted" : "failed_transient";
    return succeeded;
  }
}

const hotSnapshot = {
  scraped_at: "2026-07-19T12:00:00Z",
  deals: [{
    thread_id: "deal-1",
    velocity_label: "hot",
    title: "Replay-safe deal",
    store: "Example Store",
    price: "$10",
    url: "/deal-1",
  }],
};
const replayStore = new FakeOutbox([
  { id: "subscription-1", thresholds: ["hot"] },
  { id: "subscription-2", thresholds: ["hot"] },
]);
replayStore.enqueueFailureAfter = 1;
await assert.rejects(
  processNotificationSnapshot(hotSnapshot, replayStore),
  /injected partial enqueue failure/,
);
assert.equal(replayStore.heat.has("deal-1"), false, "heat does not advance past a partial enqueue");
assert.equal(replayStore.deliveries.size, 1, "completed enqueue work remains durable");

const replayResult = await processNotificationSnapshot(hotSnapshot, replayStore);
assert.equal(replayStore.heat.get("deal-1"), "hot");
assert.equal(replayStore.deliveries.size, 2, "replay idempotently fills in every recipient");
assert.deepEqual(replayResult, { queued: 2, sent: 2, failed: 0 });

const retryStore = new FakeOutbox([
  { id: "subscription-1", thresholds: ["hot", "blazing"] },
]);
retryStore.sendResults.push(false);
assert.deepEqual(
  await processNotificationSnapshot(hotSnapshot, retryStore),
  { queued: 1, sent: 0, failed: 1 },
);
retryStore.attemptedPayloads.length = 0;

const blazingSnapshot = {
  scraped_at: "2026-07-19T12:10:00Z",
  deals: [{
    thread_id: "deal-1",
    velocity_label: "blazing",
    title: "Deal after heat changed",
    url: "/deal-1-now-blazing",
  }],
};
assert.deepEqual(
  await processNotificationSnapshot(blazingSnapshot, retryStore),
  { queued: 1, sent: 2, failed: 0 },
);
assert.deepEqual(
  retryStore.attemptedPayloads.map(({ title, url }) => ({ title, url })),
  [
    { title: "HOT: Replay-safe deal", url: "/deal-1" },
    { title: "BLAZING: Deal after heat changed", url: "/deal-1-now-blazing" },
  ],
  "the hot retry uses its durable payload even though the current deal is blazing",
);

const drainStore = new FakeOutbox([
  { id: "failing-subscription", thresholds: ["hot"] },
  { id: "later-subscription", thresholds: ["hot"] },
]);
drainStore.sendErrors.push(new Error("injected delivery database error"));
await assert.rejects(
  processNotificationSnapshot(hotSnapshot, drainStore),
  (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /1 notification delivery error/);
    assert.match(error.errors[0].message, /injected delivery database error/);
    return true;
  },
);
assert.equal(drainStore.attemptedPayloads.length, 2, "a row error does not skip later claimed work");
assert.equal(
  drainStore.deliveries.get("failing-subscription:deal-1:hot").status,
  "processing",
  "the failed row remains leased for stale-claim recovery",
);
assert.equal(
  drainStore.deliveries.get("later-subscription:deal-1:hot").status,
  "accepted",
  "later claimed work is finalized before the aggregate error is surfaced",
);

console.log("notification logic tests passed");
