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

  get tabIndex() {
    if (this.hasAttribute("tabindex")) return Number(this.getAttribute("tabindex"));
    return ["BUTTON", "INPUT", "SELECT", "TEXTAREA"].includes(this.tagName) ? 0 : -1;
  }

  querySelectorAll() {
    const result = [];
    const pending = this.children.slice();
    while (pending.length) {
      const child = pending.shift();
      if (["BUTTON", "INPUT", "SELECT", "TEXTAREA"].includes(child.tagName) ||
          child.hasAttribute("tabindex") || child.tagName === "A" && child.hasAttribute("href")) result.push(child);
      pending.unshift(...child.children);
    }
    return result;
  }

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
    (this.ownerDocument.listeners.focusin || []).forEach((listener) => listener({ target: this }));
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
  constructor(nativeDialog = true) {
    this.nativeDialog = nativeDialog;
    this.head = new MiniElement("head", this);
    this.body = new MiniElement("body", this);
    this.activeElement = this.body;
    this.listeners = Object.create(null);
  }

  addEventListener(type, listener) {
    (this.listeners[type] || (this.listeners[type] = [])).push(listener);
  }

  async emit(type, event) {
    for (const listener of this.listeners[type] || []) await listener(Object.assign({ type }, event));
  }

  createElement(tagName) {
    const element = new MiniElement(tagName, this);
    if (!this.nativeDialog && element.tagName === "DIALOG") {
      element.showModal = undefined;
      element.close = undefined;
    }
    return element;
  }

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

function createLockManager() {
  const queues = new Map();
  return {
    request(name, options, callback) {
      if (typeof options === "function") {
        callback = options;
        options = {};
      }
      const previous = queues.get(name) || Promise.resolve();
      const current = previous.then(() => callback({ name, mode: options.mode || "exclusive" }));
      queues.set(name, current.then(() => undefined, () => undefined));
      return current;
    },
  };
}

function createSharedStorage(initialStorage = new Map()) {
  const contexts = [];
  let nextGetInterleaving = null;
  let serverRules = { version: 1, rules: [] };
  const serverPending = [];
  return {
    lockManager: createLockManager(),
    remoteCalls: [],
    serverPending,
    storage: initialStorage,
    getServerRules() { return JSON.parse(JSON.stringify(serverRules)); },
    completeServerRequest(index) {
      const pending = serverPending[index];
      if (!pending || pending.completed) throw new Error("Missing pending server request");
      pending.completed = true;
      serverRules = JSON.parse(JSON.stringify(pending.envelope));
      pending.resolve(serverRules);
    },
    interleaveOnNextGet(callback) { nextGetInterleaving = callback; },
    connect(windowObject, failures) {
      const localStorage = {
        get length() { return initialStorage.size; },
        key(index) { return Array.from(initialStorage.keys())[index] || null; },
        getItem(key) {
          if (failures.get) throw new Error("getItem unavailable");
          const value = initialStorage.has(key) ? initialStorage.get(key) : null;
          if (key === "deal-radar-v1") {
            const interleaving = nextGetInterleaving;
            nextGetInterleaving = null;
            if (interleaving) interleaving();
          }
          return value;
        },
        setItem(key, value) {
          if (failures.set) throw new Error("setItem unavailable");
          const oldValue = initialStorage.has(key) ? initialStorage.get(key) : null;
          const newValue = String(value);
          initialStorage.set(key, newValue);
          contexts.forEach((context) => {
            if (context.windowObject === windowObject) return;
            context.windowObject.__emitWindowEvent("storage", {
              key,
              oldValue,
              newValue,
              storageArea: context.localStorage,
            });
          });
        },
        removeItem(key) { initialStorage.delete(key); },
      };
      contexts.push({ windowObject, localStorage });
      return localStorage;
    },
  };
}

let harnessSequence = 0;

