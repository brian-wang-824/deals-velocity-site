const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { performance } = require("perf_hooks");
const vm = require("vm");

const APP_SOURCE = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const MEBIBYTE = 1024 * 1024;

const DATA_CONFIG = {
  publicationUrl: "https://project.supabase.co/rest/v1/deal_data_publications",
  snapshotBaseUrl: "https://project.supabase.co/storage/v1/object/public/deal-snapshots/",
  publishableKey: "sb_publishable_test",
};

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function versionFor(index) {
  return index.toString(16).padStart(64, "0");
}

function snapshotPath(version) {
  return `v1/2026/08/09/${version}.json`;
}

function publication(version, scrapedAt, dealCount) {
  return [{
    version,
    snapshot_path: snapshotPath(version),
    scraped_at: scrapedAt,
    deal_count: dealCount,
  }];
}

function publishedDeal(index, overrides = {}) {
  const postedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  return Object.assign({
    thread_id: String(index),
    title: `Alpha deal ${index}`,
    url: `https://example.test/deal/${index}`,
    store: "Example store",
    price: "$10",
    original_price: "$20",
    discount_percentage: 50,
    comments: 2,
    views: 100,
    posted_time: postedAt,
    posted_time_source: "card",
    posted_label: "1 hour ago",
    found_by: "Example user",
    is_new: false,
    image_url: null,
    recent_velocity: 6,
    lifetime_velocity: 3,
    vote_delta: 1,
    velocity_label: "warming",
    votes: 100 - index,
  }, overrides);
}

function queueFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (!responses.length) throw new Error(`Unexpected request to ${url}`);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { calls, fetchImpl };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

function browserElement(id, initialValue, focusState) {
  const listeners = {};
  let html = "";
  const element = {
    id,
    value: initialValue || "",
    textContent: "",
    attributes: {},
    buttons: [],
    focusCount: 0,
    renderCount: 0,
    retryButton: null,
    addEventListener(event, listener) {
      listeners[event] = listener;
    },
    emit(event) {
      return listeners[event] && listeners[event]();
    },
    setAttribute(name, value) {
      element.attributes[name] = value;
    },
    contains(candidate) {
      return candidate === element || element.buttons.includes(candidate);
    },
    focus() {
      element.focusCount += 1;
      focusState.activeElement = element;
    },
    querySelector(selector) {
      if (selector === ".retry-button") return element.retryButton;
      return null;
    },
    querySelectorAll() {
      return element.buttons.filter((button) => !button.disabled);
    },
  };

  Object.defineProperty(element, "innerHTML", {
    get: () => html,
    set: (value) => {
      const removedFocusedChild = element.buttons.includes(focusState.activeElement);
      html = value;
      element.renderCount += 1;
      element.buttons = [];
      if (removedFocusedChild) focusState.activeElement = null;
      if (id !== "pagination") return;

      const buttonPattern = /<button\s+([^>]*)>/g;
      let match;
      while ((match = buttonPattern.exec(value))) {
        const attributes = match[1];
        const pageMatch = attributes.match(/data-page="([^"]+)"/);
        const labelMatch = attributes.match(/aria-label="([^"]+)"/);
        if (!pageMatch) continue;
        const buttonListeners = {};
        const button = {
          dataset: { page: pageMatch[1] },
          disabled: /\bdisabled\b/.test(attributes),
          ariaLabel: labelMatch ? labelMatch[1] : null,
          ariaCurrent: /\baria-current="page"/.test(attributes) ? "page" : null,
          addEventListener(event, listener) {
            buttonListeners[event] = listener;
          },
          emit(event) {
            if (event === "click") button.focus();
            return buttonListeners[event] && buttonListeners[event]();
          },
          focus() {
            focusState.activeElement = button;
          },
          getAttribute(name) {
            if (name === "aria-label") return button.ariaLabel;
            if (name === "aria-current") return button.ariaCurrent;
            return null;
          },
        };
        element.buttons.push(button);
      }
    },
  });
  return element;
}

