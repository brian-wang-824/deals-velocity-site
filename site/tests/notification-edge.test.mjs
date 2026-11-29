import assert from "node:assert/strict";
import { createECDH, createHash, webcrypto } from "node:crypto";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import * as logic from "../../supabase/functions/notifications/logic.mjs";
import { validatePublicationBody } from "../../supabase/functions/deal-data/logic.mjs";

const source = stripTypeScriptTypes(fs.readFileSync(
  new URL("../../supabase/functions/notifications/index.ts", import.meta.url), "utf8",
).replace(/^import[\s\S]*?from "\.\/logic\.mjs";\r?\n/, ""));
const ecdh = createECDH("prime256v1");
ecdh.generateKeys();
const keys = { p256dh: ecdh.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 7).toString("base64url") };
const endpoint = "https://fcm.googleapis.com/fcm/send/test-subscription";
const hash = (value) => createHash("sha256").update(value).digest("hex");

function installation(overrides = {}) {
  return { id: "row-1", installation_id: "installation-1", management_secret_hash: hash("secret"),
    endpoint, ...keys, thresholds: ["hot"], radar_rules: { version: 1, rules: [] }, enabled: true, ...overrides };
}

// Model only the documented PostgreSQL text/jsonb Unicode input limits.
// This harness never connects to a database: text forbids NUL and jsonb
// requires valid surrogate pairs (postgresql.org/docs/current/datatype-json.html).
function modelsPostgresTextInput(value) {
  if (typeof value === "string") return logic.isJsonbCompatibleText(value);
  if (Array.isArray(value)) return value.every(modelsPostgresTextInput);
  if (value && typeof value === "object") {
    return Object.entries(value).every(([key, child]) => modelsPostgresTextInput(key) && modelsPostgresTextInput(child));
  }
  return true;
}

// Exercise the documented PostgREST list grammar locally, without a database.
// The SDK .in method below matches the official postgrest-js v1.19.4/current
// implementation; list parsing follows PostgREST v12.2.3 QueryParams.hs:641-649.
// Table .gt filters instead use pSingleVal (638-639), preserving the raw cursor.
function modelPostgrestList(filter) {
  assert.ok(filter.startsWith("in.("));
  let index = 4;
  while (/[ \t]/.test(filter[index] || "")) index += 1;
  const values = [];
  while (true) {
    const start = index;
    let parsed = null;
    if (filter[index] === '"') {
      let cursor = index + 1;
      let text = "";
      let closed = false;
      while (cursor < filter.length) {
        const character = filter[cursor++];
        if (character === '"') { closed = true; break; }
        if (character === "\\") {
          if (cursor === filter.length) break;
          text += filter[cursor++];
        } else text += character;
      }
      if (closed && (filter[cursor] === "," || filter[cursor] === ")")) {
        parsed = text;
        index = cursor;
      }
    }
    if (parsed === null) {
      index = start;
      while (index < filter.length && filter[index] !== "," && filter[index] !== ")") index += 1;
      parsed = filter.slice(start, index);
    }
    values.push(parsed);
    if (filter[index] === ",") { index += 1; continue; }
    if (filter[index] === ")") return values;
    throw new Error("Modeled invalid PostgREST list filter.");
  }
}

function modelSdkInValues(values) {
  const cleaned = Array.from(new Set(values)).map((value) =>
    typeof value === "string" && /[,()]/.test(value) ? `"${value}"` : `${value}`
  ).join(",");
  const url = new URL("https://fixture.test/rest/v1/deal_heat_state");
  url.searchParams.append("thread_id", `in.(${cleaned})`);
  return modelPostgrestList(url.searchParams.get("thread_id"));
}

function publishedDeal(overrides = {}) {
  return {
    thread_id: "valid", title: "Café \u{1f6d2} USB Cable", url: "https://slickdeals.net/f/1", store: "店",
    price: "$10", original_price: null, discount_percentage: null, votes: 10, comments: 0, views: 0,
    posted_label: null, posted_time: "2026-07-18T13:00:00Z", posted_time_source: "card", found_by: null, is_new: false,
    image_url: null, recent_velocity: 18, lifetime_velocity: 18, vote_delta: 6, velocity_label: "hot",
    momentum_story: { sparkline_votes: Array(15).fill(null).concat(10) }, ...overrides,
  };
}

function validatedPublishedSnapshot(deals) {
  const snapshot = { scraped_at: "2026-07-18T13:00:00Z", count: deals.length, deals };
  validatePublicationBody({ parent_version: null, snapshot, state: { schema_version: 1, snapshots: [
    { scraped_at: snapshot.scraped_at, votes: Object.fromEntries(deals.map((deal) => [deal.thread_id, deal.votes])) },
  ] } });
  return snapshot;
}

function harness(options = {}) {
  const tables = { push_subscriptions: options.subscriptions || [], notification_deliveries: [], deal_heat_state: [] };
  const queries = [];
  const deliveries = options.deliveries || [];
  const sent = [];
  const supabase = {
    from(table) {
      const query = {
        mode: "select", filters: [], inValues: [], gtValues: [], single: false, maximum: Infinity,
        select(fields) { this.fields = fields; return this; },
        eq(key, value) { this.filters.push((row) => row[key] === value); return this; },
        gt(key, value) {
          const url = new URL("https://fixture.test/rest/v1/" + table);
          url.searchParams.append(key, `gt.${value}`);
          const parsed = url.searchParams.get(key).slice(3);
          this.gtValues.push({ key, value: parsed });
          this.filters.push((row) => row[key] > parsed);
          return this;
        },
        in(key, values) {
          const parsed = options.modelPostgrestFilters ? modelSdkInValues(values) : values;
          this.inValues.push(...parsed);
          this.filters.push((row) => parsed.includes(row[key]));
          return this;
        },
        filter(key, operator, value) {
          assert.equal(operator, "in");
          const url = new URL("https://fixture.test/rest/v1/" + table);
          url.searchParams.append(key, `${operator}.${value}`);
          const parsed = modelPostgrestList(url.searchParams.get(key));
          this.inValues.push(...parsed);
          this.filters.push((row) => parsed.includes(row[key]));
          return this;
        },
        order(key) { this.orderKey = key; return this; },
        limit(value) { this.maximum = value; return this; },
        maybeSingle() { this.single = true; return this; },
        update(value) { this.mode = "update"; this.value = value; return this; },
        insert(value) { this.mode = "insert"; this.value = value; return this; },
        upsert(value, settings) { this.mode = "upsert"; this.value = value; this.settings = settings; return this; },
        delete() { this.mode = "delete"; return this; },
        then(resolve) {
          queries.push({ table, mode: this.mode, fields: this.fields, inValues: this.inValues.slice(), gtValues: this.gtValues.slice() });
          const injectedError = options.queryError && options.queryError(table, this.mode);
          if (injectedError) return Promise.resolve(resolve({ data: null, error: injectedError }));
          if (options.modelPostgresTextInput &&
              (!modelsPostgresTextInput(this.inValues) || !modelsPostgresTextInput(this.value))) {
            return Promise.resolve(resolve({ data: null, error: {
              code: "22P05", message: "Modeled PostgreSQL text/jsonb Unicode input rejection.",
            } }));
          }
          const rows = tables[table];
          let matches = rows.filter((row) => this.filters.every((filter) => filter(row)));
          let error = null;
          if (this.mode === "insert" || this.mode === "upsert") {
            for (const value of Array.isArray(this.value) ? this.value : [this.value]) {
              const conflictKeys = (this.settings?.onConflict || "endpoint").split(",");
              const old = rows.find((row) => conflictKeys.every((key) => row[key] === value[key]));
              if (old && this.mode === "insert") error = { code: "23505", message: "duplicate endpoint" };
              else if (old && !this.settings?.ignoreDuplicates) Object.assign(old, value);
              else if (!old) rows.push({ id: "new-row-" + rows.length, ...value });
            }
          } else if (this.mode === "update") {
            matches.forEach((row) => Object.assign(row, this.value));
          } else if (this.mode === "delete") {
            matches.forEach((row) => rows.splice(rows.indexOf(row), 1));
          }
          if (this.orderKey) matches.sort((a, b) => a[this.orderKey].localeCompare(b[this.orderKey]));
          matches = matches.slice(0, Math.min(options.rowCap || 1000, this.maximum));
          if (this.fields && this.fields !== "*") {
            matches = matches.map((row) => Object.fromEntries(this.fields.split(",").map((key) => [key, row[key]])));
          }
          return Promise.resolve(resolve({ data: this.single ? matches[0] || null : matches, error }));
        },
      };
      return query;
    },
    async rpc() { return { data: deliveries, error: null }; },
  };
  let handler;
  const context = {
    ...logic, createClient: () => supabase,
    webpush: { setVapidDetails() {}, async sendNotification(subscription) {
      sent.push(subscription);
      if (options.send) return await options.send(subscription, tables);
    } },
    Deno: { env: { get: (key) => key === "SCRAPE_DISPATCH_SECRET" ? "dispatch" : "test" }, serve: (value) => { handler = value; } },
    crypto: options.crypto || webcrypto, TextEncoder, TextDecoder, Uint8Array, Response, Request, URL, atob, btoa,
    console: { error() {} },
  };
  vm.runInNewContext(source, context, { filename: "notifications/index.ts" });
  return { tables, queries, sent, heatStateFilterValue: context.heatStateFilterValue, handle: handler, async call(path, body) {
    return await handler(new Request("https://edge.test/notifications/" + path, {
      method: "POST", headers: { "content-type": "application/json", "x-scrape-secret": "dispatch" },
      body: JSON.stringify(body),
    }));
  } };
}

