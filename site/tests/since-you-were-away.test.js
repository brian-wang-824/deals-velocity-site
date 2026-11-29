const assert = require("assert");
const fs = require("fs");
const path = require("path");

const {
  BASELINE_MAX_AGE_MS,
  BASELINE_MAX_BYTES,
  compactSnapshot,
  compareSnapshots,
  createIndexedDbBaselineStore,
  createSinceAwayController,
  decideBaselineMutation,
  serializedSize,
  summaryText,
  validateBaselineRecord,
} = require("../public/features/since-you-were-away.js");

const HOUR_MS = 60 * 60 * 1000;
const NOW_MS = Date.parse("2026-08-09T18:00:00.000Z");
const CURRENT_TIME = "2026-08-09T17:55:00.000Z";
const BASELINE_TIME = "2026-08-08T17:55:00.000Z";
const VERSION_A = "a".repeat(64);
const VERSION_B = "b".repeat(64);
const VERSION_C = "c".repeat(64);
const VERSION_D = "d".repeat(64);
const VERSION_E = "e".repeat(64);

function deal(threadId, votes, heat, title, url) {
  return {
    thread_id: threadId,
    votes,
    velocity_label: heat,
    title: title || `Deal ${threadId}`,
    url: url || `https://slickdeals.net/f/${encodeURIComponent(threadId)}`,
  };
}

function snapshot(version, scrapedAt, deals) {
  return { version, scrapedAt, deals };
}

function testThresholdEditsReseedHeatComparisonAcrossTabsAndReloads() {
  const defaults = [12, 18, 24, 30, 36, 42];
  const custom = [3, 6, 9, 12, 15, 18];
  const prior = compactSnapshot({ ...snapshot(VERSION_A, BASELINE_TIME, [deal("same", 20, "hot")]), heatThresholds: defaults }, NOW_MS - HOUR_MS);
  const edited = compactSnapshot({ ...snapshot(VERSION_A, BASELINE_TIME, [deal("same", 20, "inferno")]), heatThresholds: custom }, NOW_MS);
  assert.strictEqual(decideBaselineMutation(prior, edited, NOW_MS).kind, "reseed-heat-settings",
    "a threshold edit is not evidence that a deal heated up");
  assert.deepStrictEqual(validateBaselineRecord(edited).heatThresholds, custom);
  const newer = { ...edited, publication: VERSION_B, scrapedAt: CURRENT_TIME };
  assert.strictEqual(decideBaselineMutation(prior, newer, NOW_MS).kind, "reseed-heat-settings",
    "hidden tabs and older saved baselines cannot compare heat under different thresholds");
  assert.strictEqual(decideBaselineMutation(edited, { ...newer, heatThresholds: defaults }, NOW_MS).kind, "reseed-heat-settings");
  assert.strictEqual(decideBaselineMutation(edited, newer, NOW_MS).kind, "advance");
  const legacy = compactSnapshot(snapshot(VERSION_A, BASELINE_TIME, [deal("same", 20, "hot")]), NOW_MS - HOUR_MS);
  assert.strictEqual(decideBaselineMutation(legacy, edited, NOW_MS).kind, "reseed-heat-settings");
}

testThresholdEditsReseedHeatComparisonAcrossTabsAndReloads();

function testPureComparisonContract() {
  const baseline = compactSnapshot(
    snapshot(VERSION_A, BASELINE_TIME, [
      deal("same", 10, "hot"),
      deal("heated", 20, "warming"),
      deal("cooled", 30, "inferno"),
      deal("unknown", 40, null),
      deal("left", 50, "hot"),
    ]),
    NOW_MS - HOUR_MS,
  );
  const current = snapshot(VERSION_B, CURRENT_TIME, [
    deal("new", 5, "warming", "New deal"),
    deal("heated", 27, "hot", "Heated deal"),
    deal("cooled", 31, "blazing", "Cooled deal"),
    deal("same", 17, "hot", "Same heat"),
    deal("unknown", 90, "warming", "Unknown baseline heat"),
  ]);

  const result = compareSnapshots(baseline, current);
  assert.deepStrictEqual(result.newIds, ["new"]);
  assert.strictEqual(result.leftCount, 1);
  assert.deepStrictEqual(result.heatedIds, ["heated"]);
  assert.deepStrictEqual(result.cooledIds, ["cooled"]);
  assert.deepStrictEqual(
    result.movers.map((mover) => [mover.threadId, mover.gain, mover.title, mover.url]),
    [
      ["unknown", "50", "Unknown baseline heat", "https://slickdeals.net/f/unknown"],
      ["heated", "7", "Heated deal", "https://slickdeals.net/f/heated"],
      ["same", "7", "Same heat", "https://slickdeals.net/f/same"],
    ],
    "mover ties use current snapshot order and the list is capped at three",
  );
}

function testExactSeventyTwoHourBoundary() {
  const incoming = compactSnapshot(
    snapshot(VERSION_B, CURRENT_TIME, [deal("current", 1, "hot")]),
    NOW_MS,
  );
  const baseline = compactSnapshot(
    snapshot(VERSION_A, BASELINE_TIME, [deal("prior", 1, "hot")]),
    NOW_MS - BASELINE_MAX_AGE_MS,
  );

  assert.strictEqual(
    decideBaselineMutation(baseline, incoming, NOW_MS).kind,
    "advance",
    "a baseline exactly 72 hours old remains eligible",
  );
  baseline.acknowledgedAt = new Date(NOW_MS - BASELINE_MAX_AGE_MS + 1).toISOString();
  assert.strictEqual(
    decideBaselineMutation(baseline, incoming, NOW_MS).kind,
    "advance",
    "a baseline just under 72 hours old remains eligible",
  );
  baseline.acknowledgedAt = new Date(NOW_MS - BASELINE_MAX_AGE_MS - 1).toISOString();
  assert.strictEqual(
    decideBaselineMutation(baseline, incoming, NOW_MS).kind,
    "reseed-stale",
    "a baseline older than 72 hours is reseeded",
  );
  baseline.acknowledgedAt = "2026-08-06T18:00:00.000000001Z";
  assert.strictEqual(
    decideBaselineMutation(baseline, incoming, NOW_MS).kind,
    "advance",
    "a baseline one nanosecond inside the 72-hour boundary remains eligible",
  );
  baseline.acknowledgedAt = "2026-08-06T17:59:59.999999999Z";
  assert.strictEqual(
    decideBaselineMutation(baseline, incoming, NOW_MS).kind,
    "reseed-stale",
    "a baseline one nanosecond beyond the 72-hour boundary is stale",
  );
}

function testStrictRecordValidation() {
  const valid = compactSnapshot(
    snapshot(VERSION_A, BASELINE_TIME, [deal("x", -1, null)]),
    NOW_MS,
  );
  assert.deepStrictEqual(validateBaselineRecord(valid), valid);
  assert.strictEqual(validateBaselineRecord({ ...valid, unexpected: true }), null);
  assert.strictEqual(
    validateBaselineRecord({ ...valid, deals: [["duplicate", 1, "hot"], ["duplicate", 2, "hot"]] }),
    null,
  );
  assert.strictEqual(validateBaselineRecord({ ...valid, publication: "A".repeat(64) }), null);
  assert.strictEqual(validateBaselineRecord({ ...valid, scrapedAt: "not-a-date" }), null);
  assert.strictEqual(validateBaselineRecord({ ...valid, scrapedAt: "2026-02-31T00:00:00Z" }), null);
  assert.strictEqual(validateBaselineRecord({ ...valid, acknowledgedAt: "2026-04-31T00:00:00Z" }), null);
  assert.strictEqual(validateBaselineRecord({ ...valid, deals: [["x", 1.5, "hot"]] }), null);
  assert.strictEqual(validateBaselineRecord({ ...valid, deals: [["x", 1, "cold"]] }), null);
  assert.strictEqual(validateBaselineRecord({ ...valid, deals: [["x", 1, "hot", "extra"]] }), null);
}

function testCalendarExactUtcValidation() {
  const precise = compactSnapshot(
    snapshot(VERSION_A, "2024-02-29T23:59:59.123456789Z", [deal("leap", 1, null)]),
    NOW_MS,
  );
  assert.ok(validateBaselineRecord(precise), "a real leap day and nine fractional digits are accepted");
  assert.throws(
    () => compactSnapshot(
      snapshot(VERSION_A, "2026-02-31T00:00:00Z", [deal("impossible", 1, null)]),
      NOW_MS,
    ),
    /timestamp/i,
  );
  assert.throws(
    () => compactSnapshot(
      snapshot(VERSION_A, "2026-01-01T24:00:00Z", [deal("normalized", 1, null)]),
      NOW_MS,
    ),
    /timestamp/i,
  );
}

