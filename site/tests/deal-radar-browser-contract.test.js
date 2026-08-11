const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(path.join(__dirname, "../public/features/deal-radar.js"), "utf8");

class MiniElement {
  constructor(tagName, documentObject) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = documentObject;
    this.parentNode = null;
    this.children = [];
    this.attributes = Object.create(null);
    this.listeners = Object.create(null);
    this.className = "";
    this.id = "";
    this.textContent = "";
    this.type = "";
    this.value = "";
    this.checked = false;
    this.open = false;
    this._hidden = false;
    this._disabled = false;
    this.classList = {
      add: (...names) => {
        const values = new Set(this.className.split(/\s+/).filter(Boolean));
        names.forEach((name) => values.add(name));
        this.className = Array.from(values).join(" ");
      },
    };
  }

  get firstChild() { return this.children[0] || null; }

  get hidden() { return this._hidden; }

  set hidden(value) {
    this._hidden = Boolean(value);
    if (this._hidden && this.contains(this.ownerDocument.activeElement)) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }

  get disabled() { return this._disabled; }

  set disabled(value) {
    this._disabled = Boolean(value);
    if (this._disabled && this.contains(this.ownerDocument.activeElement)) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }

  get isConnected() {
    let candidate = this;
    while (candidate) {
      if (candidate === this.ownerDocument.body || candidate === this.ownerDocument.head) return true;
      candidate = candidate.parentNode;
    }
    return false;
  }

  appendChild(child) {
    if (child.parentNode === this) {
      const index = this.children.indexOf(child);
      if (index !== -1) this.children.splice(index, 1);
    } else if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index === -1) throw new Error("Child not found");
    if (child.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = this.ownerDocument.body;
    this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  contains(candidate) {
    if (!candidate) return false;
    if (candidate === this) return true;
    return this.children.some((child) => child.contains(candidate));
  }

  setAttribute(name, value) {
    const text = String(value);
    this.attributes[name] = text;
    if (name === "id") this.id = text;
    if (name === "class") this.className = text;
    if (name === "open") this.open = true;
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name);
  }

  removeAttribute(name) {
    delete this.attributes[name];
    if (name === "open") this.open = false;
  }

  addEventListener(type, listener) {
    (this.listeners[type] || (this.listeners[type] = [])).push(listener);
  }

  async emit(type, event = {}) {
    const payload = Object.assign({ target: this }, event);
    const results = [];
    for (const listener of this.listeners[type] || []) results.push(listener(payload));
    await Promise.all(results.filter((result) => result && typeof result.then === "function"));
  }

  async click() {
    this.focus();
    await this.emit("click");
  }

  focus() {
    if (!this.isConnected || this.disabled) return;
    let candidate = this;
    while (candidate) {
      if (candidate.hidden) return;
      if (candidate.tagName === "DIALOG" && !candidate.open) return;
      candidate = candidate.parentNode;
    }
    this.ownerDocument.activeElement = this;
  }

  showModal() {
    this.open = true;
    this.attributes.open = "";
  }

  close() {
    this.open = false;
    delete this.attributes.open;
    if (this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = this.ownerDocument.body;
    const listeners = (this.listeners.close || []).slice();
    listeners.forEach((listener) => listener({ target: this }));
  }
}

class MiniDocument {
  constructor() {
    this.head = new MiniElement("head", this);
    this.body = new MiniElement("body", this);
    this.activeElement = this.body;
  }

  createElement(tagName) { return new MiniElement(tagName, this); }

  getElementById(id) {
    return findElement([this.head, this.body], (element) => element.id === id);
  }

  querySelector(selector) {
    if (selector.charAt(0) === ".") {
      const className = selector.slice(1);
      return findElement([this.head, this.body], (element) =>
        element.className.split(/\s+/).indexOf(className) !== -1
      );
    }
    return null;
  }
}

function findElement(roots, predicate) {
  const pending = roots.slice();
  while (pending.length) {
    const candidate = pending.shift();
    if (predicate(candidate)) return candidate;
    pending.unshift(...candidate.children);
  }
  return null;
}

function rule(id, name, keyword) {
  return {
    id,
    name,
    keywords: [keyword],
    stores: [],
    excludeTerms: [],
    maxSimplePriceCents: null,
    minDiscountTenths: null,
    minHeat: "warming",
    notifyAt: [],
  };
}

