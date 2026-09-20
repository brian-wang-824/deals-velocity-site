const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(path.join(__dirname, "../public/notifications.js"), "utf8");
const thresholdValues = ["warming", "hot", "surging", "blazing", "on fire", "inferno"];

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function element(properties = {}) {
  const listeners = {};
  return Object.assign({
    checked: false,
    disabled: false,
    hidden: false,
    textContent: "",
    addEventListener(type, listener) {
      (listeners[type] || (listeners[type] = [])).push(listener);
    },
    async emit(type, event = {}) {
      const payload = Object.assign({ target: this }, event);
      for (const listener of listeners[type] || []) await listener(payload);
    },
    close() {},
    setAttribute() {},
    showModal() {},
  }, properties);
}

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; },
  };
}

function createLockManager() {
  const tails = new Map();
  return {
    request(name, _options, callback) {
      const previous = tails.get(name) || Promise.resolve();
      const result = previous.catch(() => {}).then(callback);
      tails.set(name, result.catch(() => {}));
      return result;
    },
  };
}

function assertSavedInstallation(storage, expected) {
  const actual = JSON.parse(storage.get("deal-alert-installation-v1"));
  assert.equal(Number.isFinite(actual.validatedAt), true);
  assert.deepEqual(
    actual.radarRules,
    expected.radarRules || { version: 1, rules: [] },
    "the acknowledged private Radar projection is stored with the installation",
  );
  const comparable = Object.assign({}, actual);
  delete comparable.validatedAt;
  delete comparable.intentToken;
  delete comparable.radarRules;
  const expectedComparable = Object.assign({}, expected);
  delete expectedComparable.radarRules;
  assert.deepEqual(comparable, expectedComparable);
}

function createHarness(options = {}) {
  const storage = options.storage || new Map();
  const calls = [];
  const counters = { permission: 0, subscribe: 0, unsubscribe: 0 };
  const subscriptionState = options.subscriptionState || {};
  const originalEndpoint = options.subscriptionEndpoint || "https://push.test/original";
  if (options.installation) {
    storage.set("deal-alert-installation-v1", JSON.stringify(Object.assign({
      endpoint: originalEndpoint,
    }, options.installation)));
  }

  function makeSubscription(endpoint) {
    return {
      endpoint,
      toJSON() {
        return {
          endpoint,
          expirationTime: null,
          keys: { p256dh: "p256dh", auth: "auth" },
        };
      },
      async unsubscribe() {
        counters.unsubscribe += 1;
        if (options.unsubscribe) {
          return await options.unsubscribe(() => {
            subscriptionState.current = null;
            return true;
          });
        }
        subscriptionState.current = null;
        return true;
      },
    };
  }

  if (!Object.prototype.hasOwnProperty.call(subscriptionState, "current")) {
    subscriptionState.current = options.hasSubscription === false
      ? null : makeSubscription(originalEndpoint);
  }
  const pushManager = {
    async getSubscription() {
      if (options.getSubscription) return await options.getSubscription(() => subscriptionState.current);
      return subscriptionState.current;
    },
    async subscribe() {
      counters.subscribe += 1;
      subscriptionState.current = makeSubscription("https://push.test/replacement-" + counters.subscribe);
      return subscriptionState.current;
    },
  };
  const registration = { pushManager };
  const serviceWorker = {
    ready: Promise.resolve(registration),
    async getRegistration() { return registration; },
    async register() { return registration; },
  };

  const inputs = thresholdValues.map((value) => element({ value }));
  const elements = {
    "notification-settings": element(),
    "notification-settings-button": element(),
    "notification-enable": element(),
    "notification-disable": element({ hidden: true }),
    "notification-status": element(),
    "notification-platform-note": element({ hidden: true }),
  };
  const notification = {
    permission: options.permission || "granted",
    async requestPermission() {
      counters.permission += 1;
      return this.permission;
    },
  };
  const navigator = {
    maxTouchPoints: 0,
    platform: "test",
    serviceWorker,
    userAgent: "test browser",
  };
  if (options.locks) navigator.locks = options.locks;
  const windowListeners = {};
  const window = {
    NOTIFICATION_CONFIG: {
      edgeFunctionUrl: "https://api.test/notifications",
      vapidPublicKey: "AQIDBA",
      apiTimeoutMs: options.apiTimeoutMs,
    },
    Notification: notification,
    PushManager: function PushManager() {},
    atob(value) { return Buffer.from(value, "base64").toString("binary"); },
    addEventListener(type, listener) {
      (windowListeners[type] || (windowListeners[type] = [])).push(listener);
    },
    async emit(type, event = {}) {
      for (const listener of windowListeners[type] || []) await listener(event);
    },
    matchMedia() { return { matches: false }; },
    navigator,
  };
  const localStorage = {
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    removeItem(key) {
      if (options.storageRemove) options.storageRemove(key);
      storage.delete(key);
    },
    setItem(key, value) {
      if (options.storageWrite) options.storageWrite(key, value);
      storage.set(key, String(value));
    },
  };
  const fetch = async (url, request) => {
    const call = { url, body: JSON.parse(request.body), signal: request.signal };
    calls.push(call);
    return options.fetch ? await options.fetch(call, calls.length) : response(200, {
      installationId: call.body.installationId || "new-installation",
      managementSecret: call.body.installationId ? null : "new-secret",
    });
  };

  const moduleObject = { exports: {} };

  vm.runInNewContext(source, {
    AbortController,
    Buffer,
    Error,
    Notification: notification,
    Promise,
    clearTimeout,
    setTimeout,
    Uint8Array,
    document: {
      getElementById(id) { return elements[id]; },
      querySelectorAll() { return inputs; },
    },
    fetch,
    localStorage,
    module: moduleObject,
    navigator,
    window,
  }, { filename: "notifications.js" });

  return {
    calls,
    counters,
    elements,
    helpers: moduleObject.exports,
    inputs,
    storage,
    currentSubscription: () => subscriptionState.current,
    input(value) { return inputs.find((candidate) => candidate.value === value); },
    window,
  };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

async function testStaleInstallationRecovers() {
  const harness = createHarness({
    installation: {
      installationId: "old-installation",
      managementSecret: "old-secret",
      thresholds: ["warming"],
    },
    async fetch(_call, number) {
      if (number === 1) {
        return response(401, { error: "This notification installation is no longer registered.", code: "stale_installation" });
      }
      return response(200, { installationId: "new-installation", managementSecret: "new-secret" });
    },
  });

  await harness.elements["notification-settings-button"].emit("click");
  await flush();
  assert.equal(harness.input("warming").checked, true);

  harness.input("warming").checked = false;
  harness.input("hot").checked = true;
  await harness.input("hot").emit("change");
  await harness.elements["notification-enable"].emit("click");
  await flush();

  assert.equal(harness.calls.length, 3);
  assert.equal(harness.calls[0].body.installationId, "old-installation");
  assert.equal(harness.calls[1].body.installationId, null);
  assert.deepEqual(harness.calls[1].body.thresholds, ["warming"]);
  assert.equal(harness.calls[2].body.installationId, "new-installation");
  assert.deepEqual(harness.calls[2].body.thresholds, ["hot"]);
  assert.equal(harness.counters.unsubscribe, 1);
  assert.equal(harness.counters.subscribe, 1);
  assertSavedInstallation(harness.storage, {
    installationId: "new-installation",
    managementSecret: "new-secret",
    thresholds: ["hot"],
    endpoint: "https://push.test/replacement-1",
  });
  assert.equal(harness.elements["notification-status"].textContent, "Deal Bell is on for 1 heat level.");
}

async function testDisableAlwaysCleansUpLocally() {
  const harness = createHarness({
    installation: {
      installationId: "stale-installation",
      managementSecret: "stale-secret",
      thresholds: ["inferno"],
    },
    async fetch(call) {
      return call.url.endsWith("/disable")
        ? response(401, { error: "Invalid installation credentials." })
        : response(200, { installationId: "stale-installation", managementSecret: null });
    },
  });

  await harness.elements["notification-settings-button"].emit("click");
  await flush();
  assert.equal(harness.elements["notification-disable"].hidden, false);
  await harness.elements["notification-disable"].emit("click");
  await flush();

  assert.equal(harness.counters.unsubscribe, 1);
  assert.equal(harness.currentSubscription(), null);
  assert.equal(harness.storage.has("deal-alert-installation-v1"), false);
  assert.equal(harness.inputs.every((input) => !input.checked), true);
  assert.equal(
    harness.elements["notification-status"].textContent,
    "Deal Bell change pending \u2014 your previous notification settings may still be active.",
    "Disable must not claim remote alerts are off when cleanup was not acknowledged",
  );
  assert.equal(harness.elements["notification-disable"].hidden, true);
}

async function testGenericAuthErrorDoesNotReplaceSubscription() {
  const harness = createHarness({
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
    },
    async fetch(call) {
      return call.body.thresholds && call.body.thresholds.includes("hot")
        ? response(401, { error: "Invalid JWT." })
        : response(200, { installationId: "installation", managementSecret: null });
    },
  });

  await harness.elements["notification-settings-button"].emit("click");
  await flush();
  harness.input("warming").checked = false;
  harness.input("hot").checked = true;
  await harness.input("hot").emit("change");
  await harness.elements["notification-enable"].emit("click");
  await flush();

  assert.equal(harness.calls.length, 2);
  assert.equal(harness.counters.unsubscribe, 0);
  assert.equal(harness.counters.subscribe, 0);
  assert.equal(harness.input("hot").checked, true, "failed save keeps the user's pending edit");
  assert.equal(harness.elements["notification-status"].textContent, "Invalid JWT.");
}

