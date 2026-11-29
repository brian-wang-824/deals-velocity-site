const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(path.join(__dirname, "../public/notifications.js"), "utf8");
const thresholdValues = ["warming", "hot", "surging", "blazing", "on fire", "inferno"];
const defaultVelocityThresholds = {
  warming: 12, hot: 18, surging: 24, blazing: 30, "on fire": 36, inferno: 42,
};

function velocitySettings(initial = defaultVelocityThresholds) {
  let value = { ...initial };
  const listeners = [];
  return {
    get() { return { ...value }; },
    subscribe(listener) { listeners.push(listener); listener(this.get()); },
    set(next) { value = { ...next }; listeners.forEach((listener) => listener(this.get())); },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function hiddenBySelfOrAncestor(control) {
  for (let candidate = control; candidate; candidate = candidate.parentNode) {
    if (candidate.hidden) return true;
  }
  return false;
}

function element(properties = {}) {
  const listeners = {};
  const attributes = {};
  return Object.assign({
    tagName: "DIV",
    children: [],
    parentNode: null,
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
    setAttribute(name, value) { attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attributes, name); },
    removeAttribute(name) { delete attributes[name]; },
    contains(candidate) {
      while (candidate) {
        if (candidate === this) return true;
        candidate = candidate.parentNode;
      }
      return false;
    },
    querySelectorAll() {
      const matches = [];
      for (const child of this.children) {
        if (child.tagName === "BUTTON" || child.tagName === "INPUT") matches.push(child);
        matches.push(...child.querySelectorAll());
      }
      return matches;
    },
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
  assert.deepEqual(actual.velocityThresholds, expected.velocityThresholds || defaultVelocityThresholds,
    "the acknowledged numeric thresholds are stored with the installation");
  delete comparable.validatedAt;
  delete comparable.intentToken;
  delete comparable.radarRules;
  delete comparable.velocityThresholds;
  const expectedComparable = Object.assign({}, expected);
  delete expectedComparable.radarRules;
  delete expectedComparable.velocityThresholds;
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
      velocityThresholds: options.legacyVelocityThresholds ? undefined : defaultVelocityThresholds,
    }, options.installation)));
  }

  function makeSubscription(endpoint) {
    return {
      endpoint,
      options: {
        applicationServerKey: Uint8Array.from(endpoint === originalEndpoint
          ? options.subscriptionApplicationServerKey || [1, 2, 3, 4] : [1, 2, 3, 4]).buffer,
      },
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

  const inputs = thresholdValues.map((value) => element({ value, tagName: "INPUT", tabIndex: 0 }));
  const elements = {
    "notification-settings": element(),
    "notification-settings-button": element(),
    "velocity-settings-button": element(),
    "notification-title": element(),
    "settings-kicker": element(),
    "notification-close": element(),
    "notification-panel": element(),
    "velocity-settings": element({ hidden: true }),
    "velocity-save": element(),
    "velocity-reset": element(),
    "notification-enable": element(),
    "notification-disable": element({ hidden: true }),
    "notification-status": element(),
    "notification-platform-note": element({ hidden: true }),
  };
  thresholdValues.forEach((tier, index) => {
    elements["velocity-" + tier.replace(/ /g, "-")] = element({ tagName: "INPUT", tabIndex: 0, value: String(index + 2) });
  });
  const body = element();
  const background = element();
  const search = element({ tagName: "INPUT", tabIndex: 0 });
  const documentListeners = {};
  const documentObject = {
    body,
    activeElement: elements["notification-settings-button"],
    getElementById(id) { return elements[id]; },
    querySelector(selector) { return selector === ".notification-close" ? elements["notification-close"] : null; },
    querySelectorAll() { return inputs; },
    addEventListener(type, listener) {
      (documentListeners[type] || (documentListeners[type] = [])).push(listener);
    },
    async emit(type, event) {
      for (const listener of documentListeners[type] || []) await listener(Object.assign({ type }, event));
    },
  };
  const dialog = elements["notification-settings"];
  body.children = [background, dialog];
  background.parentNode = body;
  dialog.parentNode = body;
  background.children = [elements["notification-settings-button"], elements["velocity-settings-button"], search];
  background.children.forEach((control) => { control.parentNode = background; });
  elements["notification-panel"].children = [...inputs,
    elements["notification-enable"], elements["notification-disable"], elements["notification-status"],
    elements["notification-platform-note"]];
  elements["notification-panel"].children.forEach((control) => { control.parentNode = elements["notification-panel"]; });
  elements["velocity-settings"].children = thresholdValues.map((tier) => elements["velocity-" + tier.replace(/ /g, "-")])
    .concat([elements["velocity-save"], elements["velocity-reset"]]);
  elements["velocity-settings"].children.forEach((control) => { control.parentNode = elements["velocity-settings"]; });
  dialog.children = [elements["notification-close"], elements["notification-title"], elements["settings-kicker"],
    elements["velocity-settings"], elements["notification-panel"]];
  dialog.children.forEach((control) => { control.parentNode = dialog; });
  for (const id of ["notification-settings-button", "velocity-settings-button", "notification-close", "notification-enable",
    "notification-disable", "velocity-save", "velocity-reset"]) {
    elements[id].tagName = "BUTTON";
    elements[id].tabIndex = 0;
  }
  [...Object.values(elements), ...inputs, search].forEach((control) => {
    control.focus = function () {
      if (control.disabled || hiddenBySelfOrAncestor(control)) return;
      documentObject.activeElement = control;
      (documentListeners.focusin || []).forEach((listener) => listener({ target: control }));
    };
  });
  const dialogAttributes = {};
  dialog.open = false;
  dialog.setAttribute = (name, value) => {
    dialogAttributes[name] = value;
    if (name === "open") dialog.open = true;
  };
  dialog.removeAttribute = (name) => {
    delete dialogAttributes[name];
    if (name === "open") dialog.open = false;
  };
  dialog.hasAttribute = (name) => Object.prototype.hasOwnProperty.call(dialogAttributes, name);
  dialog.getAttribute = (name) => dialog.hasAttribute(name) ? dialogAttributes[name] : null;
  dialog.showModal = () => { dialog.setAttribute("open", ""); elements["notification-close"].focus(); };
  dialog.close = () => { dialog.removeAttribute("open"); dialog.emit("close"); };
  if (options.dialogApis === false) {
    delete dialog.showModal;
    delete dialog.close;
  }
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
    DealsVelocityThresholds: options.velocitySettings || velocitySettings(),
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
  if (options.missingApi === "Notification") delete window.Notification;
  if (options.missingApi === "PushManager") delete window.PushManager;
  if (options.missingApi === "serviceWorker") delete navigator.serviceWorker;
  if (options.deniedServiceWorker) {
    Object.defineProperty(navigator, "serviceWorker", {
      get() {
        const error = new Error("Service worker access denied.");
        error.name = "SecurityError";
        throw error;
      },
    });
  }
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
    AbortController: options.abortController === false ? undefined : AbortController,
    Buffer,
    Error,
    Notification: options.missingApi === "Notification" ? undefined : notification,
    Promise,
    Response: options.responseApi === false ? undefined : Response,
    TextDecoder: options.textDecoder === false ? undefined : TextDecoder,
    clearTimeout,
    setTimeout,
    Uint8Array,
    document: documentObject,
    fetch,
    localStorage,
    module: moduleObject,
    navigator,
    window,
  }, { filename: "notifications.js" });

  return {
    calls,
    background,
    counters,
    document: documentObject,
    elements,
    helpers: moduleObject.exports,
    inputs,
    storage,
    search,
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

function malformedDisableCleanupCandidates() {
  return [null, "", {}, [],
    { installationId: "", managementSecret: "secret" },
    { installationId: "installation", managementSecret: "" },
    { installationId: {}, managementSecret: "secret" },
    { installationId: "installation", managementSecret: {} }];
}

function persistedDisableRecoveryStorage(cleanupCredentials) {
  return new Map([["deal-alert-notification-intent-v1", JSON.stringify({
    token: "persisted-disable-recovery", kind: "disable", state: "pending", createdAt: 1,
    thresholds: [], radarRules: radarEnvelope([]), previousRadarRules: radarEnvelope(),
    cleanupCredentials, errorCode: "", retryable: true,
  })]]);
}

function disableRecoveryResponse(call, status = 200) {
  // Match the service's rejection of unusable credential pairs without a DB.
  const body = call.body;
  if (!body || ![body.installationId, body.managementSecret].every((value) =>
    typeof value === "string" && value.length > 0)) status = 400;
  return new Response(JSON.stringify(status === 200 ? { ok: true }
    : { error: "Fixture cleanup failure.", code: "invalid_installation_credentials" }), { status });
}

async function testMalformedDisableCleanupPreservesValidNeighborsAndCompletes() {
  const valid = [
    { installationId: "legacy-opaque-id", managementSecret: " original-secret " },
    { installationId: "00000000-0000-0000-0000-000000000001", managementSecret: "second-secret" },
  ];
  const storage = persistedDisableRecoveryStorage([...malformedDisableCleanupCandidates(), ...valid]);
  const subscriptionState = {};
  const harness = createHarness({ storage, subscriptionState,
    installation: Object.assign({ thresholds: ["hot"] }, valid[0]),
    async fetch(call) { return disableRecoveryResponse(call); } });
  await flush();
  await flush();
  assert.deepEqual(harness.calls.map((call) => call.body), valid, "only usable pairs are sent, without rewriting identities");
  assert.ok(harness.calls.every((call) => call.url.endsWith("/disable")));
  assert.equal(harness.counters.unsubscribe, 1);
  assert.equal(harness.counters.permission + harness.counters.subscribe, 0);
  assert.equal(harness.currentSubscription(), null);
  assert.equal(harness.storage.has("deal-alert-installation-v1"), false);
  assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "synced");
  let intent = JSON.parse(storage.get("deal-alert-notification-intent-v1"));
  assert.equal(intent.state, "complete");
  assert.deepEqual(intent.cleanupCredentials, []);

  await harness.window.DealNotifications.saveRadarRules(radarEnvelope([]), { allowPermissionPrompt: false });
  await flush();
  await flush();
  assert.equal(harness.calls.length, 2, "an explicit all-off retry has no obsolete candidates left");
  intent = JSON.parse(storage.get("deal-alert-notification-intent-v1"));
  assert.equal(intent.state, "complete");
  const restarted = createHarness({ storage, subscriptionState,
    async fetch(call) { return disableRecoveryResponse(call); } });
  await flush();
  await flush();
  assert.equal(restarted.calls.length, 0);
  assert.equal(restarted.window.DealNotifications.getPublicState().syncStatus, "synced");
  assert.equal(restarted.elements["notification-status"].textContent, "Deal Bell is off.");
}