function remoteRule() {
  return {
    id: "99999999-9999-4999-8999-999999999999",
    keywords: ["legacy"],
    stores: [],
    excludeTerms: [],
    maxSimplePriceCents: null,
    minDiscountTenths: null,
    notifyAt: ["hot"],
  };
}

function notificationState(overrides = {}) {
  return Object.assign({
    supported: true,
    permission: "granted",
    enrolled: true,
    busy: false,
    broadThresholds: [],
    desiredRadarRules: { version: 1, rules: [] },
    acknowledgedRadarRules: { version: 1, rules: [] },
    syncStatus: "synced",
    errorCode: "",
  }, overrides);
}

function remoteProjection(localRules) {
  return {
    version: 1,
    rules: localRules.filter((entry) => entry.notifyAt.length).map((entry) => ({
      id: entry.id,
      keywords: entry.keywords.slice(),
      stores: entry.stores.slice(),
      excludeTerms: entry.excludeTerms.slice(),
      maxSimplePriceCents: entry.maxSimplePriceCents,
      minDiscountTenths: entry.minDiscountTenths,
      notifyAt: entry.notifyAt.slice(),
    })),
  };
}

function createHarness(options = {}) {
  const documentObject = new MiniDocument();
  const rail = documentObject.createElement("div");
  rail.className = "rail-controls";
  documentObject.body.appendChild(rail);

  const savedRules = options.rules || [
    rule("11111111-1111-4111-8111-111111111111", "Laptop deals", "laptop"),
    rule("22222222-2222-4222-8222-222222222222", "Monitor deals", "monitor"),
  ];
  const storage = options.storage || new Map();
  if (!storage.has("deal-radar-v1")) {
    storage.set("deal-radar-v1", Object.prototype.hasOwnProperty.call(options, "rawStorage")
      ? options.rawStorage
      : JSON.stringify({ schemaVersion: 1, activeRuleId: null, rules: savedRules }));
  }
  const localStorage = {
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); },
  };

  let snapshot = {
    deals: [
      { thread_id: "1", title: "Laptop sale", store: "Store", price: "$500", discount_percentage: 20, velocity_label: "hot" },
      { thread_id: "2", title: "Monitor sale", store: "Store", price: "$200", discount_percentage: 20, velocity_label: "warming" },
    ],
  };
  let owner = null;
  const snapshotListeners = [];
  const ownerListeners = [];
  const app = {
    getCurrentSnapshot() { return snapshot; },
    subscribeSnapshots(listener) { snapshotListeners.push(listener); listener(snapshot); return () => {}; },
    subscribeViewOwner(listener) { ownerListeners.push(listener); listener(owner); return () => {}; },
    setVisibleThreadIds(nextOwner) {
      owner = nextOwner;
      ownerListeners.slice().forEach((listener) => listener(owner));
    },
    clearVisibleThreadIds(clearOwner) {
      if (owner !== clearOwner) return;
      owner = null;
      ownerListeners.slice().forEach((listener) => listener(owner));
    },
  };

  const windowObject = {
    document: documentObject,
    localStorage,
    DealsVelocityApp: app,
    crypto: { randomUUID: () => "33333333-3333-4333-8333-333333333333" },
    confirm: () => true,
    __notificationStateJson: JSON.stringify(options.notificationState || notificationState()),
    __saveCalls: 0,
  };
  const context = vm.createContext({
    console,
    document: documentObject,
    localStorage,
    window: windowObject,
  });
  vm.runInContext(`
    window.DealNotifications = (function () {
      var state = JSON.parse(window.__notificationStateJson);
      var listeners = [];
      var resolvePending = null;
      return Object.freeze({
        getPublicState: function () { return state; },
        subscribeState: function (listener) {
          listeners.push(listener);
          listener(state);
          return function () { listeners = listeners.filter(function (candidate) { return candidate !== listener; }); };
        },
        saveRadarRules: function () {
          window.__saveCalls += 1;
          return new Promise(function (resolve) { resolvePending = resolve; });
        },
        __emit: function (json) {
          state = JSON.parse(json);
          listeners.slice().forEach(function (listener) { listener(state); });
        },
        __resolve: function (json) {
          state = JSON.parse(json);
          listeners.slice().forEach(function (listener) { listener(state); });
          var resolve = resolvePending;
          resolvePending = null;
          if (resolve) resolve(state);
        }
      });
    })();
  `, context);
  vm.runInContext(source, context, { filename: "deal-radar.js" });

  return {
    app,
    context,
    currentOwner() { return owner; },
    document: documentObject,
    storage,
    window: windowObject,
    emitOwner(nextOwner) {
      owner = nextOwner;
      ownerListeners.slice().forEach((listener) => listener(owner));
    },
    emitSnapshot(nextSnapshot) {
      snapshot = nextSnapshot;
      snapshotListeners.slice().forEach((listener) => listener(snapshot));
    },
  };
}