async function testSlowRemoteDisableDoesNotBlockLocalCleanup() {
  const pendingDisable = deferred();
  const harness = createHarness({
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["hot"],
    },
    fetch() { return pendingDisable.promise; },
  });

  await harness.elements["notification-settings-button"].emit("click");
  await flush();
  await Promise.race([
    harness.elements["notification-disable"].emit("click"),
    new Promise((_, reject) => setTimeout(() => reject(new Error("local disable waited for the remote API")), 100)),
  ]);

  assert.equal(harness.currentSubscription(), null);
  assert.equal(harness.storage.has("deal-alert-installation-v1"), false);
  assert.equal(
    harness.elements["notification-status"].textContent,
    "Deal Bell change pending \u2014 your previous notification settings may still be active.",
    "local cleanup stays immediate without misreporting the pending remote cleanup",
  );
  pendingDisable.resolve(response(401, {
    error: "This notification installation is no longer registered.",
    code: "stale_installation",
  }));
  await flush();
  assert.equal(harness.currentSubscription(), null, "late reconciliation must not recreate the subscription");
  assert.equal(harness.storage.has("deal-alert-installation-v1"), false, "late reconciliation must not restore local credentials");
  assert.equal(harness.counters.subscribe, 0);
}

async function testSlowRefreshDoesNotOverwriteEdits() {
  const pendingSubscription = deferred();
  let firstLookup = true;
  const harness = createHarness({
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
    },
    getSubscription(current) {
      if (firstLookup) {
        firstLookup = false;
        return pendingSubscription.promise;
      }
      return current();
    },
  });

  await harness.elements["notification-settings-button"].emit("click");
  assert.equal(harness.input("warming").checked, true, "stored state hydrates before the slow lookup");
  harness.input("warming").checked = false;
  harness.input("surging").checked = true;
  await harness.input("surging").emit("change");
  pendingSubscription.resolve(harness.currentSubscription());
  await flush();

  assert.equal(harness.input("warming").checked, false);
  assert.equal(harness.input("surging").checked, true);
}

async function testOrphanedInstallationCanBeDisabled() {
  const harness = createHarness({
    hasSubscription: false,
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["blazing"],
    },
  });
  await harness.elements["notification-settings-button"].emit("click");
  assert.equal(harness.elements["notification-disable"].hidden, false);
  await flush();
  assert.equal(harness.elements["notification-status"].textContent, "Deal Bell needs to be re-enabled on this device.");
}

