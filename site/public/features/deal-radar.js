(function (root) {
  "use strict";

  var STORAGE_KEY = "deal-radar-v1";
  var OWNER_ID = "deal-radar";
  var MAX_ENVELOPE_BYTES = 8 * 1024;
  var HEATS = ["warming", "hot", "surging", "blazing", "on fire", "inferno"];
  var UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var SIMPLE_PRICE_PATTERN = /^\s*\$(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d{2})?\s*$/;
  var LOCAL_ENVELOPE_KEYS = ["activeRuleId", "rules", "schemaVersion"];
  var LOCAL_RULE_KEYS = [
    "excludeTerms", "id", "keywords", "maxSimplePriceCents", "minDiscountTenths",
    "minHeat", "name", "notifyAt", "stores",
  ];
  var REMOTE_RULE_KEYS = [
    "excludeTerms", "id", "keywords", "maxSimplePriceCents", "minDiscountTenths",
    "notifyAt", "stores",
  ];
  var TERMINAL_SYNC_ERROR_CODES = {
    invalid_radar_rules: true,
    radar_rules_too_large: true,
    request_too_large: true,
  };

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

  // Match PostgreSQL jsonb text's separator whitespace before enforcing 8 KiB.
  function jsonbTextByteLength(value) {
    return utf8ByteLength(JSON.stringify(value)) + jsonbSeparatorWhitespace(value);
  }

  function normalizeRadarText(value) {
    if (typeof value !== "string") return "";
    return value.trim().replace(/\s+/g, " ").normalize("NFKC").toLowerCase();
  }

  function isPlainObject(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    var prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  function hasExactKeys(value, expected) {
    var actual = Object.keys(value).sort();
    if (actual.length !== expected.length) return false;
    return expected.every(function (key, index) { return actual[index] === key; });
  }

  function validTermList(value) {
    if (!Array.isArray(value) || value.length > 5) return false;
    var seen = Object.create(null);
    for (var index = 0; index < value.length; index += 1) {
      var term = value[index];
      if (!isJsonbCompatibleText(term) || term !== term.trim()) return false;
      var normalized = normalizeRadarText(term);
      if (!normalized || Array.from(term).length > 40 || seen[normalized]) return false;
      seen[normalized] = true;
    }
    return true;
  }

  function validNotifyAt(value, allowEmpty) {
    if (!Array.isArray(value) || value.length > HEATS.length || (!allowEmpty && !value.length)) return false;
    var canonical = HEATS.filter(function (heat) { return value.indexOf(heat) !== -1; });
    return canonical.length === value.length && canonical.every(function (heat, index) {
      return heat === value[index];
    });
  }

  function validNullableInteger(value, minimum, maximum) {
    return value === null || (Number.isInteger(value) && value >= minimum && value <= maximum);
  }

  function hasCriteria(rule) {
    return Boolean(rule.keywords.length || rule.stores.length || rule.excludeTerms.length ||
      rule.maxSimplePriceCents !== null || rule.minDiscountTenths !== null);
  }

  function validateCommonRule(rule, expectedKeys, local) {
    if (!isPlainObject(rule) || !hasExactKeys(rule, expectedKeys)) throw new TypeError("Invalid Keep Tabs rule.");
    if (typeof rule.id !== "string" || !UUID_PATTERN.test(rule.id)) throw new TypeError("Invalid rule ID.");
    if (!validTermList(rule.keywords) || !validTermList(rule.stores) || !validTermList(rule.excludeTerms)) {
      throw new TypeError("Invalid rule terms.");
    }
    if (rule.keywords.length + rule.stores.length + rule.excludeTerms.length > 15) {
      throw new RangeError("A rule can contain at most 15 terms.");
    }
    if (!validNullableInteger(rule.maxSimplePriceCents, 0, 100000000) ||
        !validNullableInteger(rule.minDiscountTenths, 1, 1000)) {
      throw new TypeError("Invalid numeric criterion.");
    }
    if (!validNotifyAt(rule.notifyAt, local)) throw new TypeError("Invalid notification heat levels.");
    if (!hasCriteria(rule)) throw new TypeError("Add at least one deal criterion.");
    if (local) {
      if (typeof rule.name !== "string" || rule.name !== rule.name.trim() ||
          !isJsonbCompatibleText(rule.name) || Array.from(rule.name).length < 1 ||
          Array.from(rule.name).length > 40) {
        throw new TypeError("Rule name must contain 1 to 40 characters.");
      }
      if (HEATS.indexOf(rule.minHeat) === -1) throw new TypeError("Invalid minimum heat.");
    }
  }

  function validateLocalEnvelope(value) {
    if (!isPlainObject(value) || !hasExactKeys(value, LOCAL_ENVELOPE_KEYS) || value.schemaVersion !== 1 ||
        !Array.isArray(value.rules) || value.rules.length > 5) {
      throw new TypeError("Invalid Keep Tabs saved state.");
    }
    var ids = Object.create(null);
    value.rules.forEach(function (rule) {
      validateCommonRule(rule, LOCAL_RULE_KEYS, true);
      if (ids[rule.id]) throw new TypeError("Duplicate rule ID.");
      ids[rule.id] = true;
    });
    if (value.activeRuleId !== null &&
        (typeof value.activeRuleId !== "string" || !ids[value.activeRuleId])) {
      throw new TypeError("Invalid active rule.");
    }
    if (utf8ByteLength(JSON.stringify(value)) > MAX_ENVELOPE_BYTES) {
      throw new RangeError("Keep Tabs saved state is too large.");
    }
    return JSON.parse(JSON.stringify(value));
  }

  function validateRemoteEnvelope(value) {
    if (!isPlainObject(value) || !hasExactKeys(value, ["rules", "version"]) || value.version !== 1 ||
        !Array.isArray(value.rules) || value.rules.length > 5) {
      throw new TypeError("Invalid Keep Tabs remote state.");
    }
    var ids = Object.create(null);
    value.rules.forEach(function (rule) {
      validateCommonRule(rule, REMOTE_RULE_KEYS, false);
      if (ids[rule.id]) throw new TypeError("Duplicate rule ID.");
      ids[rule.id] = true;
    });
    if (jsonbTextByteLength(value) > MAX_ENVELOPE_BYTES) {
      throw new RangeError("Keep Tabs remote state is too large.");
    }
    return JSON.parse(JSON.stringify(value));
  }

  function projectRemoteEnvelope(localEnvelope) {
    var valid = validateLocalEnvelope(localEnvelope);
    return validateRemoteEnvelope({
      version: 1,
      rules: valid.rules.filter(function (rule) { return rule.notifyAt.length > 0; }).map(function (rule) {
        return {
          id: rule.id,
          keywords: rule.keywords.slice(),
          stores: rule.stores.slice(),
          excludeTerms: rule.excludeTerms.slice(),
          maxSimplePriceCents: rule.maxSimplePriceCents,
          minDiscountTenths: rule.minDiscountTenths,
          notifyAt: rule.notifyAt.slice(),
        };
      }),
    });
  }

  function parseSimplePriceCents(value) {
    if (typeof value !== "string" || !SIMPLE_PRICE_PATTERN.test(value)) return null;
    var numeric = Number(value.trim().slice(1).replace(/,/g, ""));
    if (!Number.isFinite(numeric)) return null;
    var cents = Math.round(numeric * 100);
    return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
  }

  function matchesContent(rule, deal) {
    var title = normalizeRadarText(deal && deal.title);
    var store = normalizeRadarText(deal && deal.store);
    if (rule.keywords.length && !rule.keywords.some(function (term) {
      return title.indexOf(normalizeRadarText(term)) !== -1;
    })) return false;
    if (rule.stores.length && !rule.stores.some(function (term) {
      return store === normalizeRadarText(term);
    })) return false;
    if (rule.excludeTerms.some(function (term) {
      var normalized = normalizeRadarText(term);
      return title.indexOf(normalized) !== -1 || store.indexOf(normalized) !== -1;
    })) return false;
    if (rule.maxSimplePriceCents !== null) {
      var price = parseSimplePriceCents(deal && deal.price);
      if (price === null || price > rule.maxSimplePriceCents) return false;
    }
    if (rule.minDiscountTenths !== null) {
      var discount = deal && deal.discount_percentage;
      if (typeof discount !== "number" || !Number.isFinite(discount) ||
          Math.round(discount * 10) < rule.minDiscountTenths) return false;
    }
    return true;
  }

  function matchesView(rule, deal) {
    return matchesContent(rule, deal) &&
      HEATS.indexOf(String(deal && deal.velocity_label || "")) >= HEATS.indexOf(rule.minHeat);
  }

  function matchesNotification(rule, deal) {
    return rule.notifyAt.indexOf(String(deal && deal.velocity_label || "")) !== -1 && matchesContent(rule, deal);
  }

  function readLocalEnvelope(storage) {
    var empty = { schemaVersion: 1, activeRuleId: null, rules: [] };
    var raw = null;
    try { raw = storage.getItem(STORAGE_KEY); } catch (_error) { return { envelope: empty, invalid: true }; }
    if (raw === null) return { envelope: empty, invalid: false };
    try {
      return { envelope: validateLocalEnvelope(JSON.parse(raw)), invalid: false };
    } catch (_error) {
      return { envelope: empty, invalid: true };
    }
  }

  function writeLocalEnvelope(storage, envelope) {
    var valid = validateLocalEnvelope(envelope);
    storage.setItem(STORAGE_KEY, JSON.stringify(valid));
    return valid;
  }

  function parseTerms(value) {
    var seen = Object.create(null);
    return String(value || "").split(/[,\n]/).map(function (term) { return term.trim(); })
      .filter(function (term) {
        var normalized = normalizeRadarText(term);
        if (!normalized || seen[normalized]) return false;
        seen[normalized] = true;
        return true;
      });
  }

  function remoteEnvelopesEqual(left, right) {
    try { return JSON.stringify(validateRemoteEnvelope(left)) === JSON.stringify(validateRemoteEnvelope(right)); }
    catch (_error) { return false; }
  }

  function createElement(documentObject, tag, className, text) {
    var element = documentObject.createElement(tag);
    if (className) element.className = className;
    if (typeof text === "string") element.textContent = text;
    return element;
  }

  function generateUuid(windowObject) {
    if (windowObject.crypto && typeof windowObject.crypto.randomUUID === "function") {
      return windowObject.crypto.randomUUID();
    }
    var bytes = new Uint8Array(16);
    if (windowObject.crypto && typeof windowObject.crypto.getRandomValues === "function") {
      windowObject.crypto.getRandomValues(bytes);
    } else {
      for (var index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
    }
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    var hex = Array.prototype.map.call(bytes, function (byte) { return (byte + 256).toString(16).slice(1); });
    return hex.slice(0, 4).join("") + "-" + hex.slice(4, 6).join("") + "-" +
      hex.slice(6, 8).join("") + "-" + hex.slice(8, 10).join("") + "-" + hex.slice(10).join("");
  }

  function initializeRadar(windowObject) {
    var documentObject = windowObject.document;
    var app = windowObject.DealsVelocityApp;
    if (!documentObject || !app || documentObject.getElementById("deal-radar-button")) return;
    var railControls = documentObject.querySelector(".rail-controls");
    if (!railControls) return;
    railControls.classList.add("deal-radar-controls");

    var stylesheet = documentObject.createElement("link");
    stylesheet.id = "deal-radar-styles";
    stylesheet.rel = "stylesheet";
    stylesheet.href = "/features/deal-radar.css";
    documentObject.head.appendChild(stylesheet);

    var openButton = createElement(documentObject, "button", "rail-notification-button deal-radar-button", "Keep Tabs");
    openButton.id = "deal-radar-button";
    openButton.type = "button";
    openButton.setAttribute("aria-haspopup", "dialog");
    openButton.setAttribute("aria-controls", "deal-radar-dialog");
    railControls.appendChild(openButton);

    var dialog = createElement(documentObject, "dialog", "deal-radar-dialog");
    dialog.id = "deal-radar-dialog";
    dialog.setAttribute("aria-labelledby", "deal-radar-title");
    var shell = createElement(documentObject, "div", "deal-radar-shell");
    var header = createElement(documentObject, "div", "deal-radar-header");
    var headingWrap = createElement(documentObject, "div");
    headingWrap.appendChild(createElement(documentObject, "p", "deal-radar-kicker", "Personal deal watch"));
    var title = createElement(documentObject, "h2", "", "Keep Tabs on Deals");
    title.id = "deal-radar-title";
    headingWrap.appendChild(title);
    var closeButton = createElement(documentObject, "button", "deal-radar-close", "\u00d7");
    closeButton.type = "button";
    closeButton.setAttribute("aria-label", "Close Keep Tabs");
    closeButton.setAttribute("data-radar-focus-key", "dialog:close");
    header.appendChild(headingWrap);
    header.appendChild(closeButton);
    shell.appendChild(header);
    shell.appendChild(createElement(documentObject, "p", "deal-radar-intro", "Save up to five rules, show current matches, and optionally ring the Deal Bell at exact heat levels."));

    var syncPanel = createElement(documentObject, "div", "deal-radar-sync");
    var syncStatus = createElement(documentObject, "p", "deal-radar-sync-status");
    syncStatus.id = "deal-radar-sync-status";
    syncStatus.setAttribute("role", "status");
    syncStatus.setAttribute("aria-live", "polite");
    syncStatus.setAttribute("tabindex", "-1");
    var retryButton = createElement(documentObject, "button", "deal-radar-secondary", "Retry Deal Bell sync");
    retryButton.type = "button";
    retryButton.hidden = true;
    retryButton.setAttribute("data-radar-focus-key", "sync:retry");
    syncPanel.appendChild(syncStatus);
    syncPanel.appendChild(retryButton);
    shell.appendChild(syncPanel);

    var toolbar = createElement(documentObject, "div", "deal-radar-toolbar");
    var newButton = createElement(documentObject, "button", "deal-radar-primary", "New rule");
    newButton.type = "button";
    newButton.setAttribute("data-radar-focus-key", "toolbar:new");
    var clearButton = createElement(documentObject, "button", "deal-radar-secondary", "Show all tickets");
    clearButton.type = "button";
    clearButton.hidden = true;
    clearButton.setAttribute("data-radar-focus-key", "toolbar:clear");
    toolbar.appendChild(newButton);
    toolbar.appendChild(clearButton);
    shell.appendChild(toolbar);

    var stateNote = createElement(documentObject, "p", "deal-radar-state-note");
    stateNote.setAttribute("role", "status");
    stateNote.setAttribute("aria-live", "polite");
    shell.appendChild(stateNote);
    var ruleList = createElement(documentObject, "ul", "deal-radar-rule-list");
    ruleList.setAttribute("aria-label", "Saved Keep Tabs rules");
    shell.appendChild(ruleList);

    var editor = createElement(documentObject, "section", "deal-radar-editor");
    editor.hidden = true;
    editor.setAttribute("aria-labelledby", "deal-radar-editor-title");
    var editorTitle = createElement(documentObject, "h3", "", "New rule");
    editorTitle.id = "deal-radar-editor-title";
    editor.appendChild(editorTitle);
    var validation = createElement(documentObject, "p", "deal-radar-validation");
    validation.id = "deal-radar-validation";
    validation.setAttribute("role", "alert");
    validation.setAttribute("tabindex", "-1");
    validation.hidden = true;
    editor.appendChild(validation);

    function labeledInput(labelText, id, type, hint) {
      var wrap = createElement(documentObject, "label", "deal-radar-field");
      wrap.appendChild(createElement(documentObject, "span", "", labelText));
      var input = documentObject.createElement("input");
      input.id = id;
      input.type = type;
      wrap.appendChild(input);
      if (hint) wrap.appendChild(createElement(documentObject, "small", "", hint));
      editor.appendChild(wrap);
      return input;
    }

    var nameInput = labeledInput("Rule name", "deal-radar-name", "text", "1\u201340 characters");
    nameInput.maxLength = 40;
    var keywordsInput = labeledInput("Title keywords", "deal-radar-keywords", "text", "Comma-separated; any keyword may match");
    var storesInput = labeledInput("Stores", "deal-radar-stores", "text", "Comma-separated; store names match exactly");
    var exclusionsInput = labeledInput("Exclude terms", "deal-radar-exclusions", "text", "Comma-separated; any match excludes the deal");
    var numericGrid = createElement(documentObject, "div", "deal-radar-numeric-grid");
    var priceLabel = createElement(documentObject, "label", "deal-radar-field");
    priceLabel.appendChild(createElement(documentObject, "span", "", "Maximum simple price"));
    var priceInput = documentObject.createElement("input");
    priceInput.id = "deal-radar-price";
    priceInput.type = "text";
    priceInput.inputMode = "decimal";
    priceInput.placeholder = "100.00";
    priceLabel.appendChild(priceInput);
    priceLabel.appendChild(createElement(documentObject, "small", "", "Ambiguous offers never match"));
    var discountLabel = createElement(documentObject, "label", "deal-radar-field");
    discountLabel.appendChild(createElement(documentObject, "span", "", "Minimum discount %"));
    var discountInput = documentObject.createElement("input");
    discountInput.id = "deal-radar-discount";
    discountInput.type = "number";
    discountInput.min = "0.1";
    discountInput.max = "100";
    discountInput.step = "0.1";
    discountLabel.appendChild(discountInput);
    numericGrid.appendChild(priceLabel);
    numericGrid.appendChild(discountLabel);
    editor.appendChild(numericGrid);

    var heatLabel = createElement(documentObject, "label", "deal-radar-field");
    heatLabel.appendChild(createElement(documentObject, "span", "", "Minimum heat in current view"));
    var minHeatInput = documentObject.createElement("select");
    minHeatInput.id = "deal-radar-min-heat";
    HEATS.forEach(function (heat) {
      var option = documentObject.createElement("option");
      option.value = heat;
      option.textContent = heat.replace(/\b\w/g, function (letter) { return letter.toUpperCase(); });
      minHeatInput.appendChild(option);
    });
    heatLabel.appendChild(minHeatInput);
    editor.appendChild(heatLabel);

    var pushToggleLabel = createElement(documentObject, "label", "deal-radar-push-toggle");
    var pushToggle = documentObject.createElement("input");
    pushToggle.type = "checkbox";
    pushToggle.id = "deal-radar-push-enabled";
    pushToggleLabel.appendChild(pushToggle);
    pushToggleLabel.appendChild(createElement(documentObject, "span", "", "Ring the Deal Bell for matches"));
    editor.appendChild(pushToggleLabel);
    var notifyFieldset = createElement(documentObject, "fieldset", "deal-radar-notify-levels");
    notifyFieldset.appendChild(createElement(documentObject, "legend", "", "Ring at exact heat levels"));
    var notifyInputs = [];
    HEATS.forEach(function (heat) {
      var label = documentObject.createElement("label");
      var input = documentObject.createElement("input");
      input.type = "checkbox";
      input.value = heat;
      label.appendChild(input);
      label.appendChild(createElement(documentObject, "span", "", heat.replace(/\b\w/g, function (letter) { return letter.toUpperCase(); })));
      notifyFieldset.appendChild(label);
      notifyInputs.push(input);
    });
    editor.appendChild(notifyFieldset);
    var pushNote = createElement(documentObject, "p", "deal-radar-push-note");
    editor.appendChild(pushNote);

    var editorActions = createElement(documentObject, "div", "deal-radar-editor-actions");
    var saveButton = createElement(documentObject, "button", "deal-radar-primary", "Save rule");
    saveButton.type = "button";
    var cancelButton = createElement(documentObject, "button", "deal-radar-secondary", "Cancel");
    cancelButton.type = "button";
    editorActions.appendChild(saveButton);
    editorActions.appendChild(cancelButton);
    editor.appendChild(editorActions);
    shell.appendChild(editor);
    dialog.appendChild(shell);
    documentObject.body.appendChild(dialog);

    var loaded = readLocalEnvelope(windowObject.localStorage);
    var envelope = loaded.envelope;
    var invalidStoredState = loaded.invalid;
    var snapshot = app.getCurrentSnapshot();
    var viewOwner = null;
    var editingId = null;
    var returnFocus = openButton;
    var editorReturnFocusKey = "toolbar:new";
    var notificationAdapter = windowObject.DealNotifications || null;
    var notificationState = notificationAdapter ? notificationAdapter.getPublicState() : null;
    var startupSyncAttempted = false;
    var restoringView = true;
    var retryFocusToken = 0;
    var ruleControls = Object.create(null);
    var focusControls = Object.create(null);
    var pendingFocusKeys = null;
    focusControls["dialog:close"] = closeButton;
    focusControls["toolbar:new"] = newButton;
    focusControls["toolbar:clear"] = clearButton;
    focusControls["sync:retry"] = retryButton;

    function focusKey(element) {
      return element && typeof element.getAttribute === "function"
        ? element.getAttribute("data-radar-focus-key") : null;
    }

    function dialogIsOpen() {
      return dialog.open === true || typeof dialog.hasAttribute === "function" && dialog.hasAttribute("open");
    }

    function controlIsUsable(element) {
      if (!element || element.disabled || typeof dialog.contains !== "function" || !dialog.contains(element)) return false;
      var candidate = element;
      while (candidate) {
        if (candidate.hidden) return false;
        if (candidate === dialog) return true;
        candidate = candidate.parentNode;
      }
      return false;
    }

    function focusCandidates(keys) {
      if (!dialogIsOpen()) return false;
      for (var index = 0; index < keys.length; index += 1) {
        var candidate = focusControls[keys[index]];
        if (controlIsUsable(candidate) && typeof candidate.focus === "function") {
          candidate.focus();
          return true;
        }
      }
      return false;
    }

    function queueFocus(keys) {
      pendingFocusKeys = keys.slice();
    }

    function restoreFocusAfterRender(previousFocusKey) {
      if (pendingFocusKeys) {
        var requested = pendingFocusKeys;
        pendingFocusKeys = null;
        if (focusCandidates(requested)) return;
      }
      if (!controlIsUsable(documentObject.activeElement) && previousFocusKey) {
        focusCandidates([previousFocusKey, "toolbar:new", "dialog:close"]);
      }
    }

    function ruleById(id) {
      return envelope.rules.filter(function (rule) { return rule.id === id; })[0] || null;
    }

    function currentMatches(rule) {
      var deals = snapshot && Array.isArray(snapshot.deals) ? snapshot.deals : [];
      return deals.filter(function (deal) { return matchesView(rule, deal); });
    }

    function persist(nextEnvelope) {
      envelope = writeLocalEnvelope(windowObject.localStorage, nextEnvelope);
      invalidStoredState = false;
    }

    function setValidation(message) {
      validation.textContent = message || "";
      validation.hidden = !message;
    }

    function updatePushControls() {
      var supported = Boolean(notificationState && notificationState.supported);
      pushToggle.disabled = !supported;
      notifyInputs.forEach(function (input) { input.disabled = !supported || !pushToggle.checked; });
      notifyFieldset.disabled = !supported || !pushToggle.checked;
      pushNote.textContent = supported
        ? "Exact levels only. Turning on the Deal Bell may ask for notification permission."
        : "Web Push is unavailable here; local Keep Tabs views still work.";
    }

    function terminalSyncBlocked(projection, state) {
      return Boolean(projection && state && state.syncStatus === "error" &&
        TERMINAL_SYNC_ERROR_CODES[state.errorCode] &&
        remoteEnvelopesEqual(projection, state.desiredRadarRules));
    }

    function renderSyncState() {
      if (!notificationAdapter || !notificationState) {
        syncStatus.textContent = "Deal Bell sync is unavailable; local Keep Tabs views still work.";
        retryButton.hidden = true;
        updatePushControls();
        return;
      }
      var localProjection = invalidStoredState ? null : projectRemoteEnvelope(envelope);
      var localDiverged = Boolean(localProjection && (
        !remoteEnvelopesEqual(localProjection, notificationState.desiredRadarRules) ||
        !remoteEnvelopesEqual(localProjection, notificationState.acknowledgedRadarRules)
      ));
      var diverged = localDiverged ||
        !remoteEnvelopesEqual(notificationState.desiredRadarRules, notificationState.acknowledgedRadarRules);
      var terminalBlocked = terminalSyncBlocked(localProjection, notificationState);
      if (diverged || notificationState.syncStatus === "pending" || notificationState.syncStatus === "error") {
        syncStatus.textContent = "Deal Bell change pending \u2014 your previous notification settings may still be active.";
        retryButton.hidden = terminalBlocked;
      } else if (notificationState.enrolled && notificationState.desiredRadarRules.rules.length) {
        syncStatus.textContent = "Deal Bell is synced with Keep Tabs.";
        retryButton.hidden = true;
      } else {
        syncStatus.textContent = "Rules stay on this device until you turn on the Deal Bell.";
        retryButton.hidden = true;
      }
      retryButton.disabled = Boolean(notificationState.busy || terminalBlocked);
      saveButton.disabled = Boolean(notificationState.busy);
      updatePushControls();
    }

    function activateRule(rule, resetPage) {
      var ids = currentMatches(rule).map(function (deal) { return String(deal.thread_id); });
      app.setVisibleThreadIds(OWNER_ID, ids, { resetPage: resetPage });
    }

    function createRuleControls(ruleId) {
      var item = createElement(documentObject, "li", "deal-radar-rule");
      item.setAttribute("data-radar-rule-id", ruleId);
      var copy = createElement(documentObject, "div", "deal-radar-rule-copy");
      var name = createElement(documentObject, "strong");
      var detail = createElement(documentObject, "span");
      var active = createElement(documentObject, "em", "", "Active view");
      copy.appendChild(name);
      copy.appendChild(detail);
      copy.appendChild(active);
      var actions = createElement(documentObject, "div", "deal-radar-rule-actions");
      var show = createElement(documentObject, "button", "deal-radar-secondary", "Show matches");
      show.type = "button";
      show.setAttribute("data-radar-focus-key", "rule:" + ruleId + ":show");
      show.addEventListener("click", function () {
        var rule = ruleById(ruleId);
        if (!rule) return;
        persist({ schemaVersion: 1, activeRuleId: rule.id, rules: envelope.rules });
        activateRule(rule, true);
        renderRules();
      });
      var edit = createElement(documentObject, "button", "deal-radar-secondary", "Edit");
      edit.type = "button";
      edit.setAttribute("data-radar-focus-key", "rule:" + ruleId + ":edit");
      edit.addEventListener("click", function () {
        var rule = ruleById(ruleId);
        if (rule) openEditor(rule);
      });
      var remove = createElement(documentObject, "button", "deal-radar-danger", "Delete");
      remove.type = "button";
      remove.setAttribute("data-radar-focus-key", "rule:" + ruleId + ":delete");
      remove.addEventListener("click", function () {
        var rule = ruleById(ruleId);
        if (rule) deleteRule(rule);
      });
      actions.appendChild(show);
      actions.appendChild(edit);
      actions.appendChild(remove);
      item.appendChild(copy);
      item.appendChild(actions);
      focusControls[focusKey(show)] = show;
      focusControls[focusKey(edit)] = edit;
      focusControls[focusKey(remove)] = remove;
      return { item: item, name: name, detail: detail, active: active };
    }

    function renderRules() {
      var previousFocusKey = focusKey(documentObject.activeElement);
      clearButton.hidden = viewOwner !== OWNER_ID;
      openButton.setAttribute("aria-pressed", viewOwner === OWNER_ID ? "true" : "false");
      if (invalidStoredState) stateNote.textContent = "Saved Keep Tabs data could not be read. Create a valid rule to replace it.";
      else if (!envelope.rules.length) stateNote.textContent = "No rules yet. Create one to filter the current deals.";
      else if (envelope.activeRuleId && viewOwner === null) stateNote.textContent = "Your Keep Tabs rule is saved, but its view is not active.";
      else if (envelope.activeRuleId && viewOwner !== OWNER_ID) stateNote.textContent = "Another feature is controlling the deal list. Your Keep Tabs rule is still saved.";
      else stateNote.textContent = envelope.rules.length + " of 5 rules saved.";
      newButton.disabled = envelope.rules.length >= 5;

      var liveRuleIds = Object.create(null);
      envelope.rules.forEach(function (rule) {
        liveRuleIds[rule.id] = true;
        var controls = ruleControls[rule.id];
        if (!controls) {
          controls = createRuleControls(rule.id);
          ruleControls[rule.id] = controls;
        }
        controls.name.textContent = rule.name;
        var count = currentMatches(rule).length;
        var detail = count + " current match" + (count === 1 ? "" : "es");
        if (rule.notifyAt.length) detail += " \u00b7 bell at " + rule.notifyAt.join(", ");
        controls.detail.textContent = detail;
        controls.active.hidden = !(envelope.activeRuleId === rule.id && viewOwner === OWNER_ID);
        ruleList.appendChild(controls.item);
      });
      Object.keys(ruleControls).forEach(function (ruleId) {
        if (liveRuleIds[ruleId]) return;
        var controls = ruleControls[ruleId];
        if (controls.item.parentNode) controls.item.parentNode.removeChild(controls.item);
        delete focusControls["rule:" + ruleId + ":show"];
        delete focusControls["rule:" + ruleId + ":edit"];
        delete focusControls["rule:" + ruleId + ":delete"];
        delete ruleControls[ruleId];
      });
      renderSyncState();
      restoreFocusAfterRender(previousFocusKey);
    }

    function openEditor(rule) {
      editorReturnFocusKey = focusKey(documentObject.activeElement) || "toolbar:new";
      editingId = rule ? rule.id : null;
      editorTitle.textContent = rule ? "Edit rule" : "New rule";
      nameInput.value = rule ? rule.name : "";
      keywordsInput.value = rule ? rule.keywords.join(", ") : "";
      storesInput.value = rule ? rule.stores.join(", ") : "";
      exclusionsInput.value = rule ? rule.excludeTerms.join(", ") : "";
      priceInput.value = rule && rule.maxSimplePriceCents !== null ? (rule.maxSimplePriceCents / 100).toFixed(2) : "";
      discountInput.value = rule && rule.minDiscountTenths !== null ? String(rule.minDiscountTenths / 10) : "";
      minHeatInput.value = rule ? rule.minHeat : "warming";
      pushToggle.checked = Boolean(rule && rule.notifyAt.length);
      notifyInputs.forEach(function (input) { input.checked = Boolean(rule && rule.notifyAt.indexOf(input.value) !== -1); });
      setValidation("");
      editor.hidden = false;
      updatePushControls();
      nameInput.focus();
    }

    function closeEditor(restoreMode) {
      editingId = null;
      editor.hidden = true;
      setValidation("");
      if (restoreMode === false) return;
      var candidates = [editorReturnFocusKey, "toolbar:new", "dialog:close"];
      if (restoreMode === "after-render") queueFocus(candidates);
      else focusCandidates(candidates);
    }

    function priceCriterion() {
      var value = priceInput.value.trim();
      if (!value) return null;
      if (!/^(?:0|[1-9]\d{0,6})(?:\.\d{1,2})?$/.test(value)) throw new TypeError("Enter a maximum price from 0 to 1,000,000 with up to two decimals.");
      var cents = Math.round(Number(value) * 100);
      if (!Number.isInteger(cents) || cents < 0 || cents > 100000000) throw new RangeError("Maximum price is out of range.");
      return cents;
    }

    function discountCriterion() {
      var value = discountInput.value.trim();
      if (!value) return null;
      var numeric = Number(value);
      var tenths = Math.round(numeric * 10);
      if (!Number.isFinite(numeric) || tenths < 1 || tenths > 1000 || Math.abs(numeric * 10 - tenths) > 0.000001) {
        throw new RangeError("Minimum discount must be 0.1% to 100.0% in tenths.");
      }
      return tenths;
    }

    async function syncRemote(allowPermissionPrompt) {
      if (!notificationAdapter) return null;
      try {
        notificationState = await notificationAdapter.saveRadarRules(projectRemoteEnvelope(envelope), {
          allowPermissionPrompt: Boolean(allowPermissionPrompt),
        });
      } catch (_error) {
        notificationState = notificationAdapter.getPublicState();
      }
      renderSyncState();
      return notificationState;
    }

    async function retryRemoteSync() {
      var token = ++retryFocusToken;
      var ownsFocus = documentObject.activeElement === retryButton && dialogIsOpen();
      if (ownsFocus && typeof syncStatus.focus === "function") syncStatus.focus();
      await syncRemote(false);
      if (!ownsFocus || token !== retryFocusToken || !dialogIsOpen() ||
          documentObject.activeElement !== syncStatus) return;
      if (!retryButton.hidden && !retryButton.disabled && typeof retryButton.focus === "function") {
        retryButton.focus();
      }
    }

    function retryCurrentRemoteSync() {
      if (invalidStoredState) return;
      var projection = projectRemoteEnvelope(envelope);
      if (!terminalSyncBlocked(projection, notificationState)) retryRemoteSync();
    }

    async function saveEditor() {
      var replacingInvalidStorage = invalidStoredState;
      var oldRemote = projectRemoteEnvelope(envelope);
      try {
        var notifyAt = pushToggle.checked ? HEATS.filter(function (heat) {
          return notifyInputs.some(function (input) { return input.value === heat && input.checked; });
        }) : [];
        if (pushToggle.checked && !notifyAt.length) notifyAt = [minHeatInput.value];
        var rule = {
          id: editingId || generateUuid(windowObject),
          name: nameInput.value.trim(),
          keywords: parseTerms(keywordsInput.value),
          stores: parseTerms(storesInput.value),
          excludeTerms: parseTerms(exclusionsInput.value),
          maxSimplePriceCents: priceCriterion(),
          minDiscountTenths: discountCriterion(),
          minHeat: minHeatInput.value,
          notifyAt: notifyAt,
        };
        validateCommonRule(rule, LOCAL_RULE_KEYS, true);
        var priorRule = editingId ? ruleById(editingId) : null;
        var rules = envelope.rules.slice();
        if (editingId) rules = rules.map(function (candidate) { return candidate.id === editingId ? rule : candidate; });
        else {
          if (rules.length >= 5) throw new RangeError("You can save at most five rules.");
          rules.push(rule);
        }
        persist({ schemaVersion: 1, activeRuleId: envelope.activeRuleId, rules: rules });
        if (envelope.activeRuleId === rule.id && viewOwner === OWNER_ID) activateRule(rule, false);
        closeEditor("after-render");
        renderRules();
        var newRemote = projectRemoteEnvelope(envelope);
        var adapterMismatch = Boolean(notificationState && (
          !remoteEnvelopesEqual(newRemote, notificationState.desiredRadarRules) ||
          !remoteEnvelopesEqual(newRemote, notificationState.acknowledgedRadarRules)
        ));
        var terminalUnchanged = terminalSyncBlocked(newRemote, notificationState);
        if (!terminalUnchanged && (
          !remoteEnvelopesEqual(oldRemote, newRemote) || replacingInvalidStorage && adapterMismatch
        )) {
          var firstEnable = Boolean(rule.notifyAt.length && (!priorRule || !priorRule.notifyAt.length));
          await syncRemote(firstEnable);
        }
      } catch (error) {
        setValidation(error && error.message ? error.message : "This rule could not be saved.");
        validation.focus();
      }
    }

    async function deleteRule(rule) {
      if (typeof windowObject.confirm === "function" && !windowObject.confirm("Delete \"" + rule.name + "\"?")) return;
      var oldRemote = projectRemoteEnvelope(envelope);
      var wasActive = envelope.activeRuleId === rule.id;
      var ruleIndex = envelope.rules.indexOf(rule);
      var nextRule = envelope.rules[ruleIndex + 1] || envelope.rules[ruleIndex - 1] || null;
      queueFocus([
        nextRule ? "rule:" + nextRule.id + ":delete" : "toolbar:new",
        "toolbar:new",
        "dialog:close",
      ]);
      var rules = envelope.rules.filter(function (candidate) { return candidate.id !== rule.id; });
      persist({ schemaVersion: 1, activeRuleId: wasActive ? null : envelope.activeRuleId, rules: rules });
      if (editingId === rule.id) closeEditor(false);
      if (wasActive) app.clearVisibleThreadIds(OWNER_ID);
      renderRules();
      if (!remoteEnvelopesEqual(oldRemote, projectRemoteEnvelope(envelope))) await syncRemote(false);
    }

    function closeDialog() {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
      if (returnFocus && typeof returnFocus.focus === "function") returnFocus.focus();
    }

    openButton.addEventListener("click", function () {
      returnFocus = documentObject.activeElement || openButton;
      renderRules();
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
      closeButton.focus();
    });
    closeButton.addEventListener("click", closeDialog);
    dialog.addEventListener("close", function () {
      if (returnFocus && typeof returnFocus.focus === "function") returnFocus.focus();
    });
    dialog.addEventListener("click", function (event) { if (event.target === dialog) closeDialog(); });
    newButton.addEventListener("click", function () { openEditor(null); });
    cancelButton.addEventListener("click", closeEditor);
    saveButton.addEventListener("click", function () { saveEditor(); });
    clearButton.addEventListener("click", function () {
      persist({ schemaVersion: 1, activeRuleId: null, rules: envelope.rules });
      app.clearVisibleThreadIds(OWNER_ID);
      renderRules();
    });
    pushToggle.addEventListener("change", function () {
      if (pushToggle.checked && !notifyInputs.some(function (input) { return input.checked; })) {
        notifyInputs.forEach(function (input) { input.checked = input.value === minHeatInput.value; });
      }
      updatePushControls();
    });
    retryButton.addEventListener("click", retryCurrentRemoteSync);

    app.subscribeViewOwner(function (owner) {
      viewOwner = owner;
      renderRules();
    });
    app.subscribeSnapshots(function (nextSnapshot) {
      snapshot = nextSnapshot;
      var active = ruleById(envelope.activeRuleId);
      if (active && (viewOwner === OWNER_ID || (restoringView && viewOwner === null))) activateRule(active, false);
      restoringView = false;
      renderRules();
    });
    if (notificationAdapter) {
      notificationAdapter.subscribeState(function (nextState) {
        notificationState = nextState;
        renderSyncState();
        if (!startupSyncAttempted && !invalidStoredState) {
          startupSyncAttempted = true;
          var desired = projectRemoteEnvelope(envelope);
          var terminalUnchanged = terminalSyncBlocked(desired, nextState);
          if (!terminalUnchanged && (
            !remoteEnvelopesEqual(desired, nextState.desiredRadarRules) ||
            !remoteEnvelopesEqual(desired, nextState.acknowledgedRadarRules)
          )) syncRemote(false);
        }
      });
    }
    renderRules();
  }

  var publicApi = {
    HEATS: HEATS.slice(),
    STORAGE_KEY: STORAGE_KEY,
    matchesContent: matchesContent,
    matchesNotification: matchesNotification,
    matchesView: matchesView,
    normalizeRadarText: normalizeRadarText,
    isJsonbCompatibleText: isJsonbCompatibleText,
    jsonbTextByteLength: jsonbTextByteLength,
    parseSimplePriceCents: parseSimplePriceCents,
    parseTerms: parseTerms,
    projectRemoteEnvelope: projectRemoteEnvelope,
    readLocalEnvelope: readLocalEnvelope,
    remoteEnvelopesEqual: remoteEnvelopesEqual,
    utf8ByteLength: utf8ByteLength,
    validateLocalEnvelope: validateLocalEnvelope,
    validateRemoteEnvelope: validateRemoteEnvelope,
    writeLocalEnvelope: writeLocalEnvelope,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = publicApi;
  if (root && root.document) initializeRadar(root);
})(typeof window !== "undefined" ? window : null);