function testBaselineYearBoundsRejectZeroAndPreserveLegalCalendars() {
  const valid = compactSnapshot(snapshot(VERSION_A, BASELINE_TIME, [deal("x", 1, "hot")]), NOW_MS);
  for (const field of ["scrapedAt", "acknowledgedAt"]) {
    for (const timestamp of ["0000-01-01T00:00:00Z", "0000-02-29T23:59:59.123456789Z"]) {
      assert.strictEqual(validateBaselineRecord({ ...valid, [field]: timestamp }), null,
        `${field} cannot use astronomical year zero`);
    }
    for (const timestamp of ["0001-01-01T00:00:00.000000001Z", "2000-02-29T12:00:00Z",
      "2024-02-29T23:59:59.123456789Z", "9999-12-31T23:59:59.999999999Z"]) {
      const candidate = { ...valid, [field]: timestamp };
      assert.deepStrictEqual(validateBaselineRecord(candidate), candidate,
        `${field} retains valid supported years, leap dates and exact fractions`);
    }
  }
  assert.throws(() => compactSnapshot(
    snapshot(VERSION_A, "0000-02-29T23:59:59.123456789Z", [deal("x", 1, "hot")]), NOW_MS,
  ), /timestamp/i, "an invalid year cannot create an incoming scrape baseline");
}

function testSubMillisecondSnapshotOrdering() {
  const earlier = compactSnapshot(
    snapshot(VERSION_A, "2026-08-09T17:55:00.123456788Z", [deal("x", 1, null)]),
    NOW_MS - HOUR_MS,
  );
  const later = compactSnapshot(
    snapshot(VERSION_B, "2026-08-09T17:55:00.123456789Z", [deal("x", 2, null)]),
    NOW_MS,
  );
  assert.strictEqual(decideBaselineMutation(earlier, later, NOW_MS).kind, "advance");
  assert.strictEqual(
    decideBaselineMutation(later, earlier, NOW_MS).kind,
    "older",
    "reverse sub-millisecond ordering cannot collapse into an equal-time conflict",
  );

  const equivalentFraction = {
    ...later,
    publication: VERSION_C,
    scrapedAt: "2026-08-09T17:55:00.1234567890Z",
  };
  assert.strictEqual(
    validateBaselineRecord(equivalentFraction),
    null,
    "more than nine fractional digits remain invalid",
  );
  const sameInstant = {
    ...later,
    publication: VERSION_C,
    scrapedAt: "2026-08-09T17:55:00.123456789Z",
  };
  assert.strictEqual(decideBaselineMutation(later, sameInstant, NOW_MS).kind, "equal-time-conflict");
  const shortFraction = compactSnapshot(
    snapshot(VERSION_A, "2026-08-09T17:55:00.1Z", [deal("x", 1, null)]),
    NOW_MS - HOUR_MS,
  );
  const paddedFraction = compactSnapshot(
    snapshot(VERSION_B, "2026-08-09T17:55:00.100000000Z", [deal("x", 2, null)]),
    NOW_MS,
  );
  assert.strictEqual(
    decideBaselineMutation(shortFraction, paddedFraction, NOW_MS).kind,
    "equal-time-conflict",
    "equivalent fractional representations compare as one instant",
  );
}

function testExactExtremeVoteGains() {
  const baseline = compactSnapshot(
    snapshot(VERSION_A, BASELINE_TIME, [
      deal("second", -9007199254740989, "hot"),
      deal("first", -9007199254740990, "hot"),
    ]),
    NOW_MS - HOUR_MS,
  );
  const result = compareSnapshots(baseline, snapshot(VERSION_B, CURRENT_TIME, [
    deal("second", Number.MAX_SAFE_INTEGER, "hot", "Second exact mover"),
    deal("first", Number.MAX_SAFE_INTEGER, "hot", "First exact mover"),
  ]));
  assert.deepStrictEqual(
    result.movers.map((mover) => [mover.threadId, mover.gain]),
    [
      ["first", "18014398509481981"],
      ["second", "18014398509481980"],
    ],
    "gains beyond Number's safe range stay exact and sort by the exact delta",
  );
}

function testOrderingAndInputBounds() {
  const baseline = compactSnapshot(
    snapshot(VERSION_B, CURRENT_TIME, [deal("x", 1, "hot")]),
    NOW_MS - HOUR_MS,
  );
  const same = compactSnapshot(
    snapshot(VERSION_B, CURRENT_TIME, [deal("x", 2, "surging")]),
    NOW_MS,
  );
  const older = compactSnapshot(
    snapshot(VERSION_A, BASELINE_TIME, [deal("x", 2, "surging")]),
    NOW_MS,
  );
  const conflict = compactSnapshot(
    snapshot(VERSION_C, CURRENT_TIME, [deal("x", 2, "surging")]),
    NOW_MS,
  );
  assert.strictEqual(decideBaselineMutation(baseline, same, NOW_MS).kind, "same-version");
  assert.strictEqual(decideBaselineMutation(baseline, same, NOW_MS).write, true);
  const sameAcknowledgement = { ...same, acknowledgedAt: baseline.acknowledgedAt };
  assert.strictEqual(decideBaselineMutation(baseline, sameAcknowledgement, NOW_MS).write, false);
  const olderAcknowledgement = {
    ...same,
    acknowledgedAt: new Date(NOW_MS - 2 * HOUR_MS).toISOString(),
  };
  assert.strictEqual(decideBaselineMutation(baseline, olderAcknowledgement, NOW_MS).write, false);
  const olderDecision = decideBaselineMutation(baseline, older, NOW_MS);
  assert.strictEqual(olderDecision.kind, "older");
  assert.strictEqual(olderDecision.write, false);
  const conflictDecision = decideBaselineMutation(baseline, conflict, NOW_MS);
  assert.strictEqual(conflictDecision.kind, "equal-time-conflict");
  assert.strictEqual(conflictDecision.write, false);
  const sameVersionDifferentTime = compactSnapshot(
    snapshot(VERSION_B, "2026-08-09T17:56:00.000Z", [deal("x", 3, "hot")]),
    NOW_MS,
  );
  const sameVersionConflict = decideBaselineMutation(baseline, sameVersionDifferentTime, NOW_MS);
  assert.strictEqual(sameVersionConflict.kind, "same-version-conflict");
  assert.strictEqual(sameVersionConflict.write, false);

  const maximumDeals = Array.from({ length: 1000 }, (_value, index) => deal(String(index), index, null));
  assert.doesNotThrow(() => compactSnapshot(snapshot(VERSION_A, BASELINE_TIME, maximumDeals), NOW_MS));
  assert.throws(
    () => compactSnapshot(snapshot(VERSION_A, BASELINE_TIME, maximumDeals.concat(deal("overflow", 1, null))), NOW_MS),
    /deal limit/i,
  );
  assert.doesNotThrow(
    () => compactSnapshot(snapshot(VERSION_A, BASELINE_TIME, [deal("😀".repeat(128), 1, null)]), NOW_MS),
  );
  assert.throws(
    () => compactSnapshot(snapshot(VERSION_A, BASELINE_TIME, [deal("😀".repeat(129), 1, null)]), NOW_MS),
    /deal ID/i,
  );
}

function testExactSerializedByteBoundary() {
  const record = compactSnapshot(
    snapshot(
      VERSION_A,
      BASELINE_TIME,
      Array.from({ length: 1000 }, (_value, index) => (
        deal(`${String(index).padStart(4, "0")}-${"😀".repeat(55)}`, index, null)
      )),
    ),
    NOW_MS,
  );
  let remaining = BASELINE_MAX_BYTES - serializedSize(record);
  assert.ok(remaining > 0, "the boundary fixture must leave a small amount of byte capacity");
  for (let index = 0; index < record.deals.length && remaining > 0; index += 1) {
    const capacity = 128 - Array.from(record.deals[index][0]).length;
    const fill = Math.min(capacity, remaining);
    record.deals[index][0] += "x".repeat(fill);
    remaining -= fill;
  }
  assert.strictEqual(remaining, 0, "the fixture must be fillable to exactly 256 KiB");
  assert.strictEqual(serializedSize(record), BASELINE_MAX_BYTES);
  assert.ok(validateBaselineRecord(record), "a record exactly at 256 KiB is accepted");

  const overLimit = JSON.parse(JSON.stringify(record));
  const extendable = overLimit.deals.find((tuple) => Array.from(tuple[0]).length < 128);
  assert.ok(extendable, "the boundary fixture must leave one ID extendable");
  extendable[0] += "x";
  assert.strictEqual(serializedSize(overLimit), BASELINE_MAX_BYTES + 1);
  assert.strictEqual(validateBaselineRecord(overLimit), null, "a record one byte over 256 KiB is rejected");
}

