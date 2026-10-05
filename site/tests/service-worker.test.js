const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(path.join(__dirname, "../public/service-worker.js"), "utf8");

function createWorkerHarness() {
  const listeners = {};
  const notifications = [];
  const openedUrls = [];
  const self = {
    addEventListener(type, listener) {
      listeners[type] = listener;
    },
    registration: {
      showNotification(title, options) {
        notifications.push({ title, options });
        return Promise.resolve();
      },
    },
  };
  const clients = {
    openWindow(url) {
      openedUrls.push(url);
      return Promise.resolve();
    },
  };

  vm.runInNewContext(source, { clients, self }, { filename: "service-worker.js" });
  return { listeners, notifications, openedUrls };
}

async function dispatchPush(harness, data) {
  let waitUntilCallCount = 0;
  let pending;
  const event = {
    data,
    waitUntil(promise) {
      waitUntilCallCount += 1;
      pending = promise;
    },
  };

  assert.doesNotThrow(() => harness.listeners.push(event));
  assert.equal(waitUntilCallCount, 1, "push delivery must be kept alive exactly once");
  await pending;
  return harness.notifications[harness.notifications.length - 1];
}

function assertFallbackNotification(notification) {
  assert.equal(notification.title, "Order Up!");
  assert.equal(notification.options.body, "A deal reached one of your selected heat levels.");
  assert.equal(notification.options.icon, "/icons/app-icon-192.png");
  assert.equal(notification.options.badge, "/icons/notification-badge.png");
  assert.equal(notification.options.tag, "deal-velocity-alert");
  assert.equal(notification.options.renotify, false);
  assert.equal(notification.options.data.url, "/");
}

async function testValidPushPayload() {
  const harness = createWorkerHarness();
  const notification = await dispatchPush(harness, {
    json() {
      return {
        title: "HOT: Example deal",
        body: "Example body",
        icon: "/example-icon.png",
        tag: "example:hot",
        url: "/example-deal",
      };
    },
  });

  assert.equal(notification.title, "HOT: Example deal");
  assert.equal(notification.options.body, "Example body");
  assert.equal(notification.options.icon, "/example-icon.png");
  assert.equal(notification.options.tag, "example:hot");
  assert.equal(notification.options.data.url, "/example-deal");
}

async function testInvalidPushPayloadsUseFallback() {
  const invalidValues = [null, true, 42, "not an object", ["not", "an", "object"]];

  for (const invalidValue of invalidValues) {
    const harness = createWorkerHarness();
    const notification = await dispatchPush(harness, { json() { return invalidValue; } });
    assertFallbackNotification(notification);
  }

  const parseFailureHarness = createWorkerHarness();
  const parseFailureNotification = await dispatchPush(parseFailureHarness, {
    json() {
      throw new SyntaxError("invalid JSON");
    },
  });
  assertFallbackNotification(parseFailureNotification);

  const missingDataHarness = createWorkerHarness();
  assertFallbackNotification(await dispatchPush(missingDataHarness, null));
}

async function testWrongTypedFieldsUseFallbacks() {
  const harness = createWorkerHarness();
  const notification = await dispatchPush(harness, {
    json() {
      return {
        title: "HOT: Example deal",
        body: ["bad body"],
        icon: "/example-icon.png",
        tag: ["bad-tag"],
        url: { path: "/bad-url" },
      };
    },
  });

  assert.equal(notification.title, "HOT: Example deal");
  assert.equal(notification.options.body, "A deal reached one of your selected heat levels.");
  assert.equal(notification.options.icon, "/example-icon.png");
  assert.equal(notification.options.tag, "deal-velocity-alert");
  assert.equal(notification.options.data.url, "/");

  const wrongTitleHarness = createWorkerHarness();
  const wrongTitleNotification = await dispatchPush(wrongTitleHarness, {
    json() { return { title: 7 }; },
  });
  assertFallbackNotification(wrongTitleNotification);
}