function createBrowserApp(responses) {
  const requests = queueFetch(responses);
  const errors = [];
  const focusState = { activeElement: null };
  const elements = {
    search: browserElement("search", "", focusState),
    sort: browserElement("sort", "velocity", focusState),
    "posted-window": browserElement("posted-window", "12h", focusState),
    "deals-list": browserElement("deals-list", "", focusState),
    pagination: browserElement("pagination", "", focusState),
    "results-meta": browserElement("results-meta", "", focusState),
    "last-updated": browserElement("last-updated", "", focusState),
    "next-refresh": browserElement("next-refresh", "", focusState),
  };
  const intervalTimers = [];
  const document = {
    get activeElement() {
      return focusState.activeElement;
    },
    getElementById(id) {
      return elements[id];
    },
    createElement() {
      const value = { innerHTML: "" };
      Object.defineProperty(value, "textContent", {
        set(text) {
          value.innerHTML = String(text)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
        },
      });
      return value;
    },
  };
  const context = {
    AbortController,
    URL,
    console: {
      error(...args) {
        errors.push(args);
      },
    },
    Date,
    document,
    fetch: requests.fetchImpl,
    Intl,
    module: { exports: {} },
    setInterval(callback, delay) {
      const timer = { callback, delay };
      intervalTimers.push(timer);
      return timer;
    },
    clearInterval() {},
    setTimeout,
    clearTimeout,
    window: {
      DATA_CONFIG,
      matchMedia: () => ({ matches: true }),
      scrollTo: () => {},
    },
  };

  vm.createContext(context);
  vm.runInContext(APP_SOURCE, context, { filename: "app.js" });
  return { context, document, elements, errors, intervalTimers, requests, window: context.window };
}

function realmValue(context, expression) {
  return vm.runInContext(expression, context);
}

function pollTimer(intervalTimers) {
  const timer = intervalTimers.find((candidate) => candidate.delay === 60000);
  assert.ok(timer, "the application must keep its existing one-minute publication poll");
  return timer;
}