async function testMalformedDisableCleanupRetainsValidRemoteFailuresUntilRetry() {
  for (const failureStatus of [401, 500]) {
    const failed = { installationId: "keep-valid-credentials", managementSecret: "keep-secret" };
    const neighbor = { installationId: "successful-neighbor", managementSecret: "neighbor-secret" };
    const storage = persistedDisableRecoveryStorage([...malformedDisableCleanupCandidates(), failed, neighbor]);
    const subscriptionState = {};
    let remoteFails = true;
    const options = { storage, subscriptionState, async fetch(call) {
      return disableRecoveryResponse(call, remoteFails && call.body &&
        call.body.installationId === failed.installationId ? failureStatus : 200);
    } };
    const harness = createHarness(options);
    await flush();
    await flush();
    assert.deepEqual(harness.calls.map((call) => call.body), [failed, neighbor]);
    let intent = JSON.parse(storage.get("deal-alert-notification-intent-v1"));
    assert.equal(intent.state, "error");
    assert.deepEqual(intent.cleanupCredentials, [failed], "HTTP failures retain every usable pair");
    assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "error");
    assert.deepEqual(harness.window.DealNotifications.getPublicState().acknowledgedRadarRules, radarEnvelope());

    await harness.window.DealNotifications.saveRadarRules(radarEnvelope([]), { allowPermissionPrompt: false });
    await flush();
    await flush();
    intent = JSON.parse(storage.get("deal-alert-notification-intent-v1"));
    assert.equal(intent.state, "error");
    assert.deepEqual(intent.cleanupCredentials, [failed]);
    const restarted = createHarness(options);
    await flush();
    await flush();
    assert.ok(restarted.calls.length > 0);
    assert.ok(restarted.calls.every((call) => call.url.endsWith("/disable") &&
      call.body.installationId === failed.installationId && call.body.managementSecret === failed.managementSecret));
    assert.equal(restarted.window.DealNotifications.getPublicState().syncStatus, "error");

    remoteFails = false;
    await restarted.window.emit("focus");
    await flush();
    intent = JSON.parse(storage.get("deal-alert-notification-intent-v1"));
    assert.equal(intent.state, "complete");
    assert.deepEqual(intent.cleanupCredentials, []);
    assert.equal(restarted.window.DealNotifications.getPublicState().syncStatus, "synced");
    assert.deepEqual(restarted.window.DealNotifications.getPublicState().acknowledgedRadarRules, radarEnvelope([]));
    assert.equal(harness.counters.permission + harness.counters.subscribe +
      restarted.counters.permission + restarted.counters.subscribe, 0);
  }
}