async function runTest(name, callback) {
  let timer;
  try {
    await Promise.race([
      callback(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(name + " timed out")), 2000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function testRotatedEndpointReconcilesOnLoad() {
  const harness = createHarness({
    subscriptionEndpoint: "https://push.test/rotated",
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["hot"],
      endpoint: "https://push.test/original",
    },
    async fetch() {
      return response(200, { installationId: "installation", managementSecret: null });
    },
  });

  await flush();

  assert.equal(harness.calls.length, 1);
  assert.equal(harness.calls[0].body.installationId, "installation");
  assert.equal(harness.calls[0].body.subscription.endpoint, "https://push.test/rotated");
  assert.deepEqual(harness.calls[0].body.thresholds, ["hot"]);
  assertSavedInstallation(harness.storage, {
    installationId: "installation",
    managementSecret: "secret",
    thresholds: ["hot"],
    endpoint: "https://push.test/rotated",
  });
  assert.equal(harness.elements["notification-status"].textContent, "Deal Bell is on for this device.");
}

async function testMissingServerRowWithSameEndpointRecoversOnLoad() {
  const harness = createHarness({
    installation: {
      installationId: "deleted-installation",
      managementSecret: "deleted-secret",
      thresholds: ["surging"],
    },
    async fetch(_call, number) {
      if (number === 1) {
        return response(401, {
          error: "This notification installation is no longer registered.",
          code: "stale_installation",
        });
      }
      return response(200, { installationId: "replacement-installation", managementSecret: "replacement-secret" });
    },
  });

  await flush();

  assert.equal(harness.calls.length, 2);
  assert.equal(harness.calls[0].body.subscription.endpoint, "https://push.test/original");
  assert.equal(harness.calls[1].body.installationId, null);
  assert.equal(harness.counters.unsubscribe, 1);
  assert.equal(harness.counters.subscribe, 1);
  assertSavedInstallation(harness.storage, {
    installationId: "replacement-installation",
    managementSecret: "replacement-secret",
    thresholds: ["surging"],
    endpoint: "https://push.test/replacement-1",
  });
  assert.equal(harness.elements["notification-status"].textContent, "Deal Bell is on for this device.");
}

async function testLateReconciliationDoesNotOverwriteSavedThresholds() {
  const pendingReconciliation = deferred();
  let serverThresholds = null;
  const harness = createHarness({
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
    },
    async fetch(call, number) {
      if (number === 1) await pendingReconciliation.promise;
      serverThresholds = call.body.thresholds;
      return response(200, { installationId: "installation", managementSecret: null });
    },
  });

  await flush();
  harness.input("warming").checked = false;
  harness.input("hot").checked = true;
  await harness.input("hot").emit("change");
  const save = harness.elements["notification-enable"].emit("click");
  await flush();

  assert.equal(harness.calls.length, 1, "Save waits for the older server mutation to settle");

  pendingReconciliation.resolve();
  await save;
  await flush();

  assert.equal(harness.calls.length, 2);
  assert.deepEqual(serverThresholds, ["hot"], "the explicit Save is the final server mutation");
  assert.deepEqual(
    JSON.parse(harness.storage.get("deal-alert-installation-v1")).thresholds,
    ["hot"],
    "a late background sync must not overwrite a newer explicit save",
  );
}

async function testStaleRefreshDoesNotOverwriteSaveFailure() {
  const pendingLookup = deferred();
  let firstLookup = true;
  const harness = createHarness({
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
    },
    getSubscription(current) {
      if (firstLookup) {
        firstLookup = false;
        return pendingLookup.promise;
      }
      return current();
    },
    async fetch() { return response(500, { error: "Save failed." }); },
  });

  harness.input("warming").checked = false;
  harness.input("hot").checked = true;
  await harness.input("hot").emit("change");
  await harness.elements["notification-enable"].emit("click");
  assert.equal(harness.elements["notification-status"].textContent, "Save failed.");

  pendingLookup.resolve(harness.currentSubscription());
  await flush();

  assert.equal(
    harness.elements["notification-status"].textContent,
    "Save failed.",
    "a pre-Save refresh must not overwrite the user action's result",
  );
}

async function testCrossContextReconciliationUsesOneFreshEnrollment() {
  const storage = new Map();
  const subscriptionState = {};
  const locks = createLockManager();
  const pendingStaleCheck = deferred();
  const first = createHarness({
    storage,
    subscriptionState,
    locks,
    installation: {
      installationId: "deleted-installation",
      managementSecret: "deleted-secret",
      thresholds: ["warming"],
    },
    async fetch(_call, number) {
      if (number === 1) return await pendingStaleCheck.promise;
      return response(200, { installationId: "fresh-installation", managementSecret: "fresh-secret" });
    },
  });

  await flush();
  const second = createHarness({
    storage,
    subscriptionState,
    locks,
    async fetch() {
      throw new Error("the second context should reuse the shared validation result");
    },
  });
  await flush();
  assert.equal(first.calls.length, 1);
  assert.equal(second.calls.length, 0);

  pendingStaleCheck.resolve(response(401, {
    error: "This notification installation is no longer registered.",
    code: "stale_installation",
  }));
  await flush();
  await flush();

  assert.equal(first.calls.length, 2);
  assert.equal(second.calls.length, 0);
  assertSavedInstallation(storage, {
    installationId: "fresh-installation",
    managementSecret: "fresh-secret",
    thresholds: ["warming"],
    endpoint: "https://push.test/replacement-1",
  });
}

async function testCrossContextSaveIsFinalServerMutation() {
  const storage = new Map();
  const subscriptionState = {};
  const locks = createLockManager();
  const pendingReconciliation = deferred();
  let serverThresholds = null;
  const first = createHarness({
    storage,
    subscriptionState,
    locks,
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
    },
    async fetch(call) {
      await pendingReconciliation.promise;
      serverThresholds = call.body.thresholds;
      return response(200, { installationId: "installation", managementSecret: null });
    },
  });

  await flush();
  const second = createHarness({
    storage,
    subscriptionState,
    locks,
    async fetch(call) {
      serverThresholds = call.body.thresholds;
      return response(200, { installationId: "installation", managementSecret: null });
    },
  });
  second.input("warming").checked = false;
  second.input("hot").checked = true;
  await second.input("hot").emit("change");
  const save = second.elements["notification-enable"].emit("click");
  await flush();

  assert.equal(first.calls.length, 1);
  assert.equal(second.calls.length, 0);
  pendingReconciliation.resolve();
  await save;
  await flush();

  assert.deepEqual(serverThresholds, ["hot"]);
  assert.deepEqual(JSON.parse(storage.get("deal-alert-installation-v1")).thresholds, ["hot"]);
  assert.equal(storage.has("deal-alert-installation-provisional-v1"), false);
}

async function testCrossContextFreshEnrollmentCompensatesDisable() {
  const storage = new Map();
  const subscriptionState = {};
  const locks = createLockManager();
  const pendingFreshEnrollment = deferred();
  const compensated = [];
  const first = createHarness({
    storage,
    subscriptionState,
    locks,
    installation: {
      installationId: "deleted-installation",
      managementSecret: "deleted-secret",
      thresholds: ["surging"],
    },
    async fetch(call, number) {
      if (call.url.endsWith("/disable")) {
        compensated.push(call.body);
        return response(200, { ok: true });
      }
      if (number === 1) {
        return response(401, {
          error: "This notification installation is no longer registered.",
          code: "stale_installation",
        });
      }
      return await pendingFreshEnrollment.promise;
    },
  });

  await flush();
  assert.equal(first.calls.length, 2);
  const second = createHarness({
    storage,
    subscriptionState,
    locks,
    async fetch() { return response(200, { ok: true }); },
  });
  await second.elements["notification-disable"].emit("click");
  assert.equal(storage.has("deal-alert-installation-v1"), false);
  assert.equal(second.currentSubscription(), null);

  pendingFreshEnrollment.resolve(response(200, {
    installationId: "fresh-installation",
    managementSecret: "fresh-secret",
  }));
  await flush();
  await flush();

  assert.equal(compensated.some((candidate) =>
    candidate.installationId === "fresh-installation" && candidate.managementSecret === "fresh-secret"
  ), true);
  assert.equal(storage.has("deal-alert-installation-v1"), false);
  assert.equal(storage.has("deal-alert-installation-provisional-v1"), false);
  assert.equal(second.currentSubscription(), null);
}

async function testRefreshStartedDuringSaveDoesNotOverwriteFailure() {
  const pendingSave = deferred();
  const pendingFocusLookup = deferred();
  let lookup = 0;
  const harness = createHarness({
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
    },
    getSubscription(current) {
      lookup += 1;
      if (lookup === 4) return pendingFocusLookup.promise;
      return current();
    },
    async fetch(_call, number) {
      if (number === 1) return response(200, { installationId: "installation", managementSecret: null });
      return await pendingSave.promise;
    },
  });

  await flush();
  harness.input("warming").checked = false;
  harness.input("hot").checked = true;
  await harness.input("hot").emit("change");
  const save = harness.elements["notification-enable"].emit("click");
  await flush();
  await harness.window.emit("focus");

  pendingSave.resolve(response(500, { error: "Save failed." }));
  await save;
  assert.equal(harness.elements["notification-status"].textContent, "Save failed.");

  pendingFocusLookup.resolve(harness.currentSubscription());
  await flush();
  assert.equal(harness.elements["notification-status"].textContent, "Save failed.");
}

async function testSlowDisableCleanupPrecedesNewerCrossContextSave() {
  const storage = new Map();
  const subscriptionState = {};
  const locks = createLockManager();
  const pendingUnsubscribe = deferred();
  const first = createHarness({
    storage,
    subscriptionState,
    locks,
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
      validatedAt: Date.now(),
    },
    async unsubscribe(remove) {
      await pendingUnsubscribe.promise;
      return remove();
    },
    async fetch() { return response(200, { ok: true }); },
  });

  await flush();
  const disable = first.elements["notification-disable"].emit("click");
  await flush();

  const second = createHarness({
    storage,
    subscriptionState,
    locks,
    async fetch() {
      return response(200, { installationId: "new-installation", managementSecret: "new-secret" });
    },
  });
  second.input("hot").checked = true;
  await second.input("hot").emit("change");
  const save = second.elements["notification-enable"].emit("click");
  await flush();

  assert.equal(second.calls.length, 0, "the newer Save waits for local unsubscribe to settle");
  pendingUnsubscribe.resolve();
  await disable;
  await save;
  await flush();

  assert.notEqual(second.currentSubscription(), null);
  const saved = JSON.parse(storage.get("deal-alert-installation-v1"));
  assert.equal(saved.endpoint, second.currentSubscription().endpoint);
  assert.deepEqual(saved.thresholds, ["hot"]);
  assert.equal(first.calls.length, 0, "the superseded Disable does not delete the newer enrollment");
}