test("BUG-003 anonymous enrollment cannot replace endpoint ownership", async () => {
  const record = installation();
  const app = harness({ subscriptions: [record] });
  const result = await app.call("subscribe", { subscription: { endpoint, keys }, thresholds: ["inferno"] });
  assert.equal(result.status, 409);
  assert.equal((await result.json()).code, "endpoint_in_use");
  assert.equal(record.management_secret_hash, hash("secret"));
  assert.deepEqual(record.thresholds, ["hot"]);
  const update = await app.call("subscribe", { installationId: "installation-1", managementSecret: "secret",
    subscription: { endpoint, keys }, thresholds: ["inferno"] });
  assert.equal(update.status, 200);
  assert.deepEqual(Array.from(record.thresholds), ["inferno"]);
});

test("notification credential types are rejected before storage or authentication", async () => {
  const malformed = [false, true, 0, 1, [], {}, { toString: "secret" }];
  for (const route of ["subscribe", "disable"]) {
    for (const field of ["installationId", "managementSecret"]) {
      for (const value of malformed) {
        const record = installation();
        const app = harness({ subscriptions: [record] });
        const result = await app.call(route, {
          installationId: "installation-1", managementSecret: "secret", [field]: value,
          subscription: { endpoint, keys }, thresholds: ["hot"],
        });
        assert.equal(result.status, 400, `${route} ${field} ${JSON.stringify(value)}`);
        assert.equal(app.queries.length, 0, "malformed credentials never reach database filters or secret hashing");
        assert.equal(app.tables.push_subscriptions.length, 1);
        assert.equal(record.management_secret_hash, hash("secret"));
      }
    }
  }
});

test("credential type checks preserve anonymous enrollment, string authentication and stale disable", async () => {
  for (const credentials of [{}, { installationId: null, managementSecret: null }]) {
    const app = harness();
    assert.equal((await app.call("subscribe", {
      ...credentials, subscription: { endpoint, keys }, thresholds: ["hot"],
    })).status, 200);
    assert.equal(app.tables.push_subscriptions.length, 1);
  }
  const app = harness({ subscriptions: [installation()] });
  assert.equal((await app.call("disable", { installationId: "installation-1", managementSecret: "wrong" })).status, 401);
  assert.equal(app.tables.push_subscriptions.length, 1);
  assert.equal((await app.call("disable", { installationId: "installation-1", managementSecret: "secret" })).status, 200);
  assert.equal(app.tables.push_subscriptions.length, 0);
  const stale = await app.call("disable", { installationId: "installation-1", managementSecret: "secret" });
  assert.equal(stale.status, 200);
  assert.equal((await stale.json()).alreadyDisabled, true);
});

test("invalid UUID lookup errors use stale enrollment recovery without changing existing installations", async () => {
  for (const credentials of [
    { installationId: "damaged-cached-id", managementSecret: "secret" },
    { installationId: "damaged-cached-id" },
  ]) {
    const record = installation();
    const before = structuredClone(record);
    const app = harness({ subscriptions: [record], queryError: (table, mode) =>
      table === "push_subscriptions" && mode === "select" ? { code: "22P02", message: "invalid input syntax for type uuid" } : null });
    const stale = await app.call("subscribe", {
      ...credentials, subscription: { endpoint, keys }, thresholds: ["hot"],
    });
    assert.equal(stale.status, 401);
    assert.equal((await stale.json()).code, "stale_installation");
    assert.ok(app.queries.every((query) => query.mode === "select"), "stale credentials cannot write preferences");
    assert.deepEqual(record, before);

    const retryEndpoint = "https://fcm.googleapis.com/fcm/send/recovered-subscription";
    const retry = await app.call("subscribe", { subscription: { endpoint: retryEndpoint, keys }, thresholds: ["inferno"] });
    assert.equal(retry.status, 200, "the existing credential-free retry can enroll a fresh installation");
    const recovered = await retry.json();
    assert.match(recovered.installationId, /^[0-9a-f-]{36}$/);
    assert.equal(typeof recovered.managementSecret, "string");
    assert.ok(recovered.managementSecret.length > 0);
    assert.equal(app.tables.push_subscriptions.length, 2);
    assert.equal(app.tables.push_subscriptions[1].management_secret_hash, hash(recovered.managementSecret));
    assert.deepEqual(record, before);
  }
});

test("invalid UUID lookup errors preserve idempotent disable and perform no writes", async () => {
  for (const credentials of [
    { installationId: "damaged-cached-id", managementSecret: "secret" },
    { installationId: "damaged-cached-id" },
  ]) {
    const record = installation();
    const before = structuredClone(record);
    const app = harness({ subscriptions: [record], queryError: (table, mode) =>
      table === "push_subscriptions" && mode === "select" ? { code: "22P02" } : null });
    const result = await app.call("disable", credentials);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { ok: true, alreadyDisabled: true });
    assert.ok(app.queries.every((query) => query.mode === "select"));
    assert.deepEqual(record, before);
  }
});

