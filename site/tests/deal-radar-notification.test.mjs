import assert from "node:assert/strict";
import fs from "node:fs";
import {
  classifyPushError,
  deliveriesForTransitions,
  MAX_PUSH_PAYLOAD_BYTES,
  MAX_SUBSCRIBE_REQUEST_BYTES,
  isJsonbCompatibleText,
  jsonbTextByteLength,
  notificationPayload,
  payloadByteLength,
  processNotificationSnapshot,
  readBoundedJsonRequest,
  validateRemoteRadarEnvelope,
} from "../../supabase/functions/notifications/logic.mjs";

const RULE_ID = "11111111-1111-4111-8111-111111111111";

function rule(overrides = {}) {
  return {
    id: overrides.id || RULE_ID,
    keywords: overrides.keywords || ["laptop"],
    stores: overrides.stores || [],
    excludeTerms: overrides.excludeTerms || [],
    maxSimplePriceCents: Object.prototype.hasOwnProperty.call(overrides, "maxSimplePriceCents")
      ? overrides.maxSimplePriceCents : null,
    minDiscountTenths: Object.prototype.hasOwnProperty.call(overrides, "minDiscountTenths")
      ? overrides.minDiscountTenths : null,
    notifyAt: overrides.notifyAt || ["hot"],
  };
}

function subscription(overrides = {}) {
  return {
    id: overrides.id || "subscription-1",
    thresholds: overrides.thresholds || [],
    radar_rules: validateRemoteRadarEnvelope({ version: 1, rules: overrides.rules || [rule()] }),
  };
}

function deal(overrides = {}) {
  return {
    thread_id: overrides.thread_id || "deal-1",
    velocity_label: overrides.velocity_label || "hot",
    title: overrides.title || "Laptop deal",
    store: overrides.store || "Example Store",
    price: Object.prototype.hasOwnProperty.call(overrides, "price") ? overrides.price : "$99.99",
    discount_percentage: Object.prototype.hasOwnProperty.call(overrides, "discount_percentage")
      ? overrides.discount_percentage : 25,
    url: overrides.url || "/deal-1",
    image_url: overrides.image_url || "/image.png",
  };
}

function deliveryKey(delivery) {
  return `${delivery.subscription_id}:${delivery.thread_id}:${delivery.velocity_label}`;
}

class RadarOutbox {
  constructor(subscriptions) {
    this.subscriptions = subscriptions;
    this.heat = new Map();
    this.deliveries = new Map();
    this.subscriptionLoads = 0;
  }

  async loadHeatState(ids) {
    return ids.flatMap((id) => this.heat.has(id)
      ? [{ thread_id: id, velocity_label: this.heat.get(id) }]
      : []);
  }

  async loadActiveSubscriptions() {
    this.subscriptionLoads += 1;
    return this.subscriptions;
  }

  async enqueueDeliveries(deliveries) {
    deliveries.forEach((delivery) => {
      const key = deliveryKey(delivery);
      if (!this.deliveries.has(key)) this.deliveries.set(key, structuredClone(delivery));
    });
  }

  async advanceHeatState(deals) {
    deals.forEach((item) => this.heat.set(String(item.thread_id), String(item.velocity_label || "")));
  }

  async claimDeliveries() {
    const rows = [];
    this.deliveries.forEach((delivery) => {
      if (delivery.status !== "pending" && delivery.status !== "failed_transient") return;
      delivery.status = "processing";
      rows.push(structuredClone(delivery));
    });
    return rows;
  }

  async sendDelivery(delivery) {
    this.deliveries.get(deliveryKey(delivery)).status = "accepted";
    return true;
  }
}

const activeBeforeFirstObservation = new RadarOutbox([subscription()]);
assert.deepEqual(
  await processNotificationSnapshot({ scraped_at: "2026-08-09T00:00:00Z", deals: [deal()] }, activeBeforeFirstObservation),
  { queued: 1, sent: 1, failed: 0 },
  "a rule active before a deal's first global observation alerts at its selected current heat",
);
assert.equal(activeBeforeFirstObservation.deliveries.size, 1);
assert.deepEqual(
  await processNotificationSnapshot({ scraped_at: "2026-08-09T00:10:00Z", deals: [deal()] }, activeBeforeFirstObservation),
  { queued: 0, sent: 0, failed: 0 },
  "same-heat replay remains silent",
);

const enabledAfterObservation = new RadarOutbox([]);
await processNotificationSnapshot({ scraped_at: "2026-08-09T00:00:00Z", deals: [deal()] }, enabledAfterObservation);
enabledAfterObservation.subscriptions = [subscription({ rules: [rule({ notifyAt: ["hot", "inferno"] })] })];
assert.deepEqual(
  await processNotificationSnapshot({ scraped_at: "2026-08-09T00:10:00Z", deals: [deal()] }, enabledAfterObservation),
  { queued: 0, sent: 0, failed: 0 },
  "enabling a rule after the current heat was recorded is not retroactive",
);
assert.deepEqual(
  await processNotificationSnapshot({
    scraped_at: "2026-08-09T00:20:00Z",
    deals: [deal({ velocity_label: "inferno" })],
  }, enabledAfterObservation),
  { queued: 1, sent: 1, failed: 0 },
  "a later observed selected higher heat creates its own delivery",
);