async function testMalformedDisableCleanupStillRequiresLocalUnsubscribe() {
  const valid = { installationId: "local-retry-installation", managementSecret: "local-retry-secret" };
  const storage = persistedDisableRecoveryStorage([...malformedDisableCleanupCandidates(), valid]);
  const subscriptionState = {};
  let localFails = true;
  const options = { storage, subscriptionState,
    async unsubscribe(clear) {
      if (localFails) throw new Error("Fixture local unsubscribe failure.");
      return clear();
    },
    async fetch(call) { return disableRecoveryResponse(call); },
  };
  const harness = createHarness(options);
  await flush();
  await flush();
  assert.deepEqual(harness.calls.map((call) => call.body), [valid]);
  let intent = JSON.parse(storage.get("deal-alert-notification-intent-v1"));
  assert.equal(intent.state, "error");
  assert.deepEqual(intent.cleanupCredentials, [], "successful remote cleanup is not repeated");
  assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "error");
  assert.ok(harness.currentSubscription());
  assert.equal(harness.elements["notification-disable"].hidden, false, "the remaining local subscription retains the off switch");

  await harness.window.DealNotifications.saveRadarRules(radarEnvelope([]), { allowPermissionPrompt: false });
  await flush();
  await flush();
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "error");
  const restarted = createHarness(options);
  await flush();
  await flush();
  assert.equal(restarted.calls.length, 0);
  assert.equal(restarted.window.DealNotifications.getPublicState().syncStatus, "error");

  localFails = false;
  await restarted.window.emit("focus");
  await flush();
  intent = JSON.parse(storage.get("deal-alert-notification-intent-v1"));
  assert.equal(intent.state, "complete");
  assert.deepEqual(intent.cleanupCredentials, []);
  assert.equal(restarted.currentSubscription(), null);
  assert.equal(restarted.window.DealNotifications.getPublicState().syncStatus, "synced");
  assert.equal(harness.counters.permission + harness.counters.subscribe +
    restarted.counters.permission + restarted.counters.subscribe, 0);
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

async function testChangedVapidKeyRotatesExistingSubscription() {
  const harness = createHarness({
    installation: {
      installationId: "existing-installation",
      managementSecret: "existing-secret",
      thresholds: ["hot"],
      validatedAt: Date.now(),
    },
    subscriptionApplicationServerKey: [9, 9, 9, 9],
  });
  await flush();
  assert.equal(harness.counters.unsubscribe, 1, "a subscription tied to the previous VAPID key is replaced");
  assert.equal(harness.counters.subscribe, 1);
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.calls[0].body.installationId, "existing-installation");
  assert.equal(harness.calls[0].body.subscription.endpoint, "https://push.test/replacement-1");
  assert.equal(harness.elements["notification-status"].textContent, "Deal Bell is on for this device.");

  await harness.elements["notification-enable"].emit("click");
  await flush();
  assert.equal(harness.counters.subscribe, 1, "saving a subscription with the current key does not rotate again");
  assertSavedInstallation(harness.storage, {
    installationId: "existing-installation",
    managementSecret: "existing-secret",
    thresholds: ["hot"],
    endpoint: "https://push.test/replacement-1",
  });
}

async function testChangedVapidKeyRotatesOnExplicitEnable() {
  const harness = createHarness({ subscriptionApplicationServerKey: [9, 9, 9, 9] });
  await flush();
  harness.input("hot").checked = true;
  await harness.elements["notification-enable"].emit("click");
  await flush();
  assert.equal(harness.counters.unsubscribe, 1);
  assert.equal(harness.counters.subscribe, 1);
  assert.equal(harness.calls[0].body.subscription.endpoint, "https://push.test/replacement-1");
}

async function testChangedVapidKeyResumesFailedPreferences() {
  const storage = new Map([["deal-alert-notification-intent-v1", JSON.stringify({
    token: "retry-vapid-preferences", kind: "enable", state: "error", createdAt: Date.now() - 6 * 60 * 1000,
    thresholds: ["blazing"], radarRules: radarEnvelope(), retryable: true, enrollmentAuthorized: true,
  })]]);
  const harness = createHarness({
    storage,
    installation: { installationId: "existing-installation", managementSecret: "existing-secret", thresholds: ["hot"], validatedAt: Date.now() },
    subscriptionApplicationServerKey: [9, 9, 9, 9],
    async fetch(call, number) {
      if (number === 1) return response(503, { error: "Temporarily unavailable." });
      return call.url.endsWith("/disable") ? response(200, { ok: true })
        : response(200, { installationId: "existing-installation", managementSecret: null });
    },
  });
  await flush();
  assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "error");
  assert.equal(harness.elements["notification-disable"].hidden, false, "the off switch remains available after rotation fails to sync");
  await harness.window.emit("focus");
  await flush();
  assert.equal(harness.calls.length, 2);
  assert.equal(harness.counters.unsubscribe, 1);
  assert.equal(harness.counters.subscribe, 1);
  assert.ok(harness.calls.every((call) => call.body.installationId === "existing-installation"));
  assertSavedInstallation(harness.storage, { installationId: "existing-installation", managementSecret: "existing-secret",
    thresholds: ["blazing"], radarRules: radarEnvelope(), endpoint: "https://push.test/replacement-1" });
  assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "synced");
  await harness.elements["notification-disable"].emit("click");
  await flush();
  assert.equal(harness.currentSubscription(), null);
  assert.equal(harness.calls[2].body.installationId, "existing-installation");
  assert.equal(harness.calls[2].body.managementSecret, "existing-secret");
}

async function testTimeoutWithoutAbortControllerReleasesSave() {
  for (const hungBody of [false, true]) {
    const harness = createHarness({
      abortController: false,
      apiTimeoutMs: 5,
      hasSubscription: false,
      async fetch(_call, number) {
        if (number > 1) return response(200, { installationId: "retry-installation", managementSecret: "retry-secret" });
        if (!hungBody) return await new Promise(() => {});
        return { ok: true, status: 200, json() { return new Promise(() => {}); } };
      },
    });
    await flush();
    harness.input("hot").checked = true;
    await harness.elements["notification-enable"].emit("click");
    await flush();
    assert.equal(harness.elements["notification-enable"].disabled, false);
    assert.equal(harness.window.DealNotifications.getPublicState().busy, false);
    assert.equal(harness.window.DealNotifications.getPublicState().errorCode, "timeout");
    assert.match(harness.elements["notification-status"].textContent, /timed out/);
    await harness.elements["notification-enable"].emit("click");
    await flush();
    assert.equal(harness.calls.length, 2, "the timed-out request releases the notification lock for retry");
    assert.equal(harness.elements["notification-status"].textContent, "Deal Bell is on for 1 heat level.");
  }
}

function streamedResponse(text, options = {}) {
  const bytes = Buffer.from(text);
  const state = { reads: 0, cancels: 0, released: 0, jsonCalls: 0 };
  const chunks = options.chunks || [bytes.subarray(0, 19), bytes.subarray(19)];
  const cancel = () => {
    state.cancels += 1;
    if (options.cancel === "throw") throw new Error("cancel failed");
    if (options.cancel === "pending") return new Promise(() => {});
    return options.cancel === "rejected" ? Promise.reject(new Error("cancel failed")) : Promise.resolve();
  };
  const reader = {
    async read() {
      const index = state.reads++;
      if (index < chunks.length) return { done: false, value: chunks[index] };
      if (options.hang) return await new Promise(() => {});
      return { done: true };
    },
    cancel,
    releaseLock() { state.released += 1; },
  };
  return { state, response: {
    ok: (options.status || 200) < 400, status: options.status || 200,
    body: { getReader() { return reader; }, cancel },
    async json() { state.jsonCalls += 1; return await new Promise(() => {}); },
  } };
}

