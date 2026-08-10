const assert = require("assert");
const fs = require("fs");
const path = require("path");

const FEATURE_PATH = path.resolve(__dirname, "../public/features/momentum-story.js");
const CSS_PATH = path.resolve(__dirname, "../public/features/momentum-story.css");
const momentum = require(FEATURE_PATH);


class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName).toLowerCase();
    this.attributes = Object.create(null);
    this.children = [];
    this.parentNode = null;
    this.textContent = "";
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child, reference) {
    child.parentNode = this;
    const index = reference === null ? -1 : this.children.indexOf(reference);
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.children.indexOf(this);
    return this.parentNode.children[index + 1] || null;
  }

  _hasClass(className) {
    return String(this.getAttribute("class") || "").split(/\s+/).includes(className);
  }

  _matches(selector) {
    if (selector === ".ticket-rate-row") return this._hasClass("ticket-rate-row");
    if (selector === ".momentum-story") return this._hasClass("momentum-story");
    if (selector === "article.ticket[data-thread-id]") {
      return this.tagName === "article" && this._hasClass("ticket") && this.getAttribute("data-thread-id") !== null;
    }
    return false;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  querySelectorAll(selector) {
    const matches = [];
    function visit(element) {
      if (element._matches(selector)) matches.push(element);
      element.children.forEach(visit);
    }
    this.children.forEach(visit);
    return matches;
  }
}


class FakeDocument {
  constructor(grid) {
    this.grid = grid;
    this.head = new FakeElement("head");
  }

  createElement(tagName) {
    return new FakeElement(tagName);
  }

  createElementNS(_namespace, tagName) {
    return new FakeElement(tagName);
  }

  querySelector(selector) {
    return selector === "#deals-list" ? this.grid : null;
  }

  getElementById(id) {
    function find(element) {
      if (element.getAttribute("id") === id) return element;
      for (const child of element.children) {
        const match = find(child);
        if (match) return match;
      }
      return null;
    }
    return find(this.head) || find(this.grid);
  }
}


function descendants(element, tagName) {
  const matches = [];
  function visit(child) {
    if (!tagName || child.tagName === tagName) matches.push(child);
    child.children.forEach(visit);
  }
  element.children.forEach(visit);
  return matches;
}


function ticket(threadId) {
  const article = new FakeElement("article");
  article.setAttribute("class", "ticket");
  article.setAttribute("data-thread-id", threadId);
  const foot = new FakeElement("div");
  foot.setAttribute("class", "ticket-foot");
  const meta = new FakeElement("div");
  meta.setAttribute("class", "ticket-meta-row");
  const rate = new FakeElement("div");
  rate.setAttribute("class", "ticket-rate-row");
  foot.appendChild(meta);
  foot.appendChild(rate);
  article.appendChild(foot);
  return article;
}


function deal(threadId, votes, series) {
  return {
    thread_id: threadId,
    votes,
    momentum_story: { sparkline_votes: series },
  };
}


function descriptor(version, deals) {
  return { version, scrapedAt: "2026-08-01T08:00:00Z", deals };
}


function testLocalValidationAndGeometry() {
  const validSeries = [0, 10, null, 5, null, null, null, null, null, null, null, null, null, null, null, 15];
  assert.deepStrictEqual(momentum.readSparklineVotes(deal("1", 15, validSeries)), validSeries);

  const malformed = [
    { thread_id: "1", votes: 15 },
    { thread_id: "1", votes: 15, momentum_story: null },
    { thread_id: "1", votes: 15, momentum_story: { sparkline_votes: validSeries, extra: true } },
    deal("1", 15, validSeries.slice(1)),
    deal("1", 15, validSeries.map((value, index) => index === 2 ? "missing" : value)),
    deal("1", 15, validSeries.map((value, index) => index === 2 ? 1.5 : value)),
    deal("1", 15, validSeries.map((value, index) => index === 2 ? Number.MAX_SAFE_INTEGER + 1 : value)),
    deal("1", 14, validSeries),
  ];
  malformed.forEach((item) => assert.strictEqual(momentum.readSparklineVotes(item), null));

  const model = momentum.buildChartModel(validSeries);
  assert.deepStrictEqual(model.segments.map((segment) => segment.map((point) => point.index)), [
    [0, 1],
    [3],
    [15],
  ]);
  assert.strictEqual(model.points.length, 4);
  model.points.forEach((point) => {
    assert.ok(Number.isFinite(point.x));
    assert.ok(Number.isFinite(point.y));
  });

  const flat = momentum.buildChartModel([null, 5, 5, null, null, null, null, null, null, null, null, null, null, null, null, 5]);
  flat.points.forEach((point) => assert.strictEqual(point.y, 12));
  const extreme = momentum.buildChartModel([
    Number.MIN_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    Number.MIN_SAFE_INTEGER,
  ]);
  extreme.points.forEach((point) => {
    assert.ok(Number.isFinite(point.x));
    assert.ok(Number.isFinite(point.y));
  });
  assert.strictEqual(momentum.buildChartModel(Array(15).fill(null).concat(5)), null);
}