const skippedSelectedHeat = new RadarOutbox([subscription({ rules: [rule({ notifyAt: ["hot"] })] })]);
skippedSelectedHeat.heat.set("deal-1", "warming");
assert.deepEqual(
  await processNotificationSnapshot({
    scraped_at: "2026-08-09T00:20:00Z",
    deals: [deal({ velocity_label: "inferno" })],
  }, skippedSelectedHeat),
  { queued: 0, sent: 0, failed: 0 },
  "an unobserved selected intermediate heat is never synthesized",
);

const combined = deliveriesForTransitions([deal()], [subscription({
  thresholds: ["hot"],
  rules: [
    rule(),
    rule({ id: "22222222-2222-4222-8222-222222222222", keywords: ["deal"] }),
  ],
})]);
assert.equal(combined.length, 1, "broad and several Radar reasons deduplicate to one durable row");
assert.equal(combined[0].payload.source, "both");
assert.equal(combined[0].payload.matched_rule_count, 2);
assert.deepEqual(
  Object.keys(combined[0].payload).sort(),
  ["body", "icon", "matched_rule_count", "source", "tag", "title", "url"],
  "durable payload exposes only the notification shape and generic aggregate metadata",
);
assert.equal(JSON.stringify(combined[0].payload).includes(RULE_ID), false, "rule IDs never enter payloads");

const broadOnly = deliveriesForTransitions([deal()], [{
  id: "broad-only",
  thresholds: ["hot"],
  radar_rules: { version: 1, rules: [] },
}]);
assert.equal(broadOnly.length, 1);
assert.equal(broadOnly[0].payload.source, "threshold");
assert.equal(broadOnly[0].payload.matched_rule_count, 0);

const radarOnly = deliveriesForTransitions([deal()], [subscription()]);
assert.equal(radarOnly[0].payload.source, "radar");
assert.equal(radarOnly[0].payload.matched_rule_count, 1);

const oversizedDeal = deal({
  title: "x".repeat(5000),
  url: "/" + "u".repeat(5000),
  image_url: "/" + "i".repeat(5000),
  thread_id: "t".repeat(5000),
});
const boundedPayload = notificationPayload(oversizedDeal, { source: "radar", matched_rule_count: 1 });
assert.ok(payloadByteLength(boundedPayload) <= MAX_PUSH_PAYLOAD_BYTES);
assert.equal(boundedPayload.title, "HOT: Order Up!");
assert.equal(boundedPayload.body, "Keep Tabs found a match.");
assert.equal(boundedPayload.url, "/");
assert.equal(boundedPayload.icon, "/icons/app-icon-192.png");
assert.equal(boundedPayload.tag, "deal-alert:hot");

const unicodeDeal = deal({
  title: "Café \u{1f6d2} laptop",
  store: "店",
  thread_id: "\u{1f6d2}".repeat(128),
  url: "https://slickdeals.net/f/1",
  image_url: "https://images.example.test/preview?token=" + "x".repeat(5000),
});
for (const source of ["threshold", "radar", "both"]) {
  const metadata = { source, matched_rule_count: 2 };
  const iconFallback = notificationPayload(unicodeDeal, metadata);
  assert.deepEqual(iconFallback, notificationPayload({ ...unicodeDeal, image_url: null }, metadata),
    "an oversized optional icon must not sacrifice valid Unicode deal text, identity, or destination");
  const genericWithIconFallback = notificationPayload({ ...unicodeDeal, title: "\u{1f6d2}".repeat(1000) }, metadata);
  assert.equal(genericWithIconFallback.title, "HOT: Order Up!");
  assert.equal(genericWithIconFallback.body, source === "threshold" ? "Tap to view this deal." : "Keep Tabs found a match.");
  assert.equal(genericWithIconFallback.icon, "/icons/app-icon-192.png");
  assert.equal(genericWithIconFallback.url, unicodeDeal.url);
  assert.equal(genericWithIconFallback.tag, `${unicodeDeal.thread_id}:hot`);
  assert.equal(genericWithIconFallback.source, source);
  assert.equal(genericWithIconFallback.matched_rule_count, 2);
  assert.ok(payloadByteLength(iconFallback) <= MAX_PUSH_PAYLOAD_BYTES);
  assert.ok(payloadByteLength(genericWithIconFallback) <= MAX_PUSH_PAYLOAD_BYTES);
}
const smallIconGeneric = notificationPayload({ ...unicodeDeal, title: "x".repeat(5000), image_url: "/small-icon.png" });
assert.equal(smallIconGeneric.icon, "/small-icon.png", "an existing fitting generic payload keeps its original icon");
assert.equal(smallIconGeneric.url, unicodeDeal.url);
assert.equal(smallIconGeneric.tag, `${unicodeDeal.thread_id}:hot`);

