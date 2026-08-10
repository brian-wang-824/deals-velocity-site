const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const loaderSource = fs.readFileSync(
  path.resolve(__dirname, "../public/feature-loader.js"),
  "utf8",
);

function runLoader(manifest, failingEntries = new Set()) {
  const appended = [];
  const completed = [];
  const errors = [];
  const context = {
    console: {
      error(...args) {
        errors.push(args);
      },
    },
    document: {
      createElement(tagName) {
        assert.strictEqual(tagName, "script");
        return {};
      },
      head: {
        appendChild(script) {
          appended.push(script.src);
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
  context.window = context;
  if (manifest !== undefined) {
    context.DEALS_VELOCITY_FEATURES = manifest;
  }

  vm.runInNewContext(loaderSource, context, { filename: "feature-loader.js" });
  return { appended, completed, errors };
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

testEntriesLoadSequentiallyInDeterministicOrder();
testMissingAndEmptyManifestsAreInert();
console.log("feature loader tests passed");
