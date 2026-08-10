(function loadDealsVelocityFeatures() {
  var manifest = window.DEALS_VELOCITY_FEATURES;
  if (!Array.isArray(manifest)) return;

  var seen = Object.create(null);
  var entries = [];

  function isProductionEntry(entry) {
    if (typeof entry !== "string" || entry.indexOf("/features/") !== 0) return false;

    var fileName = entry.slice("/features/".length);
    if (!fileName || fileName.indexOf("/") !== -1 || fileName.indexOf("\\") !== -1) return false;
    if (fileName.indexOf("?") !== -1 || fileName.indexOf("#") !== -1) return false;
    if (fileName.slice(-3) !== ".js" || fileName.slice(-8) === ".test.js") return false;
    return fileName.slice(-4) !== ".map";
  }

  function compareEntries(left, right) {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  }

  function reportFailure(entry, error) {
    if (window.console && typeof window.console.error === "function") {
      window.console.error("Failed to load feature module.", entry, error || "load error");
    }
  }

  for (var index = 0; index < manifest.length; index += 1) {
    var entry = manifest[index];
    if (isProductionEntry(entry) && !seen[entry]) {
      seen[entry] = true;
      entries.push(entry);
    }
  }
  entries.sort(compareEntries);

  function loadEntry(entryIndex) {
    if (entryIndex >= entries.length) return;

    var entry = entries[entryIndex];
    var script = document.createElement("script");
    var settled = false;

    function continueLoading(error) {
      if (settled) return;
      settled = true;
      if (error) reportFailure(entry, error);
      loadEntry(entryIndex + 1);
    }

    script.src = entry;
    script.async = false;
    script.onload = function handleFeatureLoad() {
      continueLoading(null);
    };
    script.onerror = function handleFeatureError(error) {
      continueLoading(error || "load error");
    };

    try {
      document.head.appendChild(script);
    } catch (error) {
      continueLoading(error);
    }
  }

  loadEntry(0);
})();