async function testProvisionalEnrollmentRecoversAfterNewerSaveFailure() {
  const storage = new Map();
  const subscriptionState = {};
  const locks = createLockManager();
  const pendingInitialEnrollment = deferred();
  const first = createHarness({
    storage,
    subscriptionState,
    locks,
    async fetch() { return await pendingInitialEnrollment.promise; },
  });
  first.input("warming").checked = true;
  await first.input("warming").emit("change");
  const initialSave = first.elements["notification-enable"].emit("click");
  await flush();

  const second = createHarness({
    storage,
    subscriptionState,
    locks,
    async fetch(_call, number) {
      if (number === 1) return response(500, { error: "Newer save failed." });
      return response(200, { installationId: "fresh-installation", managementSecret: null });
    },
  });
  second.input("hot").checked = true;
  await second.input("hot").emit("change");
  const newerSave = second.elements["notification-enable"].emit("click");
  await flush();

  pendingInitialEnrollment.resolve(response(200, {
    installationId: "fresh-installation",
    managementSecret: "fresh-secret",
  }));
  await initialSave;
  await newerSave;
  await flush();

  assert.equal(storage.has("deal-alert-installation-v1"), false);
  assert.equal(storage.has("deal-alert-installation-provisional-v1"), true);
  assert.equal(second.elements["notification-status"].textContent, "Newer save failed.");

  await second.window.emit("focus");
  await flush();
  await flush();

  assert.equal(second.calls.length, 2);
  assert.deepEqual(second.calls[1].body.thresholds, ["hot"]);
  assert.deepEqual(JSON.parse(storage.get("deal-alert-installation-v1")).thresholds, ["hot"]);
  assert.equal(storage.has("deal-alert-installation-provisional-v1"), false);
}

async function testFailedDisableCleanupRetriesOnRefresh() {
  const harness = createHarness({
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
      validatedAt: Date.now(),
    },
    async fetch(_call, number) {
      return number === 1
        ? response(500, { error: "Temporary cleanup failure." })
        : response(200, { ok: true });
    },
  });

  await flush();
  await harness.elements["notification-disable"].emit("click");
  await flush();
  await flush();

  assert.equal(harness.calls.length, 2);
  assert.equal(harness.calls.every((call) => call.url.endsWith("/disable")), true);
  assert.equal(harness.storage.has("deal-alert-installation-v1"), false);
  const intent = JSON.parse(harness.storage.get("deal-alert-notification-intent-v1"));
  assert.equal(intent.kind, "disable");
  assert.deepEqual(intent.cleanupCredentials, []);
}

async function testTimedOutReconciliationReleasesNextSave() {
  const harness = createHarness({
    apiTimeoutMs: 25,
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
    },
    async fetch(call, number) {
      if (number === 1) {
        return await new Promise((_, reject) => {
          call.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return response(200, { installationId: "installation", managementSecret: null });
    },
  });

  await flush();
  harness.input("warming").checked = false;
  harness.input("hot").checked = true;
  await harness.input("hot").emit("change");
  await harness.elements["notification-enable"].emit("click");
  await flush();

  assert.equal(harness.calls.length, 2);
  assert.deepEqual(JSON.parse(harness.storage.get("deal-alert-installation-v1")).thresholds, ["hot"]);
  assert.equal(harness.elements["notification-status"].textContent, "Deal Bell is on for 1 heat level.");
}

async function testResponseBodyTimeoutReleasesSaveControls() {
  const bodyStarted = deferred();
  const stalledBody = deferred();
  let aborted = false;
  const harness = createHarness({
    hasSubscription: false,
    apiTimeoutMs: 25,
    async fetch(call, number) {
      if (number > 1) return response(200, { installationId: "installation", managementSecret: "secret" });
      call.signal.addEventListener("abort", () => {
        aborted = true;
        stalledBody.resolve();
      }, { once: true });
      return {
        ok: true,
        status: 200,
        async json() {
          bodyStarted.resolve();
          await stalledBody.promise;
          if (aborted) throw new Error("aborted");
          return { installationId: "installation", managementSecret: "secret" };
        },
      };
    },
  });

  await flush();
  harness.input("hot").checked = true;
  const firstSave = harness.elements["notification-enable"].emit("click");
  await bodyStarted.promise;
  await new Promise((resolve) => setTimeout(resolve, 75));
  const wasStillBusy = harness.elements["notification-enable"].disabled;
  // Settle the fixture even on the original implementation so failure leaves no hanging work.
  stalledBody.resolve();
  await firstSave;
  assert.equal(wasStillBusy, false, "reading a stalled response body must release Save controls at the deadline");
  assert.equal(aborted, true, "the response body remains covered by the request abort timer");
  assert.match(harness.elements["notification-status"].textContent, /timed out/i);
  assert.equal(harness.window.DealNotifications.getPublicState().busy, false);

  await harness.elements["notification-enable"].emit("click");
  assert.equal(harness.calls.length, 2, "a later Save can acquire the released notification lock");
  assert.equal(harness.elements["notification-status"].textContent, "Deal Bell is on for 1 heat level.");
}

async function testDisableSurvivesStorageWriteFailure() {
  let storageBlocked = false;
  const harness = createHarness({
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["hot"],
      validatedAt: Date.now(),
    },
    storageWrite() {
      if (storageBlocked) throw new Error("QuotaExceededError");
    },
  });
  await flush();
  storageBlocked = true;
  await harness.elements["notification-disable"].emit("click");
  await flush();
  assert.equal(harness.currentSubscription(), null, "storage quota cannot prevent browser unsubscribe");
  assert.equal(harness.calls.length, 1, "remote revocation still uses the already-read credentials");
  assert.equal(harness.calls[0].url.endsWith("/disable"), true);
  assert.equal(harness.elements["notification-status"].textContent, "Deal Bell is off.");
  assert.equal(harness.window.DealNotifications.getPublicState().enrolled, false);
  assert.equal(harness.window.DealNotifications.getPublicState().busy, false);
}

async function testDisableRetriesAfterStorageBecomesWritable() {
  let storageBlocked = false;
  const harness = createHarness({
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["hot"],
      radarRules: radarEnvelope(),
      validatedAt: Date.now(),
    },
    storageWrite() { if (storageBlocked) throw new Error("SecurityError"); },
    storageRemove() { if (storageBlocked) throw new Error("SecurityError"); },
    async fetch() {
      return storageBlocked ? response(503, { error: "Offline" }) : response(200, { ok: true });
    },
  });

  await flush();
  storageBlocked = true;
  await harness.elements["notification-disable"].emit("click");
  await flush();
  assert.equal(harness.currentSubscription(), null);
  assert.equal(harness.window.DealNotifications.getPublicState().enrolled, false);
  assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "error");
  assert.equal(harness.window.DealNotifications.getPublicState().acknowledgedRadarRules.rules.length, 1);

  const failedCalls = harness.calls.length;
  storageBlocked = false;
  await harness.window.emit("focus");
  await flush();
  assert.equal(harness.calls.length, failedCalls + 1, "pending remote revocation survives the storage failure in this window");
  assert.equal(harness.calls.every((call) => call.url.endsWith("/disable")), true);
  assert.equal(harness.elements["notification-status"].textContent, "Deal Bell is off.");
  assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "synced");
  assert.equal(harness.window.DealNotifications.getPublicState().acknowledgedRadarRules.rules.length, 0);
  assert.equal(JSON.parse(harness.storage.get("deal-alert-notification-intent-v1")).state, "complete");
  assert.equal(harness.storage.has("deal-alert-installation-v1"), false);
}