async function testStreamTimeoutCancelsWithoutHoldingRetry() {
  for (const cancel of ["resolved", "rejected", "pending", "throw"]) {
    const stalled = streamedResponse('{"installationId":', { hang: true, cancel });
    const harness = createHarness({ abortController: false, apiTimeoutMs: 5, hasSubscription: false,
      async fetch(_call, number) {
        return number === 1 ? stalled.response : response(200, { installationId: "retry", managementSecret: "secret" });
      },
    });
    await flush();
    harness.input("hot").checked = true;
    await harness.elements["notification-enable"].emit("click");
    await flush();
    assert.equal(stalled.state.cancels, 1, `${cancel} cancellation cannot leave the captured stream running`);
    assert.equal(stalled.state.jsonCalls, 0, "streamed responses never lock their body through json()");
    assert.equal(harness.window.DealNotifications.getPublicState().errorCode, "timeout");
    assert.equal(harness.elements["notification-enable"].disabled, false);
    assert.equal(harness.storage.has("deal-alert-installation-v1"), false);
    await harness.elements["notification-enable"].emit("click");
    assert.equal(harness.calls.length, 2);
    assert.equal(harness.window.DealNotifications.getPublicState().enrolled, true);
  }
}

async function testLateResponseIsCancelledWithoutAcceptingCredentials() {
  const headers = deferred();
  const late = streamedResponse('{"installationId":"late","managementSecret":"secret"}');
  const harness = createHarness({ abortController: false, apiTimeoutMs: 5, hasSubscription: false,
    async fetch(_call, number) {
      return number === 1 ? await headers.promise : response(200, { installationId: "retry", managementSecret: "secret" });
    },
  });
  await flush();
  harness.input("hot").checked = true;
  await harness.elements["notification-enable"].emit("click");
  headers.resolve(late.response);
  await flush();
  assert.equal(late.state.cancels, 1, "headers arriving after the deadline close the unused body");
  assert.equal(late.state.reads, 0);
  assert.equal(late.state.jsonCalls, 0);
  assert.equal(harness.storage.has("deal-alert-installation-v1"), false);
  await harness.elements["notification-enable"].emit("click");
  assert.equal(harness.window.DealNotifications.getPublicState().enrolled, true);
}

async function testResponseByteLimitAndDecoderCompatibility() {
  const base = JSON.stringify({ installationId: "Café 🛒", managementSecret: "secret", padding: "" });
  const exact = JSON.stringify({ installationId: "Café 🛒", managementSecret: "secret",
    padding: "x".repeat(32 * 1024 - Buffer.byteLength(base)) });
  assert.equal(Buffer.byteLength(exact), 32 * 1024);
  for (const capabilities of [{}, { textDecoder: false }, { textDecoder: false, responseApi: false }]) {
    for (const oversized of [false, true]) {
      const text = oversized ? exact + " " : exact;
      const streamed = streamedResponse(text, { chunks: Array.from(Buffer.from(text), (byte) => Uint8Array.of(byte)) });
      if (capabilities.responseApi === false) streamed.response.text = async () => text;
      const harness = createHarness(Object.assign({ hasSubscription: false,
        async fetch() { return streamed.response; },
      }, capabilities));
      await flush();
      harness.input("hot").checked = true;
      await harness.elements["notification-enable"].emit("click");
      if (oversized) {
        const publicState = harness.window.DealNotifications.getPublicState();
        assert.equal(publicState.errorCode, "response_too_large");
        assert.equal(JSON.parse(harness.storage.get("deal-alert-notification-intent-v1")).retryable, true);
        assert.equal(harness.storage.has("deal-alert-installation-v1"), false);
        if (capabilities.responseApi !== false) assert.equal(streamed.state.cancels, 1);
      } else {
        assert.equal(harness.window.DealNotifications.getPublicState().enrolled, true);
        assert.equal(JSON.parse(harness.storage.get("deal-alert-installation-v1")).installationId, "Café 🛒");
      }
      assert.equal(harness.elements["notification-enable"].disabled, false);
    }
  }
  const oversized = streamedResponse("x".repeat(32 * 1024 + 1), { status: 503 });
  const harness = createHarness({ hasSubscription: false, async fetch() { return oversized.response; } });
  await flush();
  harness.input("hot").checked = true;
  await harness.elements["notification-enable"].emit("click");
  assert.match(harness.elements["notification-status"].textContent, /Notification service request failed/);
  assert.equal(oversized.state.cancels, 1);
}

async function testOversizedDisableRetainsRemoteCleanupUntilRetry() {
  let allowValidReply = false;
  const harness = createHarness({
    installation: { installationId: "cached", managementSecret: "secret", thresholds: ["hot"], validatedAt: Date.now() },
    async fetch() { return allowValidReply ? response(200, { ok: true }) : streamedResponse("x".repeat(32 * 1024 + 1)).response; },
  });
  await flush();
  await harness.elements["notification-disable"].emit("click");
  await flush();
  let intent = JSON.parse(harness.storage.get("deal-alert-notification-intent-v1"));
  assert.equal(intent.state, "error");
  assert.equal(intent.errorCode, "response_too_large");
  assert.deepEqual(intent.cleanupCredentials, [{ installationId: "cached", managementSecret: "secret" }]);
  assert.equal(harness.currentSubscription(), null, "local unsubscribe remains immediate despite a bad remote reply");
  assert.equal(harness.window.DealNotifications.getPublicState().busy, false);
  const failedCalls = harness.calls.length;
  allowValidReply = true;
  await harness.window.emit("focus");
  await flush();
  intent = JSON.parse(harness.storage.get("deal-alert-notification-intent-v1"));
  assert.equal(intent.state, "complete");
  assert.deepEqual(intent.cleanupCredentials, []);
  assert.ok(harness.calls.length > failedCalls);
}

async function testMalformedRepliesRemainStableAndRetryable() {
  for (const body of [null, [], { error: { toString: 1 } }, { error: "Retry later.", code: { toString: 1 } }]) {
    const harness = createHarness({ hasSubscription: false,
      async fetch(_call, number) {
        return number === 1 ? new Response(JSON.stringify(body), { status: 503 })
          : response(200, { installationId: "retry", managementSecret: "secret" });
      },
    });
    await flush();
    harness.input("hot").checked = true;
    await harness.elements["notification-enable"].emit("click");
    const intent = JSON.parse(harness.storage.get("deal-alert-notification-intent-v1"));
    assert.equal(intent.state, "error");
    assert.equal(intent.errorCode, "sync_failed");
    assert.equal(intent.retryable, true);
    assert.equal(harness.window.DealNotifications.getPublicState().busy, false);
    assert.equal(harness.storage.has("deal-alert-installation-v1"), false);
    assert.equal(harness.elements["notification-status"].textContent,
      typeof body?.error === "string" ? body.error : "Notification service request failed.");
    await harness.elements["notification-enable"].emit("click");
    assert.equal(harness.window.DealNotifications.getPublicState().enrolled, true);
  }
}