async function testSnapshotApiContract() {
  const initialTime = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const nextTime = new Date(Date.parse(initialTime) + 60 * 1000).toISOString();
  const invalidTime = new Date(Date.parse(nextTime) + 60 * 1000).toISOString();
  const initialVersion = versionFor(1);
  const nextVersion = versionFor(2);
  const invalidVersion = versionFor(3);
  const initialDeal = publishedDeal(1, {
    title: "Original immutable deal",
    feature_fixture: {
      labels: ["one", "two"],
      nested: { score: 7 },
    },
  });
  const initialSnapshot = {
    scraped_at: initialTime,
    deals: [initialDeal],
    count: 1,
  };
  const responses = [
    jsonResponse(publication(initialVersion, initialTime, 1)),
    jsonResponse(initialSnapshot),
  ];
  const app = createBrowserApp(responses);
  const api = app.window.DealsVelocityApp;

  assert.ok(api, "the browser API must be installed before the initial async load settles");
  assert.ok(Object.isFrozen(api), "the browser API must be frozen");
  assert.deepStrictEqual(
    Array.from(Reflect.ownKeys(api)).sort(),
    [
      "clearVisibleThreadIds",
      "getCurrentSnapshot",
      "setVisibleThreadIds",
      "subscribeSnapshots",
      "subscribeViewOwner",
    ],
    "the public API must expose only the frozen contract",
  );
  assert.strictEqual(api.getCurrentSnapshot(), null);
  assert.throws(() => api.subscribeSnapshots("not a listener"), /listener/i);

  const earlyDescriptors = [];
  let coreWasRenderedBeforeDelivery = false;
  const unsubscribeEarly = api.subscribeSnapshots((descriptor) => {
    earlyDescriptors.push(descriptor);
    coreWasRenderedBeforeDelivery = app.elements["deals-list"].innerHTML.includes(
      descriptor.deals[0].title,
    );
  });
  assert.strictEqual(earlyDescriptors.length, 0, "there is no immediate callback before a snapshot exists");

  await flush();
  assert.strictEqual(earlyDescriptors.length, 1);
  assert.strictEqual(coreWasRenderedBeforeDelivery, true, "delivery follows the core state swap and render");

  const descriptor = api.getCurrentSnapshot();
  assert.strictEqual(descriptor, earlyDescriptors[0], "getCurrentSnapshot returns the shared descriptor");
  assert.strictEqual(descriptor.version, initialVersion);
  assert.strictEqual(descriptor.scrapedAt, initialTime);
  assert.ok(Object.isFrozen(descriptor));
  assert.ok(Object.isFrozen(descriptor.deals));
  assert.ok(Object.isFrozen(descriptor.deals[0]));
  assert.ok(Object.isFrozen(descriptor.deals[0].feature_fixture));
  assert.ok(Object.isFrozen(descriptor.deals[0].feature_fixture.labels));
  assert.ok(Object.isFrozen(descriptor.deals[0].feature_fixture.nested));
  assert.ok(Object.isFrozen(descriptor.heatThresholds));
  assert.deepStrictEqual(Array.from(descriptor.heatThresholds), [12, 18, 24, 30, 36, 42]);
  assert.notStrictEqual(descriptor.deals, initialSnapshot.deals);
  assert.notStrictEqual(descriptor.deals[0], initialDeal);
  assert.notStrictEqual(descriptor.deals[0].feature_fixture, initialDeal.feature_fixture);

  const immediateDescriptors = [];
  const unsubscribeImmediate = api.subscribeSnapshots((value) => immediateDescriptors.push(value));
  assert.deepStrictEqual(immediateDescriptors, [descriptor], "late subscribers receive the current descriptor synchronously");
  assert.strictEqual(Reflect.set(descriptor.deals[0], "title", "Mutated title"), false);
  assert.strictEqual(Reflect.set(descriptor.deals[0].feature_fixture.nested, "score", 99), false);

  const realmInitialIds = realmValue(app.context, "['1']");
  api.setVisibleThreadIds("mutation-check", realmInitialIds);
  assert.ok(app.elements["deals-list"].innerHTML.includes("Original immutable deal"));
  assert.ok(!app.elements["deals-list"].innerHTML.includes("Mutated title"));
  api.clearVisibleThreadIds("mutation-check");

  let throwingCalls = 0;
  const errorsBeforeThrowingSubscription = app.errors.length;
  const unsubscribeThrowing = api.subscribeSnapshots(() => {
    throwingCalls += 1;
    throw new Error("fixture subscriber failure");
  });
  assert.strictEqual(throwingCalls, 1, "a throwing late subscriber is still invoked immediately");
  assert.ok(app.errors.length > errorsBeforeThrowingSubscription, "listener failures are reported");

  const nextDeal = publishedDeal(1, {
    title: "New committed deal",
    feature_fixture: { labels: ["three"], nested: { score: 9 } },
  });
  responses.push(
    jsonResponse(publication(nextVersion, nextTime, 1)),
    jsonResponse({ scraped_at: nextTime, deals: [nextDeal], count: 1 }),
  );
  await pollTimer(app.intervalTimers).callback();

  assert.strictEqual(throwingCalls, 2, "a listener failure does not remove it from future delivery");
  assert.strictEqual(earlyDescriptors.length, 2);
  assert.strictEqual(immediateDescriptors.length, 2, "one listener cannot block another listener");
  assert.strictEqual(earlyDescriptors[1], immediateDescriptors[1], "all listeners share one descriptor");
  assert.strictEqual(api.getCurrentSnapshot().version, nextVersion);
  assert.ok(app.elements["deals-list"].innerHTML.includes("New committed deal"));

  responses.push(jsonResponse(publication(nextVersion, nextTime, 1)));
  await pollTimer(app.intervalTimers).callback();
  assert.strictEqual(earlyDescriptors.length, 2, "an unchanged publication does not notify subscribers");

  responses.push(
    jsonResponse(publication(invalidVersion, invalidTime, 1)),
    jsonResponse({ scraped_at: invalidTime, deals: [null], count: 1 }),
  );
  await pollTimer(app.intervalTimers).callback();
  assert.strictEqual(earlyDescriptors.length, 2, "an invalid snapshot does not notify subscribers");
  assert.strictEqual(api.getCurrentSnapshot().version, nextVersion, "an invalid snapshot preserves the descriptor");
  assert.ok(app.elements["deals-list"].innerHTML.includes("New committed deal"));

  unsubscribeEarly();
  unsubscribeEarly();
  unsubscribeImmediate();
  unsubscribeImmediate();
  unsubscribeThrowing();
  unsubscribeThrowing();
}