async function testNotificationClick() {
  const harness = createWorkerHarness();
  let closed = 0;
  let pending;
  harness.listeners.notificationclick({
    notification: {
      close() { closed += 1; },
      data: { url: "/clicked-deal" },
    },
    waitUntil(promise) { pending = promise; },
  });
  await pending;

  assert.equal(closed, 1);
  assert.deepEqual(harness.openedUrls, ["/clicked-deal"]);

  harness.listeners.notificationclick({
    notification: {
      close() { closed += 1; },
      data: null,
    },
    waitUntil(promise) { pending = promise; },
  });
  await pending;

  assert.equal(closed, 2);
  assert.deepEqual(harness.openedUrls, ["/clicked-deal", "/"]);
}

async function testBoundedPublisherPayloadPreservesUnicodeDealDisplayAndClick() {
  const { validatePublicationBody } = await import("../../supabase/functions/deal-data/logic.mjs");
  const { notificationPayload, payloadByteLength, MAX_PUSH_PAYLOAD_BYTES } =
    await import("../../supabase/functions/notifications/logic.mjs");
  const threadId = "\u{1f6d2}".repeat(128);
  const stamp = "2026-07-18T13:00:00Z";
  const deal = {
    thread_id: threadId, title: "Café \u{1f6d2} USB Cable", url: "https://slickdeals.net/f/1", store: "店",
    price: "$10", original_price: null, discount_percentage: null, votes: 10, comments: 0, views: 0,
    posted_label: null, posted_time: stamp, posted_time_source: "card", found_by: null, is_new: false,
    image_url: "https://images.example.test/preview?token=" + "x".repeat(5000),
    recent_velocity: 12, lifetime_velocity: 12, vote_delta: 6, velocity_label: "hot",
    momentum_story: { sparkline_votes: Array(15).fill(null).concat(10) },
  };
  validatePublicationBody({
    parent_version: null,
    snapshot: { scraped_at: stamp, count: 1, deals: [deal] },
    state: { schema_version: 1, snapshots: [{ scraped_at: stamp, votes: { [threadId]: 10 } }] },
  });
  const metadata = { source: "both", matched_rule_count: 2 };
  const exactByteDeal = { ...deal, image_url: null, title: "Café \u{1f6d2} \"" };
  exactByteDeal.title += "x".repeat(MAX_PUSH_PAYLOAD_BYTES - payloadByteLength(notificationPayload(exactByteDeal, metadata)));
  const variants = [
    { deal, title: `HOT: ${deal.title}`, body: "店 · $10" },
    { deal: { ...deal, title: "\u{1f6d2}".repeat(1000) }, title: "HOT: Order Up!", body: "Keep Tabs found a match." },
    { deal: exactByteDeal, title: `HOT: ${exactByteDeal.title}`, body: "店 · $10" },
  ];
  for (const variant of variants) {
    const payload = notificationPayload(variant.deal, metadata);
    assert.ok(payloadByteLength(payload) <= MAX_PUSH_PAYLOAD_BYTES);
    const harness = createWorkerHarness();
    const notification = await dispatchPush(harness, {
      json() { return JSON.parse(JSON.stringify(payload)); },
    });
    assert.equal(notification.title, variant.title);
    assert.equal(notification.options.body, variant.body);
    assert.equal(notification.options.icon, "/icons/app-icon-192.png");
    assert.equal(notification.options.tag, `${threadId}:hot`);
    assert.equal(notification.options.data.url, deal.url);
    let pending;
    let closed = 0;
    harness.listeners.notificationclick({
      notification: { close() { closed += 1; }, data: notification.options.data },
      waitUntil(promise) { pending = promise; },
    });
    await pending;
    assert.equal(closed, 1);
    assert.deepEqual(harness.openedUrls, [deal.url]);
  }
}

(async function run() {
  await testValidPushPayload();
  await testInvalidPushPayloadsUseFallback();
  await testWrongTypedFieldsUseFallbacks();
  await testNotificationClick();
  await testBoundedPublisherPayloadPreservesUnicodeDealDisplayAndClick();
  console.log("service worker tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