async function testMalformedEnrollmentCredentialsNeverCommitAndCanRetry() {
  for (const field of ["installationId", "managementSecret"]) {
    for (const value of [{ toString: 1 }, [], 1, 0, true, false, "", null, undefined]) {
      const malformed = { installationId: "issued-id", managementSecret: "issued-secret", [field]: value };
      const harness = createHarness({ hasSubscription: false,
        async fetch(_call, number) {
          return new Response(JSON.stringify(number === 1 ? malformed :
            { installationId: "retry-id", managementSecret: "retry-secret" }), { status: 200 });
        },
      });
      await flush();
      harness.input("hot").checked = true;
      await harness.elements["notification-enable"].emit("click");
      const failed = JSON.parse(harness.storage.get("deal-alert-notification-intent-v1"));
      assert.equal(failed.state, "error", `${field} ${JSON.stringify(value)} cannot complete enrollment`);
      assert.equal(failed.retryable, true);
      assert.equal(harness.window.DealNotifications.getPublicState().enrolled, false);
      assert.equal(harness.window.DealNotifications.getPublicState().busy, false);
      assert.equal(harness.storage.has("deal-alert-installation-v1"), false);
      assert.equal(harness.storage.has("deal-alert-installation-provisional-v1"), false);
      await harness.elements["notification-enable"].emit("click");
      assert.equal(harness.calls.length, 2);
      assert.equal(harness.calls[1].body.installationId, null);
      assert.equal(harness.calls[1].body.managementSecret, null);
      assert.equal(harness.counters.subscribe, 1, "retry reuses the already authorized local subscription");
      assert.equal(harness.counters.permission, 0);
      assert.equal(harness.window.DealNotifications.getPublicState().enrolled, true);
      assert.equal(JSON.parse(harness.storage.get("deal-alert-installation-v1")).installationId, "retry-id");
      assert.equal(JSON.parse(harness.storage.get("deal-alert-notification-intent-v1")).state, "complete");
    }
  }
}

async function testMalformedReconciliationCredentialsPreserveLastValidInstallation() {
  for (const explicitSave of [false, true]) {
    for (const field of ["installationId", "managementSecret"]) {
      const values = [{ toString: 1 }, [], 1, 0, true, false, ""];
      if (field === "installationId") values.push(null, undefined);
      for (const value of values) {
        const malformed = { installationId: "existing-id", managementSecret: null, [field]: value };
        const harness = createHarness({
          installation: { installationId: "existing-id", managementSecret: "existing-secret", thresholds: ["hot"],
            validatedAt: explicitSave ? Date.now() : 0 },
          async fetch(_call, number) {
            return new Response(JSON.stringify(number === 1 ? malformed :
              { installationId: "existing-id", managementSecret: null }), { status: 200 });
          },
        });
        const before = harness.storage.get("deal-alert-installation-v1");
        await flush();
        await flush();
        if (explicitSave) await harness.elements["notification-enable"].emit("click");
        assert.equal(harness.calls.length, 1);
        assert.equal(harness.storage.get("deal-alert-installation-v1"), before, `${field} cannot replace acknowledged credentials`);
        assert.equal(harness.storage.has("deal-alert-installation-provisional-v1"), false);
        if (explicitSave) {
          const failed = JSON.parse(harness.storage.get("deal-alert-notification-intent-v1"));
          assert.equal(failed.state, "error");
          assert.equal(failed.retryable, true);
          await harness.elements["notification-enable"].emit("click");
        } else {
          assert.equal(harness.storage.has("deal-alert-notification-intent-v1"), false);
          assert.match(harness.elements["notification-status"].textContent, /could not be synced/);
          await harness.elements["notification-settings-button"].emit("click");
        }
        await flush();
        await flush();
        assert.equal(harness.calls.length, 2);
        const recovered = JSON.parse(harness.storage.get("deal-alert-installation-v1"));
        assert.equal(recovered.installationId, "existing-id");
        assert.equal(recovered.managementSecret, "existing-secret");
        assert.equal(harness.counters.permission, 0);
        assert.equal(harness.counters.subscribe, 0);
        assert.equal(harness.counters.unsubscribe, 0);
      }
    }
  }
}

async function testAuthenticatedCredentialHandoffsReuseOnlyAbsentOrNullSecrets() {
  for (const explicitSave of [false, true]) {
    for (const includeSecret of [false, true]) {
      const harness = createHarness({
        installation: { installationId: "ordinary-non-uuid-id", managementSecret: "existing-secret",
          thresholds: ["hot"], validatedAt: explicitSave ? Date.now() : 0 },
        async fetch() {
          const body = { installationId: "ordinary-non-uuid-id" };
          if (includeSecret) body.managementSecret = null;
          return new Response(JSON.stringify(body), { status: 200 });
        },
      });
      await flush();
      if (explicitSave) await harness.elements["notification-enable"].emit("click");
      await flush();
      assert.equal(harness.calls.length, 1);
      const saved = JSON.parse(harness.storage.get("deal-alert-installation-v1"));
      assert.equal(saved.installationId, "ordinary-non-uuid-id", "credential type checks do not tighten UUID spelling");
      assert.equal(saved.managementSecret, "existing-secret");
      assert.equal(harness.window.DealNotifications.getPublicState().enrolled, true);
      assert.equal(harness.counters.permission, 0);
    }
  }
}

async function testMalformedCachedCredentialsStayUntrustedUntilExplicitRecovery() {
  for (const key of ["deal-alert-installation-v1", "deal-alert-installation-provisional-v1"]) {
    for (const field of ["installationId", "managementSecret"]) {
      for (const value of [{ toString: 1 }, [], 1, true, false, "", null, undefined]) {
        const storage = new Map();
        const cached = JSON.stringify({ installationId: "cached-id", managementSecret: "cached-secret",
          thresholds: ["hot"], endpoint: "https://push.test/original", [field]: value });
        storage.set(key, cached);
        const harness = createHarness({ storage, async fetch(_call, number) {
          return new Response(JSON.stringify(number === 1 ?
            { error: "Endpoint already registered.", code: "endpoint_in_use" } :
            { installationId: "recovered-id", managementSecret: "recovered-secret" }), { status: number === 1 ? 409 : 200 });
        } });
        await flush();
        await flush();
        assert.equal(harness.calls.length, 0, `${key} ${field} cannot trigger background requests`);
        assert.equal(harness.counters.permission, 0);
        assert.equal(harness.counters.subscribe, 0);
        assert.equal(harness.counters.unsubscribe, 0);
        assert.equal(storage.get(key), cached, "reading malformed credentials does not delete or rewrite storage");
        assert.equal(harness.window.DealNotifications.getPublicState().enrolled, false);
        harness.input("hot").checked = true;
        await harness.elements["notification-enable"].emit("click");
        await flush();
        assert.equal(harness.calls.length, 2, "explicit enrollment retains orphaned endpoint recovery");
        assert.ok(harness.calls.every((call) => call.body.installationId === null && call.body.managementSecret === null));
        assert.equal(harness.counters.unsubscribe, 1);
        assert.equal(harness.counters.subscribe, 1);
        assert.equal(harness.counters.permission, 0);
        assert.equal(JSON.parse(storage.get("deal-alert-installation-v1")).installationId, "recovered-id");
        assert.equal(harness.window.DealNotifications.getPublicState().enrolled, true);
      }
    }
  }
}