function testAccessibleTextFreeRenderingAndIdempotence() {
  const grid = new FakeElement("main");
  const firstTicket = ticket("1");
  const secondTicket = ticket("2");
  grid.appendChild(firstTicket);
  grid.appendChild(secondTicket);
  const document = new FakeDocument(grid);
  const firstSeries = [null, 8, 10, null, 13, null, null, null, null, null, null, null, null, null, null, 101];
  const secondSeries = [1, null, null, null, null, null, null, null, null, null, null, null, null, null, null, 2];
  const snapshot = descriptor("a".repeat(64), [
    deal("1", 101, firstSeries),
    deal("2", 2, secondSeries),
  ]);

  momentum.enhanceRenderedCards(grid, snapshot, document);
  momentum.enhanceRenderedCards(grid, snapshot, document);

  for (const item of [firstTicket, secondTicket]) {
    assert.strictEqual(item.querySelectorAll(".momentum-story").length, 1);
    const chart = item.querySelector(".momentum-story");
    assert.strictEqual(chart.tagName, "svg");
    assert.strictEqual(chart.getAttribute("role"), "img");
    assert.strictEqual(chart.getAttribute("focusable"), "false");
    assert.strictEqual(chart.getAttribute("tabindex"), null);
    assert.strictEqual(descendants(chart, "text").length, 0, "the SVG must not add visible text");
    assert.ok(descendants(chart, "circle").length >= 2, "every observed sample remains visible");
    descendants(chart, "path").forEach((pathElement) => {
      assert.doesNotMatch(pathElement.getAttribute("d"), /NaN|Infinity/);
    });
    const foot = item.querySelector(".ticket-rate-row").parentNode;
    assert.strictEqual(foot.children[2], chart, "the chart sits immediately below the tally-delta row");
  }

  const firstChart = firstTicket.querySelector(".momentum-story");
  const firstTitle = descendants(firstChart, "title")[0];
  assert.strictEqual(
    firstTitle.textContent,
    "Vote history over up to 8 hours, from 8 to 101 votes, 4 of 16 intervals observed.",
  );
  assert.strictEqual(firstChart.getAttribute("aria-labelledby"), firstTitle.getAttribute("id"));
  const secondTitle = descendants(secondTicket.querySelector(".momentum-story"), "title")[0];
  assert.notStrictEqual(firstTitle.getAttribute("id"), secondTitle.getAttribute("id"));

  const updatedSeries = firstSeries.slice();
  updatedSeries[15] = 105;
  momentum.enhanceRenderedCards(
    grid,
    descriptor("b".repeat(64), [deal("1", 105, updatedSeries), deal("2", 2, secondSeries)]),
    document,
  );
  assert.strictEqual(firstTicket.querySelectorAll(".momentum-story").length, 1);
  assert.match(descendants(firstTicket.querySelector(".momentum-story"), "title")[0].textContent, /to 105 votes/);

  momentum.enhanceRenderedCards(
    grid,
    descriptor("c".repeat(64), [deal("1", 105, Array(15).fill(null).concat(105))]),
    document,
  );
  assert.strictEqual(firstTicket.querySelector(".momentum-story"), null);
  assert.strictEqual(secondTicket.querySelector(".momentum-story"), null);
}


function testInstallTracksCoreRerendersWithoutRequests() {
  const grid = new FakeElement("main");
  grid.appendChild(ticket("1"));
  const document = new FakeDocument(grid);
  const observers = [];
  const subscriptions = [];
  let fetchCalls = 0;

  function FakeMutationObserver(callback) {
    this.callback = callback;
    this.observe = (target, options) => {
      this.target = target;
      this.options = options;
    };
    observers.push(this);
  }

  const root = {
    document,
    MutationObserver: FakeMutationObserver,
    fetch() {
      fetchCalls += 1;
      throw new Error("Momentum must not fetch");
    },
    console: { error() {} },
    DealsVelocityApp: {
      subscribeSnapshots(listener) {
        subscriptions.push(listener);
        return function unsubscribe() {};
      },
      getCurrentSnapshot() {
        return null;
      },
    },
  };

  const installed = momentum.install(root);
  assert.strictEqual(installed.installed, true);
  assert.strictEqual(subscriptions.length, 1);
  assert.strictEqual(observers.length, 1);
  assert.strictEqual(observers[0].target, grid);
  assert.deepStrictEqual(observers[0].options, { childList: true, subtree: true });
  assert.strictEqual(document.head.children.length, 1);
  assert.strictEqual(document.head.children[0].getAttribute("rel"), "stylesheet");
  assert.strictEqual(document.head.children[0].getAttribute("href"), "/features/momentum-story.css");

  const series = [1, 2, null, null, null, null, null, null, null, null, null, null, null, null, null, 5];
  subscriptions[0](descriptor("d".repeat(64), [deal("1", 5, series)]));
  assert.ok(grid.children[0].querySelector(".momentum-story"));

  for (const journey of ["search", "sort", "pagination", "posted window", "external view"]) {
    const replacement = ticket("1");
    grid.children = [replacement];
    replacement.parentNode = grid;
    observers[0].callback([{ type: "childList", journey }]);
    assert.strictEqual(replacement.querySelectorAll(".momentum-story").length, 1, `${journey} rerender`);
  }
  assert.strictEqual(fetchCalls, 0);
}


function testStaticAssetsRemainCompactAndNoninteractive() {
  const source = fs.readFileSync(FEATURE_PATH, "utf8");
  const css = fs.readFileSync(CSS_PATH, "utf8");
  assert.ok(!source.includes("fetch("));
  assert.ok(!source.includes("XMLHttpRequest"));
  assert.ok(!source.includes("localStorage"));
  assert.ok(!source.includes("?."));
  assert.ok(!source.includes("??"));
  assert.ok(!/\d_\d/.test(source));
  assert.ok(!/<text\b/i.test(source));
  assert.ok(!/animation\s*:/i.test(css));
  assert.match(css, /height:\s*1rem/);
  assert.match(css, /forced-colors:\s*active/);
}


testLocalValidationAndGeometry();
testAccessibleTextFreeRenderingAndIdempotence();
testInstallTracksCoreRerendersWithoutRequests();
testStaticAssetsRemainCompactAndNoninteractive();
console.log("Momentum Story tests passed");