function testTruthfulSummaryCopy() {
  const result = {
    newIds: ["n"],
    heatedIds: ["h"],
    cooledIds: ["c"],
    leftCount: 2,
    moverCount: 3,
  };
  const copy = summaryText(result);
  assert.match(copy, /^Compared with the last count you saw:/);
  assert.match(copy, /left the frontpage 2/);
  assert.doesNotMatch(copy, /expired|complete history/i);
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this.attributes = Object.create(null);
    this.listeners = Object.create(null);
    this.className = "";
    this.hidden = false;
    this.id = "";
    this.type = "";
    this.target = "";
    this.rel = "";
    this.href = "";
    this._textContent = "";
  }

  get textContent() {
    return this._textContent + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    this._textContent = String(value);
    if (this.ownerDocument.activeElement !== this && this.contains(this.ownerDocument.activeElement)) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
    this.children.forEach((child) => { child.parentNode = null; });
    this.children = [];
  }

  get hidden() { return this._hidden; }

  set hidden(value) {
    this._hidden = Boolean(value);
    if (this._hidden && this.contains(this.ownerDocument.activeElement)) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }

  contains(candidate) {
    return candidate === this || this.children.some((child) => child.contains(candidate));
  }

  focus() {
    let candidate = this;
    while (candidate) {
      if (candidate.hidden) return;
      if (candidate === this.ownerDocument.body) {
        this.ownerDocument.activeElement = this;
        return;
      }
      candidate = candidate.parentNode;
    }
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child, reference) {
    const index = this.children.indexOf(reference);
    assert.notStrictEqual(index, -1, "the insertion reference must be a child");
    child.parentNode = this;
    this.children.splice(index, 0, child);
    return child;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }

  addEventListener(type, listener) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(listener);
  }

  emit(type) {
    (this.listeners[type] || []).slice().forEach((listener) => listener({ type, target: this }));
  }
}

function visitElements(root, visitor) {
  if (visitor(root)) return root;
  for (const child of root.children) {
    const match = visitElements(child, visitor);
    if (match) return match;
  }
  return null;
}

function findByClass(root, className) {
  return visitElements(root, (element) => element.className.split(/\s+/).includes(className));
}

function findByAttribute(root, name, value) {
  return visitElements(root, (element) => element.getAttribute(name) === value);
}

class FakeDocument {
  constructor(visibilityState = "visible") {
    this.visibilityState = visibilityState;
    this.listeners = Object.create(null);
    this.head = new FakeElement("head", this);
    this.body = new FakeElement("body", this);
    this.main = new FakeElement("main", this);
    this.dealsList = new FakeElement("div", this);
    this.dealsList.id = "deals-list";
    this.main.appendChild(this.dealsList);
    this.resultsMeta = new FakeElement("div", this);
    this.resultsMeta.id = "results-meta";
    this.resultsMeta.setAttribute("tabindex", "-1");
    this.body.appendChild(this.resultsMeta);
    this.body.appendChild(this.main);
    this.activeElement = this.dealsList;
  }

  createElement(tagName) {
    return new FakeElement(tagName, this);
  }

  getElementById(id) {
    return visitElements(this.body, (element) => element.id === id) ||
      visitElements(this.head, (element) => element.id === id);
  }

  querySelector(selector) {
    if (selector === 'link[data-since-away-style="true"]') {
      return visitElements(
        this.head,
        (element) => element.tagName === "LINK" && element.getAttribute("data-since-away-style") === "true",
      );
    }
    return null;
  }

  addEventListener(type, listener) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(listener);
  }

  removeEventListener(type, listener) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter((candidate) => candidate !== listener);
  }

  setVisibility(nextState) {
    this.visibilityState = nextState;
    (this.listeners.visibilitychange || []).slice().forEach((listener) => listener());
  }
}