async function testNotificationDialogClosePaths() {
  for (const nativeDialog of [false, true]) {
    const harness = createHarness({ hasSubscription: false, dialogApis: nativeDialog });
    const dialog = harness.elements["notification-settings"];
    const opener = harness.elements["notification-settings-button"];
    const close = harness.elements["notification-close"];
    await flush();
    if (!nativeDialog) assert.equal(dialog.hidden, true, "unsupported dialogs start hidden");
    for (const action of ["header", "backdrop", "escape"]) {
      opener.focus();
      await opener.emit("click");
      await flush();
      assert.equal(dialog.open, true);
      assert.equal(dialog.hidden, false);
      assert.strictEqual(harness.document.activeElement, close, "opening focuses the close control");
      let prevented = false;
      const event = { preventDefault() { prevented = true; } };
      if (action === "header") {
        await close.emit("click", event);
        assert.equal(prevented, true, "header closing does not submit its form");
      } else if (action === "backdrop") {
        await dialog.emit("click");
      } else if (nativeDialog) {
        await dialog.emit("keydown", { key: "Escape", ...event });
        assert.equal(prevented, false, "native Escape retains the browser default");
        dialog.close();
      } else {
        await dialog.emit("keydown", { key: "Escape", ...event });
        assert.equal(prevented, true, "fallback Escape closes without a second default action");
      }
      assert.equal(dialog.open, false, `${action} closes the dialog`);
      if (!nativeDialog) assert.equal(dialog.hidden, true, `${action} hides the fallback panel`);
      assert.strictEqual(harness.document.activeElement, opener, `${action} returns focus to the opener`);
    }
  }
}

async function testBellAndVelocitySettingsRouteToIndependentPanels() {
  for (const nativeDialog of [false, true]) {
    for (const missingApi of [undefined, "PushManager"]) {
      const harness = createHarness({ hasSubscription: false, dialogApis: nativeDialog, missingApi });
      const dialog = harness.elements["notification-settings"];
      const close = harness.elements["notification-close"];
      await flush();
      for (const panel of ["velocity", "bell", "velocity"]) {
        const isVelocity = panel === "velocity";
        const opener = harness.elements[isVelocity ? "velocity-settings-button" : "notification-settings-button"];
        for (const action of ["header", "escape", "backdrop"]) {
          harness.search.focus();
          await opener.emit("click");
          await flush();
          assert.equal(dialog.open, true, `${panel} opens the shared dialog`);
          assert.equal(dialog.hidden, false);
          assert.equal(harness.elements["velocity-settings"].hidden, !isVelocity);
          assert.equal(harness.elements["notification-panel"].hidden, isVelocity);
          assert.equal(harness.elements["notification-title"].textContent,
            isVelocity ? "Velocity settings" : "Choose when the bell rings");
          assert.equal(harness.elements["settings-kicker"].textContent,
            isVelocity ? "Counter settings" : "Ticket notifications");
          assert.equal(close.getAttribute("aria-label"),
            isVelocity ? "Close velocity settings" : "Close notification settings");
          assert.strictEqual(harness.document.activeElement, close);
          const visibleControls = dialog.querySelectorAll().filter((control) => !hiddenBySelfOrAncestor(control));
          assert.equal(visibleControls.includes(harness.elements["velocity-save"]), isVelocity);
          assert.equal(visibleControls.includes(harness.elements["velocity-reset"]), isVelocity);
          assert.equal(visibleControls.includes(harness.elements["notification-enable"]), !isVelocity);
          assert.equal(visibleControls.includes(harness.input("hot")), !isVelocity);
          if (isVelocity) {
            assert.equal(harness.elements["velocity-hot"].disabled, false,
              "velocity settings stay editable when Web Push is unsupported");
            assert.equal(harness.elements["velocity-save"].disabled, false);
            assert.equal(harness.elements["velocity-reset"].disabled, false);
          }
          if (!nativeDialog) {
            await dialog.emit("keydown", { key: "Tab", shiftKey: true, preventDefault() {} });
            const lastUsable = visibleControls.filter((control) => !control.disabled).at(-1);
            assert.strictEqual(harness.document.activeElement, lastUsable,
              "reverse Tab excludes every control in the other hidden panel");
            await dialog.emit("keydown", { key: "Tab", preventDefault() {} });
            assert.strictEqual(harness.document.activeElement, close);
          }
          let prevented = false;
          const event = { preventDefault() { prevented = true; } };
          if (action === "header") {
            await close.emit("click", event);
            assert.equal(prevented, true);
          } else if (action === "backdrop") {
            await dialog.emit("click");
          } else {
            await dialog.emit("keydown", { key: "Escape", ...event });
            assert.equal(prevented, !nativeDialog);
            if (nativeDialog) dialog.close();
          }
          assert.equal(dialog.open, false);
          assert.strictEqual(harness.document.activeElement, opener,
            `${panel} ${action} restores focus to its explicit opener`);
          if (!nativeDialog) assert.equal(dialog.hidden, true);
        }
      }
      assert.equal(harness.calls.length, 0, "opening either panel never enrolls or sends preferences");
      assert.equal(harness.counters.permission, 0);
      assert.equal(harness.counters.subscribe, 0);
    }
  }
}