function assertInvalidViewCallLeavesState(app, operation) {
  const api = app.window.DealsVelocityApp;
  const descriptorBefore = api.getCurrentSnapshot();
  const htmlBefore = app.elements["deals-list"].innerHTML;
  const resultsBefore = app.elements["results-meta"].textContent;
  const renderCountBefore = app.elements["deals-list"].renderCount;
  assert.throws(operation);
  assert.strictEqual(api.getCurrentSnapshot(), descriptorBefore);
  assert.strictEqual(app.elements["deals-list"].innerHTML, htmlBefore);
  assert.strictEqual(app.elements["results-meta"].textContent, resultsBefore);
  assert.strictEqual(app.elements["deals-list"].renderCount, renderCountBefore);
}

async function testExternalViewContract() {
  const scrapedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const currentPost = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const oldPost = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString();
  const unsafeId = 'unsafe"<&>';
  const deals = Array.from({ length: 60 }, (_value, index) => {
    const number = index + 1;
    return publishedDeal(number, {
      thread_id: number === 1 ? unsafeId : String(number),
      title: `${number <= 40 ? "Alpha" : "Beta"} deal ${number}`,
      posted_time: number === 60 ? oldPost : currentPost,
      votes: number === 60 ? 1000 : number === 41 ? 500 : number,
    });
  });
  const responses = [
    jsonResponse(publication(versionFor(10), scrapedAt, deals.length)),
    jsonResponse({ scraped_at: scrapedAt, deals, count: deals.length }),
  ];
  const app = createBrowserApp(responses);
  await flush();

  const api = app.window.DealsVelocityApp;
  assert.strictEqual(
    app.elements["results-meta"].textContent,
    "Showing 1-25 of 59 tickets",
    "without an owner, the existing posted filter and pagination remain active",
  );
  assert.ok(
    app.elements["deals-list"].innerHTML.includes(
      'data-thread-id="unsafe&quot;&lt;&amp;&gt;"',
    ),
    "the card thread ID must use the existing HTML escaping path",
  );

  assert.throws(() => api.subscribeViewOwner(null), /listener/i);
  const ownerEvents = [];
  const unsubscribeOwner = api.subscribeViewOwner((owner) => ownerEvents.push(owner));
  assert.deepStrictEqual(ownerEvents, [null], "owner subscriptions immediately receive null");

  let throwingOwnerCalls = 0;
  const ownerErrorsBefore = app.errors.length;
  const unsubscribeThrowingOwner = api.subscribeViewOwner(() => {
    throwingOwnerCalls += 1;
    throw new Error("fixture owner failure");
  });
  assert.strictEqual(throwingOwnerCalls, 1);
  assert.ok(app.errors.length > ownerErrorsBefore);

  const validEmptyIds = realmValue(app.context, "[]");
  const invalidCalls = [
    () => api.setVisibleThreadIds("", validEmptyIds),
    () => api.setVisibleThreadIds("Uppercase", validEmptyIds),
    () => api.setVisibleThreadIds("1-owner", validEmptyIds),
    () => api.setVisibleThreadIds("a_owner", validEmptyIds),
    () => api.setVisibleThreadIds(`a${"b".repeat(40)}`, validEmptyIds),
    () => api.setVisibleThreadIds("valid-owner", { thread: "1" }),
    () => api.setVisibleThreadIds("valid-owner", realmValue(app.context, "['1', '1']")),
    () => api.setVisibleThreadIds("valid-owner", realmValue(app.context, "['']")),
    () => api.setVisibleThreadIds("valid-owner", realmValue(app.context, "[1]")),
    () => api.setVisibleThreadIds("valid-owner", ["😀".repeat(129)]),
    () => api.setVisibleThreadIds(
      "valid-owner",
      Array.from({ length: 1001 }, (_value, index) => String(index)),
    ),
    () => api.setVisibleThreadIds("valid-owner", validEmptyIds, null),
    () => api.setVisibleThreadIds("valid-owner", validEmptyIds, realmValue(app.context, "[]")),
    () => api.setVisibleThreadIds(
      "valid-owner",
      validEmptyIds,
      realmValue(app.context, "({ unknown: true })"),
    ),
    () => api.setVisibleThreadIds(
      "valid-owner",
      validEmptyIds,
      realmValue(app.context, "({ resetPage: 'yes' })"),
    ),
    () => api.clearVisibleThreadIds("invalid owner"),
  ];
  invalidCalls.forEach((operation) => assertInvalidViewCallLeavesState(app, operation));
  assert.deepStrictEqual(ownerEvents, [null], "invalid calls cannot change ownership");
  assert.strictEqual(throwingOwnerCalls, 1, "invalid calls cannot emit owner changes");

  app.context.fixtureIds = [unsafeId].concat(
    Array.from({ length: 29 }, (_value, index) => String(index + 2)),
  );
  const firstSet = realmValue(app.context, "new Set(fixtureIds)");
  api.setVisibleThreadIds("first-owner", firstSet);
  assert.deepStrictEqual(ownerEvents, [null, "first-owner"]);
  assert.strictEqual(throwingOwnerCalls, 2, "owner listener failures do not block another listener");
  assert.strictEqual(app.elements["results-meta"].textContent, "Showing 1-25 of 30 tickets");

  const pageTwo = app.elements.pagination.buttons.find((button) => button.dataset.page === "2");
  assert.ok(pageTwo);
  pageTwo.emit("click");
  assert.strictEqual(app.elements["results-meta"].textContent, "Showing 26-30 of 30 tickets");

  app.context.fixtureIds = [unsafeId].concat(
    Array.from({ length: 27 }, (_value, index) => String(index + 2)),
  );
  const reducedSet = realmValue(app.context, "new Set(fixtureIds)");
  api.setVisibleThreadIds(
    "first-owner",
    reducedSet,
    realmValue(app.context, "({ resetPage: false })"),
  );
  assert.strictEqual(
    app.elements["results-meta"].textContent,
    "Showing 26-28 of 28 tickets",
    "a same-owner background refresh preserves a valid current page",
  );
  assert.deepStrictEqual(ownerEvents, [null, "first-owner"], "ID-only changes are not owner changes");

  const renderCountBeforeNoOp = app.elements["deals-list"].renderCount;
  app.context.fixtureIds.reverse();
  const reorderedSameSet = realmValue(app.context, "new Set(fixtureIds)");
  api.setVisibleThreadIds(
    "first-owner",
    reorderedSameSet,
    realmValue(app.context, "({ resetPage: true })"),
  );
  assert.strictEqual(
    app.elements["deals-list"].renderCount,
    renderCountBeforeNoOp,
    "an order-independent identical set is a no-op even when resetPage is true",
  );
  assert.strictEqual(app.elements["results-meta"].textContent, "Showing 26-28 of 28 tickets");

  app.context.fixtureIds = [unsafeId].concat(
    Array.from({ length: 9 }, (_value, index) => String(index + 2)),
  );
  api.setVisibleThreadIds(
    "first-owner",
    realmValue(app.context, "new Set(fixtureIds)"),
    realmValue(app.context, "({ resetPage: false })"),
  );
  assert.strictEqual(
    app.elements["results-meta"].textContent,
    "Showing 1-10 of 10 tickets",
    "a same-owner background refresh lets existing pagination clamp an invalid page",
  );

  app.context.fixtureIds = [unsafeId].concat(
    Array.from({ length: 29 }, (_value, index) => String(index + 2)),
  );
  api.setVisibleThreadIds(
    "first-owner",
    realmValue(app.context, "new Set(fixtureIds)"),
    realmValue(app.context, "({ resetPage: false })"),
  );
  app.elements.pagination.buttons.find((button) => button.dataset.page === "2").emit("click");
  assert.strictEqual(app.elements["results-meta"].textContent, "Showing 26-30 of 30 tickets");

  app.context.fixtureIds = [unsafeId].concat(
    Array.from({ length: 28 }, (_value, index) => String(index + 2)),
  );
  api.setVisibleThreadIds(
    "first-owner",
    realmValue(app.context, "new Set(fixtureIds)"),
    realmValue(app.context, "({ resetPage: true })"),
  );
  assert.strictEqual(
    app.elements["results-meta"].textContent,
    "Showing 1-25 of 29 tickets",
    "a same-owner user activation resets to page one",
  );
  app.elements.pagination.buttons.find((button) => button.dataset.page === "2").emit("click");

  api.setVisibleThreadIds(
    "second-owner",
    realmValue(app.context, "new Set(fixtureIds)"),
  );
  assert.strictEqual(
    app.elements["results-meta"].textContent,
    "Showing 1-25 of 29 tickets",
    "a new owner always resets to page one even when its ID set is identical",
  );
  assert.deepStrictEqual(ownerEvents, [null, "first-owner", "second-owner"]);

  const renderCountBeforeInactiveClear = app.elements["deals-list"].renderCount;
  api.clearVisibleThreadIds("first-owner");
  assert.strictEqual(app.elements["deals-list"].renderCount, renderCountBeforeInactiveClear);
  assert.deepStrictEqual(ownerEvents, [null, "first-owner", "second-owner"]);

  app.context.fixtureIds = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "41", "60", "absent"];
  api.setVisibleThreadIds(
    "second-owner",
    realmValue(app.context, "new Set(fixtureIds)"),
    realmValue(app.context, "({ resetPage: false })"),
  );
  assert.strictEqual(
    app.elements["results-meta"].textContent,
    "Showing 1-10 of 10 tickets",
    "the external set cannot expose an absent ID and still intersects the 12-hour filter",
  );

  app.elements.search.value = "Beta";
  app.elements.search.emit("input");
  assert.strictEqual(
    app.elements["results-meta"].textContent,
    "Showing 1-1 of 1 tickets",
    "the existing search filter intersects the active owner set",
  );
  assert.ok(app.elements["deals-list"].innerHTML.includes("Beta deal 41"));

  app.elements["posted-window"].value = "24h";
  app.elements["posted-window"].emit("change");
  assert.strictEqual(
    app.elements["results-meta"].textContent,
    "Showing 1-2 of 2 tickets",
    "changing the existing posted window continues to compose with the active owner",
  );
  app.elements.sort.value = "votes";
  app.elements.sort.emit("change");
  const betaHtml = app.elements["deals-list"].innerHTML;
  assert.ok(betaHtml.indexOf("Beta deal 60") < betaHtml.indexOf("Beta deal 41"));

  api.clearVisibleThreadIds("second-owner");
  assert.deepStrictEqual(ownerEvents, [null, "first-owner", "second-owner", null]);
  assert.strictEqual(throwingOwnerCalls, 4, "throwing owner listeners continue receiving future changes");
  assert.strictEqual(
    app.elements["results-meta"].textContent,
    "Showing 1-20 of 20 tickets",
    "clear restores the existing search, posted-window, sort, and page-one journey",
  );

  app.elements.search.value = "";
  app.elements.search.emit("input");
  app.elements["posted-window"].value = "12h";
  app.elements["posted-window"].emit("change");
  assert.strictEqual(app.elements["results-meta"].textContent, "Showing 1-25 of 59 tickets");

  app.context.fixtureIds = Array.from({ length: 1000 }, (_value, index) => String(index + 1));
  assert.doesNotThrow(() => api.setVisibleThreadIds(
    `a${"b".repeat(39)}`,
    realmValue(app.context, "new Set(fixtureIds)"),
  ));
  assert.strictEqual(
    app.elements["results-meta"].textContent,
    "Showing 1-25 of 58 tickets",
    "the 1,000-ID upper bound is accepted while still intersecting the current snapshot",
  );
  api.clearVisibleThreadIds(`a${"b".repeat(39)}`);

  assert.doesNotThrow(() => api.setVisibleThreadIds("empty-owner", realmValue(app.context, "[]")));
  assert.strictEqual(app.elements["results-meta"].textContent, "No tickets match that search yet");
  api.clearVisibleThreadIds("empty-owner");

  unsubscribeOwner();
  unsubscribeOwner();
  unsubscribeThrowingOwner();
  unsubscribeThrowingOwner();
}