function createFakeApp(initialSnapshot) {
  let currentSnapshot = initialSnapshot || null;
  let owner = null;
  const snapshotListeners = new Set();
  const ownerListeners = new Set();
  const viewCalls = [];
  const clearCalls = [];

  function notifyOwner() {
    Array.from(ownerListeners).forEach((listener) => listener(owner));
  }

  return {
    viewCalls,
    clearCalls,
    subscribeSnapshots(listener) {
      snapshotListeners.add(listener);
      if (currentSnapshot) listener(currentSnapshot);
      return () => snapshotListeners.delete(listener);
    },
    getCurrentSnapshot() {
      return currentSnapshot;
    },
    emitSnapshot(nextSnapshot) {
      currentSnapshot = nextSnapshot;
      Array.from(snapshotListeners).forEach((listener) => listener(nextSnapshot));
    },
    setVisibleThreadIds(ownerId, ids, options) {
      const ownerChanged = owner !== ownerId;
      owner = ownerId;
      viewCalls.push({ ownerId, ids: Array.from(ids), options: { ...options } });
      if (ownerChanged) notifyOwner();
    },
    clearVisibleThreadIds(ownerId) {
      clearCalls.push(ownerId);
      if (owner !== ownerId) return;
      owner = null;
      notifyOwner();
    },
    subscribeViewOwner(listener) {
      ownerListeners.add(listener);
      listener(owner);
      return () => ownerListeners.delete(listener);
    },
    takeover(ownerId) {
      owner = ownerId;
      notifyOwner();
    },
  };
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function createMemoryStorage(initialRecord) {
  let record = clone(initialRecord);
  let queue = Promise.resolve();
  let rejection = null;
  const calls = [];
  return {
    calls,
    acknowledge(nextSnapshot, acknowledgedAtMs) {
      calls.push({ snapshot: nextSnapshot, acknowledgedAtMs });
      queue = queue.then(() => {
        if (rejection) throw rejection;
        const incoming = compactSnapshot(nextSnapshot, acknowledgedAtMs);
        const decision = decideBaselineMutation(record, incoming, acknowledgedAtMs);
        if (decision.write) record = clone(incoming);
        return decision;
      });
      return queue;
    },
    close() {},
    failWith(error) {
      rejection = error;
    },
    getRecord() {
      return clone(record);
    },
  };
}

function fixtureSnapshots() {
  const baseline = snapshot(VERSION_A, "2026-08-09T14:00:00.000Z", [
    deal("common", 10, "warming", "Common old"),
    deal("left", 8, "hot", "Left old"),
  ]);
  const initial = snapshot(VERSION_B, "2026-08-09T15:00:00.000Z", [
    deal("new-b", 4, "warming", "New B"),
    deal("common", 20, "hot", "<b>Not markup</b>"),
  ]);
  const poll = snapshot(VERSION_C, "2026-08-09T16:00:00.000Z", [
    deal("new-b", 5, "warming", "New B"),
    deal("common", 21, "hot", "Common polled"),
  ]);
  const hiddenIntermediate = snapshot(VERSION_D, "2026-08-09T17:00:00.000Z", [
    deal("new-b", 6, "warming", "New B"),
    deal("common", 22, "surging", "Common hidden"),
    deal("ignored-new", 1, "warming", "Ignored intermediate"),
  ]);
  const hiddenLatest = snapshot(VERSION_E, "2026-08-09T17:30:00.000Z", [
    deal("new-b", 7, "warming", "New B"),
    deal("common", 30, "surging", "Common returned"),
    deal("return-new", 2, "warming", "Return newest"),
  ]);
  return { baseline, initial, poll, hiddenIntermediate, hiddenLatest };
}

async function testControllerVisibilityViewsAndDismissal() {
  const fixtures = fixtureSnapshots();
  const baselineRecord = compactSnapshot(fixtures.baseline, NOW_MS - HOUR_MS);
  const storage = createMemoryStorage(baselineRecord);
  const app = createFakeApp(fixtures.initial);
  const documentObject = new FakeDocument("visible");
  const originalFocus = documentObject.activeElement;
  const errors = [];
  const controller = createSinceAwayController({
    app,
    document: documentObject,
    storage,
    now: () => NOW_MS,
    logger: { error: (...args) => errors.push(args) },
  });
  await controller.whenIdle();

  const section = controller.view.element;
  assert.strictEqual(documentObject.main.children[0], section, "the briefing is inserted immediately before the grid");
  assert.strictEqual(section.hidden, false);
  assert.strictEqual(findByClass(section, "since-away-heading").textContent, "Since You Were Away");
  assert.match(findByClass(section, "since-away-summary").textContent, /Compared with the last count you saw/);
  assert.match(section.textContent, /Left the frontpage 1/);
  assert.match(section.textContent, /<b>Not markup<\/b>/, "mover titles are assigned as text content");
  const moverLink = findByClass(section, "since-away-mover-title");
  assert.strictEqual(moverLink.tagName, "A", "the mover title is a link");
  assert.strictEqual(moverLink.href, "https://slickdeals.net/f/common");
  assert.strictEqual(moverLink.target, "_blank");
  assert.strictEqual(moverLink.rel, "noopener");
  assert.strictEqual(moverLink.textContent, "<b>Not markup</b>");
  assert.strictEqual(moverLink.children.length, 0, "the mover title remains text rather than parsed markup");
  assert.strictEqual(documentObject.activeElement, originalFocus, "rendering never moves focus");
  assert.strictEqual(errors.length, 0);

  const newButton = findByAttribute(section, "data-category", "new");
  newButton.emit("click");
  assert.deepStrictEqual(app.viewCalls.at(-1), {
    ownerId: "since-away",
    ids: ["new-b"],
    options: { resetPage: true },
  });
  assert.strictEqual(newButton.getAttribute("aria-pressed"), "true");

  const priorSummary = findByClass(section, "since-away-summary").textContent;
  app.emitSnapshot(fixtures.poll);
  await controller.whenIdle();
  assert.strictEqual(
    findByClass(section, "since-away-summary").textContent,
    priorSummary,
    "visible polling advances storage without replacing the displayed briefing",
  );

  documentObject.setVisibility("hidden");
  await controller.whenIdle();
  const acknowledgementCountAtDeparture = storage.calls.length;
  app.emitSnapshot(fixtures.hiddenIntermediate);
  app.emitSnapshot(fixtures.hiddenLatest);
  assert.strictEqual(storage.calls.length, acknowledgementCountAtDeparture, "hidden snapshots do not acknowledge storage");
  documentObject.setVisibility("visible");
  await controller.whenIdle();
  assert.strictEqual(storage.calls.length, acknowledgementCountAtDeparture + 1, "visibility return acknowledges only the latest hidden snapshot once");
  assert.strictEqual(storage.calls[acknowledgementCountAtDeparture].snapshot.version, VERSION_E);
  assert.deepStrictEqual(app.viewCalls.at(-1), {
    ownerId: "since-away",
    ids: ["return-new"],
    options: { resetPage: false },
  });
  assert.match(findByClass(section, "since-away-summary").textContent, /new 1/);

  app.takeover("my-deal-radar");
  assert.strictEqual(controller.getActiveCategory(), null, "another owner deactivates the Since Away selection");
  assert.strictEqual(findByClass(section, "since-away-clear").hidden, true);

  const heatedButton = findByAttribute(section, "data-category", "heated");
  heatedButton.emit("click");
  assert.deepStrictEqual(app.viewCalls.at(-1).options, { resetPage: true });
  findByClass(section, "since-away-dismiss").emit("click");
  assert.strictEqual(section.hidden, true);
  assert.strictEqual(controller.getBriefing(), null);
  assert.strictEqual(app.clearCalls.at(-1), "since-away", "dismissal clears the feature-owned grid view first");
}

async function testHiddenThresholdEditReseedsWithoutPhantomCooling() {
  const defaults = [7, 13, 19, 25, 31, 37];
  const custom = [10, 20, 30, 40, 50, 60];
  const observedDeal = { ...deal("same", 20, "hot"), recent_velocity: 18, lifetime_velocity: 18 };
  const initial = {
    ...snapshot(VERSION_A, BASELINE_TIME, [observedDeal]),
    heatThresholds: defaults,
  };
  const storage = createMemoryStorage(compactSnapshot(initial, NOW_MS - HOUR_MS));
  const app = createFakeApp(initial);
  const documentObject = new FakeDocument("visible");
  const controller = createSinceAwayController({ app, document: documentObject, storage, now: () => NOW_MS });
  await controller.whenIdle();

  documentObject.setVisibility("hidden");
  await controller.whenIdle();
  const acknowledgedBeforeHiddenEdit = storage.calls.length;
  app.emitSnapshot({
    ...snapshot(VERSION_B, CURRENT_TIME, [{ ...observedDeal, velocity_label: "warming" }]),
    heatThresholds: custom,
  });
  assert.strictEqual(storage.calls.length, acknowledgedBeforeHiddenEdit,
    "a threshold edit received while hidden still waits for visible acknowledgement");
  documentObject.setVisibility("visible");
  await controller.whenIdle();

  assert.strictEqual(controller.getBriefing(), null,
    "unchanged votes and velocity under new thresholds do not create a cooled briefing");
  assert.strictEqual(controller.view.element.hidden, true);
  assert.strictEqual(findByAttribute(controller.view.element, "data-category", "cooled"), null);
  assert.deepStrictEqual(storage.getRecord().heatThresholds, custom);
  assert.deepStrictEqual(storage.getRecord().deals, [["same", 20, "warming"]]);
  assert.strictEqual(storage.getRecord().publication, VERSION_B,
    "the latest publication is silently reseeded under its new threshold fingerprint");
  assert.strictEqual(controller.isDisabled(), false);
  controller.disable();
}

async function testVisibleSameVersionThresholdEditClearsPriorBriefing() {
  const defaults = [7, 13, 19, 25, 31, 37];
  const custom = [10, 20, 30, 40, 50, 60];
  const prior = {
    ...snapshot(VERSION_A, BASELINE_TIME, [deal("same", 18, "warming")]),
    heatThresholds: defaults,
  };
  const observedDeal = { ...deal("same", 20, "hot"), recent_velocity: 18, lifetime_velocity: 18 };
  const initial = { ...snapshot(VERSION_B, CURRENT_TIME, [observedDeal]), heatThresholds: defaults };
  const storage = createMemoryStorage(compactSnapshot(prior, NOW_MS - HOUR_MS));
  const app = createFakeApp(initial);
  const controller = createSinceAwayController({
    app, document: new FakeDocument("visible"), storage, now: () => NOW_MS,
  });
  await controller.whenIdle();
  assert.deepStrictEqual(controller.getBriefing().heatedIds, ["same"]);
  findByAttribute(controller.view.element, "data-category", "heated").emit("click");
  assert.strictEqual(controller.getActiveCategory(), "heated");

  app.emitSnapshot({
    ...initial,
    deals: [{ ...observedDeal, velocity_label: "warming" }],
    heatThresholds: custom,
  });
  await controller.whenIdle();

  assert.strictEqual(controller.getBriefing(), null,
    "a visible threshold edit clears a briefing calculated under the previous settings");
  assert.strictEqual(controller.view.element.hidden, true);
  assert.strictEqual(controller.getActiveCategory(), null);
  assert.strictEqual(app.clearCalls.at(-1), "since-away",
    "a stale heat category cannot keep filtering deals after the thresholds change");
  assert.deepStrictEqual(storage.getRecord().heatThresholds, custom);
  assert.deepStrictEqual(storage.getRecord().deals, [["same", 20, "warming"]]);
  assert.strictEqual(storage.getRecord().publication, VERSION_B,
    "settings may replace the baseline without changing the accepted publication version");
  assert.strictEqual(controller.isDisabled(), false);
  controller.disable();
}

async function testBriefingFocusSurvivesHiddenAndReplacedControls() {
  const fixtures = fixtureSnapshots();
  const documentObject = new FakeDocument("visible");
  const app = createFakeApp(fixtures.initial);
  const controller = createSinceAwayController({
    app,
    document: documentObject,
    storage: createMemoryStorage(compactSnapshot(fixtures.baseline, NOW_MS - HOUR_MS)),
    now: () => NOW_MS,
  });
  await controller.whenIdle();
  const section = controller.view.element;
  const heading = findByClass(section, "since-away-heading");
  const initialBriefing = controller.getBriefing();
  function assertFocused(expected, message) {
    assert.ok(documentObject.activeElement === expected, message);
  }
  const newButton = findByAttribute(section, "data-category", "new");
  newButton.focus();
  newButton.emit("click");
  const clearButton = findByClass(section, "since-away-clear");
  clearButton.focus();
  clearButton.emit("click");
  assertFocused(heading,
    "clearing the view moves focus off the hidden Clear view control");
  assert.strictEqual(heading.getAttribute("tabindex"), "-1");
  assert.strictEqual(clearButton.hidden, true);

  newButton.focus();
  documentObject.setVisibility("hidden");
  app.emitSnapshot(fixtures.hiddenLatest);
  documentObject.setVisibility("visible");
  await controller.whenIdle();
  assertFocused(findByAttribute(section, "data-category", "new"),
    "a returning user keeps focus on the replacement of their focused category");
  assert.notStrictEqual(documentObject.activeElement, newButton);

  const noNewDeals = { ...initialBriefing, newIds: [] };
  controller.view.render(noNewDeals, null);
  assertFocused(heading,
    "a category that disappears moves focus to the stable briefing heading");

  const mover = findByClass(section, "since-away-mover-title");
  mover.focus();
  controller.view.render(initialBriefing, null);
  assertFocused(findByClass(section, "since-away-mover-title"),
    "a replacement mover link keeps focus by thread ID");
  assert.notStrictEqual(documentObject.activeElement, mover);
  controller.view.render({ ...initialBriefing, movers: [] }, null);
  assertFocused(heading,
    "a removed mover link moves focus to the stable briefing heading");

  const dismissButton = findByClass(section, "since-away-dismiss");
  dismissButton.focus();
  dismissButton.emit("click");
  assertFocused(documentObject.resultsMeta,
    "dismissing the briefing returns keyboard users to the results summary");
  assert.strictEqual(section.hidden, true);

  controller.view.render(initialBriefing, null);
  findByAttribute(section, "data-category", "new").focus();
  controller.view.render(null, null);
  assertFocused(documentObject.resultsMeta,
    "an empty replacement moves focus out before removing the briefing");

  controller.view.render(initialBriefing, null);
  documentObject.dealsList.focus();
  controller.view.render(initialBriefing, null);
  controller.view.hide();
  assertFocused(documentObject.dealsList,
    "briefing updates never steal focus from outside the feature");

  controller.view.render(initialBriefing, null);
  dismissButton.focus();
  controller.disable();
  assertFocused(documentObject.resultsMeta,
    "storage failure and disable paths also preserve a usable keyboard position");
}

async function testExtremeGainDisplayStaysExact() {
  const baselineSnapshot = snapshot(VERSION_A, BASELINE_TIME, [
    deal("second", -9007199254740989, "hot"),
    deal("first", -9007199254740990, "hot"),
  ]);
  const currentSnapshot = snapshot(VERSION_B, CURRENT_TIME, [
    deal("second", Number.MAX_SAFE_INTEGER, "hot", "Second exact mover"),
    deal("first", Number.MAX_SAFE_INTEGER, "hot", "First exact mover"),
  ]);
  const controller = createSinceAwayController({
    app: createFakeApp(currentSnapshot),
    document: new FakeDocument("visible"),
    storage: createMemoryStorage(compactSnapshot(baselineSnapshot, NOW_MS - HOUR_MS)),
    now: () => NOW_MS,
  });
  await controller.whenIdle();
  const moverList = findByClass(controller.view.element, "since-away-movers-list");
  assert.match(moverList.children[0].textContent, /^First exact mover\+18014398509481981 votes$/);
  assert.match(moverList.children[1].textContent, /^Second exact mover\+18014398509481980 votes$/);
}

async function testHiddenFirstUseAndFailureIsolation() {
  const fixtures = fixtureSnapshots();
  const hiddenDocument = new FakeDocument("hidden");
  const hiddenStorage = createMemoryStorage();
  const hiddenApp = createFakeApp(fixtures.initial);
  const hiddenController = createSinceAwayController({
    app: hiddenApp,
    document: hiddenDocument,
    storage: hiddenStorage,
    now: () => NOW_MS,
  });
  await hiddenController.whenIdle();
  assert.strictEqual(hiddenStorage.calls.length, 0);
  hiddenApp.emitSnapshot(fixtures.hiddenLatest);
  hiddenDocument.setVisibility("visible");
  await hiddenController.whenIdle();
  assert.strictEqual(hiddenStorage.calls.length, 1);
  assert.strictEqual(hiddenStorage.calls[0].snapshot.version, VERSION_E);
  assert.strictEqual(hiddenController.view.element.hidden, true, "first use seeds without synthetic activity");

  const failingDocument = new FakeDocument("visible");
  const failingStorage = createMemoryStorage();
  failingStorage.failWith(new Error("quota exceeded"));
  const failingApp = createFakeApp(fixtures.initial);
  const errors = [];
  const controller = createSinceAwayController({
    app: failingApp,
    document: failingDocument,
    storage: failingStorage,
    now: () => NOW_MS,
    logger: { error: (...args) => errors.push(args) },
  });
  await controller.whenIdle();
  assert.strictEqual(controller.isDisabled(), true);
  assert.strictEqual(controller.view.element.hidden, true);
  assert.strictEqual(failingApp.clearCalls.at(-1), "since-away");
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(failingDocument.dealsList.id, "deals-list", "feature failure leaves the core grid intact");
}

async function testSuspendedPollingCatchUpAfterVisibilityReturn() {
  const fixtures = fixtureSnapshots();
  const documentObject = new FakeDocument("visible");
  const storage = createMemoryStorage();
  const app = createFakeApp(fixtures.initial);
  let now = NOW_MS;
  const controller = createSinceAwayController({ app, document: documentObject, storage, now: () => now });
  await controller.whenIdle();
  assert.equal(controller.view.element.hidden, true, "first use seeds silently");

  documentObject.setVisibility("hidden");
  documentObject.setVisibility("visible");
  app.emitSnapshot(fixtures.hiddenLatest);
  await controller.whenIdle();
  assert.equal(controller.view.element.hidden, false,
    "a publication created while away produces a briefing even if its fetch finishes after visibility returns");
  assert.deepEqual(controller.getBriefing().newIds, ["return-new"]);
  assert.deepEqual(controller.getBriefing().heatedIds, ["common"]);
  assert.equal(storage.getRecord().publication, VERSION_E, "catch-up still commits the atomic acknowledgement");

  findByClass(controller.view.element, "since-away-dismiss").emit("click");
  documentObject.setVisibility("hidden");
  documentObject.setVisibility("visible");
  now += HOUR_MS;
  app.emitSnapshot(snapshot("f".repeat(64), "2026-08-09T18:30:00.000Z", [
    deal("later", 3, "hot", "Created after returning"),
  ]));
  await controller.whenIdle();
  assert.equal(controller.view.element.hidden, true,
    "a later publication created after return remains an ordinary visible poll");
  assert.equal(controller.getBriefing(), null);
  assert.equal(storage.getRecord().publication, "f".repeat(64));
}

async function testUnchangedVisibleVisitRefreshesAtDeparture() {
  const fixtures = fixtureSnapshots();
  const day0 = Date.parse("2026-08-01T12:00:00.000Z");
  let clock = day0;
  const documentObject = new FakeDocument("visible");
  const storage = createMemoryStorage();
  const app = createFakeApp(fixtures.baseline);
  const controller = createSinceAwayController({ app, document: documentObject, storage, now: () => clock });
  await controller.whenIdle();
  documentObject.setVisibility("hidden");
  clock = day0 + 48 * HOUR_MS;
  documentObject.setVisibility("visible");
  await controller.whenIdle();
  assert.equal(controller.view.element.hidden, true, "returning to an unchanged count creates no briefing");
  documentObject.setVisibility("hidden");
  clock = day0 + 96 * HOUR_MS;
  await controller.whenIdle();
  assert.equal(storage.getRecord().acknowledgedAt, new Date(day0 + 48 * HOUR_MS).toISOString(),
    "departure refreshes the last visible count with its event time rather than delayed queue time");
  app.emitSnapshot(fixtures.initial);
  documentObject.setVisibility("visible");
  await controller.whenIdle();
  assert.equal(controller.view.element.hidden, false, "a recent unchanged visit keeps the next catch-up eligible");
  assert.deepEqual(controller.getBriefing().newIds, ["new-b"]);
}

async function testVisibilityReturnCutoffPreservesSubMillisecondPrecision() {
  for (const [publicationTime, shouldShowBriefing] of [
    ["2026-08-09T18:00:00.000000000Z", true],
    ["2026-08-09T17:59:59.999999999Z", true],
    ["2026-08-09T18:00:00.000000001Z", false],
    ["2026-08-09T18:00:00.000001000Z", false],
  ]) {
    const returnedAt = Date.parse("2026-08-09T18:00:00.000Z");
    const documentObject = new FakeDocument("visible");
    const app = createFakeApp(snapshot(VERSION_A, "2026-08-09T17:00:00.000Z", [deal("old", 1, "hot")]));
    const storage = createMemoryStorage();
    const controller = createSinceAwayController({
      app, document: documentObject, storage, now: () => returnedAt,
    });
    await controller.whenIdle();
    documentObject.setVisibility("hidden");
    documentObject.setVisibility("visible");
    app.emitSnapshot(snapshot(VERSION_B, publicationTime, [deal("new", 2, "hot")]));
    await controller.whenIdle();
    assert.strictEqual(!controller.view.element.hidden, shouldShowBriefing,
      `${publicationTime} is compared exactly with the visibility return cutoff`);
    assert.strictEqual(storage.getRecord().publication, VERSION_B, "both modes still acknowledge the visible snapshot");
    controller.disable();
  }
}

function testBlankMoverTitlesUseVisibleFallback() {
  const baseline = compactSnapshot(snapshot(VERSION_A, BASELINE_TIME, [deal("1", 0, "hot")]), NOW_MS);
  for (const title of ["", " \t\n", "\u00a0"]) {
    const current = snapshot(VERSION_B, CURRENT_TIME, [Object.assign(deal("1", 1, "hot"), { title })]);
    assert.strictEqual(compareSnapshots(baseline, current).movers[0].title, "Untitled deal");
  }
  const validTitle = " <Example deal> ";
  const current = snapshot(VERSION_B, CURRENT_TIME, [deal("1", 1, "hot", validTitle)]);
  assert.strictEqual(compareSnapshots(baseline, current).movers[0].title, validTitle);
}

async function testStaleReturnReseedsAndRemovesPriorBriefing() {
  const fixtures = fixtureSnapshots();
  const documentObject = new FakeDocument("visible");
  const storage = createMemoryStorage(compactSnapshot(fixtures.baseline, NOW_MS - HOUR_MS));
  const app = createFakeApp(fixtures.initial);
  let clock = NOW_MS;
  const controller = createSinceAwayController({
    app,
    document: documentObject,
    storage,
    now: () => clock,
  });
  await controller.whenIdle();
  assert.strictEqual(controller.view.element.hidden, false);

  documentObject.setVisibility("hidden");
  app.emitSnapshot(fixtures.hiddenLatest);
  clock = NOW_MS + BASELINE_MAX_AGE_MS + 1;
  documentObject.setVisibility("visible");
  await controller.whenIdle();
  assert.strictEqual(controller.view.element.hidden, true);
  assert.strictEqual(controller.getBriefing(), null);
  assert.strictEqual(storage.getRecord().publication, VERSION_E);
}

function createFakeIndexedDb(options = {}) {
  const shared = {
    record: clone(options.record),
    schemaCreated: false,
    transactionQueue: Promise.resolve(),
    connections: [],
    readErrorNext: false,
    prepared: [],
    preparedWaiters: [],
  };

  function notifyPrepared(transaction) {
    shared.prepared.push(transaction);
    const waiters = shared.preparedWaiters.splice(0);
    waiters.forEach((resolve) => resolve(transaction));
  }

  function takePrepared() {
    assert.ok(shared.prepared.length > 0, "a transaction must reach the external commit barrier first");
    return shared.prepared.shift();
  }

  class FakeTransaction {
    constructor() {
      this.error = null;
      this.onabort = null;
      this.onerror = null;
      this.oncomplete = null;
      this.getRequest = null;
      this.pendingPut = null;
      this.putRequest = null;
      this.aborted = false;
      this.readWillFail = false;
      this.releaseQueue = null;
      this.writeSuccessSignaled = false;
    }

    objectStore(name) {
      if (name !== "baselines" || !shared.schemaCreated) throw new Error("missing object store");
      return {
        get: (key) => {
          assert.strictEqual(key, "current");
          this.getRequest = { result: undefined, error: null, onsuccess: null, onerror: null };
          return this.getRequest;
        },
        put: (value, key) => {
          assert.strictEqual(key, "current");
          this.pendingPut = clone(value);
          this.putRequest = { error: null, onsuccess: null, onerror: null };
          return this.putRequest;
        },
      };
    }

    abort() {
      this.aborted = true;
    }

    signalWriteSuccess() {
      assert.strictEqual(this.readWillFail, false, "a failed read cannot report a successful put");
      assert.ok(this.putRequest, "a put request must exist before reporting write success");
      if (this.writeSuccessSignaled) return;
      this.writeSuccessSignaled = true;
      if (this.putRequest.onsuccess) this.putRequest.onsuccess({ target: this.putRequest });
    }

    prepare() {
      return new Promise((resolveQueue) => {
        this.releaseQueue = resolveQueue;
        this.readWillFail = shared.readErrorNext;
        shared.readErrorNext = false;
        if (!this.readWillFail) {
          this.getRequest.result = clone(shared.record);
          this.getRequest.onsuccess({ target: this.getRequest });
        }
        notifyPrepared(this);
      });
    }

    finish(outcome) {
      try {
        if (this.readWillFail) {
          this.error = new Error("read failed");
          this.getRequest.error = this.error;
          if (this.getRequest.onerror) this.getRequest.onerror({ target: this.getRequest });
          if (this.onerror) this.onerror({ target: this });
          if (this.onabort) this.onabort({ target: this });
          return;
        }
        if (outcome === "write-failure") {
          this.error = new Error("write failed");
          if (this.putRequest) {
            this.putRequest.error = this.error;
            if (this.putRequest.onerror) this.putRequest.onerror({ target: this.putRequest });
          }
          if (this.onerror) this.onerror({ target: this });
          if (this.onabort) this.onabort({ target: this });
          return;
        }
        if (this.aborted || outcome === "abort") {
          this.error = this.error || new Error("quota abort");
          if (this.onerror) this.onerror({ target: this });
          if (this.onabort) this.onabort({ target: this });
          return;
        }
        if (this.pendingPut && !this.writeSuccessSignaled) this.signalWriteSuccess();
        if (this.pendingPut) shared.record = clone(this.pendingPut);
        if (this.oncomplete) this.oncomplete({ target: this });
      } finally {
        this.releaseQueue();
      }
    }
  }

  class FakeDatabase {
    constructor() {
      this.closed = false;
      this.onversionchange = null;
      this.objectStoreNames = {
        contains: (name) => name === "baselines" && shared.schemaCreated,
      };
    }

    createObjectStore(name) {
      assert.strictEqual(name, "baselines");
      shared.schemaCreated = true;
      return {};
    }

    transaction(names, mode) {
      if (this.closed) throw new Error("database is closed");
      assert.deepStrictEqual(names, ["baselines"]);
      assert.strictEqual(mode, "readwrite");
      const transaction = new FakeTransaction();
      shared.transactionQueue = shared.transactionQueue.then(() => transaction.prepare());
      return transaction;
    }

    close() {
      this.closed = true;
    }
  }

  const indexedDb = {
    open(name, version) {
      assert.strictEqual(name, "deals-velocity-since-away-v1");
      assert.strictEqual(version, 1);
      if (options.throwOnOpen) throw new Error("security denied");
      const request = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onblocked: null,
        onerror: null,
        onsuccess: null,
      };
      queueMicrotask(() => {
        if (options.blocked) {
          request.onblocked({ target: request });
          return;
        }
        if (options.openError) {
          request.error = new Error("open failed");
          request.onerror({ target: request });
          return;
        }
        const database = new FakeDatabase();
        shared.connections.push(database);
        request.result = database;
        if (!shared.schemaCreated) request.onupgradeneeded({ target: request });
        request.onsuccess({ target: request });
      });
      return request;
    },
  };

  return {
    indexedDb,
    shared,
    failNextRead() {
      shared.readErrorNext = true;
    },
    waitForPrepared() {
      if (shared.prepared.length > 0) return Promise.resolve(shared.prepared[0]);
      return new Promise((resolve) => shared.preparedWaiters.push(resolve));
    },
    releaseNextCommit() {
      takePrepared().finish("commit");
    },
    releaseNextWriteSuccess() {
      assert.ok(shared.prepared.length > 0, "a transaction must reach the external write-success barrier first");
      shared.prepared[0].signalWriteSuccess();
    },
    releaseNextAbort() {
      takePrepared().finish("abort");
    },
    releaseNextWriteFailure() {
      takePrepared().finish("write-failure");
    },
    triggerVersionChange() {
      shared.connections.slice().forEach((connection) => {
        if (connection.onversionchange) connection.onversionchange({ target: connection });
      });
    },
  };
}