const byteBoundaryDeal = { ...unicodeDeal, title: "Café \u{1f6d2} \"", image_url: null };
const boundaryMetadata = { source: "both", matched_rule_count: 2 };
const remainingBytes = MAX_PUSH_PAYLOAD_BYTES - payloadByteLength(notificationPayload(byteBoundaryDeal, boundaryMetadata));
byteBoundaryDeal.title += "x".repeat(remainingBytes);
const exactBytePayload = notificationPayload(byteBoundaryDeal, boundaryMetadata);
assert.equal(payloadByteLength(exactBytePayload), MAX_PUSH_PAYLOAD_BYTES);
assert.equal(Buffer.byteLength(JSON.stringify(exactBytePayload), "utf8"), MAX_PUSH_PAYLOAD_BYTES);
assert.equal(exactBytePayload.title, `HOT: ${byteBoundaryDeal.title}`, "the exact byte boundary preserves complete Unicode text");
const overBytePayload = notificationPayload({ ...byteBoundaryDeal, title: byteBoundaryDeal.title + "x" }, boundaryMetadata);
assert.equal(overBytePayload.title, "HOT: Order Up!");
assert.equal(overBytePayload.url, byteBoundaryDeal.url);
assert.equal(overBytePayload.tag, `${byteBoundaryDeal.thread_id}:hot`);
assert.ok(payloadByteLength(overBytePayload) <= MAX_PUSH_PAYLOAD_BYTES);

assert.deepEqual(classifyPushError({ statusCode: 413, message: "provider detail" }), {
  status: "failed_permanent",
  errorMessage: "payload_too_large",
  deleteSubscription: false,
  retry: false,
});
assert.equal(classifyPushError({ statusCode: 404 }).deleteSubscription, true);
assert.equal(classifyPushError({ statusCode: 410 }).deleteSubscription, true);
assert.equal(classifyPushError({ statusCode: 500, message: "temporary" }).retry, true);

let bodyRead = false;
const declaredTooLarge = await readBoundedJsonRequest({
  headers: new Headers({ "content-length": String(MAX_SUBSCRIBE_REQUEST_BYTES + 1) }),
  async arrayBuffer() { bodyRead = true; return new ArrayBuffer(0); },
});
assert.deepEqual(declaredTooLarge, { ok: false, status: 413, code: "request_too_large" });
assert.equal(bodyRead, false, "oversized Content-Length is rejected before reading or authenticating");

const atBoundary = await readBoundedJsonRequest(new Request("https://example.test", {
  method: "POST",
  body: new Uint8Array(MAX_SUBSCRIBE_REQUEST_BYTES),
}));
assert.equal(atBoundary.status, 400, "the exact byte limit reaches JSON parsing rather than the size rejection");
assert.equal(atBoundary.code, "invalid_json");
const overBoundary = await readBoundedJsonRequest(new Request("https://example.test", {
  method: "POST",
  body: new Uint8Array(MAX_SUBSCRIBE_REQUEST_BYTES + 1),
}));
assert.deepEqual(overBoundary, { ok: false, status: 413, code: "request_too_large" });

const manyRules = Array.from({ length: 5 }, (_, index) => rule({
  id: `${index + 1}0000000-0000-4000-8000-000000000000`,
  keywords: ["deal"],
}));
const syntheticSubscriptions = Array.from({ length: 100 }, (_, index) => subscription({
  id: `subscription-${index}`,
  rules: manyRules,
}));
const syntheticDeals = Array.from({ length: 200 }, (_, index) => deal({
  thread_id: `synthetic-${index}`,
  title: `Synthetic deal ${index}`,
}));
const started = performance.now();
const syntheticDeliveries = deliveriesForTransitions(syntheticDeals, syntheticSubscriptions);
const elapsed = performance.now() - started;
assert.equal(syntheticDeliveries.length, 20000);
assert.ok(elapsed < 2000, `bounded in-memory workload took ${elapsed.toFixed(1)}ms`);
assert.ok(syntheticDeliveries.every((delivery) => payloadByteLength(delivery.payload) <= MAX_PUSH_PAYLOAD_BYTES));
console.log(`deal radar workload: 200 deals x 100 subscriptions x 5 rules -> ${syntheticDeliveries.length} rows in ${elapsed.toFixed(1)}ms`);

