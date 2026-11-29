import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  DEFAULT_VELOCITY_THRESHOLDS,
  processNotificationSnapshot,
  validateVelocityThresholds,
  velocityObservation,
} from "../../supabase/functions/notifications/logic.mjs";

const custom = { warming: 8, hot: 16, surging: 24, blazing: 32, "on fire": 40, inferno: 48 };
const defaults = { warming: 12, hot: 18, surging: 24, blazing: 30, "on fire": 36, inferno: 42 };
const rule = {
  id: "rule-1", keywords: ["camera"], stores: [], excludeTerms: [],
  maxSimplePriceCents: null, minDiscountTenths: null, notifyAt: ["hot"],
};

function deal(recent, overrides = {}) {
  return {
    thread_id: "deal", title: "Camera", url: "https://slickdeals.net/f/1",
    velocity_label: "hot", recent_velocity: recent, lifetime_velocity: 60, ...overrides,
  };
}

function store(subscriptions) {
  const heat = new Map();
  const deliveries = new Map();
  const attempts = [];
  let failSend = false;
  return {
    heat, deliveries, subscriptions, attempts,
    setFailSend(value) { failSend = value; },
    async loadHeatState(ids) { return ids.flatMap((id) => heat.has(id) ? [heat.get(id)] : []); },
    async loadActiveSubscriptions() { return subscriptions; },
    async enqueueDeliveries(rows) {
      for (const row of rows) {
        const key = [row.subscription_id, row.thread_id, row.velocity_label].join(":");
        if (!deliveries.has(key)) deliveries.set(key, { ...row });
      }
    },
    async advanceHeatState(deals, observedAt) {
      for (const value of deals) heat.set(value.thread_id, {
        thread_id: value.thread_id, velocity_label: value.velocity_label,
        observed_at: observedAt, ...velocityObservation(value),
      });
    },
    async claimDeliveries() {
      return Array.from(deliveries.values()).filter((row) => row.status === "pending" || row.status === "failed_transient");
    },
    async sendDelivery(row) {
      attempts.push(structuredClone(row.payload));
      row.status = failSend ? "failed_transient" : "accepted";
      return !failSend;
    },
  };
}

const snapshot = (minute, value) => ({ scraped_at: `2026-11-29T12:${String(minute).padStart(2, "0")}:00Z`, deals: [value] });

test("velocity threshold validation admits exactly six positive finite ordered values", () => {
  assert.deepEqual(DEFAULT_VELOCITY_THRESHOLDS, defaults);
  assert.deepEqual(validateVelocityThresholds(custom), custom);
  assert.deepEqual(validateVelocityThresholds({ ...custom, warming: 0.5 }), { ...custom, warming: 0.5 });
  for (const invalid of [
    null, [], {}, { ...custom, extra: 1 }, { ...custom, warming: "8" },
    { ...custom, warming: 0 }, { ...custom, warming: -1 }, { ...custom, warming: NaN },
    { ...custom, hot: 8 }, { ...custom, hot: 7 }, { ...custom, inferno: Infinity },
    { ...custom, inferno: Number.MAX_SAFE_INTEGER + 1 },
  ]) assert.throws(() => validateVelocityThresholds(invalid), { code: "invalid_velocity_thresholds" });
});

test("custom crossings notify within one unchanged published heat and combine broad and Keep Tabs", async () => {
  const memory = store([
    { id: "custom", thresholds: ["hot"], velocity_thresholds: custom, radar_rules: { version: 1, rules: [rule] } },
    { id: "default", thresholds: ["warming"], velocity_thresholds: null },
  ]);
  assert.deepEqual(await processNotificationSnapshot(snapshot(0, deal(15)), memory), { queued: 1, sent: 1, failed: 0 });
  assert.equal(memory.deliveries.has("default:deal:warming"), true);
  assert.equal(memory.deliveries.has("custom:deal:hot"), false);
  assert.deepEqual(await processNotificationSnapshot(snapshot(10, deal(16)), memory), { queued: 1, sent: 1, failed: 0 });
  const personalized = memory.deliveries.get("custom:deal:hot");
  assert.equal(personalized.payload.title, "HOT: Camera");
  assert.equal(personalized.payload.source, "both");
  assert.equal(personalized.payload.matched_rule_count, 1);
  assert.equal(memory.heat.get("deal").effective_velocity, 16);
});