async function testDeepAcceptedSnapshotStillPublishes() {
  const scrapedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const deepFixture = {};
  let cursor = deepFixture;
  for (let depth = 0; depth < 5000; depth += 1) {
    cursor.next = {};
    cursor = cursor.next;
  }
  cursor.value = "deep fixture complete";

  const deal = publishedDeal(1, { deep_fixture: deepFixture });
  const responses = [
    jsonResponse(publication(versionFor(90), scrapedAt, 1)),
    jsonResponse({ scraped_at: scrapedAt, deals: [deal], count: 1 }),
  ];
  const app = createBrowserApp(responses);
  const deliveries = [];
  app.window.DealsVelocityApp.subscribeSnapshots((descriptor) => deliveries.push(descriptor));

  await flush();

  assert.strictEqual(deliveries.length, 1, "every accepted committed version reaches feature subscribers");
  assert.strictEqual(deliveries[0].version, versionFor(90));
  assert.notStrictEqual(deliveries[0].deals[0].deep_fixture, deepFixture);
  let clonedCursor = deliveries[0].deals[0].deep_fixture;
  for (let depth = 0; depth < 5000; depth += 1) {
    assert.ok(Object.isFrozen(clonedCursor));
    clonedCursor = clonedCursor.next;
  }
  assert.ok(Object.isFrozen(clonedCursor));
  assert.strictEqual(clonedCursor.value, "deep fixture complete");
}