async function testFallbackModalContainsFocusAndBackgroundActions() {
  for (const options of [
    { hasSubscription: false },
    { hasSubscription: false, missingApi: "Notification" },
    { installation: { installationId: "saved", managementSecret: "secret", thresholds: ["hot"], validatedAt: Date.now() } },
  ]) {
    const harness = createHarness(Object.assign({ dialogApis: false }, options));
    const dialog = harness.elements["notification-settings"];
    const opener = harness.elements["notification-settings-button"];
    const close = harness.elements["notification-close"];
    harness.background.setAttribute("aria-hidden", "false");
    harness.background.setAttribute("inert", "existing-value");
    await opener.emit("click");
    await flush();
    const usable = () => dialog.querySelectorAll().filter((control) => !control.disabled && !hiddenBySelfOrAncestor(control));
    const last = usable().at(-1);
    let prevented = false;
    await dialog.emit("keydown", { key: "Tab", shiftKey: true, preventDefault() { prevented = true; } });
    assert.equal(prevented, true, "reverse Tab wraps within the fallback settings");
    assert.strictEqual(harness.document.activeElement, last);
    await dialog.emit("keydown", { key: "Tab", preventDefault() {} });
    assert.strictEqual(harness.document.activeElement, close, "forward Tab wraps at the last enabled control");
    assert.equal(dialog.getAttribute("aria-modal"), "true");
    assert.equal(harness.background.getAttribute("aria-hidden"), "true");
    harness.search.focus();
    assert.strictEqual(harness.document.activeElement, close, "programmatic background focus is contained");
    if (last !== close) {
      last.disabled = true;
      close.focus();
      await dialog.emit("keydown", { key: "Tab", shiftKey: true, preventDefault() {} });
      assert.strictEqual(harness.document.activeElement, usable().at(-1), "disabled controls are excluded dynamically");
      last.disabled = false;
    }
    let consumed = 0;
    const event = { target: harness.search, preventDefault() { consumed += 1; }, stopPropagation() { consumed += 1; } };
    await harness.document.emit("pointerdown", event);
    assert.equal(dialog.open, true, "pointerdown keeps the guard active through the eventual click");
    await harness.document.emit("click", event);
    assert.equal(consumed, 4, "the background pointer and click cannot activate the core control");
    assert.equal(dialog.open, false);
    assert.strictEqual(harness.document.activeElement, opener);
    assert.equal(harness.background.getAttribute("aria-hidden"), "false", "the previous accessibility state is restored exactly");
    assert.equal(harness.background.getAttribute("inert"), "existing-value");
    assert.equal(dialog.getAttribute("aria-modal"), null);
  }
  const native = createHarness({ hasSubscription: false });
  await native.elements["notification-settings-button"].emit("click");
  let prevented = false;
  await native.elements["notification-settings"].emit("keydown", { key: "Tab", shiftKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, "native keyboard modality remains with the browser");
  assert.equal(native.background.getAttribute("inert"), null);
  assert.equal(native.background.getAttribute("aria-hidden"), null);
}

async function testCustomVelocityThresholdsEnrollAndPersist() {
  const custom = { warming: 6, hot: 12, surging: 18, blazing: 24, "on fire": 30, inferno: 36 };
  const settings = velocitySettings(custom);
  const harness = createHarness({ hasSubscription: false, velocitySettings: settings });
  await flush();
  assert.equal(harness.calls.length, 0);
  harness.input("hot").checked = true;
  await harness.elements["notification-enable"].emit("click");
  assert.deepEqual(harness.calls[0].body.velocityThresholds, custom);
  assert.deepEqual(harness.calls[0].body.thresholds, ["hot"]);
  assertSavedInstallation(harness.storage, {
    installationId: "new-installation", managementSecret: "new-secret",
    thresholds: ["hot"], velocityThresholds: custom, endpoint: "https://push.test/replacement-1",
  });
}

async function testLegacyVelocityThresholdsReconcileWithoutAnotherPrompt() {
  const harness = createHarness({
    legacyVelocityThresholds: true,
    installation: { installationId: "saved", managementSecret: "secret", thresholds: ["hot"], validatedAt: Date.now() },
  });
  await flush();
  assert.equal(harness.calls.length, 1, "older installations acquire numeric defaults despite the validation cache");
  assert.deepEqual(harness.calls[0].body.velocityThresholds, defaultVelocityThresholds);
  assert.equal(harness.counters.permission, 0);
  assert.equal(harness.counters.subscribe, 0);
}

async function testVelocitySettingsSyncAndRetryKeepPreviousAcknowledgement() {
  const settings = velocitySettings();
  const custom = { ...defaultVelocityThresholds, hot: 17 };
  const harness = createHarness({
    velocitySettings: settings,
    installation: { installationId: "saved", managementSecret: "secret", thresholds: ["hot"], validatedAt: Date.now() },
    async fetch(_call, number) {
      return number === 1 ? response(503, { error: "Offline" })
        : response(200, { installationId: "saved", managementSecret: null });
    },
  });
  await flush();
  assert.equal(harness.calls.length, 0, "current acknowledged values honor the reconciliation cache");
  settings.set(custom);
  await flush();
  assert.equal(harness.calls.length, 1);
  assert.deepEqual(harness.calls[0].body.velocityThresholds, custom);
  assert.deepEqual(harness.calls[0].body.thresholds, ["hot"]);
  assert.deepEqual(JSON.parse(harness.storage.get("deal-alert-installation-v1")).velocityThresholds, defaultVelocityThresholds);
  assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "pending");
  assert.match(harness.elements["notification-status"].textContent, /previous notification settings may still be active/);
  await harness.window.emit("focus");
  await flush();
  assert.equal(harness.calls.length, 2, "the latest local thresholds are retried on normal refresh");
  assert.deepEqual(harness.calls[1].body.velocityThresholds, custom);
  assert.deepEqual(JSON.parse(harness.storage.get("deal-alert-installation-v1")).velocityThresholds, custom);
  assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "synced");
  assert.equal(harness.counters.permission, 0);
  assert.equal(harness.counters.subscribe, 0);
}

async function testLatestVelocitySettingsWinDuringInFlightReconciliation() {
  const settings = velocitySettings();
  const pending = deferred();
  const first = { ...defaultVelocityThresholds, warming: 11 };
  const latest = { ...defaultVelocityThresholds, warming: 10 };
  const harness = createHarness({
    velocitySettings: settings,
    legacyVelocityThresholds: true,
    installation: { installationId: "saved", managementSecret: "secret", thresholds: ["hot"], validatedAt: Date.now() },
    async fetch(_call, number) {
      return number === 1 ? pending.promise : response(200, { installationId: "saved", managementSecret: null });
    },
  });
  await flush();
  assert.equal(harness.calls.length, 1, "the legacy repair is in flight");
  settings.set(first);
  settings.set(latest);
  await flush();
  assert.equal(harness.calls.length, 1, "new settings wait behind the existing mutation");
  pending.resolve(response(200, { installationId: "saved", managementSecret: null }));
  await flush();
  await flush();
  assert.equal(harness.calls.length, 2);
  assert.deepEqual(harness.calls[1].body.velocityThresholds, latest);
  assert.deepEqual(JSON.parse(harness.storage.get("deal-alert-installation-v1")).velocityThresholds, latest);
  assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "synced");
}

async function testVelocitySettingsNeverEnrollDisabledNotifications() {
  for (const missingApi of [undefined, "PushManager"]) {
    const settings = velocitySettings();
    const harness = createHarness({ hasSubscription: false, velocitySettings: settings, missingApi });
    await flush();
    settings.set({ ...defaultVelocityThresholds, warming: 11 });
    await flush();
    assert.equal(harness.calls.length, 0);
    assert.equal(harness.counters.permission, 0);
    assert.equal(harness.counters.subscribe, 0);
    assert.equal(harness.storage.has("deal-alert-installation-v1"), false);
    assert.equal(harness.window.DealNotifications.getPublicState().syncStatus, "synced");
  }
}