async function runCompetingTransactionOrder(firstSnapshot, secondSnapshot) {
  const fixtures = fixtureSnapshots();
  const initialRecord = compactSnapshot(fixtures.baseline, NOW_MS - HOUR_MS);
  const fake = createFakeIndexedDb({ record: initialRecord });
  const firstStore = createIndexedDbBaselineStore(fake.indexedDb);
  const secondStore = createIndexedDbBaselineStore(fake.indexedDb);
  let firstResolution = "pending";
  const firstPromise = firstStore.acknowledge(firstSnapshot, NOW_MS).then((result) => {
    firstResolution = "resolved";
    return result;
  });
  await fake.waitForPrepared();
  const secondPromise = secondStore.acknowledge(secondSnapshot, NOW_MS);

  firstResolution = "pre-commit-observed";
  await Promise.resolve();
  assert.strictEqual(
    firstResolution,
    "pre-commit-observed",
    "acknowledgement cannot resolve before transaction.oncomplete is released",
  );
  assert.strictEqual(fake.shared.record.publication, VERSION_A, "a prepared put is not committed early");
  fake.releaseNextCommit();
  const firstResult = await firstPromise;

  await fake.waitForPrepared();
  fake.releaseNextCommit();
  const secondResult = await secondPromise;
  assert.strictEqual(
    fake.shared.record.publication,
    VERSION_C,
    "serialized competing transactions converge on the newest snapshot",
  );
  return { firstResult, secondResult };
}

