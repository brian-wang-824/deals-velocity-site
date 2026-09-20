import assert from "node:assert/strict";
import { createECDH, createHash, webcrypto } from "node:crypto";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import * as logic from "../../supabase/functions/notifications/logic.mjs";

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

function harness(options = {}) {
  const tables = { push_subscriptions: options.subscriptions || [], notification_deliveries: [], deal_heat_state: [] };
  const queries = [];
  const deliveries = options.deliveries || [];
  const sent = [];
  const supabase = {
    from(table) {
      const query = {
        mode: "select", filters: [], single: false, maximum: Infinity,
        select() { return this; },
        eq(key, value) { this.filters.push((row) => row[key] === value); return this; },
        gt(key, value) { this.filters.push((row) => row[key] > value); return this; },
        in(key, values) { this.filters.push((row) => values.includes(row[key])); return this; },
        order(key) { this.orderKey = key; return this; },
        limit(value) { this.maximum = value; return this; },
        maybeSingle() { this.single = true; return this; },
        update(value) { this.mode = "update"; this.value = value; return this; },
        insert(value) { this.mode = "insert"; this.value = value; return this; },
        upsert(value, settings) { this.mode = "upsert"; this.value = value; this.settings = settings; return this; },
        delete() { this.mode = "delete"; return this; },
        then(resolve) {
          queries.push({ table, mode: this.mode });
          const injectedError = options.queryError && options.queryError(table, this.mode);
          if (injectedError) return Promise.resolve(resolve({ data: null, error: injectedError }));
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
    crypto: webcrypto, TextEncoder, TextDecoder, Uint8Array, Response, Request, URL, btoa,
    console: { error() {} },
  };
  vm.runInNewContext(source, context, { filename: "notifications/index.ts" });
  return { tables, queries, sent, handle: handler, async call(path, body) {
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