function modelsDatabaseRadarConstraint(value) {
  function compatible(candidate) {
    if (typeof candidate === "string") return isJsonbCompatibleText(candidate);
    if (Array.isArray(candidate)) return candidate.every(compatible);
    if (candidate && typeof candidate === "object") return Object.values(candidate).every(compatible);
    return true;
  }
  return Boolean(value && !Array.isArray(value) && typeof value === "object" &&
    Object.prototype.hasOwnProperty.call(value, "version") && value.version === 1 &&
    Object.prototype.hasOwnProperty.call(value, "rules") && Array.isArray(value.rules) &&
    value.rules.length <= 5 && compatible(value) && jsonbTextByteLength(value) <= 8192);
}

const defaultDatabaseEnvelope = { version: 1, rules: [] };
assert.equal(modelsDatabaseRadarConstraint(defaultDatabaseEnvelope), true);
assert.equal(modelsDatabaseRadarConstraint({ version: 1, rules: [rule()] }), true);
assert.equal(modelsDatabaseRadarConstraint({ rules: [] }), false, "missing version cannot satisfy the CHECK");
assert.equal(modelsDatabaseRadarConstraint({ version: 1 }), false, "missing rules cannot satisfy the CHECK");
assert.equal(modelsDatabaseRadarConstraint({ version: "1", rules: [] }), false, "version must be numeric");
assert.equal(modelsDatabaseRadarConstraint({ version: 1, rules: {} }), false, "rules must be an array");
assert.equal(
  modelsDatabaseRadarConstraint({ version: 1, rules: Array.from({ length: 6 }, () => ({})) }),
  false,
  "more than five rules cannot satisfy the CHECK",
);
assert.equal(
  modelsDatabaseRadarConstraint({ version: 1, rules: [], padding: "x".repeat(9000) }),
  false,
  "an oversized row cannot satisfy the CHECK",
);
const exactDatabaseEnvelope = { version: 1, rules: [], padding: "" };
exactDatabaseEnvelope.padding = "x".repeat(8192 - jsonbTextByteLength(exactDatabaseEnvelope));
assert.equal(jsonbTextByteLength(exactDatabaseEnvelope), 8192);
assert.equal(modelsDatabaseRadarConstraint(exactDatabaseEnvelope), true);
const overDatabaseEnvelope = Object.assign({}, exactDatabaseEnvelope, {
  padding: exactDatabaseEnvelope.padding + "x",
});
assert.equal(jsonbTextByteLength(overDatabaseEnvelope), 8193);
assert.equal(modelsDatabaseRadarConstraint(overDatabaseEnvelope), false);
assert.equal(modelsDatabaseRadarConstraint({ version: 1, rules: [], padding: "nul\u0000" }), false);
assert.equal(modelsDatabaseRadarConstraint({ version: 1, rules: [], padding: "high\uD800" }), false);
assert.equal(modelsDatabaseRadarConstraint({ version: 1, rules: [], padding: "low\uDC00" }), false);
assert.equal(modelsDatabaseRadarConstraint({ version: 1, rules: [], padding: "pair\uD83D\uDE00" }), true);

const migration = fs.readFileSync(
  new URL("../../supabase/migrations/202608090001_deal_radar_rules.sql", import.meta.url),
  "utf8",
);
assert.match(migration, /add column if not exists radar_rules jsonb not null/);
assert.match(migration, /default '\{"version":1,"rules":\[\]\}'::jsonb/);
assert.match(migration, /jsonb_array_length\(radar_rules -> 'rules'\) <= 5/);
assert.match(migration, /octet_length\(convert_to\(radar_rules::text, 'UTF8'\)\) <= 8192/);
assert.match(migration, /radar_rules \? 'version'/);
assert.match(migration, /radar_rules \? 'rules'/);
assert.match(migration, /\) is true\s*\n\s*\);/, "the CHECK must reject SQL UNKNOWN for missing required keys");

const edgeSource = fs.readFileSync(
  new URL("../../supabase/functions/notifications/index.ts", import.meta.url),
  "utf8",
);
assert.ok(edgeSource.indexOf("readBoundedJsonRequest(req)") < edgeSource.indexOf("return await subscribe(req, parsed.value)"));
assert.match(edgeSource, /existing\?\.radar_rules \|\| \{ version: 1, rules: \[\] \}/);
assert.match(edgeSource, /select\("id,thresholds,radar_rules,velocity_thresholds"\)/);
assert.equal(edgeSource.includes("console.error(body"), false);
assert.equal(edgeSource.includes("console.log(body"), false);
assert.match(edgeSource, /console\.error\("Could not save push subscription", \{ code: error\.code \}\)/);
assert.equal(edgeSource.includes("details: error.details"), false, "database logs cannot echo private Radar rows");
assert.match(edgeSource, /error\.code === "23514"/);
assert.match(edgeSource, /code: "invalid_radar_rules"/);

console.log("deal radar notification tests passed");
