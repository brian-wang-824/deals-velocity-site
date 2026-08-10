const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { discoverTestFiles, runTests } = require("../scripts/run-tests.js");

function writeFile(root, relativePath) {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "// fixture\n");
}

function createDiscoveryFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deals-velocity-test-runner-"));
  writeFile(root, "zeta.test.mjs");
  writeFile(root, "alpha.test.js");
  writeFile(root, "ignored.js");
  writeFile(root, "ignored.test.ts");
  writeFile(root, "nested/nested.test.js");
  fs.mkdirSync(path.join(root, "directory.test.js"));
  return root;
}

function testDiscoveryIsSortedAndTopLevelOnly() {
  const root = createDiscoveryFixture();

  try {
    assert.deepStrictEqual(discoverTestFiles(root), [
      path.join(root, "alpha.test.js"),
      path.join(root, "zeta.test.mjs"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testRunnerUsesSeparateInheritedProcesses() {
  const root = createDiscoveryFixture();
  const calls = [];

  try {
    const exitCode = runTests({
      testsDirectory: root,
      spawnSyncImpl(command, args, options) {
        calls.push({ command, args, options });
        return { status: 0 };
      },
    });

    assert.strictEqual(exitCode, 0);
    assert.deepStrictEqual(calls.map((call) => call.command), [process.execPath, process.execPath]);
    assert.deepStrictEqual(calls.map((call) => call.args), [
      [path.join(root, "alpha.test.js")],
      [path.join(root, "zeta.test.mjs")],
    ]);
    assert.deepStrictEqual(calls.map((call) => call.options), [
      { stdio: "inherit" },
      { stdio: "inherit" },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testRunnerStopsAndReturnsFirstFailure() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deals-velocity-test-runner-failure-"));
  const calls = [];
  const statuses = [0, 7, 0];

  try {
    writeFile(root, "alpha.test.js");
    writeFile(root, "beta.test.mjs");
    writeFile(root, "gamma.test.js");

    const exitCode = runTests({
      testsDirectory: root,
      spawnSyncImpl(_command, args) {
        calls.push(args[0]);
        return { status: statuses[calls.length - 1] };
      },
    });

    assert.strictEqual(exitCode, 7);
    assert.deepStrictEqual(calls, [
      path.join(root, "alpha.test.js"),
      path.join(root, "beta.test.mjs"),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testEmptyDirectorySucceeds() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deals-velocity-test-runner-empty-"));

  try {
    assert.deepStrictEqual(discoverTestFiles(root), []);
    assert.strictEqual(runTests({ testsDirectory: root }), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

testDiscoveryIsSortedAndTopLevelOnly();
testRunnerUsesSeparateInheritedProcesses();
testRunnerStopsAndReturnsFirstFailure();
testEmptyDirectorySucceeds();
console.log("test runner tests passed");