function createHarness(options = {}) {
  const documentObject = new MiniDocument(options.nativeDialog !== false);
  const rail = documentObject.createElement("div");
  rail.className = "rail-controls";
  documentObject.body.appendChild(rail);

  const savedRules = options.rules || [
    rule("11111111-1111-4111-8111-111111111111", "Laptop deals", "laptop"),
    rule("22222222-2222-4222-8222-222222222222", "Monitor deals", "monitor"),
  ];
  const storageHub = options.storageHub || createSharedStorage(options.storage || new Map());
  const storage = storageHub.storage;
  if (!storage.has("deal-radar-v1")) {
    storage.set("deal-radar-v1", Object.prototype.hasOwnProperty.call(options, "rawStorage")
      ? options.rawStorage
      : JSON.stringify({ schemaVersion: 1, activeRuleId: null, rules: savedRules }));
  }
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

  const windowListeners = Object.create(null);
  const storageFailures = options.storageFailures || { getter: false, get: false, set: false };
  let uuidCalls = 0;
  const lockUuid = `harness-lock-${++harnessSequence}`;
  const windowObject = {
    document: documentObject,
    DealsVelocityApp: app,
    crypto: {
      randomUUID() {
        uuidCalls += 1;
        return uuidCalls === 1 ? lockUuid : options.uuid || "33333333-3333-4333-8333-333333333333";
      },
    },
    confirm: () => true,
    navigator: options.locks === false ? {} : { locks: storageHub.lockManager },
    queueMicrotask: options.queueMicrotask || queueMicrotask,
    setTimeout: options.setTimeout || setTimeout,
    __notificationStateJson: JSON.stringify(options.notificationState || notificationState()),
    __autoResolveSaves: Boolean(options.autoResolveSaves),
    __statefulServer: Boolean(options.statefulServer),
    __remoteCalls: storageHub.remoteCalls,
    __serverPending: storageHub.serverPending,
    __tabLabel: options.tabLabel || "tab",
    __saveCalls: 0,
    __savePayloads: [],
    addEventListener(type, listener) {
      (windowListeners[type] || (windowListeners[type] = [])).push(listener);
    },
    __emitWindowEvent(type, event) {
      (windowListeners[type] || []).slice().forEach((listener) => listener(event));
    },
  };
  if (options.storageEvents === false) delete windowObject.addEventListener;
  const localStorage = storageHub.connect(windowObject, storageFailures);
  Object.defineProperty(windowObject, "localStorage", {
    configurable: true,
    get() {
      if (storageFailures.getter) throw new Error("localStorage getter unavailable");
      return localStorage;
    },
  });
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
        saveRadarRules: function (envelope, options) {
          window.__saveCalls += 1;
          var savedEnvelope = JSON.parse(JSON.stringify(envelope));
          var savedOptions = JSON.parse(JSON.stringify(options || {}));
          window.__savePayloads.push({ envelope: savedEnvelope, options: savedOptions });
          window.__remoteCalls.push({ tab: window.__tabLabel, envelope: savedEnvelope, options: savedOptions });
          if (window.__autoResolveSaves) {
            state = Object.assign({}, state, {
              desiredRadarRules: savedEnvelope,
              acknowledgedRadarRules: savedEnvelope,
              syncStatus: "synced",
              errorCode: "",
            });
            listeners.slice().forEach(function (listener) { listener(state); });
            return Promise.resolve(state);
          }
          if (window.__statefulServer) {
            return new Promise(function (resolve) {
              window.__serverPending.push({
                envelope: savedEnvelope,
                completed: false,
                resolve: function (serverRules) {
                  serverRules = JSON.parse(JSON.stringify(serverRules));
                  state = Object.assign({}, state, {
                    desiredRadarRules: serverRules,
                    acknowledgedRadarRules: serverRules,
                    syncStatus: "synced",
                    errorCode: "",
                  });
                  listeners.slice().forEach(function (listener) { listener(state); });
                  resolve(state);
                }
              });
            });
          }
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

function getStateNote(harness) {
  return findElement(
    [harness.document.body],
    (element) => element.className === "deal-radar-state-note",
  );
}

function saveButton(harness) {
  return findElement([harness.document.body], (element) => element.textContent === "Save rule");
}

async function enablePush(harness) {
  const toggle = harness.document.getElementById("deal-radar-push-enabled");
  toggle.checked = true;
  await toggle.emit("change");
}

(async function run() {
  {
    const harness = createHarness({ nativeDialog: false, rules: [] });
    const dialog = harness.document.getElementById("deal-radar-dialog");
    const opener = harness.document.getElementById("deal-radar-button");
    const close = byFocusKey(harness, "dialog:close");
    const rail = opener.parentNode;
    rail.setAttribute("aria-hidden", "false");
    rail.setAttribute("inert", "existing-value");
    const search = harness.document.createElement("input");
    rail.appendChild(search);
    await opener.click();
    let prevented = false;
    await dialog.emit("keydown", { key: "Tab", shiftKey: true, preventDefault() { prevented = true; } });
    assert.equal(prevented, true, "reverse Tab stays inside fallback Keep Tabs");
    assert.strictEqual(harness.document.activeElement, byFocusKey(harness, "toolbar:new"));
    await dialog.emit("keydown", { key: "Tab", preventDefault() {} });
    assert.strictEqual(harness.document.activeElement, close, "forward Tab wraps past the last visible control");
    assert.equal(dialog.getAttribute("aria-modal"), "true");
    assert.equal(rail.getAttribute("aria-hidden"), "true");
    search.focus();
    assert.strictEqual(harness.document.activeElement, close, "background programmatic focus is contained");
    await byFocusKey(harness, "toolbar:new").click();
    const cancel = findElement([dialog], (element) => element.textContent === "Cancel");
    cancel.focus();
    await dialog.emit("keydown", { key: "Tab", preventDefault() {} });
    assert.strictEqual(harness.document.activeElement, close, "opening the editor updates the tab boundary");
    cancel.disabled = true;
    await dialog.emit("keydown", { key: "Tab", shiftKey: true, preventDefault() {} });
    assert.strictEqual(harness.document.activeElement, saveButton(harness), "disabled editor controls are skipped");
    const validation = harness.document.getElementById("deal-radar-validation");
    validation.hidden = false;
    validation.focus();
    assert.strictEqual(harness.document.activeElement, validation, "intentional in-dialog status focus is preserved");
    let consumed = 0;
    const event = { target: search, preventDefault() { consumed += 1; }, stopPropagation() { consumed += 1; } };
    await harness.document.emit("pointerdown", event);
    assert.equal(dialog.open, true, "pointerdown does not expose a click-through gap");
    await harness.document.emit("click", event);
    assert.equal(consumed, 4);
    assert.equal(dialog.open, false);
    assert.strictEqual(harness.document.activeElement, opener);
    assert.equal(rail.getAttribute("aria-hidden"), "false");
    assert.equal(rail.getAttribute("inert"), "existing-value");
    assert.equal(dialog.getAttribute("aria-modal"), null);
    const native = createHarness();
    const nativeOpen = native.document.getElementById("deal-radar-button");
    await nativeOpen.click();
    let nativePrevented = false;
    await native.document.getElementById("deal-radar-dialog").emit("keydown", { key: "Tab", shiftKey: true, preventDefault() { nativePrevented = true; } });
    assert.equal(nativePrevented, false, "native Tab handling remains unchanged");
    assert.equal(nativeOpen.parentNode.getAttribute("inert"), null);
    assert.equal(nativeOpen.parentNode.getAttribute("aria-hidden"), null);
  }

  for (const nativeDialog of [true, false]) {
    const harness = createHarness({ nativeDialog });
    const open = harness.document.getElementById("deal-radar-button");
    const dialog = harness.document.getElementById("deal-radar-dialog");
    if (!nativeDialog) {
      assert.equal(dialog.hidden, true, "fallback dialogs are explicitly hidden before opening");
      assert.equal(dialog.getAttribute("role"), "dialog");
    }
    for (const key of ["Escape", "Esc"]) {
      await open.click();
      assert.equal(dialog.hidden, false, "opening makes the fallback content visible");
      let prevented = false;
      await dialog.emit("keydown", { key, preventDefault() { prevented = true; } });
      if (nativeDialog) {
        assert.equal(prevented, false, "native dialog Escape retains browser default behavior");
        assert.equal(dialog.open, true, "the native close is left to the browser");
        dialog.close();
      } else {
        assert.equal(prevented, true, "fallback Escape handles the close action");
      }
      assert.equal(dialog.open, false, `${key} closes the fallback or native dialog`);
      if (!nativeDialog) assert.equal(dialog.hidden, true, `${key} explicitly hides the fallback content`);
      assert.equal(harness.document.activeElement === open, true, `${key} restores focus to Keep Tabs`);
    }
    await open.click();
    await byFocusKey(harness, "dialog:close").click();
    assert.equal(dialog.open, false, "header close works with either dialog API path");
    if (!nativeDialog) assert.equal(dialog.hidden, true, "header close explicitly hides the fallback content");
    assert.equal(harness.document.activeElement === open, true);
  }

  {
    const storageHub = createSharedStorage();
    const requestLock = storageHub.lockManager.request.bind(storageHub.lockManager);
    let releaseDelete;
    storageHub.lockManager.request = (name, options, callback) => new Promise((resolve, reject) => {
      releaseDelete = () => requestLock(name, options, callback).then(resolve, reject);
    });
    const harness = createHarness({ storageHub });
    const firstId = "11111111-1111-4111-8111-111111111111";
    const secondId = "22222222-2222-4222-8222-222222222222";
    await harness.document.getElementById("deal-radar-button").click();
    const pendingDelete = byFocusKey(harness, `rule:${firstId}:delete`).click();
    await flush();
    await byFocusKey(harness, `rule:${secondId}:edit`).click();
    const nameInput = harness.document.getElementById("deal-radar-name");
    nameInput.value = "Unsubmitted monitor edit";
    nameInput.selectionStart = 12;
    nameInput.selectionEnd = 12;
    releaseDelete();
    await pendingDelete;
    assert.equal(harness.document.activeElement === nameInput, true, "an earlier deletion preserves focus in the newer editor");
    assert.equal(nameInput.value, "Unsubmitted monitor edit", "the newer draft is retained");
    assert.equal(nameInput.selectionStart, 12);
    assert.equal(nameInput.selectionEnd, 12);
    assert.equal(findElement([harness.document.body], (element) => element.className === "deal-radar-editor").hidden, false);
    assert.equal(JSON.parse(harness.storage.get("deal-radar-v1")).rules.length, 1, "the earlier deletion still commits");
  }

  {
    const storageHub = createSharedStorage();
    const firstId = "11111111-1111-4111-8111-111111111111";
    const tabA = createHarness({ storageHub });
    const tabB = createHarness({ storageHub });
    for (const tab of [tabA, tabB]) {
      await tab.document.getElementById("deal-radar-button").click();
      await byFocusKey(tab, `rule:${firstId}:edit`).click();
    }
    tabA.document.getElementById("deal-radar-keywords").value = "tablet";
    tabB.document.getElementById("deal-radar-name").value = "Renamed laptops";
    await saveButton(tabA).click();
    await saveButton(tabB).click();
    const savedRule = JSON.parse(storageHub.storage.get("deal-radar-v1")).rules[0];
    assert.deepEqual(savedRule.keywords, ["tablet"], "a stale same-rule edit cannot overwrite new criteria");
    assert.equal(savedRule.name, "Laptop deals", "a conflicted edit leaves the committed rule unchanged");
    assert.equal(tabB.document.getElementById("deal-radar-name").value, "Renamed laptops", "the conflicting draft remains recoverable");
    assert.equal(tabB.document.getElementById("deal-radar-validation").textContent,
      "This rule changed in another tab. Close the editor and reopen it before saving.");
  }

  {
    const storageHub = createSharedStorage();
    const harness = createHarness({ storageHub });
    await harness.document.getElementById("deal-radar-button").click();
    await byFocusKey(harness, "rule:11111111-1111-4111-8111-111111111111:show").click();
    harness.window.__emitWindowEvent("storage", { key: null, storageArea: {} });
    assert.equal(harness.currentOwner(), "deal-radar", "unrelated session-storage changes cannot clear the view");
    storageHub.storage.clear();
    harness.window.__emitWindowEvent("storage", { key: null, storageArea: harness.window.localStorage });
    assert.equal(harness.currentOwner(), null, "clearing localStorage in another tab clears the saved view");
    assert.equal(getStateNote(harness).textContent, "No rules yet. Create one to filter the current deals.");
    assert.equal(findElement([harness.document.body], (element) => element.className === "deal-radar-rule-list").children.length, 0);
  }

  {
    const harness = createHarness({ rules: [] });
    await harness.document.getElementById("deal-radar-button").click();
    await byFocusKey(harness, "toolbar:new").click();
    const nameInput = harness.document.getElementById("deal-radar-name");
    function typeName(text) {
      nameInput.value = typeof nameInput.maxLength === "number" && nameInput.maxLength >= 0
        ? text.slice(0, nameInput.maxLength) : text;
    }
    const fortyCodePoints = "🛒".repeat(40);
    typeName(fortyCodePoints);
    harness.document.getElementById("deal-radar-keywords").value = "laptop";
    await saveButton(harness).click();
    assert.equal(JSON.parse(harness.storage.get("deal-radar-v1")).rules[0].name, fortyCodePoints,
      "native input limits allow all 40 Unicode code points");
    await byFocusKey(harness, "rule:33333333-3333-4333-8333-333333333333:edit").click();
    typeName("🛒".repeat(41));
    await saveButton(harness).click();
    assert.equal(nameInput.value, "🛒".repeat(41), "invalid names are retained rather than silently truncated");
    assert.equal(harness.document.getElementById("deal-radar-validation").textContent,
      "Rule name must contain 1 to 40 characters.");
  }

  {
    const storageHub = createSharedStorage();
    const requestLock = storageHub.lockManager.request.bind(storageHub.lockManager);
    let releaseSave;
    storageHub.lockManager.request = (name, options, callback) => new Promise((resolve, reject) => {
      releaseSave = () => requestLock(name, options, callback).then(resolve, reject);
    });
    const harness = createHarness({ storageHub, autoResolveSaves: true });
    await harness.document.getElementById("deal-radar-button").click();
    await byFocusKey(harness, "toolbar:new").click();
    harness.document.getElementById("deal-radar-name").value = "Tablet deals";
    harness.document.getElementById("deal-radar-keywords").value = "tablet";
    const pendingSave = saveButton(harness).click();
    await flush();
    await byFocusKey(harness, "rule:11111111-1111-4111-8111-111111111111:edit").click();
    harness.document.getElementById("deal-radar-name").value = "Unsubmitted laptop edit";
    releaseSave();
    await pendingSave;
    await flush();
    const saved = JSON.parse(harness.storage.get("deal-radar-v1"));
    assert.deepEqual(saved.rules.map((entry) => entry.name), ["Laptop deals", "Monitor deals", "Tablet deals"],
      "a queued new-rule save cannot replace the rule opened while its origin lock was pending");
    assert.equal(findElement([harness.document.body], (element) => element.className === "deal-radar-editor").hidden, false,
      "completion of an earlier save leaves the newly opened editor visible");
    assert.equal(harness.document.getElementById("deal-radar-name").value, "Unsubmitted laptop edit",
      "completion of an earlier save preserves the new draft");
  }

  {
    function largeRule(id) {
      return Object.assign(rule(id, "Long criteria", "unused"), {
        keywords: Array.from({ length: 5 }, (_, index) => String(index) + "😀".repeat(39)),
        stores: Array.from({ length: 5 }, (_, index) => String(index) + "😺".repeat(39)),
        excludeTerms: Array.from({ length: 5 }, (_, index) => String(index) + "💡".repeat(39)),
      });
    }
    const harness = createHarness({
      rules: [
        largeRule("11111111-1111-4111-8111-111111111111"),
        largeRule("22222222-2222-4222-8222-222222222222"),
        largeRule("33333333-3333-4333-8333-333333333333"),
      ],
      uuid: "44444444-4444-4444-8444-444444444444",
    });
    const before = harness.storage.get("deal-radar-v1");
    await harness.document.getElementById("deal-radar-button").click();
    await byFocusKey(harness, "toolbar:new").click();
    const next = largeRule("44444444-4444-4444-8444-444444444444");
    harness.document.getElementById("deal-radar-name").value = "Fourth";
    harness.document.getElementById("deal-radar-keywords").value = next.keywords.join(",");
    harness.document.getElementById("deal-radar-stores").value = next.stores.join(",");
    harness.document.getElementById("deal-radar-exclusions").value = next.excludeTerms.join(",");
    await saveButton(harness).click();
    const validation = findElement([harness.document.body], (element) => element.className === "deal-radar-validation");
    assert.equal(validation.textContent, "Keep Tabs saved state is too large.",
      "the envelope limit is a validation error, not an unavailable storage error");
    assert.equal(harness.storage.get("deal-radar-v1"), before, "oversized state preserves all saved rules");
    assert.equal(harness.document.getElementById("deal-radar-name").value, "Fourth", "the failed draft is retained");
  }
  {
    const createAId = "33333333-3333-4333-8333-333333333333";
    const createBId = "44444444-4444-4444-8444-444444444444";
    const storageHub = createSharedStorage();
    let releaseHolder = null;
    let markHolderPaused = null;
    const holderPaused = new Promise((resolve) => { markHolderPaused = resolve; });
    const tabA = createHarness({
      storageHub,
      locks: false,
      uuid: createAId,
      queueMicrotask(callback) {
        releaseHolder = callback;
        markHolderPaused();
      },
    });
    let simulatedElapsed = 0;
    const tabB = createHarness({
      storageHub,
      locks: false,
      uuid: createBId,
      setTimeout(callback) {
        simulatedElapsed += 250;
        queueMicrotask(callback);
      },
    });
    await tabA.document.getElementById("deal-radar-button").click();
    await tabB.document.getElementById("deal-radar-button").click();
    await byFocusKey(tabA, "toolbar:new").click();
    tabA.document.getElementById("deal-radar-name").value = "Paused holder";
    tabA.document.getElementById("deal-radar-keywords").value = "paused";
    await byFocusKey(tabB, "toolbar:new").click();
    tabB.document.getElementById("deal-radar-name").value = "Waiting contender";
    tabB.document.getElementById("deal-radar-keywords").value = "waiting";

    const holder = saveButton(tabA).click();
    await holderPaused;
    const contender = saveButton(tabB).click();
    await contender;
    assert.equal(
      JSON.parse(storageHub.storage.get("deal-radar-v1")).rules.length,
      2,
      "a contender cannot evict and overwrite a suspended fallback-lock holder",
    );
    assert.ok(simulatedElapsed > 10000, "the holder remains protected past the former ten-second lease");
    assert.equal(
      tabB.document.getElementById("deal-radar-validation").textContent,
      "Keep Tabs is busy in another tab. Your saved rules were not changed. Try again.",
      "the bounded contender fails closed instead of waiting forever",
    );
    assert.equal(tabB.document.getElementById("deal-radar-name").value, "Waiting contender");
    releaseHolder();
    await holder;
    await saveButton(tabB).click();
    const finalRules = JSON.parse(storageHub.storage.get("deal-radar-v1")).rules;
    assert.deepEqual(
      finalRules.map((entry) => entry.id),
      ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", createAId, createBId],
      "the suspended holder and waiting contender both commit exactly once",
    );
  }

  {
    const storageHub = createSharedStorage();
    storageHub.storage.set("deal-radar-v1-lock:orphan", JSON.stringify({
      id: "orphan",
      token: "orphan-1",
      choosing: false,
      ticket: 1,
      holding: true,
    }));
    const orphaned = createHarness({
      storageHub,
      locks: false,
      setTimeout(callback) { queueMicrotask(callback); },
    });
    await orphaned.document.getElementById("deal-radar-button").click();
    await byFocusKey(orphaned, "toolbar:new").click();
    orphaned.document.getElementById("deal-radar-name").value = "Retained around orphan";
    orphaned.document.getElementById("deal-radar-keywords").value = "orphan";
    const before = storageHub.storage.get("deal-radar-v1");
    await saveButton(orphaned).click();
    assert.equal(storageHub.storage.get("deal-radar-v1"), before, "an orphaned holder cannot cause a stale write");
    assert.equal(
      orphaned.document.getElementById("deal-radar-validation").textContent,
      "Keep Tabs is busy in another tab. Your saved rules were not changed. Try again.",
    );
    assert.equal(orphaned.document.getElementById("deal-radar-name").value, "Retained around orphan");
  }

  {
    const storageHub = createSharedStorage();
    let releaseHolder = null;
    let markHolderPaused = null;
    const holderPaused = new Promise((resolve) => { markHolderPaused = resolve; });
    const leavingTab = createHarness({
      storageHub,
      locks: false,
      queueMicrotask(callback) {
        releaseHolder = callback;
        markHolderPaused();
      },
    });
    await leavingTab.document.getElementById("deal-radar-button").click();
    await byFocusKey(leavingTab, "toolbar:new").click();
    leavingTab.document.getElementById("deal-radar-name").value = "Retained after page hide";
    leavingTab.document.getElementById("deal-radar-keywords").value = "hidden";
    const before = storageHub.storage.get("deal-radar-v1");
    const save = saveButton(leavingTab).click();
    await holderPaused;
    assert.ok(
      Array.from(storageHub.storage.keys()).some((key) => key.indexOf("deal-radar-v1-lock:") === 0),
      "the suspended fallback mutation owns a shared lock",
    );
    leavingTab.window.__emitWindowEvent("pagehide", {});
    assert.equal(
      Array.from(storageHub.storage.keys()).some((key) => key.indexOf("deal-radar-v1-lock:") === 0),
      false,
      "pagehide releases the tab's own fallback lock",
    );
    releaseHolder();
    await save;
    assert.equal(storageHub.storage.get("deal-radar-v1"), before, "a holder that lost ownership cannot stale-write");
    assert.equal(leavingTab.document.getElementById("deal-radar-name").value, "Retained after page hide");
  }

  {
    const createAId = "33333333-3333-4333-8333-333333333333";
    const createBId = "44444444-4444-4444-8444-444444444444";
    const storageHub = createSharedStorage();
    const tabA = createHarness({ storageHub, statefulServer: true, tabLabel: "A", uuid: createAId });
    const tabB = createHarness({ storageHub, statefulServer: true, tabLabel: "B", uuid: createBId });
    await tabA.document.getElementById("deal-radar-button").click();
    await tabB.document.getElementById("deal-radar-button").click();
    await byFocusKey(tabA, "toolbar:new").click();
    tabA.document.getElementById("deal-radar-name").value = "Push A";
    tabA.document.getElementById("deal-radar-keywords").value = "a";
    await enablePush(tabA);
    await byFocusKey(tabB, "toolbar:new").click();
    tabB.document.getElementById("deal-radar-name").value = "Push B";
    tabB.document.getElementById("deal-radar-keywords").value = "b";
    await enablePush(tabB);
    await saveButton(tabA).click();
    await saveButton(tabB).click();
    await flush();
    assert.deepEqual(
      storageHub.serverPending.map((pending) => pending.envelope.rules.map((entry) => entry.id)),
      [[createAId], [createAId, createBId]],
    );

    storageHub.completeServerRequest(1);
    await flush();
    storageHub.completeServerRequest(0);
    await flush();
    assert.equal(storageHub.serverPending.length, 3, "a stale completion schedules a convergence write");
    assert.deepEqual(
      storageHub.serverPending[2].envelope.rules.map((entry) => entry.id),
      [createAId, createBId],
      "the convergence write reapplies the latest shared projection",
    );
    assert.deepEqual(
      storageHub.getServerRules().rules.map((entry) => entry.id),
      [createAId],
      "reverse completion temporarily leaves the stateful server stale",
    );
    assert.equal(
      tabA.document.getElementById("deal-radar-sync-status").textContent,
      "Deal Bell change pending \u2014 your previous notification settings may still be active.",
      "the stale completion remains visibly divergent until convergence finishes",
    );
    storageHub.completeServerRequest(2);
    await flush();
    await flush();
    assert.deepEqual(
      storageHub.getServerRules().rules.map((entry) => entry.id),
      [createAId, createBId],
      "convergence restores the stateful server to the final local projection",
    );
    assert.deepEqual(
      Array.from(tabA.window.DealNotifications.getPublicState().desiredRadarRules.rules, (entry) => entry.id),
      [createAId, createBId],
      "the convergence response reaches the initiating adapter",
    );
    assert.deepEqual(
      Array.from(tabA.window.DealNotifications.getPublicState().acknowledgedRadarRules.rules, (entry) => entry.id),
      [createAId, createBId],
      "the convergence response acknowledges the final server projection",
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(tabA.window.DealNotifications.getPublicState().desiredRadarRules)),
      remoteProjection(JSON.parse(storageHub.storage.get("deal-radar-v1")).rules),
      "the adapter and shared local state converge on the same complete projection",
    );
    assert.equal(tabA.window.DealNotifications.getPublicState().syncStatus, "synced");
    assert.equal(
      findElement([tabA.document.body], (element) => element.className === "deal-radar-state-note").textContent,
      "4 of 5 rules saved.",
    );
    assert.equal(
      tabA.document.getElementById("deal-radar-sync-status").textContent,
      "Deal Bell is synced with Keep Tabs.",
      "the convergence response reconciles the initiating tab without a test-side assist",
    );
  }

  for (const lockMode of ["web-locks", "storage-fallback"]) {
    const firstId = "11111111-1111-4111-8111-111111111111";
    const createAId = "33333333-3333-4333-8333-333333333333";
    const createBId = "44444444-4444-4444-8444-444444444444";
    const storageHub = createSharedStorage();
    const tabA = createHarness({
      storageHub,
      autoResolveSaves: true,
      tabLabel: "A",
      uuid: createAId,
      locks: lockMode === "web-locks",
    });
    const tabB = createHarness({
      storageHub,
      autoResolveSaves: true,
      tabLabel: "B",
      uuid: createBId,
      locks: lockMode === "web-locks",
    });
    await tabA.document.getElementById("deal-radar-button").click();
    await tabB.document.getElementById("deal-radar-button").click();
    await byFocusKey(tabA, "toolbar:new").click();
    tabA.document.getElementById("deal-radar-name").value = "Push tablets";
    tabA.document.getElementById("deal-radar-keywords").value = "tablet";
    await enablePush(tabA);
    await byFocusKey(tabB, "toolbar:new").click();
    tabB.document.getElementById("deal-radar-name").value = "Push phones";
    tabB.document.getElementById("deal-radar-keywords").value = "phone";
    await enablePush(tabB);

    let nestedSave = null;
    storageHub.interleaveOnNextGet(() => { nestedSave = saveButton(tabB).click(); });
    await saveButton(tabA).click();
    await nestedSave;
    await flush();

    const finalEnvelope = JSON.parse(storageHub.storage.get("deal-radar-v1"));
    const finalProjection = remoteProjection(finalEnvelope.rules);
    assert.deepEqual(
      finalEnvelope.rules.map((entry) => entry.id),
      [firstId, "22222222-2222-4222-8222-222222222222", createAId, createBId],
      `${lockMode} controlled simultaneous creates retain both operations`,
    );
    assert.deepEqual(
      storageHub.remoteCalls.map((call) => call.envelope.rules.map((entry) => entry.id)),
      [[createAId], [createAId, createBId]],
      `${lockMode} push projections are initiated in serialized local-commit order`,
    );
    assert.deepEqual(storageHub.remoteCalls[1].envelope, finalProjection, "the final remote call carries the merged projection");
    assert.equal(
      tabA.document.getElementById("deal-radar-sync-status").textContent,
      "Deal Bell change pending \u2014 your previous notification settings may still be active.",
      "a tab with a superseded acknowledgement reports divergence",
    );
    tabA.window.DealNotifications.__emit(JSON.stringify(notificationState({
      desiredRadarRules: finalProjection,
      acknowledgedRadarRules: finalProjection,
    })));
    assert.equal(
      tabA.document.getElementById("deal-radar-sync-status").textContent,
      "Deal Bell is synced with Keep Tabs.",
      "the final merged acknowledgement reconciles the stale tab",
    );
  }

  {
    const firstId = "11111111-1111-4111-8111-111111111111";
    const secondId = "22222222-2222-4222-8222-222222222222";
    const storageHub = createSharedStorage();
    const editingTab = createHarness({ storageHub });
    const deletingTab = createHarness({ storageHub });
    await editingTab.document.getElementById("deal-radar-button").click();
    await deletingTab.document.getElementById("deal-radar-button").click();
    await byFocusKey(editingTab, `rule:${firstId}:edit`).click();
    editingTab.document.getElementById("deal-radar-name").value = "Serialized edit";
    let nestedDelete = null;
    storageHub.interleaveOnNextGet(() => {
      nestedDelete = byFocusKey(deletingTab, `rule:${secondId}:delete`).click();
    });
    await saveButton(editingTab).click();
    await nestedDelete;
    await flush();
    const finalRules = JSON.parse(storageHub.storage.get("deal-radar-v1")).rules;
    assert.deepEqual(
      finalRules.map((entry) => entry.name),
      ["Serialized edit"],
      "controlled edit/delete interleaving retains both independent operations",
    );
  }

  {
    const failureMessage = "Keep Tabs storage is unavailable. Your saved rules were not changed. Try again.";
    const initialGetterFailures = { getter: true, get: false, set: false };
    const getterFailure = createHarness({ storageFailures: initialGetterFailures, locks: false });
    assert.ok(getterFailure.document.getElementById("deal-radar-button"), "a throwing storage getter never leaves a partial inert mount");
    await getterFailure.document.getElementById("deal-radar-button").click();
    assert.equal(getStateNote(getterFailure).textContent, failureMessage);

    for (const failureKind of ["getter", "get", "set"]) {
      for (const operation of ["create", "edit", "delete", "activate", "clear"]) {
        const failures = { getter: false, get: false, set: false };
        const harness = createHarness({ storageFailures: failures, locks: false });
        await harness.document.getElementById("deal-radar-button").click();
        const firstId = "11111111-1111-4111-8111-111111111111";
        let retainedInput = null;
        let action = null;
        if (operation === "create") {
          await byFocusKey(harness, "toolbar:new").click();
          retainedInput = harness.document.getElementById("deal-radar-name");
          retainedInput.value = "Retained create";
          harness.document.getElementById("deal-radar-keywords").value = "create";
          action = saveButton(harness);
        } else if (operation === "edit") {
          await byFocusKey(harness, `rule:${firstId}:edit`).click();
          retainedInput = harness.document.getElementById("deal-radar-name");
          retainedInput.value = "Retained edit";
          action = saveButton(harness);
        } else if (operation === "delete") {
          action = byFocusKey(harness, `rule:${firstId}:delete`);
        } else if (operation === "activate") {
          action = byFocusKey(harness, `rule:${firstId}:show`);
        } else {
          await byFocusKey(harness, `rule:${firstId}:show`).click();
          action = byFocusKey(harness, "toolbar:clear");
        }
        const before = harness.storage.get("deal-radar-v1");
        failures[failureKind] = true;
        await assert.doesNotReject(action.click(), `${failureKind} ${operation} failure is contained`);
        await flush();
        assert.equal(harness.storage.get("deal-radar-v1"), before, `${failureKind} ${operation} leaves storage unchanged`);
        if (retainedInput) {
          assert.match(retainedInput.value, /^Retained /, `${failureKind} ${operation} retains editor input`);
          assert.equal(harness.document.getElementById("deal-radar-validation").textContent, failureMessage);
        } else {
          assert.equal(getStateNote(harness).textContent, failureMessage, `${failureKind} ${operation} exposes recoverable status`);
          assert.strictEqual(harness.document.activeElement, action, `${failureKind} ${operation} retains action focus`);
        }
      }
    }
  }

  {
    const firstId = "11111111-1111-4111-8111-111111111111";
    const tabletId = "33333333-3333-4333-8333-333333333333";
    const storageHub = createSharedStorage();
    const tabA = createHarness({ storageHub });
    const tabB = createHarness({ storageHub });
    await tabA.document.getElementById("deal-radar-button").click();
    await tabB.document.getElementById("deal-radar-button").click();

    await byFocusKey(tabB, `rule:${firstId}:edit`).click();
    const tabBName = tabB.document.getElementById("deal-radar-name");
    tabBName.value = "Laptops edited";
    assert.strictEqual(tabB.document.activeElement, tabBName);

    await byFocusKey(tabA, "toolbar:new").click();
    tabA.document.getElementById("deal-radar-name").value = "Tablets";
    tabA.document.getElementById("deal-radar-keywords").value = "tablet";
    const tabASave = findElement([tabA.document.body], (element) => element.textContent === "Save rule");
    await tabASave.click();

    const tabBState = findElement(
      [tabB.document.body],
      (element) => element.className === "deal-radar-state-note",
    );
    assert.equal(tabBState.textContent, "3 of 5 rules saved.", "a storage event refreshes the stale tab");
    assert.ok(byFocusKey(tabB, `rule:${tabletId}:edit`), "the concurrent create appears without a reload");
    assert.equal(tabBName.value, "Laptops edited", "storage refresh preserves the in-progress editor");
    assert.strictEqual(tabB.document.activeElement, tabBName, "storage refresh preserves editor focus");

    const tabBSave = findElement([tabB.document.body], (element) => element.textContent === "Save rule");
    await tabBSave.click();
    const storedRules = JSON.parse(storageHub.storage.get("deal-radar-v1")).rules;
    assert.deepEqual(
      storedRules.map((entry) => entry.name),
      ["Laptops edited", "Monitor deals", "Tablets"],
      "editing from a previously stale tab preserves an unrelated concurrent create",
    );

    const reloaded = createHarness({ storageHub });
    await reloaded.document.getElementById("deal-radar-button").click();
    assert.ok(byFocusKey(reloaded, `rule:${tabletId}:edit`), "the concurrent create survives reload");
  }

  {
    const firstId = "11111111-1111-4111-8111-111111111111";
    const secondId = "22222222-2222-4222-8222-222222222222";
    const tabletId = "33333333-3333-4333-8333-333333333333";
    const storageHub = createSharedStorage();
    const tabA = createHarness({ storageHub });
    const staleTab = createHarness({ storageHub, storageEvents: false });
    await tabA.document.getElementById("deal-radar-button").click();
    await staleTab.document.getElementById("deal-radar-button").click();

    await byFocusKey(tabA, "toolbar:new").click();
    tabA.document.getElementById("deal-radar-name").value = "Tablets";
    tabA.document.getElementById("deal-radar-keywords").value = "tablet";
    await findElement([tabA.document.body], (element) => element.textContent === "Save rule").click();
    await byFocusKey(tabA, `rule:${tabletId}:show`).click();
    await byFocusKey(tabA, `rule:${secondId}:delete`).click();

    const staleState = findElement(
      [staleTab.document.body],
      (element) => element.className === "deal-radar-state-note",
    );
    assert.equal(staleState.textContent, "2 of 5 rules saved.", "the delayed-event tab retains its startup snapshot");
    await byFocusKey(staleTab, `rule:${firstId}:edit`).click();
    staleTab.document.getElementById("deal-radar-name").value = "Laptops edited after delay";
    await findElement([staleTab.document.body], (element) => element.textContent === "Save rule").click();

    const stored = JSON.parse(storageHub.storage.get("deal-radar-v1"));
    assert.equal(stored.activeRuleId, tabletId, "an unrelated stale edit preserves the latest active rule");
    assert.deepEqual(
      stored.rules.map((entry) => entry.name),
      ["Laptops edited after delay", "Tablets"],
      "a stale edit preserves both a concurrent create and an unrelated delete",
    );
  }

  {
    const firstId = "11111111-1111-4111-8111-111111111111";
    const storageHub = createSharedStorage();
    const editingTab = createHarness({ storageHub });
    const deletingTab = createHarness({ storageHub });
    await editingTab.document.getElementById("deal-radar-button").click();
    await deletingTab.document.getElementById("deal-radar-button").click();
    await byFocusKey(editingTab, `rule:${firstId}:edit`).click();
    const editingName = editingTab.document.getElementById("deal-radar-name");
    editingName.value = "Unsaved edit";

    await byFocusKey(deletingTab, `rule:${firstId}:delete`).click();
    assert.equal(editingName.value, "Unsaved edit", "a concurrent delete does not replace editor input");
    assert.strictEqual(editingTab.document.activeElement, editingName);
    await findElement([editingTab.document.body], (element) => element.textContent === "Save rule").click();
    const deletedState = JSON.parse(storageHub.storage.get("deal-radar-v1"));
    assert.equal(deletedState.rules.some((entry) => entry.id === firstId), false, "a stale edit cannot resurrect a deleted rule");
    assert.equal(
      editingTab.document.getElementById("deal-radar-validation").textContent,
      "This rule was deleted in another tab. Close the editor and try again.",
    );
    assert.equal(editingName.value, "Unsaved edit", "the conflict remains recoverable in the editor");
  }

  {
    const initialRules = [
      rule("11111111-1111-4111-8111-111111111111", "One", "one"),
      rule("22222222-2222-4222-8222-222222222222", "Two", "two"),
      rule("33333333-3333-4333-8333-333333333333", "Three", "three"),
      rule("44444444-4444-4444-8444-444444444444", "Four", "four"),
    ];
    const initialStorage = new Map([["deal-radar-v1", JSON.stringify({
      schemaVersion: 1,
      activeRuleId: null,
      rules: initialRules,
    })]]);
    const storageHub = createSharedStorage(initialStorage);
    const tabA = createHarness({
      storageHub,
      uuid: "55555555-5555-4555-8555-555555555555",
    });
    const staleTab = createHarness({
      storageHub,
      storageEvents: false,
      uuid: "66666666-6666-4666-8666-666666666666",
    });
    await staleTab.document.getElementById("deal-radar-button").click();
    await byFocusKey(staleTab, "toolbar:new").click();
    const staleName = staleTab.document.getElementById("deal-radar-name");
    staleName.value = "Six";
    staleTab.document.getElementById("deal-radar-keywords").value = "six";

    await tabA.document.getElementById("deal-radar-button").click();
    await byFocusKey(tabA, "toolbar:new").click();
    tabA.document.getElementById("deal-radar-name").value = "Five";
    tabA.document.getElementById("deal-radar-keywords").value = "five";
    await findElement([tabA.document.body], (element) => element.textContent === "Save rule").click();

    await findElement([staleTab.document.body], (element) => element.textContent === "Save rule").click();
    const saved = JSON.parse(storageHub.storage.get("deal-radar-v1"));
    const validation = staleTab.document.getElementById("deal-radar-validation");
    assert.equal(saved.rules.length, 5, "the cap is enforced against current storage");
    assert.equal(saved.rules.some((entry) => entry.name === "Six"), false);
    assert.equal(validation.textContent, "You can save at most five rules.");
    assert.equal(staleName.value, "Six", "a cap conflict retains the in-progress editor");
    assert.strictEqual(staleTab.document.activeElement, validation);
  }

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
