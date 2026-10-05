(function loadDealsVelocityFeatures() {
  var manifest = window.DEALS_VELOCITY_FEATURES;
  if (!Array.isArray(manifest)) return;

  var seen = Object.create(null);
  var entries = [];
  var LOAD_TIMEOUT_MS = 15000;
  var retiredDocument = null;

  try {
    if (document.implementation && typeof document.implementation.createHTMLDocument === "function") {
      var candidateDocument = document.implementation.createHTMLDocument("");
      if (candidateDocument && typeof candidateDocument.adoptNode === "function") {
        retiredDocument = candidateDocument;
      }
    }
  } catch (_error) {
    // Older browsers keep normal load/error progression when safe retirement is unavailable.
  }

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
    try {
      if (window.console && typeof window.console.error === "function") {
        window.console.error("Failed to load feature module.", entry, error || "load error");
      }
    } catch (_reportingError) {
      // Diagnostic output must not interrupt progression through optional features.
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
    var timeoutId = null;

    function continueLoading(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      script.onload = null;
      script.onerror = null;
      if (error) reportFailure(entry, error);
      loadEntry(entryIndex + 1);
    }

    script.src = entry;
    // Append one script at a time; the native ordered queue would retain a stalled entry.
    script.async = true;
    script.onload = function handleFeatureLoad() {
      continueLoading(null);
    };
    script.onerror = function handleFeatureError(error) {
      continueLoading(error || "load error");
    };
    timeoutId = setTimeout(function handleFeatureTimeout() {
      if (settled) return;
      try {
        if (!retiredDocument) throw new Error("Safe feature cancellation is unavailable.");
        // Prepared scripts cannot execute after their node document changes.
        retiredDocument.adoptNode(script);
        if (script.ownerDocument === document) throw new Error("Feature cancellation did not change its document.");
      } catch (error) {
        reportFailure(entry, error);
        return;
      }
      continueLoading(new Error("Feature module load timed out."));
    }, LOAD_TIMEOUT_MS);

    try {
      document.head.appendChild(script);
    } catch (error) {
      continueLoading(error);
    }
  }

  loadEntry(0);
})();