async function testIndexedDbCommitPrecedesControllerRender() {
  const fixtures = fixtureSnapshots();
  const initialRecord = compactSnapshot(fixtures.baseline, NOW_MS - HOUR_MS);
  const fake = createFakeIndexedDb({ record: initialRecord });
  const storage = createIndexedDbBaselineStore(fake.indexedDb);
  const documentObject = new FakeDocument("visible");
  const app = createFakeApp(fixtures.initial);
  const controller = createSinceAwayController({
    app,
    document: documentObject,
    storage,
    now: () => NOW_MS,
  });
  let resolutionState = "pending";
  const idlePromise = controller.whenIdle().then(() => {
    resolutionState = "resolved";
  });

  await fake.waitForPrepared();
  assert.strictEqual(controller.view.element.hidden, true, "the briefing stays hidden while the put is prepared");
  assert.strictEqual(fake.shared.record.publication, VERSION_A, "the prior baseline remains visible before commit");
  resolutionState = "mutated-before-commit";
  await Promise.resolve();
  assert.strictEqual(
    resolutionState,
    "mutated-before-commit",
    "the acknowledgement promise cannot overwrite pre-commit state before oncomplete",
  );

  fake.releaseNextWriteSuccess();
  resolutionState = "mutated-after-write-success";
  await Promise.resolve();
  assert.strictEqual(
    resolutionState,
    "mutated-after-write-success",
    "a successful put request still cannot resolve acknowledgement before transaction.oncomplete",
  );
  assert.strictEqual(fake.shared.record.publication, VERSION_A);
  assert.strictEqual(controller.view.element.hidden, true);

  fake.releaseNextCommit();
  await idlePromise;
  assert.strictEqual(resolutionState, "resolved");
  assert.strictEqual(fake.shared.record.publication, VERSION_B);
  assert.strictEqual(controller.view.element.hidden, false, "rendering begins only after transaction completion");
}