async function testLatestVelocitySettingsWinDuringExplicitEnrollment() {
  const settings = velocitySettings();
  const pending = deferred();
  const latest = { ...defaultVelocityThresholds, warming: 11 };
  const harness = createHarness({
    hasSubscription: false, velocitySettings: settings,
    async fetch(call, number) {
      return number === 1 ? pending.promise
        : response(200, { installationId: call.body.installationId, managementSecret: null,
          velocityThresholds: call.body.velocityThresholds });
    },
  });
  await flush();
  harness.input("hot").checked = true;
  const enabling = harness.elements["notification-enable"].emit("click");
  await flush();
  assert.equal(harness.calls.length, 1);
  settings.set(latest);
  await flush();
  assert.equal(harness.calls.length, 1);
  pending.resolve(response(200, { installationId: "new-installation", managementSecret: "new-secret",
    velocityThresholds: defaultVelocityThresholds }));
  await enabling;
  await flush();
  await flush();
  assert.equal(harness.calls.length, 2);
  assert.deepEqual(harness.calls[0].body.velocityThresholds, defaultVelocityThresholds,
    "a late reply acknowledges the exact values sent with that request");
  assert.deepEqual(harness.calls[1].body.velocityThresholds, latest);
  assert.deepEqual(harness.calls[1].body.thresholds, ["hot"]);
  assert.deepEqual(JSON.parse(harness.storage.get("deal-alert-installation-v1")).velocityThresholds, latest);
  assert.equal(harness.counters.subscribe, 1, "a numeric preference change does not rotate the subscription");
}

async function testUnsupportedCapabilitiesDisableEnrollmentButPreserveCleanup() {
  for (const missingApi of ["Notification", "PushManager", "serviceWorker", "denied serviceWorker"]) {
    const harness = createHarness({
      hasSubscription: false, missingApi, deniedServiceWorker: missingApi === "denied serviceWorker",
    });
    await flush();
    assert.equal(harness.window.DealNotifications.getPublicState().supported, false);
    assert.equal(harness.elements["notification-enable"].disabled, true, `${missingApi} disables enrollment`);
    assert.ok(harness.inputs.every((input) => input.disabled), "unavailable heat controls are disabled");
    assert.equal(harness.elements["notification-status"].textContent, "This browser does not support Web Push notifications.", `${missingApi} explains why enrollment is unavailable`);
    harness.input("hot").checked = true;
    await harness.elements["notification-enable"].emit("click");
    assert.equal(harness.storage.has("deal-alert-notification-intent-v1"), false, "programmatic enrollment cannot persist an unsupported intent");
    assert.equal(harness.calls.length, 0);
    assert.equal(harness.counters.permission, 0);
    const unsupportedSave = await harness.window.DealNotifications.saveRadarRules(
      radarEnvelope(), { allowPermissionPrompt: true },
    );
    assert.equal(unsupportedSave.supported, false);
    assert.equal(harness.storage.has("deal-alert-notification-intent-v1"), false, "the public adapter cannot persist unsupported enrollment");
    assert.equal(harness.calls.length, 0);

    const cached = createHarness({
      missingApi,
      deniedServiceWorker: missingApi === "denied serviceWorker",
      installation: {
        installationId: "cached-installation", managementSecret: "cached-secret",
        thresholds: ["hot"], validatedAt: Date.now(),
      },
    });
    await flush();
    assert.equal(cached.elements["notification-disable"].hidden, false, "cached credentials retain the off switch");
    assert.equal(cached.elements["notification-disable"].disabled, false);
    await cached.elements["notification-disable"].emit("click");
    await flush();
    assert.equal(cached.calls.length, 1);
    assert.ok(cached.calls[0].url.endsWith("/disable"));
    assert.equal(cached.calls[0].body.installationId, "cached-installation");
    assert.equal(cached.storage.has("deal-alert-installation-v1"), false);
    assert.equal(cached.elements["notification-enable"].disabled, true, "cleanup does not re-enable unsupported enrollment");
    assert.ok(cached.inputs.every((input) => input.disabled));
  }
}

(async function run() {
  await runTest("Bell and velocity controls open independent panels", testBellAndVelocitySettingsRouteToIndependentPanels);
  await runTest("custom velocity thresholds enroll and persist", testCustomVelocityThresholdsEnrollAndPersist);
  await runTest("legacy velocity thresholds reconcile without prompting", testLegacyVelocityThresholdsReconcileWithoutAnotherPrompt);
  await runTest("velocity settings sync and retry retain acknowledged state", testVelocitySettingsSyncAndRetryKeepPreviousAcknowledgement);
  await runTest("latest velocity settings win during reconciliation", testLatestVelocitySettingsWinDuringInFlightReconciliation);
  await runTest("velocity settings never enroll disabled notifications", testVelocitySettingsNeverEnrollDisabledNotifications);
  await runTest("latest velocity settings win during enrollment", testLatestVelocitySettingsWinDuringExplicitEnrollment);
  await runTest("malformed Disable cleanup preserves valid neighbors", testMalformedDisableCleanupPreservesValidNeighborsAndCompletes);
  await runTest("malformed Disable cleanup retains valid remote retries", testMalformedDisableCleanupRetainsValidRemoteFailuresUntilRetry);
  await runTest("malformed Disable cleanup preserves local unsubscribe gating", testMalformedDisableCleanupStillRequiresLocalUnsubscribe);
  await runTest("malformed enrollment credentials stay retryable", testMalformedEnrollmentCredentialsNeverCommitAndCanRetry);
  await runTest("malformed reconciliation credentials preserve acknowledged state", testMalformedReconciliationCredentialsPreserveLastValidInstallation);
  await runTest("authenticated absent and null secret reuse", testAuthenticatedCredentialHandoffsReuseOnlyAbsentOrNullSecrets);
  await runTest("malformed cached credentials require explicit recovery", testMalformedCachedCredentialsStayUntrustedUntilExplicitRecovery);
  await runTest("notification stream timeout cancels without blocking retry", testStreamTimeoutCancelsWithoutHoldingRetry);
  await runTest("late notification responses are cancelled", testLateResponseIsCancelledWithoutAcceptingCredentials);
  await runTest("notification response byte and decoder boundaries", testResponseByteLimitAndDecoderCompatibility);
  await runTest("oversized Disable retains cleanup until retry", testOversizedDisableRetainsRemoteCleanupUntilRetry);
  await runTest("malformed notification replies remain retryable", testMalformedRepliesRemainStableAndRetryable);
  await runTest("fallback notification modal contains focus and background actions", testFallbackModalContainsFocusAndBackgroundActions);
  await runTest("unsupported notification capabilities preserve credential cleanup", testUnsupportedCapabilitiesDisableEnrollmentButPreserveCleanup);
  await runTest("notification dialog native and fallback close paths", testNotificationDialogClosePaths);
  await runTest("BUG-008 VAPID key rotation during reconciliation", testChangedVapidKeyRotatesExistingSubscription);
  await runTest("BUG-008 VAPID key rotation during Enable", testChangedVapidKeyRotatesOnExplicitEnable);
  await runTest("BUG-008 VAPID rotation resumes failed preferences", testChangedVapidKeyResumesFailedPreferences);
  await runTest("BUG-009 timeout without AbortController", testTimeoutWithoutAbortControllerReleasesSave);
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