test("other installation lookup database failures remain server errors", async () => {
  for (const code of ["42501", "XX000"]) {
    for (const route of ["subscribe", "disable"]) {
      for (const credentials of [
        { installationId: "installation-1", managementSecret: "secret" },
        { installationId: "installation-1" },
      ]) {
        const record = installation();
        const before = structuredClone(record);
        const app = harness({ subscriptions: [record], queryError: (table, mode) =>
          table === "push_subscriptions" && mode === "select" ? { code } : null });
        const result = await app.call(route, {
          ...credentials, subscription: { endpoint, keys }, thresholds: ["hot"],
        });
        assert.equal(result.status, 500, `${route} ${code}`);
        assert.ok(app.queries.every((query) => query.mode === "select"));
        assert.deepEqual(record, before);
      }
    }
  }
});

test("subscription expiration rejects malformed values before storage", async () => {
  const malformed = [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1791072000000", true, [], {}];
  for (const expirationTime of malformed) {
    const app = harness();
    const subscription = { endpoint, keys, expirationTime };
    assert.equal(logic.validPushSubscription(subscription), false, JSON.stringify(expirationTime));
    const result = await app.call("subscribe", { subscription, thresholds: ["hot"] });
    assert.equal(result.status, 400, JSON.stringify(expirationTime));
    assert.equal(app.queries.length, 0, "invalid expiration values never reach the bigint column");
    assert.equal(app.tables.push_subscriptions.length, 0);
  }
  for (const expirationTime of [NaN, Infinity, -Infinity]) {
    assert.equal(logic.validPushSubscription({ endpoint, keys, expirationTime }), false);
  }
});

test("subscription expiration preserves absent, null and exact epoch milliseconds", async () => {
  for (const subscription of [
    { endpoint, keys }, { endpoint, keys, expirationTime: null },
    { endpoint, keys, expirationTime: 0 }, { endpoint, keys, expirationTime: 1791072000000 },
    { endpoint, keys, expirationTime: Number.MAX_SAFE_INTEGER },
  ]) {
    const app = harness();
    assert.equal(logic.validPushSubscription(subscription), true);
    const result = await app.call("subscribe", { subscription, thresholds: ["hot"] });
    assert.equal(result.status, 200);
    assert.equal(app.tables.push_subscriptions[0].expiration_time, subscription.expirationTime);
  }
});

test("enrollment rejects off-curve encryption keys before credential lookup or writes", async () => {
  for (const publicKey of [
    Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]),
    Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 255)]),
  ]) {
    const subscription = { endpoint: endpoint + "-invalid-point", keys: { p256dh: publicKey.toString("base64url"), auth: keys.auth } };
    assert.equal(logic.validPushSubscription(subscription), true, "the existing syntax/length guard remains satisfied");
    await assert.rejects(webcrypto.subtle.importKey("raw", publicKey, { name: "ECDH", namedCurve: "P-256" }, false, []),
      { name: "DataError" });
    for (const credentials of [{}, { installationId: "installation-1", managementSecret: "secret" }]) {
      const record = installation();
      const before = structuredClone(record);
      const app = harness({ subscriptions: [record] });
      const result = await app.call("subscribe", { ...credentials, subscription, thresholds: ["inferno"] });
      assert.equal(result.status, 400);
      assert.equal((await result.json()).error, "Invalid push subscription.");
      assert.equal(app.queries.length, 0, "off-curve keys never reach database or installation authentication");
      assert.deepEqual(record, before, "existing credentials and preferences remain intact");
      assert.equal(app.tables.push_subscriptions.length, 1);
    }
  }
});

test("native encryption-key admission preserves browser keys, padding and authenticated updates", async () => {
  const newKey = createECDH("prime256v1");
  newKey.generateKeys();
  for (const encoding of ["base64url", "base64"]) {
    const encodedKey = newKey.getPublicKey().toString(encoding).replace(/\+/g, "-").replace(/\//g, "_");
    const record = installation();
    const app = harness({ subscriptions: [record] });
    const result = await app.call("subscribe", {
      installationId: "installation-1", managementSecret: "secret",
      subscription: { endpoint, expirationTime: null, keys: { ...keys, p256dh: encodedKey } }, thresholds: ["inferno"],
    });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { installationId: "installation-1", managementSecret: null,
      velocityThresholds: logic.DEFAULT_VELOCITY_THRESHOLDS });
    assert.equal(record.p256dh, encodedKey, "native public keys retain their serialized spelling");
    assert.equal(record.management_secret_hash, hash("secret"));
    assert.equal(app.tables.push_subscriptions.length, 1);
    assert.deepEqual(Array.from(record.thresholds), ["inferno"]);
  }
});

test("operational key-import failures remain server errors without database access", async () => {
  let imports = 0;
  const app = harness({ crypto: { subtle: { async importKey(format, bytes, algorithm, extractable, usages) {
    imports += 1;
    assert.equal(format, "raw");
    assert.deepEqual(Buffer.from(bytes), ecdh.getPublicKey());
    assert.equal(algorithm.name, "ECDH");
    assert.equal(algorithm.namedCurve, "P-256");
    assert.equal(extractable, false);
    assert.equal(usages.length, 0);
    throw new DOMException("Crypto runtime unavailable.", "OperationError");
  } } } });
  const result = await app.call("subscribe", { subscription: { endpoint, keys }, thresholds: ["hot"] });
  assert.equal(result.status, 500);
  assert.equal(imports, 1);
  assert.equal(app.queries.length, 0);
  assert.equal(app.tables.push_subscriptions.length, 0);
});

test("notification processing rejects malformed clocks before queries or enqueue", async () => {
  const malformed = [
    "not-time", 1, true, { toString: "date" },
    "2026-02-30T12:00:00Z", "2026-04-31T12:00:00Z", "2026-07-18T24:00:00Z",
    "0000-01-01T00:00:00Z", "0001-01-01T00:00:00+01:00", "9999-12-31T23:59:59-01:00",
    "2026-07-18T12:00:00+24:00",
  ];
  for (const scraped_at of malformed) {
    const app = harness({ subscriptions: [installation()] });
    const result = await app.call("process", { scraped_at, deals: [
      { thread_id: "deal", velocity_label: "hot", title: "Malformed clock", url: "/" },
    ] });
    assert.equal(result.status, 400, JSON.stringify(scraped_at));
    assert.equal(app.queries.length, 0, "snapshot validation precedes reads and all durable writes");
    assert.equal(app.tables.notification_deliveries.length, 0);
    assert.equal(app.tables.deal_heat_state.length, 0);
    assert.equal(app.sent.length, 0);
  }
});

test("notification processing rejects non-record deal elements before queries", async () => {
  for (const deal of [null, [], false, true, 0, "deal"]) {
    const app = harness({ subscriptions: [installation()] });
    const result = await app.call("process", { scraped_at: "2026-10-03T12:00:00Z", deals: [deal] });
    assert.equal(result.status, 400, JSON.stringify(deal));
    assert.equal(app.queries.length, 0);
    assert.equal(app.tables.notification_deliveries.length, 0);
  }
});

test("notification processing rejects object-shaped consumed fields before queries or partial enqueue", async () => {
  for (const field of ["thread_id", "velocity_label", "title", "store", "price", "url", "image_url"]) {
    for (const value of [{}, [], { toString: 1 }, { valueOf: 1 }]) {
      const app = harness({ subscriptions: [installation()] });
      const result = await app.call("process", { scraped_at: "2026-10-03T12:00:00Z", deals: [
        { thread_id: "valid-neighbor", velocity_label: "hot", title: "Valid neighbor", url: "/valid" },
        { thread_id: "malformed", velocity_label: "hot", title: "Malformed field", url: "/malformed", [field]: value },
      ] });
      assert.equal(result.status, 400, `${field} ${JSON.stringify(value)}`);
      assert.equal((await result.json()).error, "Invalid snapshot.");
      assert.equal(app.queries.length, 0, "preflight rejects the complete snapshot before database access");
      assert.equal(app.tables.notification_deliveries.length, 0);
      assert.equal(app.tables.deal_heat_state.length, 0);
      assert.equal(app.sent.length, 0);
    }
  }
});