async function testYearZeroPersistedBaselinesReseedWithoutSyntheticActivity() {
  const fixtures = fixtureSnapshots();
  for (const field of ["scrapedAt", "acknowledgedAt"]) {
    for (const timestamp of ["0000-01-01T00:00:00Z", "0000-02-29T23:59:59.123456789Z"]) {
      const record = { ...compactSnapshot(fixtures.baseline, NOW_MS - HOUR_MS), [field]: timestamp };
      const fake = createFakeIndexedDb({ record });
      const store = createIndexedDbBaselineStore(fake.indexedDb);
      const outcomes = [];
      const storage = {
        acknowledge(nextSnapshot, acknowledgedAtMs) {
          return store.acknowledge(nextSnapshot, acknowledgedAtMs).then((outcome) => {
            outcomes.push(outcome);
            return outcome;
          });
        },
        close() { store.close(); },
      };
      const documentObject = new FakeDocument("visible");
      const originalFocus = documentObject.activeElement;
      const app = createFakeApp(fixtures.initial);
      const errors = [];
      const controller = createSinceAwayController({ app, document: documentObject, storage,
        now: () => NOW_MS, logger: { error: (...args) => errors.push(args) } });
      try {
        await fake.waitForPrepared();
        assert.strictEqual(controller.view.element.hidden, true, "recovery cannot render before commit");
        assert.strictEqual(fake.shared.record.publication, VERSION_A);
        fake.releaseNextCommit();
        await controller.whenIdle();
        assert.strictEqual(outcomes.length, 1);
        assert.deepStrictEqual(outcomes[0], { kind: "seed", write: true, prior: null },
          `${field} with ${timestamp} reseeds instead of comparing invalid private history`);
        assert.deepStrictEqual(fake.shared.record, compactSnapshot(fixtures.initial, NOW_MS));
        assert.strictEqual(controller.view.element.hidden, true, "invalid history creates no catch-up briefing");
        assert.strictEqual(findByClass(controller.view.element, "since-away-movers-list"), null,
          "invalid history cannot create a synthetic mover list");
        assert.strictEqual(documentObject.activeElement, originalFocus);
        assert.strictEqual(app.viewCalls.length, 0, "calendar recovery leaves the core deal view intact");
        assert.deepStrictEqual(errors, []);
      } finally {
        controller.disable();
      }
      assert.ok(fake.shared.connections.every((connection) => connection.closed));
    }
  }
}

async function testSameVersionAcknowledgementRefreshesAge() {
  const fixtures = fixtureSnapshots();
  const day0 = Date.parse("2026-08-01T12:00:00.000Z");
  const day2 = day0 + 48 * HOUR_MS;
  const day4 = day0 + 96 * HOUR_MS;
  const fake = createFakeIndexedDb();
  const storage = createIndexedDbBaselineStore(fake.indexedDb);

  const seedPromise = storage.acknowledge(fixtures.baseline, day0);
  await fake.waitForPrepared();
  fake.releaseNextCommit();
  assert.strictEqual((await seedPromise).kind, "seed");
  assert.strictEqual(fake.shared.record.acknowledgedAt, new Date(day0).toISOString());

  const documentObject = new FakeDocument("visible");
  const app = createFakeApp(fixtures.baseline);
  let clock = day2;
  const controller = createSinceAwayController({
    app,
    document: documentObject,
    storage,
    now: () => clock,
  });
  let sameVersionState = "pending";
  const day2Idle = controller.whenIdle().then(() => {
    sameVersionState = "resolved";
  });
  await fake.waitForPrepared();
  assert.strictEqual(controller.view.element.hidden, true);
  assert.strictEqual(fake.shared.record.acknowledgedAt, new Date(day0).toISOString());
  fake.releaseNextWriteSuccess();
  await Promise.resolve();
  assert.strictEqual(
    sameVersionState,
    "pending",
    "same-version acknowledgement remains pending after put success and before transaction completion",
  );
  assert.strictEqual(fake.shared.record.acknowledgedAt, new Date(day0).toISOString());
  fake.releaseNextCommit();
  await day2Idle;
  assert.strictEqual(sameVersionState, "resolved");
  assert.strictEqual(fake.shared.record.acknowledgedAt, new Date(day2).toISOString());
  assert.strictEqual(controller.view.element.hidden, true, "same-version refresh does not render a briefing");

  documentObject.setVisibility("hidden");
  await fake.waitForPrepared();
  fake.releaseNextCommit();
  await controller.whenIdle();
  clock = day4;
  app.emitSnapshot(fixtures.initial);
  documentObject.setVisibility("visible");
  const day4Idle = controller.whenIdle();
  await fake.waitForPrepared();
  assert.strictEqual(controller.view.element.hidden, true);
  fake.releaseNextCommit();
  await day4Idle;
  assert.strictEqual(
    controller.view.element.hidden,
    false,
    "day-four return compares against the same-version acknowledgement seen on day two",
  );
  assert.match(findByClass(controller.view.element, "since-away-summary").textContent, /new 1/);
}