async function testStorageFailureDisableYieldsToNewerCrossWindowEnable() {
  const storage = new Map();
  const subscriptionState = {};
  const locks = createLockManager();
  let storageBlocked = false;
  const first = createHarness({
    storage,
    subscriptionState,
    locks,
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["hot"],
      validatedAt: Date.now(),
    },
    storageWrite() { if (storageBlocked) throw new Error("QuotaExceededError"); },
    async fetch() { return response(503, { error: "Offline" }); },
  });
  await flush();
  storageBlocked = true;
  await first.elements["notification-disable"].emit("click");
  await flush();
  const priorCalls = first.calls.length;

  storageBlocked = false;
  const second = createHarness({ storage, subscriptionState, locks });
  await flush();
  second.input("hot").checked = true;
  await second.elements["notification-enable"].emit("click");
  await flush();
  await first.window.emit("focus");
  await flush();

  assert.equal(first.calls.length, priorCalls, "the obsolete in-memory disable must not revoke a newer enrollment");
  assert.equal(first.currentSubscription() !== null, true);
  assert.equal(first.window.DealNotifications.getPublicState().enrolled, true);
  assert.equal(first.elements["notification-status"].textContent, "Deal Bell is on for this device.");
}

function radarRule(keyword = "laptop", id = "11111111-1111-4111-8111-111111111111") {
  return {
    id,
    keywords: [keyword],
    stores: [],
    excludeTerms: [],
    maxSimplePriceCents: null,
    minDiscountTenths: null,
    notifyAt: ["hot"],
  };
}

function radarEnvelope(rules = [radarRule()]) {
  return { version: 1, rules };
}

function denseRadarEnvelope() {
  return radarEnvelope(Array.from({ length: 5 }, (_, ruleIndex) => ({
    id: `${ruleIndex + 1}0000000-0000-4000-8000-000000000000`,
    keywords: Array.from({ length: 5 }, (_, termIndex) => `k${ruleIndex}${termIndex}`),
    stores: Array.from({ length: 5 }, (_, termIndex) => `s${ruleIndex}${termIndex}`),
    excludeTerms: Array.from({ length: 5 }, (_, termIndex) => `e${ruleIndex}${termIndex}`),
    maxSimplePriceCents: null,
    minDiscountTenths: null,
    notifyAt: ["hot"],
  })));
}

function radarEnvelopeAtBytes(measure, target) {
  const envelope = denseRadarEnvelope();
  const terms = [];
  envelope.rules.forEach((entry) => {
    [entry.keywords, entry.stores, entry.excludeTerms].forEach((list) => {
      list.forEach((_term, index) => terms.push({ list, index }));
    });
  });
  let measured = measure(envelope);
  for (const term of terms) {
    while (Array.from(term.list[term.index]).length < 40 && measured + 4 <= target) {
      term.list[term.index] += "\uD83D\uDE00";
      measured = measure(envelope);
    }
  }
  for (const term of terms) {
    while (Array.from(term.list[term.index]).length < 40 && measured < target) {
      term.list[term.index] += "x";
      measured = measure(envelope);
    }
  }
  assert.equal(measured, target);
  return envelope;
}

async function testRadarJsonbCompatibilityAndBoundaryValidation() {
  const harness = createHarness({ hasSubscription: false });
  for (const incompatible of ["nul\u0000term", "high\uD800", "low\uDC00"]) {
    assert.throws(
      () => harness.helpers.validateRadarRules(radarEnvelope([radarRule(incompatible)])),
      /Invalid Keep Tabs rule/,
    );
  }
  const validPair = radarEnvelope([radarRule("valid \uD83D\uDE00 pair")]);
  assert.deepEqual(harness.helpers.validateRadarRules(validPair), validPair);
  const exact = radarEnvelopeAtBytes(harness.helpers.jsonbTextByteLength, 8192);
  assert.deepEqual(harness.helpers.validateRadarRules(exact), exact);
  const over = JSON.parse(JSON.stringify(exact));
  outer: for (const entry of over.rules) {
    for (const list of [entry.keywords, entry.stores, entry.excludeTerms]) {
      const index = list.findIndex((term) => Array.from(term).length < 40);
      if (index !== -1) {
        list[index] += "x";
        break outer;
      }
    }
  }
  assert.equal(harness.helpers.jsonbTextByteLength(over), 8193);
  assert.throws(() => harness.helpers.validateRadarRules(over), /too large/i);
}

async function testTargetedOnlyEnrollmentUsesPublicAdapter() {
  const harness = createHarness({ hasSubscription: false });
  await flush();

  const state = await harness.window.DealNotifications.saveRadarRules(
    radarEnvelope(),
    { allowPermissionPrompt: true },
  );
  await flush();

  assert.equal(Object.isFrozen(harness.window.DealNotifications), true);
  assert.equal(Object.isFrozen(state), true);
  assert.equal(Object.isFrozen(state.desiredRadarRules), true);
  assert.equal(harness.calls.length, 1);
  assert.deepEqual(harness.calls[0].body.thresholds, []);
  assert.deepEqual(harness.calls[0].body.radarRules, radarEnvelope());
  assert.equal(state.syncStatus, "synced");
  assert.equal(state.enrolled, true);
  assert.deepEqual(state.desiredRadarRules, radarEnvelope());
  assert.deepEqual(state.acknowledgedRadarRules, radarEnvelope());
  const publicJson = JSON.stringify(state);
  assert.equal(publicJson.includes("new-secret"), false);
  assert.equal(publicJson.includes("push.test"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(state, "installationId"), false);
}

async function testRadarSaveWithoutPermissionPromptReturnsStableState() {
  const harness = createHarness({ permission: "default", hasSubscription: false });
  await flush();

  const state = await harness.window.DealNotifications.saveRadarRules(
    radarEnvelope(),
    { allowPermissionPrompt: false },
  );

  assert.equal(harness.counters.permission, 0, "background reconciliation never prompts");
  assert.equal(harness.calls.length, 0);
  assert.equal(state.syncStatus, "error");
  assert.equal(state.errorCode, "permission_required");
  assert.deepEqual(state.desiredRadarRules, radarEnvelope());
  assert.deepEqual(state.acknowledgedRadarRules, radarEnvelope([]));

  const enrollmentHarness = createHarness({ permission: "granted" });
  await flush();
  const enrollmentState = await enrollmentHarness.window.DealNotifications.saveRadarRules(
    radarEnvelope(),
    { allowPermissionPrompt: false },
  );
  assert.equal(enrollmentHarness.calls.length, 0, "background work cannot create a new server installation");
  assert.equal(enrollmentState.errorCode, "permission_required");
}

async function testMixedAndClearRadarPreferencesPreserveBroadThresholds() {
  const harness = createHarness({
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
      radarRules: radarEnvelope([]),
      validatedAt: Date.now(),
    },
  });
  await flush();

  await harness.window.DealNotifications.saveRadarRules(radarEnvelope(), { allowPermissionPrompt: false });
  await harness.window.DealNotifications.saveRadarRules(radarEnvelope([]), { allowPermissionPrompt: false });
  await flush();

  assert.equal(harness.calls.length, 2);
  assert.deepEqual(harness.calls.map((call) => call.body.thresholds), [["warming"], ["warming"]]);
  assert.deepEqual(harness.calls[0].body.radarRules, radarEnvelope());
  assert.deepEqual(harness.calls[1].body.radarRules, radarEnvelope([]));
  assert.equal(harness.calls.every((call) => call.url.endsWith("/subscribe")), true);
  assertSavedInstallation(harness.storage, {
    installationId: "installation",
    managementSecret: "secret",
    thresholds: ["warming"],
    radarRules: radarEnvelope([]),
    endpoint: "https://push.test/original",
  });
}

