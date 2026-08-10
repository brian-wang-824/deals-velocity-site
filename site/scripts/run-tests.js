const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

function compareNames(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function discoverTestFiles(testsDirectory) {
  return fs.readdirSync(testsDirectory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.test\.(?:js|mjs)$/.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareNames)
    .map((fileName) => path.join(testsDirectory, fileName));
}

function runTests(options = {}) {
  const testsDirectory = options.testsDirectory || path.resolve(__dirname, "../tests");
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const testFiles = discoverTestFiles(testsDirectory);

  for (const testFile of testFiles) {
    const result = spawnSyncImpl(process.execPath, [testFile], { stdio: "inherit" });
    if (result && result.error) throw result.error;
    if (!result || typeof result.status !== "number") return 1;
    if (result.status !== 0) return result.status;
  }

  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = runTests();
  } catch (error) {
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  }
}

module.exports = { discoverTestFiles, runTests };
