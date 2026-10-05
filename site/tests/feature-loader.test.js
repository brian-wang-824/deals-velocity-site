const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const loaderSource = fs.readFileSync(
  path.resolve(__dirname, "../public/feature-loader.js"),
  "utf8",
);

function runLoader(manifest, failingEntries = new Set(), options = {}) {
  const appended = [];
  const completed = [];
  const errors = [];
  const scripts = [];
  const timers = [];
  const retired = {
    adoptNode(script) {
      if (options.adoptionFailure) throw new Error("Document adoption failed");
      script.ownerDocument = retired;
      return script;
    },
  };
  const context = {
    setTimeout(callback, delay) {
      const timer = { active: true, callback, delay };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { if (timer) timer.active = false; },
    console: {
      error(...args) {
        errors.push(args);
        if (options.consoleThrows) throw new Error("Diagnostic output unavailable");
      },
    },
    document: {
      createElement(tagName) {
        assert.strictEqual(tagName, "script");
        return { ownerDocument: context.document };
      },
      head: {
        appendChild(script) {
          appended.push(script.src);
          scripts.push({ script, onload: script.onload, onerror: script.onerror });
          if (options.stalledEntries && options.stalledEntries.has(script.src)) return;
          if (failingEntries.has(script.src)) {
            completed.push(`failed:${script.src}`);
            script.onerror({ type: "error" });
          } else {
            completed.push(`loaded:${script.src}`);
            script.onload();
          }
        },
      },
    },
  };
  if (!options.unavailableApis) {
    context.document.implementation = {
      createHTMLDocument() {
        if (options.creationFailure) throw new Error("Document creation failed");
        return options.unavailableAdoption ? {} : retired;
      },
    };
  }
  context.window = context;
  if (manifest !== undefined) {
    context.DEALS_VELOCITY_FEATURES = manifest;
  }

  vm.runInNewContext(loaderSource, context, { filename: "feature-loader.js" });
  return {
    appended, completed, errors, scripts, timers, retired, document: context.document,
    fireTimeout() {
      const active = timers.filter((timer) => timer.active);
      assert.strictEqual(active.length, 1, "only one feature deadline is active");
      active[0].active = false;
      active[0].callback();
    },
  };
}

function testEntriesLoadSequentiallyInDeterministicOrder() {
  const result = runLoader([
    "/features/zeta.js",
    "/features/fixture.test.js",
    "/features/feature.js.map",
    "/features/nested/hidden.js",
    "https://third-party.test/feature.js",
    "/features/failing.js",
    "/features/alpha.js",
    "/features/feature.css",
  ], new Set(["/features/failing.js"]));

  assert.deepStrictEqual(result.appended, [
    "/features/alpha.js",
    "/features/failing.js",
    "/features/zeta.js",
  ]);
  assert.deepStrictEqual(result.completed, [
    "loaded:/features/alpha.js",
    "failed:/features/failing.js",
    "loaded:/features/zeta.js",
  ]);
  assert.strictEqual(result.errors.length, 1);
  assert.match(String(result.errors[0][0]), /Failed to load feature/);
  assert.strictEqual(result.errors[0][1], "/features/failing.js");
}

function testMissingAndEmptyManifestsAreInert() {
  assert.deepStrictEqual(runLoader(undefined).appended, []);
  assert.deepStrictEqual(runLoader([]).appended, []);
  assert.deepStrictEqual(runLoader("/features/not-an-array.js").appended, []);
}

function testStalledFeatureIsRetiredBeforeFollowingFeaturesLoad() {
  const result = runLoader(["/features/a.js", "/features/b.js"], new Set(), {
    stalledEntries: new Set(["/features/a.js"]),
  });
  assert.deepStrictEqual(result.appended, ["/features/a.js"]);
  assert.strictEqual(result.timers[0].delay, 15000);
  result.fireTimeout();
  assert.deepStrictEqual(result.appended, ["/features/a.js", "/features/b.js"]);
  assert.strictEqual(result.scripts[0].script.ownerDocument, result.retired);
  assert.strictEqual(result.scripts[0].script.async, true, "manual progression avoids the native ordered queue");
  assert.strictEqual(result.errors.length, 1);
  assert.strictEqual(result.timers.some((timer) => timer.active), false, "settled loads clear all deadlines");
  result.scripts[0].onload();
  result.scripts[0].onerror(new Error("late error"));
  assert.strictEqual(result.appended.length, 2, "late events cannot restart progression");
  assert.strictEqual(result.errors.length, 1);
}

function testUnsafeRetirementKeepsOriginalCallbacksAndOrder() {
  for (const failure of ["unavailableApis", "unavailableAdoption", "creationFailure", "adoptionFailure"]) {
    const result = runLoader(["/features/a.js", "/features/b.js"], new Set(), {
      [failure]: true,
      stalledEntries: new Set(["/features/a.js"]),
    });
    result.fireTimeout();
    assert.deepStrictEqual(result.appended, ["/features/a.js"], `${failure} cannot safely skip the first script`);
    assert.strictEqual(result.scripts[0].script.ownerDocument, result.document);
    assert.strictEqual(typeof result.scripts[0].script.onload, "function");
    result.scripts[0].script.onload();
    assert.deepStrictEqual(result.appended, ["/features/a.js", "/features/b.js"], "normal completion still advances in order");
    assert.strictEqual(result.timers.some((timer) => timer.active), false);
  }
}

function testRepeatedFailuresProgressOnceAndClearDeadlines() {
  const result = runLoader(["/features/a.js", "/features/b.js", "/features/c.js"],
    new Set(["/features/a.js", "/features/b.js"]));
  assert.deepStrictEqual(result.completed, ["failed:/features/a.js", "failed:/features/b.js", "loaded:/features/c.js"]);
  assert.strictEqual(result.errors.length, 2);
  assert.strictEqual(result.timers.some((timer) => timer.active), false);
  result.scripts.forEach((entry) => { entry.onload(); entry.onerror(new Error("duplicate")); });
  assert.strictEqual(result.appended.length, 3);
  assert.strictEqual(result.errors.length, 2);
}

function testDiagnosticFailureCannotBlockFeatureProgression() {
  const failed = runLoader(["/features/a.js", "/features/b.js"],
    new Set(["/features/a.js"]), { consoleThrows: true });
  assert.deepStrictEqual(failed.completed, ["failed:/features/a.js", "loaded:/features/b.js"]);
  assert.strictEqual(failed.timers.some((timer) => timer.active), false);

  for (const adoptionFailure of [false, true]) {
    const stalled = runLoader(["/features/a.js", "/features/b.js"], new Set(), {
      consoleThrows: true,
      adoptionFailure,
      stalledEntries: new Set(["/features/a.js"]),
    });
    assert.doesNotThrow(() => stalled.fireTimeout());
    if (adoptionFailure) {
      assert.deepStrictEqual(stalled.appended, ["/features/a.js"]);
      assert.strictEqual(stalled.scripts[0].script.ownerDocument, stalled.document);
      stalled.scripts[0].script.onload();
    }
    assert.deepStrictEqual(stalled.appended, ["/features/a.js", "/features/b.js"]);
    assert.strictEqual(stalled.timers.some((timer) => timer.active), false);
  }
}

testEntriesLoadSequentiallyInDeterministicOrder();
testMissingAndEmptyManifestsAreInert();
testStalledFeatureIsRetiredBeforeFollowingFeaturesLoad();
testUnsafeRetirementKeepsOriginalCallbacksAndOrder();
testRepeatedFailuresProgressOnceAndClearDeadlines();
testDiagnosticFailureCannotBlockFeatureProgression();
console.log("feature loader tests passed");