test("malformed persisted heat rejects the snapshot before processing valid neighbors", async () => {
  for (const velocity_label of ["hot\u0000", "hot\uD800", "hot\uDC00"]) {
    const app = harness({ subscriptions: [installation()], modelPostgresTextInput: true });
    const result = await app.call("process", { scraped_at: "2026-10-03T12:00:00Z", deals: [
      { thread_id: "valid-neighbor", velocity_label: "hot", title: "Valid", url: "/valid" },
      { thread_id: "invalid-heat", velocity_label },
    ] });
    assert.equal(result.status, 400);
    assert.equal((await result.json()).error, "Invalid snapshot.");
    assert.equal(app.queries.length, 0);
    assert.equal(app.tables.notification_deliveries.length, 0);
    assert.equal(app.tables.deal_heat_state.length, 0);
    assert.equal(app.sent.length, 0);
  }
});

test("notification processing preserves partial snapshots and primitive compatibility", async () => {
  for (const deal of [
    {}, { thread_id: "partial", velocity_label: "hot", extra: { toString: 1 } },
    { thread_id: 12, velocity_label: "hot", title: 2, store: false, price: 0, url: null, image_url: null },
    { thread_id: "nullable", velocity_label: null, title: null, store: null, price: null, url: null, image_url: null },
  ]) {
    const app = harness({ subscriptions: [installation()] });
    const result = await app.call("process", { scraped_at: "2026-10-03T12:00:00Z", deals: [deal] });
    assert.equal(result.status, 200, JSON.stringify(deal));
    if (deal.velocity_label === "hot") {
      const payload = app.tables.notification_deliveries[0].payload;
      assert.equal(payload.title, `HOT: ${deal.title || "Order Up!"}`);
      assert.equal(payload.url, "/");
      assert.equal(payload.tag, `${deal.thread_id}:hot`);
    }
  }
});

test("notification processing accepts Edge-validated Unicode publication fields and preserves image fallback", async () => {
  const threadId = "\u{1f6d2}".repeat(128);
  const stamp = "2026-07-18T13:00:00Z";
  const deal = {
    thread_id: threadId, title: "Café \u{1f6d2} USB Cable", url: "https://slickdeals.net/f/1", store: "店",
    price: "$10", original_price: null, discount_percentage: null, votes: 10, comments: 0, views: 0,
    posted_label: null, posted_time: stamp, posted_time_source: "card", found_by: null, is_new: false,
    image_url: "https://images.example.test/preview?token=" + "x".repeat(5000),
    recent_velocity: 18, lifetime_velocity: 18, vote_delta: 6, velocity_label: "hot",
    momentum_story: { sparkline_votes: Array(15).fill(null).concat(10) },
  };
  const snapshot = { scraped_at: stamp, count: 1, deals: [deal] };
  validatePublicationBody({ parent_version: null, snapshot,
    state: { schema_version: 1, snapshots: [{ scraped_at: stamp, votes: { [threadId]: 10 } }] },
  });
  const app = harness({ subscriptions: [installation()] });
  const result = await app.call("process", snapshot);
  assert.equal(result.status, 200);
  const payload = app.tables.notification_deliveries[0].payload;
  assert.equal(payload.title, `HOT: ${deal.title}`);
  assert.equal(payload.body, "店 · $10");
  assert.equal(payload.url, deal.url);
  assert.equal(payload.tag, `${threadId}:hot`);
  assert.equal(payload.icon, "/icons/app-icon-192.png");
  assert.ok(logic.payloadByteLength(payload) <= logic.MAX_PUSH_PAYLOAD_BYTES);
});

test("modeled PostgreSQL input omits unsupported identities before lookup while neighbors and old deliveries proceed", async () => {
  const invalidIds = ["raw\u0000id", "raw\uD800id", "raw\uDC00id"];
  const validIds = ["raw\uFFFDid", "raw\u{1f600}id", "__proto__", "constructor", "raw\rid"];
  const deals = invalidIds.concat(validIds).map((thread_id) => publishedDeal({ thread_id }));
  const snapshot = validatedPublishedSnapshot(deals);
  const before = structuredClone(snapshot);
  const delivery = { id: 1, delivery_id: 1, status: "processing", claim_token: "claim", subscription_id: "row-1",
    endpoint, ...keys, payload: { title: "Previously queued" } };
  const app = harness({ subscriptions: [installation()], deliveries: [delivery], modelPostgresTextInput: true });
  app.tables.notification_deliveries.push(delivery);
  const result = await app.call("process", snapshot);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { ok: true, queued: validIds.length, sent: 1, failed: 0 });
  assert.deepEqual(app.queries.find((query) => query.table === "deal_heat_state").inValues, validIds,
    "unsupported identities never enter a database filter and valid identity spelling is preserved");
  assert.deepEqual(app.tables.deal_heat_state.map((row) => row.thread_id), validIds);
  assert.deepEqual(app.tables.notification_deliveries.slice(1).map((row) => row.thread_id), validIds);
  assert.equal(delivery.status, "accepted");
  assert.deepEqual(snapshot, before, "the public snapshot and raw identifiers are not rewritten");
});

test("modeled PostgreSQL input still drains queued deliveries when no compatible IDs or interested subscriptions remain", async () => {
  for (const deals of [
    [], [publishedDeal({ thread_id: "raw\u0000id" })],
    [publishedDeal({ thread_id: "raw\uD800id" })],
    [publishedDeal({ thread_id: "valid-without-recipients", title: "raw\u0000title" })],
  ]) {
    const delivery = { id: 1, delivery_id: 1, status: "processing", claim_token: "claim", subscription_id: "row-1",
      endpoint, ...keys, payload: { title: "Previously queued" } };
    const app = harness({ deliveries: [delivery], modelPostgresTextInput: true });
    app.tables.notification_deliveries.push(delivery);
    const result = await app.call("process", validatedPublishedSnapshot(deals));
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { ok: true, queued: 0, sent: 1, failed: 0 });
    assert.equal(delivery.status, "accepted");
    if (!deals.length || !logic.isJsonbCompatibleText(deals[0].thread_id)) {
      assert.equal(app.queries.filter((query) => query.table === "deal_heat_state").length, 0);
    } else {
      assert.equal(app.tables.deal_heat_state[0].thread_id, deals[0].thread_id);
    }
  }
});

test("modeled PostgreSQL identity filtering preserves existing primitive and empty ID behavior", async () => {
  for (const [thread_id, expectedId] of [
    [12, "12"], [true, "true"], [" \u{1f600} ", " \u{1f600} "],
    [0, null], [false, null], [null, null], [undefined, null], ["", null],
  ]) {
    const app = harness({ subscriptions: [installation()], modelPostgresTextInput: true });
    const result = await app.call("process", { scraped_at: "2026-07-18T13:00:00Z", deals: [
      { thread_id, velocity_label: "hot", title: "Compatible ID", url: "/" },
    ] });
    assert.equal(result.status, 200, String(thread_id));
    assert.equal(app.tables.deal_heat_state.length, expectedId === null ? 0 : 1);
    assert.equal(app.tables.notification_deliveries.length, expectedId === null ? 0 : 1);
    if (expectedId !== null) {
      assert.equal(app.tables.deal_heat_state[0].thread_id, expectedId);
      assert.equal(app.tables.notification_deliveries[0].thread_id, expectedId);
      assert.equal(app.tables.notification_deliveries[0].payload.tag, expectedId + ":hot");
    }
  }
});