async function testFailedRadarEditPersistsDesiredAndLaterReconciles() {
  const oldEnvelope = radarEnvelope([radarRule("laptop")]);
  const nextEnvelope = radarEnvelope([radarRule("monitor")]);
  const harness = createHarness({
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
      radarRules: oldEnvelope,
      validatedAt: Date.now(),
    },
    async fetch(_call, number) {
      return number === 1
        ? response(500, { error: "temporary detail" })
        : response(200, { installationId: "installation", managementSecret: null });
    },
  });
  await flush();

  const failed = await harness.window.DealNotifications.saveRadarRules(nextEnvelope, { allowPermissionPrompt: false });
  assert.equal(failed.syncStatus, "error");
  assert.equal(failed.errorCode, "sync_failed");
  assert.deepEqual(failed.desiredRadarRules, nextEnvelope);
  assert.deepEqual(failed.acknowledgedRadarRules, oldEnvelope);
  const failedIntent = JSON.parse(harness.storage.get("deal-alert-notification-intent-v1"));
  assert.deepEqual(failedIntent.radarRules, nextEnvelope, "desired Radar state is durable before the failed request");
  assert.equal(failedIntent.retryable, true);

  const reconciled = await harness.window.DealNotifications.saveRadarRules(nextEnvelope, { allowPermissionPrompt: false });
  assert.equal(reconciled.syncStatus, "synced");
  assert.deepEqual(reconciled.acknowledgedRadarRules, nextEnvelope);
  assert.equal(harness.calls.length, 2);
}

async function testFailedRadarDeleteKeepsAcknowledgedRuleVisible() {
  const first = radarRule("laptop");
  const second = radarRule("monitor", "22222222-2222-4222-8222-222222222222");
  const oldEnvelope = radarEnvelope([first, second]);
  const desired = radarEnvelope([first]);
  const harness = createHarness({
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
      radarRules: oldEnvelope,
      validatedAt: Date.now(),
    },
    async fetch() { return response(500, { error: "delete failed" }); },
  });
  await flush();

  const state = await harness.window.DealNotifications.saveRadarRules(desired, { allowPermissionPrompt: false });
  assert.equal(state.syncStatus, "error");
  assert.deepEqual(state.desiredRadarRules, desired);
  assert.deepEqual(state.acknowledgedRadarRules, oldEnvelope);
}

async function testFailedFinalRadarClearWarnsAndPreservesLocalRules() {
  const localRules = JSON.stringify({ schemaVersion: 1, activeRuleId: null, rules: [{ name: "private local rule" }] });
  const storage = new Map([["deal-radar-v1", localRules]]);
  const oldEnvelope = radarEnvelope();
  const harness = createHarness({
    storage,
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: [],
      radarRules: oldEnvelope,
      validatedAt: Date.now(),
    },
    async fetch(_call, number) {
      return number <= 4
        ? response(500, { error: "clear failed" })
        : response(200, { ok: true });
    },
  });
  await flush();

  await harness.window.DealNotifications.saveRadarRules(radarEnvelope([]), { allowPermissionPrompt: false });
  await flush();
  const state = harness.window.DealNotifications.getPublicState();
  assert.equal(state.syncStatus, "error");
  assert.deepEqual(state.desiredRadarRules, radarEnvelope([]));
  assert.deepEqual(state.acknowledgedRadarRules, oldEnvelope);
  assert.equal(storage.get("deal-radar-v1"), localRules, "global cleanup never changes browser-local Radar rules");
  assert.equal(
    harness.elements["notification-status"].textContent,
    "Deal Bell change pending \u2014 your previous notification settings may still be active.",
  );

  await harness.window.DealNotifications.saveRadarRules(radarEnvelope([]), { allowPermissionPrompt: false });
  await flush();
  const failedRetry = harness.window.DealNotifications.getPublicState();
  assert.equal(failedRetry.syncStatus, "error", "a failed cleanup retry can never be reported as synced");
  assert.deepEqual(failedRetry.acknowledgedRadarRules, oldEnvelope);
  const retryIntent = JSON.parse(storage.get("deal-alert-notification-intent-v1"));
  assert.deepEqual(retryIntent.previousRadarRules, oldEnvelope, "replacement disable intents retain remote acknowledgement");

  await harness.window.DealNotifications.saveRadarRules(radarEnvelope([]), { allowPermissionPrompt: false });
  await flush();
  const recovered = harness.window.DealNotifications.getPublicState();
  assert.equal(recovered.syncStatus, "synced");
  assert.deepEqual(recovered.acknowledgedRadarRules, radarEnvelope([]));
  assert.equal(harness.calls.length, 5);
}

async function testFailedFinalRadarClearSurvivesRestartAndReconciles() {
  const storage = new Map();
  const subscriptionState = {};
  const oldEnvelope = radarEnvelope();
  const first = createHarness({
    storage,
    subscriptionState,
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: [],
      radarRules: oldEnvelope,
      validatedAt: Date.now(),
    },
    async fetch() { return response(500, { error: "clear failed" }); },
  });
  await flush();

  await first.window.DealNotifications.saveRadarRules(radarEnvelope([]), { allowPermissionPrompt: false });
  await flush();
  await first.window.DealNotifications.saveRadarRules(radarEnvelope([]), { allowPermissionPrompt: false });
  await flush();

  const restarted = createHarness({ storage, subscriptionState });
  const beforeReconciliation = restarted.window.DealNotifications.getPublicState();
  assert.equal(beforeReconciliation.syncStatus, "error");
  assert.deepEqual(beforeReconciliation.acknowledgedRadarRules, oldEnvelope);
  await flush();
  await flush();

  const afterReconciliation = restarted.window.DealNotifications.getPublicState();
  assert.equal(restarted.counters.permission, 0);
  assert.equal(restarted.calls.length, 1);
  assert.equal(restarted.calls[0].url.endsWith("/disable"), true);
  assert.equal(afterReconciliation.syncStatus, "synced");
  assert.deepEqual(afterReconciliation.acknowledgedRadarRules, radarEnvelope([]));
}

async function testFirstTargetedEnrollmentRetriesWithoutAnotherPrompt() {
  const harness = createHarness({
    hasSubscription: false,
    async fetch(_call, number) {
      return number === 1
        ? response(500, { error: "temporary enrollment failure" })
        : response(200, { installationId: "new-installation", managementSecret: "new-secret" });
    },
  });
  await flush();

  const failed = await harness.window.DealNotifications.saveRadarRules(
    radarEnvelope(),
    { allowPermissionPrompt: true },
  );
  assert.equal(failed.syncStatus, "error");
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.counters.subscribe, 1);
  assert.equal(harness.currentSubscription() !== null, true);

  const recovered = await harness.window.DealNotifications.saveRadarRules(
    radarEnvelope(),
    { allowPermissionPrompt: false },
  );
  assert.equal(harness.calls.length, 2, "Retry reuses the authorized PushSubscription for enrollment");
  assert.equal(harness.counters.permission, 0, "Retry never asks for permission again");
  assert.equal(harness.counters.subscribe, 1, "Retry never creates a second PushSubscription");
  assert.equal(harness.calls[1].body.installationId, null);
  assert.equal(recovered.syncStatus, "synced");
  assert.equal(recovered.enrolled, true);
}