async function testIndexedDbAtomicOrderingAndFailures() {
  const fixtures = fixtureSnapshots();
  const newerFirst = await runCompetingTransactionOrder(fixtures.poll, fixtures.initial);
  assert.strictEqual(newerFirst.firstResult.kind, "advance");
  assert.strictEqual(newerFirst.secondResult.kind, "older");

  const olderFirst = await runCompetingTransactionOrder(fixtures.initial, fixtures.poll);
  assert.strictEqual(olderFirst.firstResult.kind, "advance");
  assert.strictEqual(olderFirst.secondResult.kind, "advance");

  const initialRecord = compactSnapshot(fixtures.baseline, NOW_MS - HOUR_MS);
  const abortFake = createFakeIndexedDb({ record: initialRecord });
  const abortStore = createIndexedDbBaselineStore(abortFake.indexedDb);
  const abortPromise = abortStore.acknowledge(fixtures.hiddenLatest, NOW_MS);
  await abortFake.waitForPrepared();
  assert.strictEqual(abortFake.shared.record.publication, VERSION_A);
  abortFake.releaseNextWriteSuccess();
  abortFake.releaseNextAbort();
  await assert.rejects(abortPromise, /aborted/i);
  assert.strictEqual(abortFake.shared.record.publication, VERSION_A, "an aborted write never changes the baseline");

  const writeFake = createFakeIndexedDb({ record: initialRecord });
  const writeStore = createIndexedDbBaselineStore(writeFake.indexedDb);
  const writePromise = writeStore.acknowledge(fixtures.hiddenLatest, NOW_MS);
  await writeFake.waitForPrepared();
  writeFake.releaseNextWriteFailure();
  await assert.rejects(writePromise, /aborted/i);
  assert.strictEqual(writeFake.shared.record.publication, VERSION_A, "a failed put never commits");

  const readFake = createFakeIndexedDb({ record: initialRecord });
  readFake.failNextRead();
  const readStore = createIndexedDbBaselineStore(readFake.indexedDb);
  const readPromise = readStore.acknowledge(fixtures.hiddenLatest, NOW_MS);
  await readFake.waitForPrepared();
  readFake.releaseNextCommit();
  await assert.rejects(readPromise, /aborted/i);
  assert.strictEqual(readFake.shared.record.publication, VERSION_A);

  for (const impossibleRecord of [
    { ...initialRecord, scrapedAt: "2026-02-31T00:00:00Z" },
    { ...initialRecord, acknowledgedAt: "2026-04-31T00:00:00Z" },
  ]) {
    const corruptFake = createFakeIndexedDb({ record: impossibleRecord });
    const corruptStore = createIndexedDbBaselineStore(corruptFake.indexedDb);
    const corruptPromise = corruptStore.acknowledge(fixtures.initial, NOW_MS);
    await corruptFake.waitForPrepared();
    corruptFake.releaseNextCommit();
    const corruptResult = await corruptPromise;
    assert.strictEqual(corruptResult.kind, "seed");
    assert.strictEqual(corruptFake.shared.record.publication, VERSION_B);
  }

  let versionChangeError = null;
  const versionFake = createFakeIndexedDb();
  const versionStore = createIndexedDbBaselineStore(versionFake.indexedDb, {
    onFatal: (error) => { versionChangeError = error; },
  });
  const versionPromise = versionStore.acknowledge(fixtures.initial, NOW_MS);
  await versionFake.waitForPrepared();
  versionFake.releaseNextCommit();
  await versionPromise;
  versionFake.triggerVersionChange();
  assert.match(versionChangeError.message, /changed version/i);

  const blocked = createIndexedDbBaselineStore(createFakeIndexedDb({ blocked: true }).indexedDb);
  await assert.rejects(() => blocked.acknowledge(fixtures.initial, NOW_MS), /blocked/i);
  const openError = createIndexedDbBaselineStore(createFakeIndexedDb({ openError: true }).indexedDb);
  await assert.rejects(() => openError.acknowledge(fixtures.initial, NOW_MS), /opened/i);
  const securityError = createIndexedDbBaselineStore(createFakeIndexedDb({ throwOnOpen: true }).indexedDb);
  await assert.rejects(() => securityError.acknowledge(fixtures.initial, NOW_MS), /opened/i);
  assert.throws(() => createIndexedDbBaselineStore(null), /unavailable/i);
}

function testInstallContainsIndexedDbAccessorFailure() {
  const documentObject = new FakeDocument("visible");
  const app = createFakeApp(fixtureSnapshots().initial);
  const ticket = documentObject.createElement("article");
  ticket.textContent = "Existing core deal";
  documentObject.dealsList.appendChild(ticket);
  const errors = [];
  const denied = new Error("IndexedDB accessor denied.");
  let reads = 0;
  const root = {
    document: documentObject,
    DealsVelocityApp: app,
    console: { error: (...args) => errors.push(args) },
  };
  Object.defineProperty(root, "indexedDB", {
    get() { reads += 1; throw denied; },
  });
  const { install } = require("../public/features/since-you-were-away.js");
  assert.strictEqual(install(root), null, "unavailable storage remains an optional startup failure");
  assert.strictEqual(reads, 1);
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(errors[0][1], denied);
  assert.strictEqual(documentObject.dealsList.children[0] === ticket, true, "the existing core ticket stays in place");
  assert.strictEqual(documentObject.dealsList.hidden, false);
  assert.strictEqual(documentObject.getElementById("since-away-briefing"), null);
  assert.deepStrictEqual(app.viewCalls, []);
  assert.deepStrictEqual(app.clearCalls, []);
}

async function testInstallAssetsAndNoRequestSurface() {
  const documentObject = new FakeDocument("visible");
  const app = createFakeApp(null);
  const fake = createFakeIndexedDb();
  const errors = [];
  const { install } = require("../public/features/since-you-were-away.js");
  const root = {
    document: documentObject,
    DealsVelocityApp: app,
    console: { error: (...args) => errors.push(args) },
  };
  let indexedDbReads = 0;
  Object.defineProperty(root, "indexedDB", {
    get() { indexedDbReads += 1; return fake.indexedDb; },
  });
  const controller = install(root);
  assert.ok(controller);
  assert.strictEqual(indexedDbReads, 1, "storage capability detection and setup reuse the same accessor value");
  const stylesheet = documentObject.querySelector('link[data-since-away-style="true"]');
  assert.strictEqual(stylesheet.href, "/features/since-you-were-away.css");
  assert.strictEqual(stylesheet.rel, "stylesheet");
  assert.strictEqual(documentObject.head.children.length, 1, "the stylesheet is injected once");
  assert.strictEqual(install({
    document: documentObject,
    DealsVelocityApp: app,
    indexedDB: fake.indexedDb,
    console: { error: (...args) => errors.push(args) },
  }), null);
  assert.strictEqual(documentObject.head.children.length, 1);
  assert.strictEqual(errors.length, 0);

  const source = fs.readFileSync(
    path.resolve(__dirname, "../public/features/since-you-were-away.js"),
    "utf8",
  );
  const css = fs.readFileSync(
    path.resolve(__dirname, "../public/features/since-you-were-away.css"),
    "utf8",
  );
  assert.doesNotMatch(source, /localStorage|fetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket/);
  assert.match(source, /Since You Were Away/);
  assert.match(source, /left the frontpage/);
  assert.doesNotMatch(source, /expired/i);
  assert.match(css, /@media \(max-width: 39\.99rem\)/);
  assert.match(css, /a\.since-away-mover-title:hover/);
  assert.match(css, /a\.since-away-mover-title:focus-visible/);
  assert.match(css, /\.tv-display \.since-away/);
  assert.match(css, /prefers-reduced-motion/);
  controller.disable();
}

async function main() {
  testPureComparisonContract();
  testBlankMoverTitlesUseVisibleFallback();
  testExactSeventyTwoHourBoundary();
  testStrictRecordValidation();
  testCalendarExactUtcValidation();
  testBaselineYearBoundsRejectZeroAndPreserveLegalCalendars();
  testSubMillisecondSnapshotOrdering();
  testExactExtremeVoteGains();
  testOrderingAndInputBounds();
  testExactSerializedByteBoundary();
  testTruthfulSummaryCopy();
  await testControllerVisibilityViewsAndDismissal();
  await testHiddenThresholdEditReseedsWithoutPhantomCooling();
  await testVisibleSameVersionThresholdEditClearsPriorBriefing();
  await testBriefingFocusSurvivesHiddenAndReplacedControls();
  await testExtremeGainDisplayStaysExact();
  await testHiddenFirstUseAndFailureIsolation();
  await testSuspendedPollingCatchUpAfterVisibilityReturn();
  await testVisibilityReturnCutoffPreservesSubMillisecondPrecision();
  await testUnchangedVisibleVisitRefreshesAtDeparture();
  await testStaleReturnReseedsAndRemovesPriorBriefing();
  await testIndexedDbCommitPrecedesControllerRender();
  await testYearZeroPersistedBaselinesReseedWithoutSyntheticActivity();
  await testSameVersionAcknowledgementRefreshesAge();
  await testIndexedDbAtomicOrderingAndFailures();
  testInstallContainsIndexedDbAccessorFailure();
  await testInstallAssetsAndNoRequestSurface();
  console.log("since you were away tests passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