test("modeled PostgreSQL payload input sanitizes display strings from accepted publications without losing neighbors", async () => {
  for (const field of ["title", "store", "price", "image_url", "url"]) {
    const unsafeText = field === "url" ? "https://slickdeals.net/raw\uD800path" : "raw\u0000\uD800\uDC00\uDC00text";
    const expected = field === "url" ? "https://slickdeals.net/raw\uFFFDpath" : "raw\uFFFD\uD800\uDC00\uFFFDtext";
    const deal = publishedDeal({ thread_id: "special-text", [field]: unsafeText });
    const snapshot = validatedPublishedSnapshot([publishedDeal(), deal]);
    const before = structuredClone(snapshot);
    const app = harness({ subscriptions: [installation()], modelPostgresTextInput: true });
    const result = await app.call("process", snapshot);
    assert.equal(result.status, 200, field);
    assert.equal(app.tables.notification_deliveries.length, 2);
    assert.equal(app.tables.deal_heat_state.length, 2);
    const payload = app.tables.notification_deliveries[1].payload;
    const outputField = field === "image_url" ? "icon" : ["store", "price"].includes(field) ? "body" : field;
    assert.ok(payload[outputField].includes(expected), `${field} replaces only NUL and unpaired surrogates`);
    assert.equal(payload.tag, "special-text:hot");
    assert.equal(payload.source, "threshold");
    assert.equal(payload.matched_rule_count, 0);
    assert.equal(modelsPostgresTextInput(payload), true);
    assert.ok(logic.payloadByteLength(payload) <= logic.MAX_PUSH_PAYLOAD_BYTES);
    assert.deepEqual(snapshot, before);
  }
});

test("modeled PostgreSQL diagnostic input keeps Unicode transient failures retryable within five minutes", async () => {
  for (const message of [
    "x".repeat(999) + "\u{1f600}", "x".repeat(998) + "\u{1f600}",
    "raw\u0000\uD800\uDC00\uDC00error", "Café \uFFFD \u{1f600} error",
  ]) {
    const delivery = { id: 1, delivery_id: 1, status: "processing", claim_token: "claim", subscription_id: "row-1",
      endpoint, ...keys, payload: { title: "Queued earlier" } };
    const later = { ...delivery, id: 2, delivery_id: 2, claim_token: "later" };
    let attempts = 0;
    const app = harness({ deliveries: [delivery, later], modelPostgresTextInput: true, send() {
      if (++attempts === 1) throw new Error(message);
    } });
    app.tables.notification_deliveries.push(delivery, later);
    const before = Date.now();
    const result = await app.call("process", { scraped_at: "2026-07-18T13:00:00Z", deals: [] });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { ok: true, queued: 0, sent: 1, failed: 1 });
    assert.equal(delivery.status, "failed_transient");
    assert.equal(delivery.processing_started_at, null);
    assert.equal(delivery.claim_token, null);
    assert.equal(logic.isJsonbCompatibleText(delivery.error_message), true);
    assert.ok(delivery.error_message.length <= 1000);
    assert.ok(Date.parse(delivery.next_attempt_at) >= before + 5 * 60 * 1000);
    assert.ok(Date.parse(delivery.next_attempt_at) <= Date.now() + 5 * 60 * 1000);
    assert.equal(later.status, "accepted");
  }
});

test("notification processing preserves UTC offset formats and fractional freshness", async () => {
  const app = harness({ subscriptions: [installation()] });
  const deal = { thread_id: "deal", velocity_label: "warming", title: "UTC offset", url: "/" };
  assert.equal((await app.call("process", {
    scraped_at: "2026-10-03T13:20:00.000100+01:00", deals: [deal],
  })).status, 200);
  assert.equal((await app.call("process", {
    scraped_at: "2026-10-03T12:20:00.000200000+00:00", deals: [{ ...deal, velocity_label: "hot" }],
  })).status, 200);
  assert.equal(app.tables.notification_deliveries.length, 1);
  app.tables.push_subscriptions.push(installation({ id: "later-subscription" }));
  assert.equal((await app.call("process", {
    scraped_at: "2026-10-03T07:20:00.000200-05:00", deals: [{ ...deal, velocity_label: "hot" }],
  })).status, 200);
  assert.equal(app.tables.notification_deliveries.length, 1, "equal instants do not alert later subscribers");
});

test("oversized notification requests remain 413 when cancellation fails", async () => {
  for (const route of ["subscribe", "disable", "process"]) {
    const app = harness();
    const maximum = route === "process" ? logic.MAX_PROCESS_REQUEST_BYTES : logic.MAX_SUBSCRIBE_REQUEST_BYTES;
    let cancelled = false;
    let emitted = false;
    const result = await app.handle(new Request("https://edge.test/notifications/" + route, {
      method: "POST", duplex: "half", headers: { "x-scrape-secret": "dispatch" },
      body: new ReadableStream({
        pull(controller) {
          if (emitted) controller.close();
          else { emitted = true; controller.enqueue(new Uint8Array(maximum + 1)); }
        },
        cancel() { cancelled = true; throw new Error("Cancellation failed."); },
      }, { highWaterMark: 0 }),
    }));
    assert.equal(result.status, 413, route);
    assert.equal((await result.json()).code, "request_too_large");
    assert.equal(cancelled, true);
    assert.equal(app.queries.length, 0);
  }
});

test("oversized notification responses settle before pending cancellation and ignore late rejection", async () => {
  for (const route of ["subscribe", "disable", "process"]) {
    for (const rejectLater of [false, true]) {
      const app = harness();
      const maximum = route === "process" ? logic.MAX_PROCESS_REQUEST_BYTES : logic.MAX_SUBSCRIBE_REQUEST_BYTES;
      let cancelled = false;
      let rejectCancellation;
      const cancellation = new Promise((_resolve, reject) => { rejectCancellation = reject; });
      const req = new Request("https://edge.test/notifications/" + route, {
        method: "POST", duplex: "half", headers: { "x-scrape-secret": "dispatch" },
        body: new ReadableStream({
          pull(controller) { controller.enqueue(new Uint8Array(maximum + 1)); },
          cancel() { cancelled = true; return cancellation; },
        }, { highWaterMark: 0 }),
      });
      let deadline;
      const response = await Promise.race([
        app.handle(req),
        new Promise((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error("Oversize response waited for cancellation.")), 1000);
        }),
      ]).finally(() => clearTimeout(deadline));
      assert.equal(response.status, 413, route);
      assert.equal((await response.json()).code, "request_too_large");
      assert.equal(cancelled, true);
      assert.equal(app.queries.length, 0);
      if (rejectLater) rejectCancellation(new Error("Late upload cancellation failure."));
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
});