function testJsonClonePreservesPrototypeNamedFields() {
  const { cloneJsonCompatible, createFeatureSnapshotDescriptor, deepFreezeJson } = require("../public/app.js");
  const source = JSON.parse('{"__proto__":{"polluted":"fixture"},"constructor":{"name":"fixture"},"nested":[{"__proto__":{"safe":true}},null,true,7,"text"]}');
  const cloned = deepFreezeJson(cloneJsonCompatible(source));

  assert.deepStrictEqual(cloned, source, "all JSON fields, including prototype names, survive cloning");
  assert.strictEqual(Object.getPrototypeOf(cloned), Object.prototype);
  assert.strictEqual(Object.getPrototypeOf(cloned.nested[0]), Object.prototype);
  assert.strictEqual(cloned.polluted, undefined, "prototype data remains an own property");
  assert.strictEqual(Object.prototype.polluted, undefined);
  assert.notStrictEqual(cloned.__proto__, source.__proto__);
  assert.notStrictEqual(cloned.nested, source.nested);
  assert.ok(Object.isFrozen(cloned));
  assert.ok(Object.isFrozen(cloned.__proto__));
  assert.ok(Object.isFrozen(cloned.nested));
  assert.ok(Object.isFrozen(cloned.nested[0].__proto__));

  assert.ok(!Object.isFrozen(cloneJsonCompatible(source)), "standalone cloning remains mutable");
  const descriptor = createFeatureSnapshotDescriptor({ scrapedAt: "2026-08-09T12:00:00Z", deals: [source] }, versionFor(99));
  assert.deepStrictEqual(descriptor.deals[0], source);
  assert.strictEqual(Object.getPrototypeOf(descriptor.deals[0]), Object.prototype);
  assert.ok(Object.isFrozen(descriptor.deals[0]));
  assert.ok(Object.isFrozen(descriptor.deals[0].__proto__));
  assert.ok(Object.isFrozen(descriptor.deals[0].nested[0].__proto__));

  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => cloneJsonCompatible(cyclic), /acyclic JSON/);
}