function byFocusKey(harness, key) {
  return findElement([harness.document.body], (element) => element.getAttribute("data-radar-focus-key") === key);
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

(async function run() {
  const harness = createHarness();
  const firstId = "11111111-1111-4111-8111-111111111111";
  const secondId = "22222222-2222-4222-8222-222222222222";
  const open = harness.document.getElementById("deal-radar-button");
  assert.equal(open.textContent, "Keep Tabs");
  assert.equal(harness.document.getElementById("deal-radar-title").textContent, "Keep Tabs on Deals");
  await open.click();

  const show = byFocusKey(harness, `rule:${firstId}:show`);
  await show.click();
  assert.strictEqual(harness.document.activeElement, show, "Show retains its keyed connected control across owner renders");
  assert.equal(show.isConnected, true);

  harness.emitSnapshot({
    deals: [{ thread_id: "3", title: "Laptop refresh", store: "Store", price: "$450", discount_percentage: 25, velocity_label: "surging" }],
  });
  assert.strictEqual(harness.document.activeElement, show, "snapshot rendering preserves the focused rule control");
  assert.strictEqual(byFocusKey(harness, `rule:${firstId}:show`), show, "rule controls are keyed instead of rebuilt");

  const clear = byFocusKey(harness, "toolbar:clear");
  clear.focus();
  harness.emitOwner("another-feature");
  assert.strictEqual(harness.document.activeElement, byFocusKey(harness, "toolbar:new"), "hidden Clear focus moves inside the dialog");
  const stateNote = findElement(
    [harness.document.body],
    (element) => element.className === "deal-radar-state-note",
  );
  assert.equal(stateNote.textContent, "Another feature is controlling the deal list. Your Keep Tabs rule is still saved.");
  harness.emitOwner(null);
  assert.equal(harness.currentOwner(), null);
  assert.equal(
    stateNote.textContent,
    "Your Keep Tabs rule is saved, but its view is not active.",
    "a cleared external view reports Radar as inactive instead of attributing control to another feature",
  );
  harness.emitSnapshot({
    deals: [{ thread_id: "4", title: "Laptop after clear", store: "Store", price: "$400", discount_percentage: 30, velocity_label: "hot" }],
  });
  assert.equal(harness.currentOwner(), null, "snapshot refresh does not reclaim a cleared Radar view");
  assert.equal(clear.hidden, true);
  assert.equal(open.getAttribute("aria-pressed"), "false");

  const edit = byFocusKey(harness, `rule:${firstId}:edit`);
  await edit.click();
  const nameInput = harness.document.getElementById("deal-radar-name");
  assert.strictEqual(harness.document.activeElement, nameInput);
  nameInput.value = "Updated laptop deals";
  const save = findElement([harness.document.body], (element) => element.textContent === "Save rule");
  await save.click();
  await flush();
  assert.strictEqual(harness.document.activeElement, edit, "edit-save returns focus to the connected keyed Edit control");
  assert.equal(edit.isConnected, true);

  await edit.click();
  assert.strictEqual(harness.document.activeElement, nameInput);
  harness.emitSnapshot({
    deals: [{ thread_id: "4", title: "Monitor and laptop", store: "Store", price: "$300", discount_percentage: 30, velocity_label: "hot" }],
  });
  assert.strictEqual(harness.document.activeElement, nameInput, "snapshot refresh never steals focus from the editor");
  const cancel = findElement([harness.document.body], (element) => element.textContent === "Cancel");
  await cancel.click();
  assert.strictEqual(harness.document.activeElement, edit);

  await show.click();
  const firstDelete = byFocusKey(harness, `rule:${firstId}:delete`);
  await firstDelete.click();
  await flush();
  const secondDelete = byFocusKey(harness, `rule:${secondId}:delete`);
  assert.equal(byFocusKey(harness, `rule:${firstId}:delete`), null);
  assert.strictEqual(harness.document.activeElement, secondDelete, "Delete moves focus to the next connected Delete control");
  assert.equal(secondDelete.isConnected, true);

  const errorState = notificationState({
    desiredRadarRules: { version: 1, rules: [] },
    acknowledgedRadarRules: { version: 1, rules: [remoteRule()] },
    syncStatus: "error",
    errorCode: "sync_failed",
  });
  harness.window.DealNotifications.__emit(JSON.stringify(errorState));
  const retry = byFocusKey(harness, "sync:retry");
  await retry.click();
  const syncStatus = harness.document.getElementById("deal-radar-sync-status");
  assert.strictEqual(harness.document.activeElement, syncStatus, "Retry moves focus to live status during the request");
  harness.window.DealNotifications.__resolve(JSON.stringify(errorState));
  await flush();
  assert.strictEqual(harness.document.activeElement, retry, "failed Retry restores the connected Retry control");

  await retry.click();
  const successState = notificationState();
  harness.window.DealNotifications.__resolve(JSON.stringify(successState));
  await flush();
  assert.equal(retry.hidden, true);
  assert.strictEqual(harness.document.activeElement, syncStatus, "successful Retry retains focus on the connected status");
  assert.equal(syncStatus.isConnected, true);

  harness.window.DealNotifications.__emit(JSON.stringify(errorState));
  await retry.click();
  const close = byFocusKey(harness, "dialog:close");
  await close.click();
  harness.window.DealNotifications.__resolve(JSON.stringify(errorState));
  await flush();
  assert.strictEqual(harness.document.activeElement, open, "an async Retry completion never steals focus after the dialog closes");

  {
    const corruptStorage = new Map([["deal-radar-v1", "{broken"]]);
    const acknowledged = { version: 1, rules: [remoteRule()] };
    const initiallySyncedRemote = notificationState({
      desiredRadarRules: acknowledged,
      acknowledgedRadarRules: acknowledged,
    });
    const corrupt = createHarness({
      storage: corruptStorage,
      rawStorage: "{broken",
      notificationState: initiallySyncedRemote,
    });
    await corrupt.document.getElementById("deal-radar-button").click();
    await byFocusKey(corrupt, "toolbar:new").click();
    corrupt.document.getElementById("deal-radar-name").value = "Recovered local rule";
    corrupt.document.getElementById("deal-radar-keywords").value = "laptop";
    const corruptSave = findElement([corrupt.document.body], (element) => element.textContent === "Save rule");
    await corruptSave.click();
    assert.equal(corrupt.window.__saveCalls, 1, "a valid local-only replacement clears acknowledged remote rules");

    const failedClearState = notificationState({
      desiredRadarRules: { version: 1, rules: [] },
      acknowledgedRadarRules: acknowledged,
      syncStatus: "error",
      errorCode: "sync_failed",
    });
    corrupt.window.DealNotifications.__resolve(JSON.stringify(failedClearState));
    await flush();
    assert.equal(
      corrupt.document.getElementById("deal-radar-sync-status").textContent,
      "Deal Bell change pending \u2014 your previous notification settings may still be active.",
    );
    assert.equal(byFocusKey(corrupt, "sync:retry").hidden, false);

    const restartedClear = createHarness({ storage: corruptStorage, notificationState: failedClearState });
    assert.equal(restartedClear.window.__saveCalls, 1, "restart reconciles the valid replacement without losing its warning");
    assert.equal(
      restartedClear.document.getElementById("deal-radar-sync-status").textContent,
      "Deal Bell change pending \u2014 your previous notification settings may still be active.",
    );
    restartedClear.window.DealNotifications.__resolve(JSON.stringify(failedClearState));
    await flush();
    await restartedClear.document.getElementById("deal-radar-button").click();
    const clearRetry = byFocusKey(restartedClear, "sync:retry");
    await clearRetry.click();
    assert.equal(restartedClear.window.__saveCalls, 2);
    const clearedState = notificationState();
    restartedClear.window.DealNotifications.__resolve(JSON.stringify(clearedState));
    await flush();
    assert.notEqual(
      restartedClear.document.getElementById("deal-radar-sync-status").textContent,
      "Deal Bell change pending \u2014 your previous notification settings may still be active.",
    );

    const afterClearRestart = createHarness({ storage: corruptStorage, notificationState: clearedState });
    await flush();
    assert.equal(afterClearRestart.window.__saveCalls, 0);
    assert.notEqual(
      afterClearRestart.document.getElementById("deal-radar-sync-status").textContent,
      "Deal Bell change pending \u2014 your previous notification settings may still be active.",
    );
  }

  {
    const watched = Object.assign(
      rule("44444444-4444-4444-8444-444444444444", "Terminal rule", "laptop"),
      { notifyAt: ["hot"] },
    );
    const terminalStorage = new Map([["deal-radar-v1", JSON.stringify({
      schemaVersion: 1,
      activeRuleId: null,
      rules: [watched],
    })]]);
    const failedDesired = remoteProjection([watched]);
    const terminalState = notificationState({
      desiredRadarRules: failedDesired,
      acknowledgedRadarRules: { version: 1, rules: [] },
      syncStatus: "error",
      errorCode: "request_too_large",
    });
    const terminal = createHarness({ storage: terminalStorage, notificationState: terminalState });
    await flush();
    assert.equal(terminal.window.__saveCalls, 0, "terminal desired intent is not retried on load");
    await terminal.document.getElementById("deal-radar-button").click();
    const terminalRetry = byFocusKey(terminal, "sync:retry");
    assert.equal(terminalRetry.hidden, true, "generic Retry is absent for an unchanged terminal intent");
    assert.equal(terminalRetry.disabled, true);
    await terminalRetry.click();
    assert.equal(terminal.window.__saveCalls, 0);

    const terminalEdit = byFocusKey(terminal, `rule:${watched.id}:edit`);
    await terminalEdit.click();
    terminal.document.getElementById("deal-radar-name").value = "Name-only correction";
    const terminalSave = findElement([terminal.document.body], (element) => element.textContent === "Save rule");
    await terminalSave.click();
    await flush();
    assert.equal(terminal.window.__saveCalls, 0, "an edit that leaves the failed remote intent unchanged cannot retry");

    const terminalRestart = createHarness({ storage: terminalStorage, notificationState: terminalState });
    await flush();
    assert.equal(terminalRestart.window.__saveCalls, 0, "repeated reload remains quiet for terminal validation");
    await terminalRestart.document.getElementById("deal-radar-button").click();
    const correctiveEdit = byFocusKey(terminalRestart, `rule:${watched.id}:edit`);
    await correctiveEdit.click();
    terminalRestart.document.getElementById("deal-radar-keywords").value = "monitor";
    const correctiveSave = findElement([terminalRestart.document.body], (element) => element.textContent === "Save rule");
    await correctiveSave.click();
    assert.equal(terminalRestart.window.__saveCalls, 1, "a changed remote intent makes exactly one corrective save");
    const correctedRules = JSON.parse(terminalStorage.get("deal-radar-v1")).rules;
    terminalRestart.window.DealNotifications.__resolve(JSON.stringify(notificationState({
      desiredRadarRules: remoteProjection(correctedRules),
      acknowledgedRadarRules: remoteProjection(correctedRules),
    })));
    await flush();

    for (const errorCode of ["radar_rules_too_large", "invalid_radar_rules"]) {
      const stableState = notificationState(Object.assign({}, terminalState, { errorCode }));
      const stableHarness = createHarness({ rules: [watched], notificationState: stableState });
      await flush();
      await stableHarness.document.getElementById("deal-radar-button").click();
      assert.equal(stableHarness.window.__saveCalls, 0, `${errorCode} cannot auto-retry`);
      assert.equal(byFocusKey(stableHarness, "sync:retry").hidden, true, `${errorCode} hides generic Retry`);
    }
  }

  console.log("deal radar browser contract tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