test("settings changes compare both observations under current thresholds without retroactive alert", async () => {
  const installation = { id: "custom", thresholds: ["hot"], velocity_thresholds: custom };
  const memory = store([installation]);
  await processNotificationSnapshot(snapshot(0, deal(15)), memory);
  installation.velocity_thresholds = { ...custom, hot: 14 };
  assert.deepEqual(await processNotificationSnapshot(snapshot(10, deal(15)), memory), { queued: 0, sent: 0, failed: 0 });
  await processNotificationSnapshot(snapshot(20, deal(13)), memory);
  assert.deepEqual(await processNotificationSnapshot(snapshot(30, deal(14)), memory), { queued: 1, sent: 1, failed: 0 });
});

test("raw zero and unknown rates override hotter lifetime and published labels", async () => {
  const memory = store([{ id: "custom", thresholds: ["hot", "inferno"], velocity_thresholds: custom }]);
  await processNotificationSnapshot(snapshot(0, deal(0)), memory);
  assert.equal(memory.deliveries.size, 0);
  await processNotificationSnapshot(snapshot(10, deal(null, { lifetime_velocity: null })), memory);
  assert.equal(memory.deliveries.size, 0);
  assert.deepEqual(await processNotificationSnapshot(snapshot(20, deal(null, { lifetime_velocity: 16 })), memory),
    { queued: 1, sent: 1, failed: 0 });
});

test("custom cooling is silent, repeated tiers dedupe, stale clocks do not overwrite and retries keep payload", async () => {
  const memory = store([{ id: "custom", thresholds: ["hot", "surging"], velocity_thresholds: custom }]);
  memory.setFailSend(true);
  assert.deepEqual(await processNotificationSnapshot(snapshot(0, deal(16)), memory), { queued: 1, sent: 0, failed: 1 });
  memory.setFailSend(false);
  assert.deepEqual(await processNotificationSnapshot(snapshot(10, deal(24, { title: "Changed camera" })), memory),
    { queued: 1, sent: 2, failed: 0 });
  assert.equal(memory.attempts[1].title, "HOT: Camera");
  assert.equal(memory.attempts[2].title, "SURGING: Changed camera");
  await processNotificationSnapshot(snapshot(20, deal(15)), memory);
  await processNotificationSnapshot(snapshot(30, deal(16)), memory);
  assert.equal(memory.deliveries.size, 2);
  assert.deepEqual(await processNotificationSnapshot(snapshot(10, deal(48)), memory), { queued: 0, sent: 0, failed: 0 });
  assert.equal(memory.heat.get("deal").effective_velocity, 16);
});

test("legacy label-only observations preserve matching and migrated rows seed custom comparisons", async () => {
  const memory = store([{ id: "custom", thresholds: ["hot"], velocity_thresholds: custom }]);
  memory.heat.set("deal", { thread_id: "deal", velocity_label: "warming", observed_at: snapshot(0, {}).scraped_at });
  assert.deepEqual(await processNotificationSnapshot(snapshot(10, deal(16)), memory), { queued: 0, sent: 0, failed: 0 });
  await processNotificationSnapshot(snapshot(20, deal(15)), memory);
  assert.deepEqual(await processNotificationSnapshot(snapshot(30, deal(16)), memory), { queued: 1, sent: 1, failed: 0 });
  const legacy = store([{ id: "legacy", thresholds: ["hot"] }]);
  assert.deepEqual(await processNotificationSnapshot(snapshot(0, {
    thread_id: "deal", title: "Camera", velocity_label: "hot",
  }), legacy), { queued: 1, sent: 1, failed: 0 });
});

test("additive migration protects numeric thresholds and prior metric state without changing delivery history", () => {
  const migration = fs.readFileSync(new URL("../../supabase/migrations/202611290001_velocity_thresholds.sql", import.meta.url), "utf8");
  assert.match(migration, /add column if not exists velocity_thresholds jsonb/);
  assert.match(migration, /valid_velocity_thresholds/);
  assert.match(migration, /9007199254740991/);
  assert.match(migration, /add column if not exists effective_velocity double precision/);
  assert.match(migration, /add column if not exists has_velocity_metrics boolean not null default false/);
  assert.match(migration, /Infinity/);
  assert.equal(/(?:delete from|truncate|drop table|disable row level security)/i.test(migration), false);
});