test("BUG-004 reject non-provider endpoints before storage or outbound delivery", async () => {
  for (const unsafe of ["https://127.0.0.1/private", "https://[::1]/private", "http://fcm.googleapis.com/push",
    "https://fcm.googleapis.com.attacker.test/push", "https://attacker.test/push", "https://fcm.googleapis.com:8443/push",
    "https://user:pass@fcm.googleapis.com/push", "https://fcm.googleapis.com/push#fragment", "https://fcm.googleapis.com/\npush",
    "https://web.push.apple.com.attacker.test/push", "https://attackerpush.apple.com/push", "https://%66cm.googleapis.com/push",
    "https:fcm.googleapis.com/path", "https:/fcm.googleapis.com/path"]) {
    const app = harness();
    const result = await app.call("subscribe", { subscription: { endpoint: unsafe, keys }, thresholds: ["hot"] });
    assert.equal(result.status, 400, unsafe);
    assert.equal(app.tables.push_subscriptions.length, 0);
  }
  for (const valid of [endpoint, "https://updates.push.services.mozilla.com/wpush/v2/token",
    "https://web.push.apple.com/token", "https://region.push.apple.com/token", "https://wns2-by3p.notify.windows.com/w/?token=abc"]) {
    const result = await harness().call("subscribe", { subscription: { endpoint: valid, keys }, thresholds: ["hot"] });
    assert.equal(result.status, 200, valid);
  }
  const invalidKeys = await harness().call("subscribe", {
    subscription: { endpoint, keys: { p256dh: "invalid", auth: "invalid" } }, thresholds: ["hot"],
  });
  assert.equal(invalidKeys.status, 400);
  const delivery = { id: 1, delivery_id: 1, status: "processing", claim_token: "claim", subscription_id: "row-1",
    endpoint: "https://127.0.0.1/private", ...keys, payload: { title: "test" } };
  const app = harness({ subscriptions: [installation()], deliveries: [delivery] });
  app.tables.notification_deliveries.push(delivery);
  assert.equal((await app.call("process", { scraped_at: "2026-09-19T12:00:00Z", deals: [] })).status, 200);
  assert.equal(app.sent.length, 0, "previously persisted unsafe endpoints never reach the transport");
  assert.equal(delivery.status, "failed_permanent");
});

test("BUG-005 expired claimed endpoint cannot delete a rotated installation", async () => {
  const delivery = { id: 1, delivery_id: 1, status: "processing", claim_token: "claim", subscription_id: "row-1",
    endpoint, ...keys, payload: { title: "test" } };
  const app = harness({ subscriptions: [installation()], deliveries: [delivery], async send(_subscription, tables) {
    tables.push_subscriptions[0].endpoint = endpoint + "-rotated";
    throw { statusCode: 410 };
  } });
  app.tables.notification_deliveries.push(delivery);
  const result = await app.call("process", { scraped_at: "2026-09-19T12:00:00Z", deals: [] });
  assert.equal(result.status, 200);
  assert.equal(app.tables.push_subscriptions.length, 1);
  assert.equal(delivery.status, "failed_permanent");
});

test("BUG-005 expired unchanged endpoints still clean up their installation", async () => {
  const delivery = { id: 1, delivery_id: 1, status: "processing", claim_token: "claim", subscription_id: "row-1",
    endpoint, ...keys, payload: { title: "test" } };
  const app = harness({ subscriptions: [installation()], deliveries: [delivery], async send() { throw { statusCode: 404 }; } });
  app.tables.notification_deliveries.push(delivery);
  assert.equal((await app.call("process", { scraped_at: "2026-09-19T12:00:00Z", deals: [] })).status, 200);
  assert.equal(app.tables.push_subscriptions.length, 0);
});

test("BUG-005 a provider failure also preserves rotated encryption credentials", async () => {
  for (const field of ["p256dh", "auth"]) {
    const delivery = { id: 1, delivery_id: 1, status: "processing", claim_token: "claim", subscription_id: "row-1",
      endpoint, ...keys, payload: { title: "test" } };
    const app = harness({ subscriptions: [installation()], deliveries: [delivery], async send(_subscription, tables) {
      tables.push_subscriptions[0][field] = "rotated-key";
      throw { statusCode: 410 };
    } });
    app.tables.notification_deliveries.push(delivery);
    assert.equal((await app.call("process", { scraped_at: "2026-09-20T12:00:00Z", deals: [] })).status, 200);
    assert.equal(app.tables.push_subscriptions.length, 1, field);
    assert.equal(delivery.status, "failed_permanent");
  }
});

test("BUG-007 streamed requests stop reading when the byte limit is crossed", async () => {
  let pulls = 0;
  let cancelled = false;
  const request = new Request("https://edge.test/subscribe", { method: "POST", duplex: "half",
    body: new ReadableStream({ pull(controller) {
      pulls += 1;
      if (pulls > 100) controller.close();
      else controller.enqueue(new Uint8Array(8192));
    }, cancel() { cancelled = true; } }),
  });
  assert.deepEqual(await logic.readBoundedJsonRequest(request), { ok: false, status: 413, code: "request_too_large" });
  assert.equal(cancelled, true);
  assert.ok(pulls <= 6, "overflow cancels rather than buffering the entire upload");
});

test("BUG-007 all public routes bound bodies and process authenticates before parsing", async () => {
  const app = harness();
  const oversized = JSON.stringify({ padding: "x".repeat(32768) });
  for (const route of ["subscribe", "disable"]) {
    const result = await app.handle(new Request("https://edge.test/notifications/" + route, {
      method: "POST", body: oversized,
    }));
    assert.equal(result.status, 413, route);
  }
  const unauthorized = new Request("https://edge.test/notifications/process", { method: "POST", body: "invalid-json" });
  assert.equal((await app.handle(unauthorized)).status, 401);
  assert.equal(unauthorized.bodyUsed, false);
  const valid = await logic.readBoundedJsonRequest(new Request("https://edge.test", { method: "POST", body: '{"ok":true}' }));
  assert.deepEqual(valid, { ok: true, value: { ok: true } });
});

