(function () {
  "use strict";

  var STORAGE_KEY = "deal-alert-installation-v1";
  var PROVISIONAL_STORAGE_KEY = "deal-alert-installation-provisional-v1";
  var INTENT_STORAGE_KEY = "deal-alert-notification-intent-v1";
  var ALLOWED_THRESHOLDS = ["warming", "hot", "surging", "blazing", "on fire", "inferno"];
  var DEFAULT_VELOCITY_THRESHOLDS = {
    warming: 12, hot: 18, surging: 24, blazing: 30, "on fire": 36, inferno: 42,
  };
  var velocitySyncQueued = false;
  var velocitySyncRunning = false;
  var config = window.NOTIFICATION_CONFIG || {};
  var API_TIMEOUT_MS = Number(config.apiTimeoutMs) > 0 ? Number(config.apiTimeoutMs) : 15000;
  var dialog = document.getElementById("notification-settings");
  var openButton = document.getElementById("notification-settings-button");
  var velocityOpenButton = document.getElementById("velocity-settings-button");
  var velocityPanel = document.getElementById("velocity-settings");
  var notificationPanel = document.getElementById("notification-panel");
  var settingsTitle = document.getElementById("notification-title");
  var settingsKicker = document.getElementById("settings-kicker");
  var velocityNotificationNote = document.getElementById("velocity-notification-note");
  var closeButton = document.querySelector(".notification-close");
  var nativeDialog = typeof dialog.showModal === "function" && typeof dialog.close === "function";
  var dialogReturnFocus = openButton;
  var fallbackBackground = null;
  if (!nativeDialog) {
    dialog.hidden = true;
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("data-dialog-fallback", "");
  }
  var enableButton = document.getElementById("notification-enable");
  var disableButton = document.getElementById("notification-disable");
  var status = document.getElementById("notification-status");
  var platformNote = document.getElementById("notification-platform-note");
  var thresholdInputs = Array.prototype.slice.call(
    document.querySelectorAll("#notification-thresholds input[type=checkbox]"),
  );
  var selectionsDirty = false;
  var reconciliationPromise = null;
  var fallbackLockTail = Promise.resolve();
  var installationGeneration = 0;
  var userActionInProgress = false;
  var RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
  var ACTION_PENDING_MS = 5 * 60 * 1000;
  var NOTIFICATION_LOCK_NAME = "deal-alert-notification-sync-v1";
  var MAX_RADAR_ENVELOPE_BYTES = 8 * 1024;
  var MAX_SUBSCRIBE_REQUEST_BYTES = 32 * 1024;
  var MAX_API_RESPONSE_BYTES = 32 * 1024;
  var EMPTY_RADAR_RULES = { version: 1, rules: [] };
  var RADAR_RULE_KEYS = [
    "excludeTerms", "id", "keywords", "maxSimplePriceCents", "minDiscountTenths",
    "notifyAt", "stores",
  ];
  var UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var TERMINAL_INTENT_ERROR_CODES = {
    invalid_velocity_thresholds: true,
    invalid_radar_rules: true,
    radar_rules_too_large: true,
    request_too_large: true,
  };
  var publicStateListeners = [];
  var lastPublicState = null;
  var memoryDisableIntent = null;
  var memoryDisablePreviousToken = "";
  var memoryProvisionalInstallation = null;

  function utf8ByteLength(value) {
    var text = String(value);
    var length = 0;
    for (var index = 0; index < text.length; index += 1) {
      var code = text.charCodeAt(index);
      if (code < 0x80) length += 1;
      else if (code < 0x800) length += 2;
      else if (code >= 0xD800 && code <= 0xDBFF && index + 1 < text.length &&
          text.charCodeAt(index + 1) >= 0xDC00 && text.charCodeAt(index + 1) <= 0xDFFF) {
        length += 4;
        index += 1;
      } else length += 3;
    }
    return length;
  }

  function isJsonbCompatibleText(value) {
    if (typeof value !== "string") return false;
    for (var index = 0; index < value.length; index += 1) {
      var code = value.charCodeAt(index);
      if (code === 0) return false;
      if (code >= 0xD800 && code <= 0xDBFF) {
        var next = value.charCodeAt(index + 1);
        if (!(next >= 0xDC00 && next <= 0xDFFF)) return false;
        index += 1;
      } else if (code >= 0xDC00 && code <= 0xDFFF) {
        return false;
      }
    }
    return true;
  }

  function jsonbSeparatorWhitespace(value) {
    if (Array.isArray(value)) {
      return Math.max(value.length - 1, 0) + value.reduce(function (total, item) {
        return total + jsonbSeparatorWhitespace(item);
      }, 0);
    }
    if (isPlainObject(value)) {
      var keys = Object.keys(value);
      return keys.length + Math.max(keys.length - 1, 0) + keys.reduce(function (total, key) {
        return total + jsonbSeparatorWhitespace(value[key]);
      }, 0);
    }
    return 0;
  }

  function jsonbTextByteLength(value) {
    return utf8ByteLength(JSON.stringify(value)) + jsonbSeparatorWhitespace(value);
  }

  function cloneRadarRules(value) {
    return JSON.parse(JSON.stringify(value || EMPTY_RADAR_RULES));
  }

  function isPlainObject(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    var prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null ||
      Boolean(prototype.constructor && prototype.constructor.name === "Object");
  }

  function hasExactKeys(value, expected) {
    var actual = Object.keys(value).sort();
    return actual.length === expected.length && expected.every(function (key, index) {
      return actual[index] === key;
    });
  }

  function normalizeRadarText(value) {
    if (typeof value !== "string") return "";
    return value.trim().replace(/\s+/g, " ").normalize("NFKC").toLowerCase();
  }

  function validRadarTerms(value) {
    if (!Array.isArray(value) || value.length > 5) return false;
    var seen = Object.create(null);
    return value.every(function (term) {
      if (!isJsonbCompatibleText(term) || term !== term.trim() || Array.from(term).length < 1 ||
          Array.from(term).length > 40) return false;
      var normalized = normalizeRadarText(term);
      if (!normalized || seen[normalized]) return false;
      seen[normalized] = true;
      return true;
    });
  }

  function validateRadarRules(value) {
    if (!isPlainObject(value) || !hasExactKeys(value, ["rules", "version"]) || value.version !== 1 ||
        !Array.isArray(value.rules) || value.rules.length > 5) throw new TypeError("Invalid Keep Tabs rules.");
    var ids = Object.create(null);
    value.rules.forEach(function (rule) {
      if (!isPlainObject(rule) || !hasExactKeys(rule, RADAR_RULE_KEYS) ||
          typeof rule.id !== "string" || !UUID_PATTERN.test(rule.id) || ids[rule.id] ||
          !validRadarTerms(rule.keywords) || !validRadarTerms(rule.stores) || !validRadarTerms(rule.excludeTerms) ||
          rule.keywords.length + rule.stores.length + rule.excludeTerms.length > 15 ||
          !(rule.maxSimplePriceCents === null || Number.isInteger(rule.maxSimplePriceCents) &&
            rule.maxSimplePriceCents >= 0 && rule.maxSimplePriceCents <= 100000000) ||
          !(rule.minDiscountTenths === null || Number.isInteger(rule.minDiscountTenths) &&
            rule.minDiscountTenths >= 1 && rule.minDiscountTenths <= 1000)) {
        throw new TypeError("Invalid Keep Tabs rule.");
      }
      var notifyAt = normalizeThresholds(rule.notifyAt);
      if (!rule.notifyAt.length || notifyAt.length !== rule.notifyAt.length ||
          !notifyAt.every(function (heat, index) { return heat === rule.notifyAt[index]; }) ||
          !(rule.keywords.length || rule.stores.length || rule.excludeTerms.length ||
            rule.maxSimplePriceCents !== null || rule.minDiscountTenths !== null)) {
        throw new TypeError("Invalid Keep Tabs rule.");
      }
      ids[rule.id] = true;
    });
    if (jsonbTextByteLength(value) > MAX_RADAR_ENVELOPE_BYTES) {
      var error = new RangeError("Keep Tabs rules are too large.");
      error.code = "radar_rules_too_large";
      throw error;
    }
    return cloneRadarRules(value);
  }

  function radarRulesForInstallation(installation) {
    try { return validateRadarRules(installation && installation.radarRules || EMPTY_RADAR_RULES); }
    catch (_error) { return cloneRadarRules(EMPTY_RADAR_RULES); }
  }

  function radarRulesEqual(left, right) {
    return JSON.stringify(left || EMPTY_RADAR_RULES) === JSON.stringify(right || EMPTY_RADAR_RULES);
  }

  function deepFreeze(value) {
    if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
    Object.keys(value).forEach(function (key) { deepFreeze(value[key]); });
    return Object.freeze(value);
  }

  function desiredRadarRules() {
    var intent = readIntent();
    if (intent && intent.kind === "disable") return cloneRadarRules(EMPTY_RADAR_RULES);
    if (intent && intent.radarRules) {
      try { return validateRadarRules(intent.radarRules); } catch (_error) {}
    }
    return radarRulesForInstallation(readInstallation() || readProvisionalInstallation());
  }

  function acknowledgedRadarRules() {
    var intent = readIntent();
    if (intent && intent.kind === "disable" && intent.previousRadarRules) {
      try { return validateRadarRules(intent.previousRadarRules); } catch (_error) {}
    }
    var installation = readInstallation() || readProvisionalInstallation();
    if (installation) return radarRulesForInstallation(installation);
    return cloneRadarRules(EMPTY_RADAR_RULES);
  }

  function desiredThresholds() {
    var intent = readIntent();
    if (intent && intent.kind === "disable") return [];
    if (intent && intent.kind === "enable") return normalizeThresholds(intent.thresholds);
    var installation = readInstallation() || readProvisionalInstallation();
    return normalizeThresholds(installation && installation.thresholds);
  }

  function validVelocityThresholds(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length !== ALLOWED_THRESHOLDS.length) return false;
    var previous = 0;
    return ALLOWED_THRESHOLDS.every(function (heat) {
      var threshold = value[heat];
      var valid = typeof threshold === "number" && Number.isFinite(threshold) &&
        threshold > previous && threshold <= Number.MAX_SAFE_INTEGER;
      previous = threshold;
      return valid;
    });
  }

  function currentVelocityThresholds() {
    var value = DEFAULT_VELOCITY_THRESHOLDS;
    try {
      if (window.DealsVelocityThresholds && typeof window.DealsVelocityThresholds.get === "function") {
        var saved = window.DealsVelocityThresholds.get();
        if (validVelocityThresholds(saved)) value = saved;
      }
    } catch (_error) {}
    var copy = {};
    ALLOWED_THRESHOLDS.forEach(function (heat) { copy[heat] = value[heat]; });
    return copy;
  }

  function velocityThresholdsEqual(left, right) {
    return validVelocityThresholds(left) && validVelocityThresholds(right) &&
      ALLOWED_THRESHOLDS.every(function (heat) { return left[heat] === right[heat]; });
  }

  function installationHasCurrentVelocityThresholds(installation) {
    return Boolean(installation && velocityThresholdsEqual(
      installation.velocityThresholds, currentVelocityThresholds(),
    ));
  }

  async function flushVelocitySync() {
    if (velocitySyncRunning || userActionInProgress || !velocitySyncQueued) return;
    velocitySyncRunning = true;
    try {
      while (velocitySyncQueued && !userActionInProgress) {
        velocitySyncQueued = false;
        await refreshState();
      }
    } finally {
      velocitySyncRunning = false;
    }
  }

  function requestVelocitySync() {
    velocitySyncQueued = true;
    publishPublicState();
    flushVelocitySync().catch(function () {});
  }

  function createPublicState() {
    var desired = desiredRadarRules();
    var acknowledged = acknowledgedRadarRules();
    var intent = readIntent();
    var cleanupPending = disableCleanupIsPending(intent);
    var installation = readInstallation() || readProvisionalInstallation();
    var velocityPending = installation && !(intent && intent.kind === "disable") &&
      !installationHasCurrentVelocityThresholds(installation);
    var syncStatus = cleanupPending
      ? intent.state === "error" ? "error" : "pending"
      : radarRulesEqual(desired, acknowledged) && !velocityPending ? "synced"
        : intent && intent.state === "error" ? "error" : "pending";
    return deepFreeze({
      supported: isSupported(),
      permission: notificationPermission(),
      enrolled: Boolean(readInstallation()) && !(intent && intent.kind === "disable"),
      busy: userActionInProgress,
      broadThresholds: desiredThresholds(),
      desiredRadarRules: desired,
      acknowledgedRadarRules: acknowledged,
      syncStatus: syncStatus,
      errorCode: intent && typeof intent.errorCode === "string" ? intent.errorCode : "",
    });
  }

  function publishPublicState() {
    var next = createPublicState();
    if (velocityNotificationNote) {
      velocityNotificationNote.hidden = !next.enrolled && next.syncStatus === "synced";
      velocityNotificationNote.textContent = next.syncStatus === "synced"
        ? "Deal Bell uses your saved velocity thresholds."
        : "Deal Bell settings are still syncing. Previous notification settings may remain active.";
    }
    if (lastPublicState && JSON.stringify(lastPublicState) === JSON.stringify(next)) return next;
    lastPublicState = next;
    publicStateListeners.slice().forEach(function (listener) {
      try { listener(next); } catch (error) {
        if (window.console && typeof window.console.error === "function") {
          window.console.error("Deal notification state listener failed.", error);
        }
      }
    });
    return next;
  }

  function subscribePublicState(listener) {
    if (typeof listener !== "function") throw new TypeError("State listener must be a function.");
    publicStateListeners.push(listener);
    try { listener(lastPublicState || createPublicState()); } catch (error) {
      if (window.console && typeof window.console.error === "function") {
        window.console.error("Deal notification state listener failed.", error);
      }
    }
    var active = true;
    return function () {
      if (!active) return;
      active = false;
      publicStateListeners = publicStateListeners.filter(function (candidate) { return candidate !== listener; });
    };
  }

  function isSupported() {
    try {
      return Boolean(navigator.serviceWorker) && "PushManager" in window && "Notification" in window;
    } catch (_error) {
      return false;
    }
  }

  function notificationPermission() {
    return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
  }

  function isIos() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  }

  function isStandalone() {
    return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  }

  function selectedThresholds() {
    return thresholdInputs.filter(function (input) { return input.checked; }).map(function (input) {
      return input.value;
    });
  }

  function normalizeThresholds(values) {
    if (!Array.isArray(values)) return [];
    return ALLOWED_THRESHOLDS.filter(function (value) { return values.indexOf(value) !== -1; });
  }

  function validCredentialStrings(installationId, managementSecret) {
    return typeof installationId === "string" && installationId.length > 0 &&
      typeof managementSecret === "string" && managementSecret.length > 0;
  }

  function readStoredCredentials(key) {
    try {
      var value = JSON.parse(localStorage.getItem(key) || "null");
      return value && validCredentialStrings(value.installationId, value.managementSecret) ? value : null;
    } catch (_err) {
      return null;
    }
  }

  function readInstallation() {
    return readStoredCredentials(STORAGE_KEY);
  }

  function readProvisionalInstallation() {
    return memoryProvisionalInstallation || readStoredCredentials(PROVISIONAL_STORAGE_KEY);
  }

  function writeInstallation(value) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  }

  function readIntent() {
    try {
      var value = JSON.parse(localStorage.getItem(INTENT_STORAGE_KEY) || "null");
      if (memoryDisableIntent) {
        if (!value || value.token === memoryDisablePreviousToken || value.token === memoryDisableIntent.token) {
          return memoryDisableIntent;
        }
        memoryDisableIntent = null;
      }
      if (!value || !value.token || !value.kind) return null;
      if (value.kind === "enable" && !value.radarRules) {
        value.radarRules = radarRulesForInstallation(readInstallation() || readProvisionalInstallation());
      }
      return value;
    } catch (_error) {
      return memoryDisableIntent;
    }
  }

  function writeIntent(intent) {
    try {
      localStorage.setItem(INTENT_STORAGE_KEY, JSON.stringify(intent));
      memoryDisableIntent = null;
    } catch (error) {
      if (intent.kind !== "disable") throw error;
      // Revocation must still run when storage is full or blocked. Keep its
      // retry credentials in this window until durable storage works again.
      if (!memoryDisableIntent) {
        var previous = readIntent();
        memoryDisablePreviousToken = previous ? previous.token : "";
      }
      memoryDisableIntent = intent;
    }
  }

  function removeInstallationCredentials() {
    memoryProvisionalInstallation = null;
    [STORAGE_KEY, PROVISIONAL_STORAGE_KEY].forEach(function (key) {
      try { localStorage.removeItem(key); } catch (_error) {}
    });
  }

  function disableCleanupIsPending(intent) {
    return Boolean(intent && intent.kind === "disable" &&
      (intent.state !== "complete" || intent.cleanupCredentials && intent.cleanupCredentials.length));
  }

  function beginIntent(kind, thresholds, cleanupCredentials, radarRules, previousRadarRules, enrollmentAuthorized) {
    var intent = {
      token: Date.now().toString(36) + ":" + Math.random().toString(36).slice(2),
      kind: kind,
      state: "pending",
      createdAt: Date.now(),
      thresholds: normalizeThresholds(thresholds),
      radarRules: kind === "disable" ? cloneRadarRules(EMPTY_RADAR_RULES) : validateRadarRules(radarRules),
      cleanupCredentials: cleanupCredentials || [],
      previousRadarRules: previousRadarRules ? validateRadarRules(previousRadarRules) : cloneRadarRules(EMPTY_RADAR_RULES),
      enrollmentAuthorized: kind === "enable" && enrollmentAuthorized === true,
      errorCode: "",
      retryable: true,
    };
    writeIntent(intent);
    publishPublicState();
    return intent;
  }

  function intentIsCurrent(intent) {
    var current = readIntent();
    return Boolean(intent && current && current.token === intent.token);
  }

  function intentTokenIsUnchanged(intent) {
    var current = readIntent();
    return intent ? Boolean(current && current.token === intent.token) : !current;
  }

  function intentIsPending(intent) {
    return Boolean(intent && intent.state === "pending" &&
      Date.now() - Number(intent.createdAt || 0) < ACTION_PENDING_MS);
  }

  function completeIntent(intent) {
    if (!intentIsCurrent(intent)) return;
    intent.state = "complete";
    intent.errorCode = "";
    intent.retryable = false;
    if (intent.kind === "disable") intent.previousRadarRules = cloneRadarRules(EMPTY_RADAR_RULES);
    writeIntent(intent);
    publishPublicState();
  }

  function failIntent(intent, error) {
    if (!intentIsCurrent(intent)) return;
    intent.state = "error";
    intent.errorCode = error && error.code ? String(error.code).slice(0, 80) :
      error && /timed out/i.test(String(error.message || "")) ? "timeout" : "sync_failed";
    intent.retryable = !TERMINAL_INTENT_ERROR_CODES[intent.errorCode];
    writeIntent(intent);
    publishPublicState();
  }

  function candidateInstallation(subscription) {
    var provisional = readProvisionalInstallation();
    if (provisional && subscription && provisional.endpoint === subscription.endpoint) return provisional;
    return readInstallation();
  }

  function installationMatchesCurrentIntent(installation) {
    var intent = readIntent();
    if (!intent) return true;
    return Boolean(intent.kind === "enable" && installation &&
      installation.intentToken === intent.token);
  }

  async function withNotificationLock(callback) {
    if (navigator.locks && typeof navigator.locks.request === "function") {
      return await navigator.locks.request(
        NOTIFICATION_LOCK_NAME,
        { mode: "exclusive" },
        callback,
      );
    }
    var previous = fallbackLockTail;
    var release;
    fallbackLockTail = new Promise(function (resolve) { release = resolve; });
    await previous;
    try {
      return await callback();
    } finally {
      release();
    }
  }

  function base64UrlToUint8Array(value) {
    var padding = "=".repeat((4 - value.length % 4) % 4);
    var raw = window.atob((value + padding).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(raw, function (character) { return character.charCodeAt(0); });
  }

  function subscriptionJson(subscription) {
    var json = subscription.toJSON();
    return { endpoint: json.endpoint, expirationTime: json.expirationTime || null, keys: json.keys };
  }

  function cancelApiBody(body) {
    if (!body || typeof body.cancel !== "function") return;
    try {
      // Cancellation must not delay the request deadline or release of its lock.
      Promise.resolve(body.cancel()).catch(function () {});
    } catch (_error) {}
  }

  async function readApiJson(response, captureReader) {
    var tooLarge = new Error("Notification service response is too large.");
    tooLarge.code = "response_too_large";
    var headers = response.headers;
    if (headers && typeof headers.get === "function") {
      var encoding = String(headers.get("content-encoding") || "").trim().toLowerCase();
      if ((!encoding || encoding === "identity") && Number(headers.get("content-length")) > MAX_API_RESPONSE_BYTES) {
        cancelApiBody(response.body);
        throw tooLarge;
      }
    }
    if (response.body && typeof response.body.getReader === "function" &&
        (typeof TextDecoder === "function" || typeof Response === "function")) {
      var reader = response.body.getReader();
      captureReader(reader);
      var chunks = [];
      var length = 0;
      try {
        while (true) {
          var chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > MAX_API_RESPONSE_BYTES) {
            cancelApiBody(reader);
            throw tooLarge;
          }
          chunks.push(chunk.value);
        }
        var bytes = new Uint8Array(length);
        var offset = 0;
        chunks.forEach(function (chunk) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        });
        var text = typeof TextDecoder === "function" ? new TextDecoder().decode(bytes) : await new Response(bytes).text();
        return JSON.parse(text);
      } finally {
        captureReader(null);
        try { reader.releaseLock(); } catch (_error) {}
      }
    }
    if (typeof response.text === "function") {
      var text = await response.text();
      if (utf8ByteLength(text) > MAX_API_RESPONSE_BYTES) throw tooLarge;
      return JSON.parse(text);
    }
    // Compatibility adapters may provide only their existing JSON method.
    return await response.json();
  }

  async function api(path, body) {
    if (!config.edgeFunctionUrl) throw new Error("Notification service is not configured.");
    var serializedBody = JSON.stringify(body);
    if (path === "/subscribe" && utf8ByteLength(serializedBody) > MAX_SUBSCRIBE_REQUEST_BYTES) {
      var sizeError = new RangeError("Notification request is too large.");
      sizeError.status = 413;
      sizeError.code = "request_too_large";
      throw sizeError;
    }
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var bodyReader = null;
    var response;
    var timedOut = false;
    var timeout;
    var timeoutError = new Error("Notification service request timed out.");
    var timeoutPromise = new Promise(function (_resolve, reject) {
      timeout = setTimeout(function () {
        timedOut = true;
        cancelApiBody(bodyReader || response && response.body);
        if (controller) controller.abort();
        reject(timeoutError);
      }, API_TIMEOUT_MS);
    });
    var result;
    try {
      await Promise.race([timeoutPromise, (async function () {
        response = await fetch(config.edgeFunctionUrl.replace(/\/$/, "") + path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: serializedBody,
          signal: controller ? controller.signal : undefined,
        });
        if (timedOut) {
          cancelApiBody(response.body);
          throw timeoutError;
        }
        result = await readApiJson(response, function (reader) { bodyReader = reader; }).catch(function (error) {
          if (timedOut || response.ok && error.code === "response_too_large") throw error;
          return {};
        });
      })()]);
    } catch (error) {
      if (timedOut) throw timeoutError;
      throw error;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    if (!isPlainObject(result)) result = {};
    if (!response.ok) {
      var error = new Error(typeof result.error === "string" && result.error || "Notification service request failed.");
      error.status = response.status;
      error.code = typeof result.code === "string" ? result.code : "";
      throw error;
    }
    return result;
  }

  function setBusy(busy) {
    var unavailable = !isSupported();
    enableButton.disabled = busy || unavailable;
    disableButton.disabled = busy;
    thresholdInputs.forEach(function (input) { input.disabled = busy || unavailable; });
    publishPublicState();
    containFallbackFocus();
  }

  function applyThresholds(values) {
    var thresholds = normalizeThresholds(values);
    thresholdInputs.forEach(function (input) { input.checked = thresholds.indexOf(input.value) !== -1; });
  }

  async function refreshState(options) {
    var committedInstallation = readInstallation();
    var installation = committedInstallation || readProvisionalInstallation();
    var refreshIntent = readIntent();
    if (refreshIntent && refreshIntent.kind === "disable") installation = null;
    var subscription = null;
    var reconciliationError = null;
    var refreshGeneration = installationGeneration;
    var suppressDomWrite = userActionInProgress;

    // Hydrate before awaiting the service worker. Mobile browsers can take long
    // enough here for a user's first edit to otherwise be overwritten.
    if (installation) {
      disableButton.hidden = false;
      if (!selectionsDirty) {
        applyThresholds(
          refreshIntent && refreshIntent.kind === "enable"
            ? refreshIntent.thresholds : installation.thresholds,
        );
      }
    }
    try {
      if (refreshIntent && refreshIntent.kind === "disable" && !userActionInProgress) {
        await cleanupDisableIntent(refreshIntent, null);
      }
      var registration = isSupported() ? await navigator.serviceWorker.getRegistration() : null;
      subscription = registration ? await registration.pushManager.getSubscription() : null;
      var resumableEnrollment = Boolean(refreshIntent && refreshIntent.kind === "enable" &&
        refreshIntent.enrollmentAuthorized === true && refreshIntent.state !== "complete" &&
        refreshIntent.retryable !== false && !intentIsPending(refreshIntent));
      if (!(options && options.skipReconciliation) && registration && (installation || resumableEnrollment) && subscription &&
          notificationPermission() === "granted") {
        var reconciled = await reconcileInstallation(
          registration,
          subscription,
          installation,
          refreshGeneration,
        );
        installation = reconciled.installation;
        subscription = reconciled.subscription;
      }
    } catch (_error) {
      reconciliationError = _error;
      if (refreshIntent && refreshIntent.kind === "enable" && !intentIsPending(refreshIntent)) {
        failIntent(refreshIntent, _error);
      }
    }

    if (suppressDomWrite || !reconciliationIsCurrent(refreshGeneration) || userActionInProgress ||
        !intentTokenIsUnchanged(refreshIntent)) {
      publishPublicState();
      return;
    }

    committedInstallation = readInstallation();
    var active = Boolean(
      installation && committedInstallation && sameCredentials(installation, committedInstallation) &&
      subscription && notificationPermission() === "granted" &&
      installation.endpoint === subscription.endpoint && installationMatchesCurrentIntent(installation) &&
      installationHasCurrentVelocityThresholds(installation) &&
      !reconciliationError
    );
    enableButton.textContent = active ? "Save selections" : "Enable notifications";
    disableButton.hidden = !(installation || subscription);
    var currentIntent = readIntent();
    var disablePending = disableCleanupIsPending(currentIntent);
    var publicState = publishPublicState();
    if (!(options && options.preserveStatus)) {
      status.textContent = disablePending || publicState.syncStatus !== "synced"
        ? "Deal Bell change pending \u2014 your previous notification settings may still be active."
        : !publicState.supported
        ? "This browser does not support Web Push notifications."
        : reconciliationError
        ? "Deal Bell settings could not be synced. Open this panel while online to retry."
        : active
          ? "Deal Bell is on for this device."
          : publicState.permission === "denied"
          ? "Notifications are blocked in your browser settings."
          : installation
            ? "Deal Bell needs to be re-enabled on this device."
            : "Deal Bell is off.";
    }
    containFallbackFocus();
  }

  async function createSubscription(registration) {
    return await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(config.vapidPublicKey),
    });
  }

  function subscriptionHasCurrentVapidKey(subscription) {
    var key = subscription && subscription.options && subscription.options.applicationServerKey;
    // Older PushSubscription implementations do not expose the bound key.
    if (!key || !config.vapidPublicKey) return true;
    var actual = key.buffer
      ? new Uint8Array(key.buffer, key.byteOffset || 0, key.byteLength)
      : new Uint8Array(key);
    var expected = base64UrlToUint8Array(config.vapidPublicKey);
    return actual.length === expected.length && expected.every(function (byte, index) {
      return actual[index] === byte;
    });
  }

  async function refreshSubscriptionKey(registration, subscription) {
    if (subscriptionHasCurrentVapidKey(subscription)) return subscription;
    var replacement = await replaceSubscription(registration, subscription);
    if (!subscriptionHasCurrentVapidKey(replacement)) {
      throw stableError("Notification subscription could not be refreshed. Retry enabling Deal Bell.", "subscription_refresh_failed");
    }
    return replacement;
  }

  async function replaceSubscription(registration, subscription) {
    if (subscription) {
      try { await subscription.unsubscribe(); } catch (_error) {}
    }
    var current = await registration.pushManager.getSubscription();
    return current || await createSubscription(registration);
  }

  function isStaleInstallationError(error) {
    return error.code === "stale_installation" ||
      (error.status === 401 && error.message === "Invalid installation credentials.");
  }

  function isEndpointConflictError(error) {
    return error.status === 409 && error.code === "endpoint_in_use";
  }

  async function persistInstallation(savedInstallation, subscription) {
    try {
      writeInstallation(savedInstallation);
    } catch (_error) {
      // A newly issued secret must never be lost while its endpoint remains
      // active. Retain a revocation intent, including in-memory quota fallback,
      // before attempting either side of cleanup under the existing lock.
      var credentialsAreDurable = sameCredentials(readInstallation(), savedInstallation) ||
        sameCredentials(readStoredCredentials(PROVISIONAL_STORAGE_KEY), savedInstallation);
      if (!credentialsAreDurable) {
        var cleanupIntent = beginIntent("disable", [], [{
          installationId: savedInstallation.installationId,
          managementSecret: savedInstallation.managementSecret,
        }], EMPTY_RADAR_RULES, savedInstallation.radarRules);
        removeInstallationCredentials();
        var cleanupError = null;
        try { await subscription.unsubscribe(); } catch (error) { cleanupError = error; }
        try {
          await api("/disable", cleanupIntent.cleanupCredentials[0]);
          cleanupIntent.cleanupCredentials = [];
        } catch (error) { cleanupError = error; }
        if (cleanupError) failIntent(cleanupIntent, cleanupError);
        else completeIntent(cleanupIntent);
      }
      throw stableError("Notification settings could not be saved on this device. Free browser storage and retry.", "storage_unavailable");
    }
    memoryProvisionalInstallation = null;
    try { localStorage.removeItem(PROVISIONAL_STORAGE_KEY); } catch (_error) {}
  }

  function sameCredentials(left, right) {
    return Boolean(left && right && left.installationId === right.installationId &&
      left.managementSecret === right.managementSecret);
  }

  function addCleanupCredentials(intent, installation) {
    if (!intent || !installation) return;
    var cleanup = Array.isArray(intent.cleanupCredentials) ? intent.cleanupCredentials : [];
    if (!cleanup.some(function (candidate) { return sameCredentials(candidate, installation); })) {
      cleanup.push({
        installationId: installation.installationId,
        managementSecret: installation.managementSecret,
      });
    }
    intent.cleanupCredentials = cleanup;
    if (intentIsCurrent(intent)) {
      writeIntent(intent);
    }
  }

  async function settleSupersededInstallation(registration, subscription, savedInstallation) {
    try {
      localStorage.setItem(PROVISIONAL_STORAGE_KEY, JSON.stringify(savedInstallation));
    } catch (_error) {
      memoryProvisionalInstallation = savedInstallation;
    }
    var intent = readIntent();
    if (!intent || intent.kind !== "disable") {
      return { installation: readInstallation(), subscription: subscription };
    }

    addCleanupCredentials(intent, savedInstallation);
    try {
      await api("/disable", savedInstallation);
      memoryProvisionalInstallation = null;
      localStorage.removeItem(PROVISIONAL_STORAGE_KEY);
    } catch (_error) {
      // The current Disable action will retry the retained credentials under
      // the same origin-wide lock, or a later Disable can retry them.
    }
    try {
      var current = await registration.pushManager.getSubscription();
      if (current) await current.unsubscribe();
    } catch (_error) {}
    localStorage.removeItem(STORAGE_KEY);
    return { installation: null, subscription: null };
  }

  async function cleanupDisableIntent(intent, localCleanupSettled) {
    return await withNotificationLock(async function () {
      if (localCleanupSettled) await localCleanupSettled;
      var currentIntent = readIntent();
      if (!currentIntent || currentIntent.token !== intent.token || currentIntent.kind !== "disable") {
        return { disabled: true, error: null, superseded: true };
      }

      var candidates = Array.isArray(currentIntent.cleanupCredentials)
        ? currentIntent.cleanupCredentials.slice() : [];
      candidates = candidates.filter(function (candidate) {
        return candidate && validCredentialStrings(candidate.installationId, candidate.managementSecret);
      });
      [readInstallation(), readProvisionalInstallation()].forEach(function (candidate) {
        if (candidate && !candidates.some(function (existing) { return sameCredentials(existing, candidate); })) {
          candidates.push(candidate);
        }
      });
      var remoteError = null;
      var failedCleanup = [];
      for (var candidate of candidates) {
        try {
          await api("/disable", candidate);
        } catch (error) {
          if (!remoteError) remoteError = error;
          failedCleanup.push(candidate);
        }
      }
      if (!intentIsCurrent(currentIntent)) {
        return { disabled: true, error: null, superseded: true };
      }

      try {
        var currentRegistration = isSupported() ? await navigator.serviceWorker.getRegistration() : null;
        var currentSubscription = currentRegistration
          ? await currentRegistration.pushManager.getSubscription() : null;
        if (currentSubscription) await currentSubscription.unsubscribe();
      } catch (error) {
        if (!remoteError) remoteError = error;
      }
      removeInstallationCredentials();
      currentIntent.cleanupCredentials = failedCleanup;
      if (remoteError) failIntent(currentIntent, remoteError);
      else completeIntent(currentIntent);
      return { disabled: !remoteError, error: remoteError };
    });
  }

  function reconciliationIsCurrent(generation) {
    return generation === installationGeneration;
  }

  async function reconcileInstallation(registration, subscription, installation, refreshGeneration) {
    if (userActionInProgress || !reconciliationIsCurrent(refreshGeneration)) {
      return { installation: readInstallation(), subscription: subscription };
    }
    var visibleIntent = readIntent();
    if (visibleIntent && (visibleIntent.kind === "disable" || intentIsPending(visibleIntent))) {
      return { installation: visibleIntent.kind === "disable" ? null : readInstallation(), subscription: subscription };
    }
    if (visibleIntent && visibleIntent.kind === "enable" && visibleIntent.state === "error" &&
        visibleIntent.retryable === false) {
      return { installation: readInstallation(), subscription: subscription };
    }
    installation = readInstallation() || installation;
    var visibleIntentCanEnroll = Boolean(!installation && visibleIntent && visibleIntent.kind === "enable" &&
      visibleIntent.enrollmentAuthorized === true);
    if (!installation && !visibleIntentCanEnroll) {
      return { installation: null, subscription: subscription };
    }
    var endpointChanged = !installation || installation.endpoint !== subscription.endpoint;
    var visibleIntentMatches = !visibleIntent || Boolean(installation && installation.intentToken === visibleIntent.token);
    if (installation && !endpointChanged && visibleIntentMatches && installationHasCurrentVelocityThresholds(installation) &&
        subscriptionHasCurrentVapidKey(subscription) &&
        Date.now() - Number(installation.validatedAt || 0) < RECONCILE_INTERVAL_MS) {
      return { installation: installation, subscription: subscription };
    }
    if (reconciliationPromise) return await reconciliationPromise;

    reconciliationPromise = withNotificationLock(async function () {
      var generation = refreshGeneration;
      var currentSubscription = await registration.pushManager.getSubscription();
      if (userActionInProgress || !reconciliationIsCurrent(generation)) {
        return { installation: readInstallation(), subscription: currentSubscription };
      }
      var operationIntent = readIntent();
      if (operationIntent && (operationIntent.kind === "disable" || intentIsPending(operationIntent))) {
        return {
          installation: operationIntent.kind === "disable" ? null : readInstallation(),
          subscription: currentSubscription,
        };
      }
      if (operationIntent && operationIntent.kind === "enable" && operationIntent.state === "error" &&
          operationIntent.retryable === false) {
        return { installation: readInstallation(), subscription: currentSubscription };
      }
      var currentInstallation = candidateInstallation(currentSubscription);
      var operationCanEnroll = Boolean(!currentInstallation && operationIntent && operationIntent.kind === "enable" &&
        operationIntent.enrollmentAuthorized === true);
      if (!currentSubscription || !currentInstallation && !operationCanEnroll) {
        return { installation: currentInstallation, subscription: currentSubscription };
      }
      currentSubscription = await refreshSubscriptionKey(registration, currentSubscription);
      if (userActionInProgress || !reconciliationIsCurrent(generation) || !intentTokenIsUnchanged(operationIntent)) {
        return { installation: readInstallation(), subscription: currentSubscription };
      }
      endpointChanged = !currentInstallation || currentInstallation.endpoint !== currentSubscription.endpoint;
      var operationIntentMatches = !operationIntent || Boolean(
        currentInstallation && currentInstallation.intentToken === operationIntent.token
      );
      if (currentInstallation && !endpointChanged && operationIntentMatches &&
          installationHasCurrentVelocityThresholds(currentInstallation) &&
          Date.now() - Number(currentInstallation.validatedAt || 0) < RECONCILE_INTERVAL_MS) {
        return { installation: currentInstallation, subscription: currentSubscription };
      }

      var selected = normalizeThresholds(
        operationIntent && operationIntent.kind === "enable"
          ? operationIntent.thresholds : currentInstallation.thresholds,
      );
      var radarRules = operationIntent && operationIntent.kind === "enable"
        ? validateRadarRules(operationIntent.radarRules)
        : radarRulesForInstallation(currentInstallation);
      if (!selected.length && !radarRules.rules.length) throw new Error("Stored notification settings are incomplete.");
      var velocityThresholds = currentVelocityThresholds();
      var result;
      try {
        result = await api("/subscribe", {
          installationId: currentInstallation ? currentInstallation.installationId : null,
          managementSecret: currentInstallation ? currentInstallation.managementSecret : null,
          subscription: subscriptionJson(currentSubscription),
          thresholds: selected,
          radarRules: radarRules,
          velocityThresholds: velocityThresholds,
        });
      } catch (error) {
        if (!isStaleInstallationError(error) && !(!currentInstallation && isEndpointConflictError(error))) throw error;
        if (userActionInProgress || !reconciliationIsCurrent(generation) ||
            !intentTokenIsUnchanged(operationIntent)) {
          return { installation: readInstallation(), subscription: currentSubscription };
        }
        currentSubscription = await replaceSubscription(registration, currentSubscription);
        if (!intentTokenIsUnchanged(operationIntent)) {
          var supersedingIntent = readIntent();
          if (supersedingIntent && supersedingIntent.kind === "disable") {
            try { await currentSubscription.unsubscribe(); } catch (_error) {}
            localStorage.removeItem(STORAGE_KEY);
          }
          return { installation: readInstallation(), subscription: null };
        }
        currentInstallation = null;
        result = await api("/subscribe", {
          installationId: null,
          managementSecret: null,
          subscription: subscriptionJson(currentSubscription),
          thresholds: selected,
          radarRules: radarRules,
          velocityThresholds: velocityThresholds,
        });
      }

      var managementSecret = result.managementSecret;
      if (managementSecret === null || managementSecret === undefined) {
        managementSecret = currentInstallation ? currentInstallation.managementSecret : null;
      }
      if (!validCredentialStrings(result.installationId, managementSecret)) {
        throw new Error("Notification service returned incomplete installation credentials.");
      }
      var savedInstallation = {
        installationId: result.installationId,
        managementSecret: managementSecret,
        thresholds: selected,
        radarRules: radarRules,
        velocityThresholds: velocityThresholds,
        endpoint: currentSubscription.endpoint,
        validatedAt: Date.now(),
        intentToken: operationIntent ? operationIntent.token : null,
      };
      if (!intentTokenIsUnchanged(operationIntent)) {
        return await settleSupersededInstallation(registration, currentSubscription, savedInstallation);
      }
      await persistInstallation(savedInstallation, currentSubscription);
      if (!installationHasCurrentVelocityThresholds(savedInstallation)) velocitySyncQueued = true;
      if (operationIntent && intentIsCurrent(operationIntent)) completeIntent(operationIntent);
      publishPublicState();
      return { installation: savedInstallation, subscription: currentSubscription };
    });

    try {
      return await reconciliationPromise;
    } finally {
      reconciliationPromise = null;
      flushVelocitySync().catch(function () {});
    }
  }

  function stableError(message, code) {
    var error = new Error(message);
    error.code = code;
    return error;
  }

  async function performEnableIntent(intent, allowPermissionPrompt) {
    if (!isSupported()) throw stableError("This browser does not support Web Push notifications.", "unsupported");
    if (!config.vapidPublicKey || !config.edgeFunctionUrl) {
      throw stableError("Notification service is not configured yet.", "not_configured");
    }
    if (Notification.permission !== "granted") {
      if (!allowPermissionPrompt) {
        throw stableError("Notification permission is required.", "permission_required");
      }
      var permission = await Notification.requestPermission();
      if (permission !== "granted") {
        throw stableError("Notification permission was not granted.", "permission_denied");
      }
    }
    var registration = allowPermissionPrompt
      ? await navigator.serviceWorker.register("/service-worker.js", { scope: "/" })
      : await navigator.serviceWorker.getRegistration();
    if (!registration) throw stableError("Notification permission is required.", "permission_required");
    if (allowPermissionPrompt) await navigator.serviceWorker.ready;
    var saved = await withNotificationLock(async function () {
      if (!intentIsCurrent(intent)) return false;
      var subscription = await registration.pushManager.getSubscription();
      var installation = candidateInstallation(subscription);
      if (!intentIsCurrent(intent)) return false;
      if (subscription) subscription = await refreshSubscriptionKey(registration, subscription);
      if (!subscription) {
        if (!allowPermissionPrompt) {
          throw stableError("Notification permission is required.", "permission_required");
        }
        subscription = await createSubscription(registration);
        installation = candidateInstallation(subscription);
      }
      if (!installation && !allowPermissionPrompt && intent.enrollmentAuthorized !== true) {
        throw stableError("Notification permission is required.", "permission_required");
      }
      if (!intentIsCurrent(intent)) return false;
      var thresholds = normalizeThresholds(intent.thresholds);
      var radarRules = validateRadarRules(intent.radarRules);
      var velocityThresholds = currentVelocityThresholds();
      var requestBody = {
        installationId: installation ? installation.installationId : null,
        managementSecret: installation ? installation.managementSecret : null,
        subscription: subscriptionJson(subscription),
        thresholds: thresholds,
        radarRules: radarRules,
        velocityThresholds: velocityThresholds,
      };
      var result;
      try {
        result = await api("/subscribe", requestBody);
      } catch (error) {
        // A deleted endpoint can leave valid-looking browser credentials. Keep
        // the existing one-writer recovery path and enroll only after the server
        // proves those credentials stale.
        if (!(installation && isStaleInstallationError(error)) &&
            !(!installation && isEndpointConflictError(error))) throw error;
        if (!intentIsCurrent(intent)) return false;
        subscription = await replaceSubscription(registration, subscription);
        if (!intentIsCurrent(intent)) return false;
        installation = null;
        result = await api("/subscribe", {
          installationId: null,
          managementSecret: null,
          subscription: subscriptionJson(subscription),
          thresholds: thresholds,
          radarRules: radarRules,
          velocityThresholds: velocityThresholds,
        });
      }
      var managementSecret = result.managementSecret;
      if (managementSecret === null || managementSecret === undefined) {
        managementSecret = installation ? installation.managementSecret : null;
      }
      if (!validCredentialStrings(result.installationId, managementSecret)) {
        throw new Error("Notification service returned incomplete installation credentials.");
      }
      var savedInstallation = {
        installationId: result.installationId,
        managementSecret: managementSecret,
        thresholds: thresholds,
        radarRules: radarRules,
        velocityThresholds: velocityThresholds,
        endpoint: subscription.endpoint,
        validatedAt: Date.now(),
        intentToken: intent.token,
      };
      if (!intentIsCurrent(intent)) {
        await settleSupersededInstallation(registration, subscription, savedInstallation);
        return false;
      }
      await persistInstallation(savedInstallation, subscription);
      if (!installationHasCurrentVelocityThresholds(savedInstallation)) velocitySyncQueued = true;
      completeIntent(intent);
      return true;
    });
    return saved;
  }

  async function runEnableIntent(intent, allowPermissionPrompt) {
    installationGeneration += 1;
    userActionInProgress = true;
    setBusy(true);
    try {
      var saved = await performEnableIntent(intent, allowPermissionPrompt);
      if (!saved) throw stableError("Notification settings changed in another app window.", "superseded");
      return true;
    } catch (error) {
      failIntent(intent, error);
      throw error;
    } finally {
      userActionInProgress = false;
      setBusy(false);
      refreshState({ preserveStatus: true, skipReconciliation: true }).catch(function () {});
      flushVelocitySync().catch(function () {});
    }
  }

  async function enableNotifications() {
    if (!isSupported()) {
      status.textContent = "This browser does not support Web Push notifications.";
      return;
    }
    var thresholds = selectedThresholds();
    var radarRules = desiredRadarRules();
    if (!thresholds.length && !radarRules.rules.length) {
      status.textContent = "Select at least one heat level first.";
      return;
    }
    var intent;
    try {
      intent = beginIntent("enable", thresholds, [], radarRules, null, true);
      await runEnableIntent(intent, true);
      selectionsDirty = false;
      status.textContent = thresholds.length
        ? "Deal Bell is on for " + thresholds.length + " heat level" + (thresholds.length === 1 ? "." : "s.")
        : "Deal Bell is on for your Keep Tabs rules.";
    } catch (error) {
      status.textContent = error.message || "Could not turn on Deal Bell.";
    }
  }

  async function saveRadarRules(remoteEnvelope, options) {
    var radarRules = validateRadarRules(remoteEnvelope);
    if (options === undefined) options = {};
    if (!isPlainObject(options) || Object.keys(options).some(function (key) { return key !== "allowPermissionPrompt"; }) ||
        Object.prototype.hasOwnProperty.call(options, "allowPermissionPrompt") &&
          typeof options.allowPermissionPrompt !== "boolean") {
      throw new TypeError("Invalid Keep Tabs save options.");
    }
    var allowPermissionPrompt = options.allowPermissionPrompt === true;
    var thresholds = desiredThresholds();
    if (!thresholds.length && !radarRules.rules.length) {
      await disableNotifications();
      return publishPublicState();
    }
    if (!isSupported()) return publishPublicState();
    var priorIntent = readIntent();
    var enrollmentAuthorized = allowPermissionPrompt || Boolean(
      priorIntent && priorIntent.kind === "enable" && priorIntent.enrollmentAuthorized === true
    );
    var intent = beginIntent("enable", thresholds, [], radarRules, null, enrollmentAuthorized);
    try {
      await runEnableIntent(intent, allowPermissionPrompt);
    } catch (_error) {
      // The public contract returns sanitized state. Callers never receive raw
      // service failures, credentials, or endpoint details.
    }
    return publishPublicState();
  }

  async function disableNotifications() {
    var installation = readInstallation();
    var provisionalInstallation = readProvisionalInstallation();
    var priorIntent = readIntent();
    var cleanupCredentials = priorIntent && Array.isArray(priorIntent.cleanupCredentials)
      ? priorIntent.cleanupCredentials.slice() : [];
    [installation, provisionalInstallation].forEach(function (candidate) {
      if (candidate && !cleanupCredentials.some(function (existing) { return sameCredentials(existing, candidate); })) {
        cleanupCredentials.push({
          installationId: candidate.installationId,
          managementSecret: candidate.managementSecret,
        });
      }
    });
    var priorRadarRules = acknowledgedRadarRules();
    var intent = beginIntent("disable", [], cleanupCredentials, EMPTY_RADAR_RULES, priorRadarRules);
    installationGeneration += 1;
    userActionInProgress = true;
    setBusy(true);
    var localDisabled = !isSupported();
    var firstError = null;
    var resolveLocalCleanup;
    var localCleanupSettled = new Promise(function (resolve) { resolveLocalCleanup = resolve; });
    removeInstallationCredentials();
    applyThresholds([]);
    selectionsDirty = false;
    status.textContent = cleanupCredentials.length
      ? "Deal Bell change pending \u2014 your previous notification settings may still be active."
      : "Deal Bell is off.";

    // Keep local cleanup immediate. The origin-wide lock makes remote cleanup
    // run after any older repair and re-read credentials that repair produced.
    // A newer Enable action cannot inspect PushManager until this local
    // unsubscribe has settled because cleanup holds the shared mutation lock.
    var remoteRequest = cleanupDisableIntent(intent, localCleanupSettled);
    remoteRequest.then(function (result) {
      status.textContent = result.disabled
        ? "Deal Bell is off."
        : "Deal Bell change pending \u2014 your previous notification settings may still be active.";
      publishPublicState();
    }).catch(function (error) {
      failIntent(intent, error);
      status.textContent = "Deal Bell change pending \u2014 your previous notification settings may still be active.";
    });
    try {
      try {
        var registration = isSupported() ? await navigator.serviceWorker.getRegistration() : null;
        var subscription = registration ? await registration.pushManager.getSubscription() : null;
        if (subscription) {
          await subscription.unsubscribe();
          localDisabled = !(await registration.pushManager.getSubscription());
        } else {
          localDisabled = true;
        }
      } catch (error) {
        firstError = error;
      } finally {
        resolveLocalCleanup();
      }

      // Removing either side is sufficient to stop delivery. In particular,
      // a stale/missing server row must never prevent local cleanup.
      if (!localDisabled) {
        var remoteResult = await remoteRequest;
        if (!remoteResult.disabled) throw firstError || remoteResult.error || new Error("Could not disable notifications.");
      }
    } catch (error) {
      failIntent(intent, error);
      status.textContent = "Deal Bell change pending \u2014 your previous notification settings may still be active.";
    } finally {
      userActionInProgress = false;
      setBusy(false);
      refreshState({ preserveStatus: true, skipReconciliation: true }).catch(function () {});
    }
  }

  if (isIos() && !isStandalone()) {
    platformNote.hidden = false;
    platformNote.textContent = "On iPhone and iPad, add this app to your Home Screen before enabling notifications.";
  } else if (!isSupported()) {
    platformNote.hidden = false;
    platformNote.textContent = "This browser does not support Web Push notifications.";
  }

  window.DealNotifications = Object.freeze({
    getPublicState: function () { return lastPublicState || publishPublicState(); },
    subscribeState: subscribePublicState,
    saveRadarRules: saveRadarRules,
  });
  setBusy(false);

  function restoreDialogFocus() {
    if (dialogReturnFocus && typeof dialogReturnFocus.focus === "function") dialogReturnFocus.focus();
  }

  function fallbackControlIsUsable(element) {
    if (!element || element.disabled || !dialog.contains(element)) return false;
    var candidate = element;
    while (candidate) {
      if (candidate.hidden) return false;
      if (candidate === dialog) return true;
      candidate = candidate.parentNode;
    }
    return false;
  }

  function fallbackTabControls() {
    return Array.prototype.slice.call(dialog.querySelectorAll("a[href],button,input,select,textarea,[tabindex]"))
      .filter(function (control) {
        return control.tabIndex >= 0 && fallbackControlIsUsable(control) &&
          (typeof control.getClientRects !== "function" || control.getClientRects().length > 0);
      });
  }

  function containFallbackFocus() {
    if (fallbackBackground && !fallbackControlIsUsable(document.activeElement)) closeButton.focus();
  }

  function beginFallbackModal() {
    fallbackBackground = Array.prototype.slice.call(document.body.children).filter(function (element) {
      return element !== dialog && !element.contains(dialog);
    }).map(function (element) {
      var saved = { element: element, inert: element.getAttribute("inert"), ariaHidden: element.getAttribute("aria-hidden") };
      element.setAttribute("inert", "");
      element.setAttribute("aria-hidden", "true");
      return saved;
    });
    dialog.setAttribute("aria-modal", "true");
  }

  function endFallbackModal() {
    var background = fallbackBackground;
    fallbackBackground = null;
    if (!background) return;
    background.forEach(function (saved) {
      if (saved.inert === null) saved.element.removeAttribute("inert");
      else saved.element.setAttribute("inert", saved.inert);
      if (saved.ariaHidden === null) saved.element.removeAttribute("aria-hidden");
      else saved.element.setAttribute("aria-hidden", saved.ariaHidden);
    });
    dialog.removeAttribute("aria-modal");
  }

  function blockFallbackBackground(event) {
    if (!fallbackBackground || dialog.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    // Keep the guard through click so a closing pointerdown cannot activate the page.
    if (event.type === "click") closeDialog();
  }

  if (!nativeDialog) {
    document.addEventListener("focusin", containFallbackFocus, true);
    document.addEventListener("pointerdown", blockFallbackBackground, true);
    document.addEventListener("mousedown", blockFallbackBackground, true);
    document.addEventListener("click", blockFallbackBackground, true);
  }

  function closeDialog() {
    if (nativeDialog) dialog.close();
    else {
      dialog.removeAttribute("open");
      dialog.hidden = true;
      endFallbackModal();
      restoreDialogFocus();
    }
  }

  function openSettings(opener, showVelocity) {
    if (!nativeDialog && fallbackBackground) return;
    dialogReturnFocus = opener;
    if (velocityPanel) velocityPanel.hidden = !showVelocity;
    if (notificationPanel) notificationPanel.hidden = showVelocity;
    if (settingsTitle) settingsTitle.textContent = showVelocity ? "Velocity settings" : "Choose when the bell rings";
    if (settingsKicker) settingsKicker.textContent = showVelocity ? "Counter settings" : "Ticket notifications";
    if (closeButton) closeButton.setAttribute("aria-label", showVelocity ? "Close velocity settings" : "Close notification settings");
    if (nativeDialog) dialog.showModal();
    else {
      dialog.hidden = false;
      dialog.setAttribute("open", "");
    }
    if (closeButton && typeof closeButton.focus === "function") closeButton.focus();
    if (!nativeDialog) beginFallbackModal();
    selectionsDirty = false;
    refreshState().catch(function () {});
  }
  openButton.addEventListener("click", function () {
    openSettings(openButton, false);
  });
  if (velocityOpenButton) velocityOpenButton.addEventListener("click", function () {
    openSettings(velocityOpenButton, true);
  });
  if (closeButton) {
    closeButton.addEventListener("click", function (event) {
      event.preventDefault();
      closeDialog();
    });
  }
  dialog.addEventListener("close", restoreDialogFocus);
  dialog.addEventListener("keydown", function (event) {
    if (!nativeDialog && dialog.hasAttribute("open") && (event.key === "Escape" || event.key === "Esc")) {
      event.preventDefault();
      closeDialog();
    } else if (!nativeDialog && fallbackBackground && event.key === "Tab") {
      var controls = fallbackTabControls();
      var index = controls.indexOf(document.activeElement);
      if (index === -1 || event.shiftKey && index === 0 || !event.shiftKey && index === controls.length - 1) {
        event.preventDefault();
        ((event.shiftKey ? controls[controls.length - 1] : controls[0]) || closeButton).focus();
      }
    }
  });
  thresholdInputs.forEach(function (input) {
    input.addEventListener("change", function () { selectionsDirty = true; });
  });
  enableButton.addEventListener("click", enableNotifications);
  disableButton.addEventListener("click", disableNotifications);
  dialog.addEventListener("click", function (event) {
    if (event.target === dialog) closeDialog();
  });
  window.addEventListener("focus", function () {
    refreshState().catch(function () {});
  });
  if (window.DealsVelocityThresholds && typeof window.DealsVelocityThresholds.subscribe === "function") {
    var initialVelocityState = true;
    window.DealsVelocityThresholds.subscribe(function () {
      if (initialVelocityState) {
        initialVelocityState = false;
        return;
      }
      requestVelocitySync();
    });
  }
  refreshState().catch(function () {});

  if (typeof module !== "undefined") {
    module.exports = {
      normalizeThresholds: normalizeThresholds,
      base64UrlToUint8Array: base64UrlToUint8Array,
      validateRadarRules: validateRadarRules,
      utf8ByteLength: utf8ByteLength,
      isJsonbCompatibleText: isJsonbCompatibleText,
      jsonbTextByteLength: jsonbTextByteLength,
    };
  }
})();
