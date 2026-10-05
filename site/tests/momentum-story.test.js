const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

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


function assertCurveDoesNotOvershoot(pathData) {
  const number = "(-?\\d+(?:\\.\\d+)?)";
  const start = pathData.match(new RegExp("^M " + number + " " + number));
  assert.ok(start, "the curve starts with a finite move command");
  let previousY = Number(start[2]);
  const cubic = new RegExp(
    "C " + number + " " + number
      + " " + number + " " + number
      + " " + number + " " + number,
    "g",
  );
  let match;
  let count = 0;
  while ((match = cubic.exec(pathData)) !== null) {
    const firstControlY = Number(match[2]);
    const secondControlY = Number(match[4]);
    const endY = Number(match[6]);
    const minimum = Math.min(previousY, endY) - 0.01;
    const maximum = Math.max(previousY, endY) + 0.01;
    assert.ok(firstControlY >= minimum && firstControlY <= maximum);
    assert.ok(secondControlY >= minimum && secondControlY <= maximum);
    previousY = endY;
    count += 1;
  }
  assert.ok(count > 0, "the trend uses at least one cubic segment");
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
  const rateLabel = new FakeElement("span");
  rateLabel.setAttribute("class", "ticket-rate");
  rate.appendChild(rateLabel);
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


function paddedSeries(values) {
  return values.concat(Array(16 - values.length).fill(null));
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

  const risingSeries = paddedSeries([10, 11, 13, 16]);
  const flatSeries = paddedSeries([10, 11, 12, 13]);
  const sharedScale = momentum.buildSharedScale([risingSeries, flatSeries]);
  const rising = momentum.buildChartModel(risingSeries, sharedScale);
  assert.deepStrictEqual(rising.intervals.map((interval) => interval.change), [1, 2, 3]);
  assert.deepStrictEqual(rising.segments.map((segment) => segment.map((interval) => interval.index)), [[1, 2, 3]]);
  assert.ok(rising.intervals[0].y > rising.intervals[1].y);
  assert.ok(rising.intervals[1].y > rising.intervals[2].y, "accelerating gains rise visually");
  rising.intervals.forEach((interval, index) => {
    assert.ok(Number.isFinite(interval.x));
    assert.ok(Number.isFinite(interval.y));
    if (index > 0) assert.ok(rising.intervals[index - 1].x < interval.x);
  });
  assert.ok(rising.intervals[0].x < 10, "the first usable interval reaches the left plot edge");
  assert.ok(rising.intervals[2].x > 150, "the latest interval reaches the right plot edge");

  const recentRising = momentum.buildChartModel(Array(12).fill(null).concat([10, 11, 13, 16]));
  assert.ok(recentRising.intervals[0].x < 10, "leading null buckets do not compress a short trend");
  assert.ok(recentRising.intervals[2].x > 150, "short recent trends use the available width");

  const flat = momentum.buildChartModel(flatSeries, sharedScale);
  flat.intervals.forEach((interval) => assert.strictEqual(interval.y, flat.intervals[0].y));
  assert.strictEqual(
    rising.intervals[0].y,
    flat.intervals[0].y,
    "equal gains use the same shared vertical position across cards",
  );
  const slowing = momentum.buildChartModel(paddedSeries([10, 13, 15, 16]));
  assert.strictEqual(flat.latestChange, 1);
  assert.strictEqual(slowing.latestChange, 1, "steady and slowing stories can share the same latest tally change");
  assert.ok(slowing.intervals[0].y < slowing.intervals[1].y);
  assert.ok(slowing.intervals[1].y < slowing.intervals[2].y, "slowing gains fall visually");

  const liveDifferentSeries = [
    paddedSeries([30, 29, 32, 35]),
    paddedSeries([20, 21, 24, 25]),
  ];
  const liveScale = momentum.buildSharedScale(liveDifferentSeries);
  assert.strictEqual(liveScale.positive, 5, "common one-to-five tally gains retain vertical resolution");
  const liveDeclineThenFlat = momentum.buildChartModel(liveDifferentSeries[0], liveScale);
  const liveRiseThenFall = momentum.buildChartModel(liveDifferentSeries[1], liveScale);
  assert.ok(liveDeclineThenFlat.intervals[0].y > liveDeclineThenFlat.baselineY);
  assert.ok(liveDeclineThenFlat.intervals[1].y > 4, "a +3 gain is not clipped to the chart ceiling");
  assert.notDeepStrictEqual(
    liveDeclineThenFlat.intervals.map((interval) => interval.y),
    liveRiseThenFall.intervals.map((interval) => interval.y),
    "production-like -1,3,3 and 1,3,1 histories remain visually distinct",
  );

  const gapped = momentum.buildChartModel(paddedSeries([10, 11, null, 20, 22]));
  assert.deepStrictEqual(gapped.segments.map((segment) => segment.map((interval) => interval.index)), [[1], [4]]);
  assert.deepStrictEqual(gapped.intervals.map((interval) => interval.change), [1, 2]);

  const corrected = momentum.buildChartModel(paddedSeries([10, 8, 8, 9]));
  assert.deepStrictEqual(corrected.intervals.map((interval) => interval.change), [-2, 0, 1]);
  assert.ok(corrected.intervals[0].y > corrected.baselineY, "downward source corrections remain below zero");
  assert.strictEqual(corrected.intervals[1].y, corrected.baselineY);
  assert.ok(corrected.intervals[2].y < corrected.baselineY);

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
  extreme.intervals.forEach((interval) => {
    assert.ok(Number.isFinite(interval.x));
    assert.ok(Number.isFinite(interval.y));
  });
  assert.strictEqual(momentum.buildChartModel(Array(15).fill(null).concat(5)), null);
  assert.strictEqual(
    momentum.buildChartModel([1].concat(Array(14).fill(null), 5)),
    null,
    "nonadjacent cumulative observations never imply an interval gain",
  );
}


function testAccessibleTextFreeRenderingAndIdempotence() {
  const grid = new FakeElement("main");
  const firstTicket = ticket("1");
  const secondTicket = ticket("2");
  grid.appendChild(firstTicket);
  grid.appendChild(secondTicket);
  const document = new FakeDocument(grid);
  const firstSeries = Array(12).fill(null).concat([95, 96, 98, 101]);
  const secondSeries = Array(13).fill(null).concat([0, 1, 2]);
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
    assert.strictEqual(descendants(chart, "circle").length, 2, "only the segment endpoints punctuate the curve");
    assert.strictEqual(descendants(chart, "line").length, 1, "the baseline is the only guide line");
    descendants(chart, "path").forEach((pathElement) => {
      assert.doesNotMatch(pathElement.getAttribute("d"), /NaN|Infinity/);
    });
    const classes = descendants(chart, "path").map((pathElement) => pathElement.getAttribute("class"));
    assert.ok(classes.includes("momentum-story-area"), "the chart includes a subtle curved area");
    assert.ok(classes.includes("momentum-story-line"), "the chart includes a smooth outline");
    const line = descendants(chart, "path").find((pathElement) => pathElement.getAttribute("class") === "momentum-story-line");
    assert.match(line.getAttribute("d"), /\bC\b/);
    assert.doesNotMatch(line.getAttribute("d"), /\b[HV]\b/, "the cadence outline no longer uses stair steps");
    assertCurveDoesNotOvershoot(line.getAttribute("d"));
    const rateRow = item.querySelector(".ticket-rate-row");
    assert.strictEqual(chart.parentNode, rateRow, "the chart and tally delta share one footer module");
    assert.strictEqual(rateRow.children[1], chart, "the chart follows the tally delta within that module");
  }

  const firstChart = firstTicket.querySelector(".momentum-story");
  const firstTitle = descendants(firstChart, "title")[0];
  assert.strictEqual(
    firstTitle.textContent,
    "Vote gain cadence over up to 8 hours: total votes moved from 95 to 101; most recent observed interval changed by +3 tallies; 3 of 15 intervals observed.",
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
  assert.match(descendants(firstTicket.querySelector(".momentum-story"), "title")[0].textContent, /from 95 to 105/);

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

  const series = Array(13).fill(null).concat([1, 2, 5]);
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


function testExtremeIntervalTitlesStayExact() {
  const maximum = Number.MAX_SAFE_INTEGER;
  const cases = [
    [-maximum + 1, maximum, "+18014398509481981"],
    [maximum, -maximum + 1, "-18014398509481981"],
    [-maximum, maximum, "+18014398509481982"],
    [0, maximum, "+9007199254740991"],
  ];
  for (const [previous, current, label] of cases) {
    const series = Array(14).fill(null).concat([previous, current]);
    const model = momentum.buildChartModel(series);
    assert.ok(model, "valid extreme cumulative tallies retain their chart");
    assert.ok(momentum.accessibleTitle(model).includes("changed by " + label + " tallies"),
      "the accessible interval gain must not round a safe pair's exact difference");
    const grid = new FakeElement("main");
    grid.appendChild(ticket("extreme"));
    momentum.enhanceRenderedCards(grid, descriptor("e".repeat(64), [deal("extreme", current, series)]), new FakeDocument(grid));
    const chart = grid.children[0].querySelector(".momentum-story");
    assert.ok(chart);
    assert.ok(descendants(chart, "title")[0].textContent.includes(label + " tallies"));
    descendants(chart, "path").forEach((element) => assert.doesNotMatch(element.getAttribute("d"), /NaN|Infinity/));
  }

  const context = { module: { exports: {} }, BigInt: undefined };
  vm.runInNewContext(fs.readFileSync(FEATURE_PATH, "utf8"), context);
  const legacy = context.module.exports;
  const legacySeries = Array(14).fill(null).concat([-maximum + 1, maximum]);
  assert.match(legacy.accessibleTitle(legacy.buildChartModel(legacySeries)), /changed by about \+18014398509481980 tallies/,
    "a browser without exact large-integer arithmetic describes the plotted difference as approximate");
  assert.doesNotMatch(legacy.accessibleTitle(legacy.buildChartModel(Array(14).fill(null).concat([1, 2]))), /about/,
    "ordinary interval gains remain exact in legacy browsers");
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
  assert.match(css, /height:\s*3\.25rem/);
  assert.match(css, /\.momentum-story-area\s*\{/);
  assert.match(css, /stroke-linecap:\s*round/);
  assert.doesNotMatch(css, /\.momentum-story-guide\s*\{/);
  assert.match(css, /forced-colors:\s*active/);
}


testLocalValidationAndGeometry();
testAccessibleTextFreeRenderingAndIdempotence();
testInstallTracksCoreRerendersWithoutRequests();
testExtremeIntervalTitlesStayExact();
testStaticAssetsRemainCompactAndNoninteractive();
console.log("Momentum Story tests passed");