test("BUG-007 process cap accommodates the dispatcher's ASCII-escaped Unicode", async () => {
  const app = harness();
  const snapshot = { scraped_at: "2026-09-20T12:00:00Z", count: 500, deals: Array.from({ length: 500 }, (_, index) => ({
    thread_id: String(index), title: "\u0080".repeat(1500), store: "Store", url: "/deal", velocity_label: "hot",
  })) };
  const compact = JSON.stringify(snapshot);
  const escaped = compact.replace(/[\u007f-\uffff]/g, (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
  assert.ok(Buffer.byteLength(compact) < 2 * 1024 * 1024);
  assert.ok(Buffer.byteLength(escaped) > 2 * 1024 * 1024);
  const result = await app.handle(new Request("https://edge.test/notifications/process", {
    method: "POST", headers: { "x-scrape-secret": "dispatch" }, body: escaped,
  }));
  assert.equal(result.status, 200);
  assert.equal(app.tables.deal_heat_state.length, 500);
  const overflow = await app.handle(new Request("https://edge.test/notifications/process", {
    method: "POST", headers: { "x-scrape-secret": "dispatch" }, body: "x".repeat(logic.MAX_PROCESS_REQUEST_BYTES + 1),
  }));
  assert.equal(overflow.status, 413);
});

test("BUG-008 every subscription is loaded despite a smaller REST row cap", async () => {
  const app = harness({ rowCap: 2, subscriptions: Array.from({ length: 5 }, (_, index) => installation({ id: "row-" + index })) });
  const result = await app.call("process", { scraped_at: "2026-09-19T12:00:00Z", deals: [
    { thread_id: "deal", velocity_label: "hot", title: "Test deal", url: "/" },
  ] });
  assert.equal(result.status, 200);
  assert.equal(app.tables.notification_deliveries.length, 5);
  assert.equal(new Set(app.tables.notification_deliveries.map((row) => row.subscription_id)).size, 5);
});

test("BUG-008 recipient pagination and batched enqueue preserve more than 1000 recipients", async () => {
  const app = harness({ subscriptions: Array.from({ length: 1001 }, (_, index) => installation({ id: String(index).padStart(5, "0") })) });
  const result = await app.call("process", { scraped_at: "2026-09-19T12:00:00Z", deals: [
    { thread_id: "deal", velocity_label: "hot", title: "Test deal", url: "/" },
  ] });
  assert.equal(result.status, 200);
  assert.equal(app.tables.notification_deliveries.length, 1001);
  assert.equal(app.queries.filter((query) => query.table === "notification_deliveries" && query.mode === "upsert").length, 3);
});

test("BUG-008 a later recipient-page failure cannot advance heat or partially choose recipients", async () => {
  let pages = 0;
  const app = harness({ rowCap: 2, subscriptions: Array.from({ length: 5 }, (_, index) => installation({ id: "row-" + index })),
    queryError(table, mode) {
      if (table === "push_subscriptions" && mode === "select" && ++pages === 2) return { code: "XX000", message: "injected page failure" };
      return null;
    },
  });
  assert.equal((await app.call("process", { scraped_at: "2026-09-20T12:00:00Z", deals: [
    { thread_id: "deal", velocity_label: "hot", title: "Test", url: "/" },
  ] })).status, 500);
  assert.equal(app.tables.notification_deliveries.length, 0);
  assert.equal(app.tables.deal_heat_state.length, 0);
});

test("BUG-008 failed enqueue batches remain replayable without losing recipients", async () => {
  let batches = 0;
  const app = harness({ subscriptions: Array.from({ length: 1001 }, (_, index) => installation({ id: String(index).padStart(5, "0") })),
    queryError(table, mode) {
      if (table === "notification_deliveries" && mode === "upsert" && ++batches === 2) return { code: "XX000", message: "injected enqueue failure" };
      return null;
    },
  });
  const snapshot = { scraped_at: "2026-09-20T12:00:00Z", deals: [{ thread_id: "deal", velocity_label: "hot", title: "Test", url: "/" }] };
  assert.equal((await app.call("process", snapshot)).status, 500);
  assert.equal(app.tables.notification_deliveries.length, 500);
  assert.equal(app.tables.deal_heat_state.length, 0);
  assert.equal((await app.call("process", snapshot)).status, 200);
  assert.equal(app.tables.notification_deliveries.length, 1001);
  assert.equal(app.tables.deal_heat_state.length, 1);
});

test("BUG-010 delayed snapshots cannot roll heat backward or alert later subscribers", async () => {
  const app = harness();
  const deal = { thread_id: "deal", velocity_label: "hot", title: "Already observed deal", url: "/" };
  assert.equal((await app.call("process", { scraped_at: "2026-10-03T12:20:00Z", deals: [deal] })).status, 200);
  app.tables.push_subscriptions.push(installation());
  assert.equal((await app.call("process", {
    scraped_at: "2026-10-03T12:10:00Z", deals: [{ ...deal, velocity_label: "warming" }],
  })).status, 200);
  assert.equal(app.tables.deal_heat_state[0].velocity_label, "hot");
  assert.equal(app.tables.deal_heat_state[0].observed_at, "2026-10-03T12:20:00Z");
  assert.equal((await app.call("process", { scraped_at: "2026-10-03T12:30:00Z", deals: [deal] })).status, 200);
  assert.equal(app.tables.notification_deliveries.length, 0, "enrollment after an observation is not retroactive");
  assert.ok(app.queries.some((query) => query.table === "deal_heat_state" && query.fields.includes("observed_at")));
});

test("BUG-010 stale heat is ignored while already queued deliveries still drain", async () => {
  const delivery = { id: 1, delivery_id: 1, status: "processing", claim_token: "claim", subscription_id: "row-1",
    endpoint, ...keys, payload: { title: "Queued earlier" } };
  const app = harness({ subscriptions: [installation()], deliveries: [delivery] });
  app.tables.notification_deliveries.push(delivery);
  app.tables.deal_heat_state.push({ thread_id: "deal", velocity_label: "hot", observed_at: "2026-10-03T12:20:00.000+00:00" });
  const result = await app.call("process", { scraped_at: "2026-10-03T12:10:00Z", deals: [
    { thread_id: "deal", velocity_label: "warming", title: "Stale deal", url: "/" },
  ] });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { ok: true, queued: 0, sent: 1, failed: 0 });
  assert.equal(app.tables.deal_heat_state[0].observed_at, "2026-10-03T12:20:00.000+00:00");
  assert.equal(app.sent.length, 1);
  assert.equal(delivery.status, "accepted");
});

test("BUG-010 freshness preserves microseconds and equal timestamps across UTC formats", async () => {
  const app = harness({ subscriptions: [installation()] });
  app.tables.deal_heat_state.push({ thread_id: "deal", velocity_label: "warming", observed_at: "2026-10-03T12:20:00.000100+00:00" });
  const deal = { thread_id: "deal", velocity_label: "hot", title: "Newly hot", url: "/" };
  assert.equal((await app.call("process", { scraped_at: "2026-10-03T12:20:00.000200Z", deals: [deal] })).status, 200);
  assert.equal(app.tables.notification_deliveries.length, 1, "a newer observation within the same millisecond is processed");
  app.tables.deal_heat_state[0].observed_at = "2026-10-03T12:20:00.000200+00:00";
  app.tables.push_subscriptions.push(installation({ id: "later-subscription" }));
  assert.equal((await app.call("process", { scraped_at: "2026-10-03T12:20:00.000200000Z", deals: [deal] })).status, 200);
  assert.equal(app.tables.notification_deliveries.length, 1, "equal instants do not create retroactive alerts for a later enrollment");
  assert.equal(app.tables.deal_heat_state[0].observed_at, "2026-10-03T12:20:00.000200+00:00");
});

test("BUG-011 every prior heat row is read despite a smaller REST row cap", async () => {
  const app = harness({ rowCap: 2 });
  const deals = Array.from({ length: 5 }, (_, index) => ({ thread_id: "deal-" + index,
    velocity_label: "hot", title: "Already hot", url: "/" }));
  assert.equal((await app.call("process", { scraped_at: "2026-10-03T12:00:00Z", deals })).status, 200);
  app.tables.push_subscriptions.push(installation());
  assert.equal((await app.call("process", { scraped_at: "2026-10-03T12:10:00Z", deals })).status, 200);
  assert.equal(app.tables.notification_deliveries.length, 0, "omitted heat rows cannot cause retroactive first-observation alerts");
  assert.ok(app.queries.filter((query) => query.table === "deal_heat_state" && query.mode === "select").length >= 4);
});

test("PostgREST quoted heat IDs preserve prior observations for later enrollment", async () => {
  const ids = ['"quoted-id"', "quoted-id", "a\\,b", "a,b", 'a",b', "a(\\b)", " left-space", "\tleft-tab"];
  const app = harness({ modelPostgrestFilters: true, rowCap: 3 });
  const initial = validatedPublishedSnapshot(ids.map((thread_id) => publishedDeal({ thread_id })));
  assert.equal((await app.call("process", initial)).status, 200);
  app.tables.push_subscriptions.push(installation());
  const result = await app.call("process", { ...initial, scraped_at: "2026-07-18T13:10:00Z" });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).queued, 0, "a subscriber enrolled after the hot observation receives no retroactive alert");
  assert.equal(app.tables.notification_deliveries.length, 0);
  assert.deepEqual(app.tables.deal_heat_state.map((row) => row.thread_id), ids, "quote and escape aliases retain separate identities");
  assert.ok(app.tables.deal_heat_state.every((row) => row.observed_at === "2026-07-18T13:10:00Z"));
});