async function testReentrantOwnerNotificationsStayOrdered() {
  const scrapedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const deal = publishedDeal(1);
  const responses = [
    jsonResponse(publication(versionFor(91), scrapedAt, 1)),
    jsonResponse({ scraped_at: scrapedAt, deals: [deal], count: 1 }),
  ];
  const app = createBrowserApp(responses);
  await flush();

  const api = app.window.DealsVelocityApp;
  const firstEvents = [];
  const secondEvents = [];
  const lateEvents = [];
  let unsubscribeLate = null;

  const unsubscribeFirst = api.subscribeViewOwner((ownerId) => {
    firstEvents.push(ownerId);
    if (ownerId === "owner-a") {
      api.setVisibleThreadIds("owner-b", realmValue(app.context, "[]"));
      unsubscribeLate = api.subscribeViewOwner((lateOwnerId) => lateEvents.push(lateOwnerId));
    }
  });
  const unsubscribeSecond = api.subscribeViewOwner((ownerId) => secondEvents.push(ownerId));

  api.setVisibleThreadIds("owner-a", realmValue(app.context, "['1']"));

  assert.deepStrictEqual(firstEvents, [null, "owner-a", "owner-b"]);
  assert.deepStrictEqual(secondEvents, [null, "owner-a", "owner-b"]);
  assert.deepStrictEqual(
    lateEvents,
    ["owner-b"],
    "a subscriber added after a reentrant owner change gets one immediate current value",
  );
  const immediateCurrentOwner = [];
  const unsubscribeImmediate = api.subscribeViewOwner((ownerId) => immediateCurrentOwner.push(ownerId));
  assert.deepStrictEqual(immediateCurrentOwner, ["owner-b"]);

  unsubscribeFirst();
  unsubscribeSecond();
  unsubscribeLate();
  unsubscribeImmediate();
}