async function testFirstTargetedEnrollmentReconcilesAfterRestart() {
  const storage = new Map();
  const subscriptionState = {};
  const first = createHarness({
    storage,
    subscriptionState,
    hasSubscription: false,
    async fetch() { return response(500, { error: "temporary enrollment failure" }); },
  });
  await flush();
  await first.window.DealNotifications.saveRadarRules(radarEnvelope(), { allowPermissionPrompt: true });
  await flush();
  assert.equal(first.calls.length, 1);
  assert.equal(first.currentSubscription() !== null, true);

  const restarted = createHarness({
    storage,
    subscriptionState,
    async fetch() {
      return response(200, { installationId: "restart-installation", managementSecret: "restart-secret" });
    },
  });
  await flush();
  await flush();

  const state = restarted.window.DealNotifications.getPublicState();
  assert.equal(restarted.counters.permission, 0);
  assert.equal(restarted.counters.subscribe, 0);
  assert.equal(restarted.calls.length, 1);
  assert.equal(restarted.calls[0].body.installationId, null);
  assert.equal(state.syncStatus, "synced");
  assert.equal(state.enrolled, true);
  assert.deepEqual(state.acknowledgedRadarRules, radarEnvelope());
}

async function testStartupReconcilesPersistedRadarIntentWithoutPrompting() {
  const oldEnvelope = radarEnvelope([radarRule("laptop")]);
  const desired = radarEnvelope([radarRule("monitor")]);
  const storage = new Map();
  storage.set("deal-alert-notification-intent-v1", JSON.stringify({
    token: "persisted-token",
    kind: "enable",
    state: "error",
    createdAt: 1,
    thresholds: ["warming"],
    radarRules: desired,
    cleanupCredentials: [],
    previousRadarRules: radarEnvelope([]),
    errorCode: "sync_failed",
    retryable: true,
  }));
  const harness = createHarness({
    storage,
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
      radarRules: oldEnvelope,
      validatedAt: Date.now(),
      intentToken: "older-token",
    },
  });
  await flush();
  await flush();

  assert.equal(harness.calls.length, 1);
  assert.equal(harness.counters.permission, 0);
  assert.deepEqual(harness.calls[0].body.radarRules, desired);
  const state = harness.window.DealNotifications.getPublicState();
  assert.equal(state.syncStatus, "synced");
  assert.deepEqual(state.acknowledgedRadarRules, desired);
}

async function testOversizedSubscribeIntentIsStableAndNotRetried() {
  const hugeEndpoint = "https://push.test/" + "x".repeat(33000);
  const storage = new Map();
  const subscriptionState = {};
  const harness = createHarness({
    storage,
    subscriptionState,
    subscriptionEndpoint: hugeEndpoint,
    installation: {
      installationId: "installation",
      managementSecret: "secret",
      thresholds: ["warming"],
      radarRules: radarEnvelope([]),
      validatedAt: Date.now(),
    },
  });
  await flush();

  const state = await harness.window.DealNotifications.saveRadarRules(radarEnvelope(), { allowPermissionPrompt: false });
  assert.equal(state.syncStatus, "error");
  assert.equal(state.errorCode, "request_too_large");
  assert.equal(harness.calls.length, 0, "client byte validation rejects before fetch");
  await harness.window.emit("focus");
  await flush();
  assert.equal(harness.calls.length, 0, "stable request_too_large intent is not automatically retried");

  const restarted = createHarness({ storage, subscriptionState, subscriptionEndpoint: hugeEndpoint });
  await flush();
  await flush();
  assert.equal(restarted.calls.length, 0, "repeated reloads do not retry a terminal request_too_large intent");
  const restartedState = restarted.window.DealNotifications.getPublicState();
  assert.equal(restartedState.syncStatus, "error");
  assert.equal(restartedState.errorCode, "request_too_large");
}

async function testServerRadarValidationCodesAreTerminal() {
  for (const code of ["radar_rules_too_large", "invalid_radar_rules"]) {
    const storage = new Map();
    const subscriptionState = {};
    const harness = createHarness({
      storage,
      subscriptionState,
      installation: {
        installationId: "installation",
        managementSecret: "secret",
        thresholds: ["warming"],
        radarRules: radarEnvelope([]),
        validatedAt: Date.now(),
      },
      async fetch() { return response(400, { error: "invalid Radar state", code }); },
    });
    await flush();
    const failed = await harness.window.DealNotifications.saveRadarRules(
      radarEnvelope(),
      { allowPermissionPrompt: false },
    );
    assert.equal(failed.syncStatus, "error");
    assert.equal(failed.errorCode, code);
    assert.equal(harness.calls.length, 1);
    await harness.window.emit("focus");
    await flush();
    assert.equal(harness.calls.length, 1, `${code} cannot auto-retry`);

    const restarted = createHarness({ storage, subscriptionState });
    await flush();
    await flush();
    assert.equal(restarted.calls.length, 0, `${code} remains terminal after restart`);
    assert.equal(restarted.window.DealNotifications.getPublicState().errorCode, code);
  }
}

async function testPublicStateListenersAreIsolated() {
  const harness = createHarness({ hasSubscription: false });
  const observed = [];
  harness.window.DealNotifications.subscribeState(() => { throw new Error("listener failure"); });
  const unsubscribe = harness.window.DealNotifications.subscribeState((state) => observed.push(state.syncStatus));
  await harness.window.DealNotifications.saveRadarRules(radarEnvelope(), { allowPermissionPrompt: true });
  unsubscribe();
  unsubscribe();
  assert.equal(observed.includes("synced"), true, "a failing listener cannot block another listener");
}

async function testInvalidRemoteRuleNeverStartsAnIntent() {
  const harness = createHarness({ hasSubscription: false });
  const invalid = radarEnvelope([Object.assign(radarRule(), { name: "must stay local" })]);
  await assert.rejects(
    harness.window.DealNotifications.saveRadarRules(invalid, { allowPermissionPrompt: true }),
    /Invalid Keep Tabs rule/,
  );
  assert.equal(harness.calls.length, 0);
  assert.equal(harness.storage.has("deal-alert-notification-intent-v1"), false);
}

async function testEnrollmentStorageFailureCompensates() {
  const harness = createHarness({
    hasSubscription: false,
    storageWrite(key) {
      if (key === "deal-alert-installation-v1") throw new Error("Quota exceeded");
    },
  });
  await flush();
  harness.input("hot").checked = true;
  await harness.elements["notification-enable"].emit("click");
  await flush();
  assert.equal(harness.currentSubscription(), null, "failed enrollment persistence unsubscribes the issued endpoint");
  assert.equal(harness.calls.filter((call) => call.url.endsWith("/disable")).length, 1);
  assert.equal(harness.storage.has("deal-alert-installation-v1"), false);
  assert.equal(harness.window.DealNotifications.getPublicState().enrolled, false);
}

async function testEnrollmentStorageFailureRetainsCleanup() {
  let writable = true;
  let remoteAvailable = false;
  const harness = createHarness({
    hasSubscription: false,
    storageWrite() { if (!writable) throw new Error("Quota exceeded"); },
    async fetch(call) {
      if (call.url.endsWith("/subscribe")) {
        writable = false;
        return response(200, { installationId: "issued-id", managementSecret: "issued-secret" });
      }
      if (!remoteAvailable) throw new Error("Offline");
      return response(200, { ok: true });
    },
  });
  await flush();
  harness.input("hot").checked = true;
  await harness.elements["notification-enable"].emit("click");
  await flush();
  assert.equal(harness.currentSubscription(), null);
  assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "error");
  assert.equal(JSON.stringify(harness.window.DealNotifications.getPublicState()).includes("issued-secret"), false);
  writable = true;
  remoteAvailable = true;
  await harness.elements["notification-settings-button"].emit("click");
  await flush();
  const cleanup = harness.calls.filter((call) => call.url.endsWith("/disable"));
  assert.ok(cleanup.length >= 2);
  assert.equal(cleanup[cleanup.length - 1].body.managementSecret, "issued-secret");
  assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "synced");
}