test("PostgREST heat list helper round-trips quoted, injected, Unicode and control IDs", () => {
  const ids = ['12345678', '123e4567-e89b-42d3-a456-426614174000', 'Café 🛒', 'replacement\uFFFD',
    'comma,id', '(parentheses)', '"quote"', 'slash\\value', 'a\\,b', '") ,neighbor', ' leading space', '\tleading tab',
    'line\nfeed', '\nleading-line-feed', 'carriage\rreturn', 'tab\tvalue', '\u0001control', 'trailing\\'];
  assert.ok(ids.every(logic.isJsonbCompatibleText));
  const app = harness();
  const url = new URL("https://fixture.test/rest/v1/deal_heat_state");
  url.searchParams.append("thread_id", "in." + app.heatStateFilterValue(ids));
  assert.deepEqual(modelPostgrestList(url.searchParams.get("thread_id")), ids,
    "PostgREST's escaped literal grammar preserves each ID instead of interpreting delimiters or JSON control escapes");
});

test("PostgREST heat pagination retains raw quote and backslash cursors across 500 rows", async () => {
  const ids = Array.from({ length: 507 }, (_value, index) => '"' + String(index).padStart(3, "0") + '\\cursor"');
  const app = harness({ modelPostgrestFilters: true, rowCap: 3 });
  const initial = validatedPublishedSnapshot(ids.map((thread_id) => publishedDeal({ thread_id })));
  assert.equal((await app.call("process", initial)).status, 200);
  app.tables.push_subscriptions.push(installation());
  const result = await app.call("process", { ...initial, scraped_at: "2026-07-18T13:10:00Z" });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).queued, 0);
  const reads = app.queries.filter((query) => query.table === "deal_heat_state" && query.mode === "select");
  assert.equal(reads.length, 171, "the seed read and all 169 populated pages plus the terminal read complete");
  assert.deepEqual(reads.flatMap((query) => query.gtValues.map((cursor) => cursor.value)),
    ids.filter((_id, index) => index % 3 === 2), "scalar gt cursors preserve literal quotes and backslashes");
  assert.equal(app.tables.deal_heat_state.length, ids.length);
  assert.equal(app.tables.notification_deliveries.length, 0);
});

test("BUG-011 a later heat-page failure cannot enqueue notifications or advance heat", async () => {
  let pages = 0;
  const app = harness({ rowCap: 2, subscriptions: [installation()], queryError(table, mode) {
    if (table === "deal_heat_state" && mode === "select" && ++pages === 2) return { code: "XX000", message: "injected heat page failure" };
    return null;
  } });
  app.tables.deal_heat_state.push(...Array.from({ length: 5 }, (_, index) => ({
    thread_id: "deal-" + index, velocity_label: "warming", observed_at: "2026-10-03T12:00:00Z",
  })));
  const before = structuredClone(app.tables.deal_heat_state);
  assert.equal((await app.call("process", { scraped_at: "2026-10-03T12:10:00Z", deals:
    before.map((deal) => ({ ...deal, velocity_label: "hot", title: "Newly hot", url: "/" })),
  })).status, 500);
  assert.equal(app.tables.notification_deliveries.length, 0);
  assert.deepEqual(app.tables.deal_heat_state, before);
});

test("numeric velocity settings validate before queries and preserve existing preferences when omitted", async () => {
  const custom = { warming: 8, hot: 16, surging: 24, blazing: 32, "on fire": 40, inferno: 48 };
  const request = {
    installationId: "installation-1", managementSecret: "secret", thresholds: ["hot"],
    subscription: { endpoint, keys },
  };
  for (const invalid of [null, {}, [], { ...custom, hot: 8 }, { ...custom, hot: "16" },
    { ...custom, warming: 0 }, { ...custom, inferno: 9007199254740992 }, { ...custom, extra: 1 }]) {
    const app = harness({ subscriptions: [installation()] });
    const result = await app.call("subscribe", { ...request, velocityThresholds: invalid });
    assert.equal(result.status, 400);
    assert.equal((await result.json()).code, "invalid_velocity_thresholds");
    assert.equal(app.queries.length, 0, "invalid settings cannot read or change an installation");
  }
  const app = harness({ subscriptions: [installation({ velocity_thresholds: custom })] });
  let result = await app.call("subscribe", request);
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).velocityThresholds, custom);
  assert.deepEqual(app.tables.push_subscriptions[0].velocity_thresholds, custom);
  result = await app.call("subscribe", { ...request, velocityThresholds: logic.DEFAULT_VELOCITY_THRESHOLDS });
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).velocityThresholds, logic.DEFAULT_VELOCITY_THRESHOLDS);
  assert.deepEqual(app.tables.push_subscriptions[0].velocity_thresholds, logic.DEFAULT_VELOCITY_THRESHOLDS);
  const fresh = harness();
  result = await fresh.call("subscribe", { thresholds: ["hot"], subscription: { endpoint, keys } });
  assert.equal(result.status, 200);
  assert.equal(fresh.tables.push_subscriptions[0].velocity_thresholds, null);
  assert.deepEqual((await result.json()).velocityThresholds, logic.DEFAULT_VELOCITY_THRESHOLDS);
});

test("actual notification handler persists numeric history and queues custom crossings without a published-label transition", async () => {
  const custom = { warming: 8, hot: 16, surging: 24, blazing: 32, "on fire": 40, inferno: 48 };
  const app = harness({ subscriptions: [installation({ velocity_thresholds: custom })] });
  const first = validatedPublishedSnapshot([publishedDeal({ recent_velocity: 15, lifetime_velocity: 15,
    velocity_label: "warming" })]);
  let result = await app.call("process", first);
  assert.equal(result.status, 200);
  assert.equal(app.tables.notification_deliveries.length, 0);
  assert.equal(app.tables.deal_heat_state[0].effective_velocity, 15);
  assert.equal(app.tables.deal_heat_state[0].has_velocity_metrics, true);
  const second = { ...first, scraped_at: "2026-07-18T13:10:00Z", deals: [
    { ...first.deals[0], recent_velocity: 16, lifetime_velocity: 16 },
  ] };
  result = await app.call("process", second);
  assert.deepEqual(await result.json(), { ok: true, queued: 1, sent: 0, failed: 0 });
  assert.equal(app.tables.notification_deliveries.length, 1);
  assert.equal(app.tables.notification_deliveries[0].velocity_label, "hot");
  assert.equal(app.tables.notification_deliveries[0].payload.title, "HOT: " + first.deals[0].title);
  assert.equal(app.tables.deal_heat_state[0].effective_velocity, 16);
  assert.equal((await app.call("process", second)).status, 200);
  assert.equal(app.tables.notification_deliveries.length, 1, "equal observations preserve once-per-tier delivery");
  const stale = { ...first, deals: [{ ...first.deals[0], recent_velocity: 48 }] };
  assert.equal((await app.call("process", stale)).status, 200);
  assert.equal(app.tables.deal_heat_state[0].effective_velocity, 16);
});

test("notification snapshots reject malformed numeric metrics before database access", async () => {
  for (const field of ["recent_velocity", "lifetime_velocity"]) {
    for (const invalid of ["18", true, {}, []]) {
      const app = harness({ subscriptions: [installation()] });
      const result = await app.call("process", { scraped_at: "2026-11-29T12:00:00Z", deals: [
        publishedDeal({ [field]: invalid }),
      ] });
      assert.equal(result.status, 400);
      assert.equal(app.queries.length, 0);
    }
  }
});