function makeMaximumFixture(scrapedAt) {
  const deals = Array.from({ length: 1000 }, (_value, index) => publishedDeal(index + 1, {
    performance_fixture: {
      nested: { index, flags: [true, false, null] },
      payload: "",
    },
  }));
  const targetBytes = 2 * MEBIBYTE - 16 * 1024;
  const emptyBytes = Buffer.byteLength(JSON.stringify({ scraped_at: scrapedAt, deals, count: 1000 }));
  const payloadLength = Math.floor((targetBytes - emptyBytes) / deals.length);
  assert.ok(payloadLength > 0, "the fixture's base shape must leave room for the payload");
  deals.forEach((deal) => {
    deal.performance_fixture.payload = "x".repeat(payloadLength);
  });
  const snapshot = { scraped_at: scrapedAt, deals, count: deals.length };
  const fixtureBytes = Buffer.byteLength(JSON.stringify(snapshot));
  assert.ok(fixtureBytes >= 1.9 * MEBIBYTE, "the performance fixture must stay near two mebibytes");
  assert.ok(fixtureBytes <= 2 * MEBIBYTE, "the performance fixture must not exceed two mebibytes");
  return { fixtureBytes, snapshot };
}

function percentile95(values) {
  const sorted = values.slice().sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

async function testMaximumSnapshotPerformance() {
  const initialTimeMs = Date.now() - 30 * 60 * 1000;
  const initialTime = new Date(initialTimeMs).toISOString();
  const maximum = makeMaximumFixture(initialTime);
  const responses = [
    jsonResponse(publication(versionFor(100), initialTime, 1000)),
    jsonResponse(maximum.snapshot),
  ];
  const app = createBrowserApp(responses);
  await flush();
  assert.strictEqual(app.window.DealsVelocityApp.getCurrentSnapshot().deals.length, 1000);

  let dispatchCount = 0;
  app.window.DealsVelocityApp.subscribeSnapshots(() => {
    dispatchCount += 1;
  });
  assert.strictEqual(dispatchCount, 1);

  const durations = [];
  const timer = pollTimer(app.intervalTimers);
  for (let run = 0; run < 20; run += 1) {
    const scrapedAt = new Date(initialTimeMs + (run + 1) * 1000).toISOString();
    maximum.snapshot.scraped_at = scrapedAt;
    responses.push(
      jsonResponse(publication(versionFor(101 + run), scrapedAt, 1000)),
      jsonResponse(maximum.snapshot),
    );
    const startedAt = performance.now();
    await timer.callback();
    durations.push(performance.now() - startedAt);
  }

  assert.strictEqual(dispatchCount, 21, "each changed valid snapshot dispatches exactly once");
  const p95 = percentile95(durations);
  const maximumCall = Math.max(...durations);
  const cpuModel = (os.cpus()[0] && os.cpus()[0].model) || "unknown CPU";
  console.log(
    `feature API performance: fixture=${maximum.fixtureBytes} bytes, p95=${p95.toFixed(2)}ms, ` +
      `max=${maximumCall.toFixed(2)}ms, node=${process.version}, platform=${process.platform}/${process.arch}, ` +
      `cpu=${cpuModel}`,
  );
  assert.ok(p95 <= 100, `20 warm maximum-size clone/freeze/render/dispatch runs had p95 ${p95.toFixed(2)}ms`);
  assert.ok(maximumCall < 200, `a maximum-size browser API update took ${maximumCall.toFixed(2)}ms`);
}

async function main() {
  await testSnapshotApiContract();
  await testExternalViewContract();
  await testDeepAcceptedSnapshotStillPublishes();
  testJsonClonePreservesPrototypeNamedFields();
  await testReentrantOwnerNotificationsStayOrdered();
  await testMaximumSnapshotPerformance();
  console.log("feature API contract tests passed");
}

const watchdog = setTimeout(() => {
  console.error(new Error("feature API contract tests exceeded the 30-second watchdog"));
  process.exitCode = 1;
}, 30000);

main().then(
  () => clearTimeout(watchdog),
  (error) => {
    clearTimeout(watchdog);
    console.error(error);
    process.exitCode = 1;
  },
);