async function testOrphanedEndpointConflictReenrolls() {
  const harness = createHarness({
    async fetch(call, number) {
      if (number === 1) return response(409, { code: "endpoint_in_use", error: "Endpoint already registered." });
      return response(200, { installationId: "issued-id", managementSecret: "issued-secret" });
    },
  });
  await flush();
  harness.input("hot").checked = true;
  await harness.elements["notification-enable"].emit("click");
  await flush();
  assert.equal(harness.counters.unsubscribe, 1);
  assert.equal(harness.counters.subscribe, 1);
  assert.equal(harness.calls.length, 2);
  assert.notEqual(harness.calls[0].body.subscription.endpoint, harness.calls[1].body.subscription.endpoint);
  assert.equal(harness.window.DealNotifications.getPublicState().enrolled, true);
}

async function testSupersededEnrollmentRetainsCredentialsWhenStorageFails() {
  const started = deferred();
  const pending = deferred();
  const harness = createHarness({
    hasSubscription: false,
    locks: createLockManager(),
    storageWrite(key) {
      if (key === "deal-alert-installation-provisional-v1") throw new Error("Quota exceeded");
    },
    async fetch(call) {
      if (call.url.endsWith("/subscribe")) {
        started.resolve();
        return await pending.promise;
      }
      return response(200, { ok: true });
    },
  });
  await flush();
  harness.input("hot").checked = true;
  const enabling = harness.elements["notification-enable"].emit("click");
  await started.promise;
  await harness.elements["notification-disable"].emit("click");
  pending.resolve(response(200, { installationId: "issued-id", managementSecret: "issued-secret" }));
  await enabling;
  await flush();
  assert.equal(harness.currentSubscription(), null);
  assert.ok(harness.calls.some((call) => call.url.endsWith("/disable") && call.body.managementSecret === "issued-secret"));
  assert.equal(harness.window.DealNotifications.getPublicState().enrolled, false);
}

async function testMemoryOnlyEnrollmentIsRevokedWhenItsSuccessorCannotPersist() {
  const started = deferred();
  const pending = deferred();
  const harness = createHarness({
    hasSubscription: false,
    locks: createLockManager(),
    storageWrite(key) {
      if (key === "deal-alert-installation-v1" || key === "deal-alert-installation-provisional-v1") {
        throw new Error("Quota exceeded");
      }
    },
    async fetch(call, number) {
      if (number === 1) {
        started.resolve();
        return await pending.promise;
      }
      return call.url.endsWith("/disable") ? response(200, { ok: true })
        : response(200, { installationId: "issued-id", managementSecret: null });
    },
  });
  await flush();
  const first = harness.window.DealNotifications.saveRadarRules(radarEnvelope(), { allowPermissionPrompt: true });
  await started.promise;
  const second = harness.window.DealNotifications.saveRadarRules(radarEnvelope(), { allowPermissionPrompt: true });
  pending.resolve(response(200, { installationId: "issued-id", managementSecret: "issued-secret" }));
  await first;
  await second;
  await flush();
  assert.equal(harness.currentSubscription(), null, "an in-memory provisional secret is not proof of durable enrollment");
  assert.ok(harness.calls.some((call) => call.url.endsWith("/disable") && call.body.managementSecret === "issued-secret"));
}

(async function run() {
  await runTest("BUG-006 memory-only successor compensation", testMemoryOnlyEnrollmentIsRevokedWhenItsSuccessorCannotPersist);
  await runTest("BUG-006 enrollment storage compensation", testEnrollmentStorageFailureCompensates);
  await runTest("BUG-006 enrollment cleanup survives blocked storage", testEnrollmentStorageFailureRetainsCleanup);
  await runTest("BUG-003 orphaned endpoint conflict recovery", testOrphanedEndpointConflictReenrolls);
  await runTest("BUG-006 superseded enrollment storage compensation", testSupersededEnrollmentRetainsCredentialsWhenStorageFails);
  await runTest("stale installation recovery", testStaleInstallationRecovers);
  await runTest("local Disable cleanup", testDisableAlwaysCleansUpLocally);
  await runTest("generic auth error", testGenericAuthErrorDoesNotReplaceSubscription);
  await runTest("slow remote Disable", testSlowRemoteDisableDoesNotBlockLocalCleanup);
  await runTest("slow refresh edits", testSlowRefreshDoesNotOverwriteEdits);
  await runTest("orphaned installation", testOrphanedInstallationCanBeDisabled);
  await runTest("rotated endpoint", testRotatedEndpointReconcilesOnLoad);
  await runTest("same-endpoint server deletion", testMissingServerRowWithSameEndpointRecoversOnLoad);
  await runTest("late reconciliation Save ordering", testLateReconciliationDoesNotOverwriteSavedThresholds);
  await runTest("pre-Save stale refresh", testStaleRefreshDoesNotOverwriteSaveFailure);
  await runTest("cross-context enrollment", testCrossContextReconciliationUsesOneFreshEnrollment);
  await runTest("cross-context Save ordering", testCrossContextSaveIsFinalServerMutation);
  await runTest("cross-context Disable compensation", testCrossContextFreshEnrollmentCompensatesDisable);
  await runTest("during-Save stale refresh", testRefreshStartedDuringSaveDoesNotOverwriteFailure);
  await runTest("Disable cleanup before newer Save", testSlowDisableCleanupPrecedesNewerCrossContextSave);
  await runTest("provisional enrollment recovery", testProvisionalEnrollmentRecoversAfterNewerSaveFailure);
  await runTest("Disable cleanup retry", testFailedDisableCleanupRetriesOnRefresh);
  await runTest("API timeout releases lock", testTimedOutReconciliationReleasesNextSave);
  await runTest("response body timeout releases Save controls", testResponseBodyTimeoutReleasesSaveControls);
  await runTest("Disable survives storage write failure", testDisableSurvivesStorageWriteFailure);
  await runTest("Disable retries when storage becomes writable", testDisableRetriesAfterStorageBecomesWritable);
  await runTest("storage-failed Disable yields to newer cross-window Enable", testStorageFailureDisableYieldsToNewerCrossWindowEnable);
  await runTest("targeted-only public adapter enrollment", testTargetedOnlyEnrollmentUsesPublicAdapter);
  await runTest("Radar JSONB compatibility and byte boundary", testRadarJsonbCompatibilityAndBoundaryValidation);
  await runTest("background Radar permission outcome", testRadarSaveWithoutPermissionPromptReturnsStableState);
  await runTest("mixed and cleared Radar preferences", testMixedAndClearRadarPreferencesPreserveBroadThresholds);
  await runTest("failed Radar edit reconciliation", testFailedRadarEditPersistsDesiredAndLaterReconciles);
  await runTest("failed Radar delete divergence", testFailedRadarDeleteKeepsAcknowledgedRuleVisible);
  await runTest("failed final Radar clear divergence", testFailedFinalRadarClearWarnsAndPreservesLocalRules);
  await runTest("failed final Radar clear restart reconciliation", testFailedFinalRadarClearSurvivesRestartAndReconciles);
  await runTest("first targeted enrollment explicit retry", testFirstTargetedEnrollmentRetriesWithoutAnotherPrompt);
  await runTest("first targeted enrollment startup retry", testFirstTargetedEnrollmentReconcilesAfterRestart);
  await runTest("startup Radar intent reconciliation", testStartupReconcilesPersistedRadarIntentWithoutPrompting);
  await runTest("stable oversized Radar request", testOversizedSubscribeIntentIsStableAndNotRetried);
  await runTest("terminal server Radar validation", testServerRadarValidationCodesAreTerminal);
  await runTest("public state listener isolation", testPublicStateListenersAreIsolated);
  await runTest("invalid remote Radar rule", testInvalidRemoteRuleNeverStartsAnIntent);
  console.log("notification client tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
