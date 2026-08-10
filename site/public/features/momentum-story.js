(function initializeMomentumStory(root, factory) {
  var implementation = factory();

  if (typeof module === "object" && module.exports) {
    module.exports = implementation;
  }
  if (root && root.document) {
    implementation.install(root);
  }
})(typeof window !== "undefined" ? window : null, function createMomentumStory() {
  "use strict";

  var SVG_NAMESPACE = "http://www.w3.org/2000/svg";
  var BUCKET_COUNT = 16;
  var VIEWBOX_WIDTH = 160;
  var VIEWBOX_HEIGHT = 24;
  var PADDING = 2;
  var SAFE_INTEGER_LIMIT = 9007199254740991;
  var titleSequence = 0;

  function isSafeInteger(value) {
    return typeof value === "number"
      && isFinite(value)
      && Math.floor(value) === value
      && Math.abs(value) <= SAFE_INTEGER_LIMIT;
  }

  function readSparklineVotes(deal) {
    if (!deal || typeof deal !== "object" || Array.isArray(deal)) return null;
    if (!isSafeInteger(deal.votes)) return null;

    var story = deal.momentum_story;
    if (!story || typeof story !== "object" || Array.isArray(story)) return null;
    var keys = Object.keys(story);
    if (keys.length !== 1 || keys[0] !== "sparkline_votes") return null;

    var values = story.sparkline_votes;
    if (!Array.isArray(values) || values.length !== BUCKET_COUNT) return null;
    for (var index = 0; index < values.length; index += 1) {
      if (values[index] !== null && !isSafeInteger(values[index])) return null;
    }
    if (values[BUCKET_COUNT - 1] !== deal.votes) return null;
    return values;
  }

  function buildChartModel(values) {
    if (!Array.isArray(values) || values.length !== BUCKET_COUNT) return null;

    var observed = [];
    var minimum = Infinity;
    var maximum = -Infinity;
    var index;
    for (index = 0; index < values.length; index += 1) {
      var value = values[index];
      if (value === null) continue;
      if (!isSafeInteger(value)) return null;
      observed.push({ index: index, value: value });
      if (value < minimum) minimum = value;
      if (value > maximum) maximum = value;
    }
    if (observed.length < 2) return null;

    var usableWidth = VIEWBOX_WIDTH - 2 * PADDING;
    var usableHeight = VIEWBOX_HEIGHT - 2 * PADDING;
    var points = [];
    for (index = 0; index < observed.length; index += 1) {
      var sample = observed[index];
      var x = PADDING + (sample.index / (BUCKET_COUNT - 1)) * usableWidth;
      var y = VIEWBOX_HEIGHT / 2;
      if (maximum !== minimum) {
        y = PADDING + ((maximum - sample.value) / (maximum - minimum)) * usableHeight;
      }
      if (!isFinite(x) || !isFinite(y)) return null;
      points.push({ index: sample.index, value: sample.value, x: x, y: y });
    }

    var segments = [];
    var segment = [];
    var pointByIndex = Object.create(null);
    for (index = 0; index < points.length; index += 1) {
      pointByIndex[points[index].index] = points[index];
    }
    for (index = 0; index < values.length; index += 1) {
      if (values[index] === null) {
        if (segment.length) segments.push(segment);
        segment = [];
      } else {
        segment.push(pointByIndex[index]);
      }
    }
    if (segment.length) segments.push(segment);

    return {
      firstValue: points[0].value,
      latestValue: points[points.length - 1].value,
      observedCount: points.length,
      points: points,
      segments: segments,
    };
  }

  function formatCoordinate(value) {
    var rounded = Math.round(value * 100) / 100;
    return String(rounded === 0 ? 0 : rounded);
  }

  function accessibleTitle(model) {
    return "Vote history over up to 8 hours, from "
      + model.firstValue
      + " to "
      + model.latestValue
      + " votes, "
      + model.observedCount
      + " of 16 intervals observed.";
  }

  function createChart(documentObject, model, version) {
    titleSequence += 1;
    var titleId = "momentum-story-title-" + titleSequence;
    var svg = documentObject.createElementNS(SVG_NAMESPACE, "svg");
    svg.setAttribute("class", "momentum-story");
    svg.setAttribute("viewBox", "0 0 " + VIEWBOX_WIDTH + " " + VIEWBOX_HEIGHT);
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.setAttribute("role", "img");
    svg.setAttribute("focusable", "false");
    svg.setAttribute("aria-labelledby", titleId);
    svg.setAttribute("data-momentum-version", typeof version === "string" ? version : "");

    var title = documentObject.createElementNS(SVG_NAMESPACE, "title");
    title.setAttribute("id", titleId);
    title.textContent = accessibleTitle(model);
    svg.appendChild(title);

    for (var segmentIndex = 0; segmentIndex < model.segments.length; segmentIndex += 1) {
      var segment = model.segments[segmentIndex];
      if (segment.length < 2) continue;
      var commands = [];
      for (var pointIndex = 0; pointIndex < segment.length; pointIndex += 1) {
        var point = segment[pointIndex];
        commands.push(
          (pointIndex === 0 ? "M " : "L ")
            + formatCoordinate(point.x)
            + " "
            + formatCoordinate(point.y),
        );
      }
      var path = documentObject.createElementNS(SVG_NAMESPACE, "path");
      path.setAttribute("class", "momentum-story-line");
      path.setAttribute("d", commands.join(" "));
      path.setAttribute("vector-effect", "non-scaling-stroke");
      svg.appendChild(path);
    }

    for (var index = 0; index < model.points.length; index += 1) {
      var sample = model.points[index];
      var circle = documentObject.createElementNS(SVG_NAMESPACE, "circle");
      circle.setAttribute("class", "momentum-story-point");
      circle.setAttribute("cx", formatCoordinate(sample.x));
      circle.setAttribute("cy", formatCoordinate(sample.y));
      circle.setAttribute("r", "1.7");
      circle.setAttribute("vector-effect", "non-scaling-stroke");
      svg.appendChild(circle);
    }

    return svg;
  }

  function removeChart(ticket) {
    var existing = ticket.querySelector(".momentum-story");
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
  }

  function enhanceRenderedCards(container, snapshot, documentObject) {
    if (!container || !snapshot || !Array.isArray(snapshot.deals) || !documentObject) return;

    var dealsByThread = Object.create(null);
    for (var dealIndex = 0; dealIndex < snapshot.deals.length; dealIndex += 1) {
      var deal = snapshot.deals[dealIndex];
      if (deal && typeof deal.thread_id === "string") dealsByThread[deal.thread_id] = deal;
    }

    var tickets = container.querySelectorAll("article.ticket[data-thread-id]");
    for (var ticketIndex = 0; ticketIndex < tickets.length; ticketIndex += 1) {
      var ticket = tickets[ticketIndex];
      var existing = ticket.querySelector(".momentum-story");
      var dealForTicket = dealsByThread[ticket.getAttribute("data-thread-id")];
      var values = readSparklineVotes(dealForTicket);
      var model = values ? buildChartModel(values) : null;

      if (!model) {
        if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
        continue;
      }
      if (
        existing
        && existing.getAttribute("data-momentum-version") === snapshot.version
      ) {
        continue;
      }

      removeChart(ticket);
      var rateRow = ticket.querySelector(".ticket-rate-row");
      if (!rateRow || !rateRow.parentNode) continue;
      var chart = createChart(documentObject, model, snapshot.version);
      rateRow.parentNode.insertBefore(chart, rateRow.nextSibling);
    }
  }

  function reportFailure(rootObject, error) {
    if (rootObject.console && typeof rootObject.console.error === "function") {
      rootObject.console.error("Momentum Story enhancement failed.", error);
    }
  }

  function ensureStyles(documentObject) {
    if (documentObject.getElementById("momentum-story-styles")) return;
    var link = documentObject.createElement("link");
    link.setAttribute("id", "momentum-story-styles");
    link.setAttribute("rel", "stylesheet");
    link.setAttribute("href", "/features/momentum-story.css");
    documentObject.head.appendChild(link);
  }

  function install(rootObject) {
    var application = rootObject && rootObject.DealsVelocityApp;
    var documentObject = rootObject && rootObject.document;
    var container = documentObject && documentObject.querySelector("#deals-list");
    if (
      !application
      || typeof application.subscribeSnapshots !== "function"
      || !documentObject
      || !container
    ) {
      return { installed: false };
    }

    ensureStyles(documentObject);
    var currentSnapshot = null;
    var render = function renderMomentum(snapshot) {
      currentSnapshot = snapshot;
      try {
        enhanceRenderedCards(container, snapshot, documentObject);
      } catch (error) {
        reportFailure(rootObject, error);
      }
    };
    var unsubscribe = application.subscribeSnapshots(render);
    var observer = null;
    if (typeof rootObject.MutationObserver === "function") {
      observer = new rootObject.MutationObserver(function handleTicketMutation() {
        if (!currentSnapshot) return;
        try {
          enhanceRenderedCards(container, currentSnapshot, documentObject);
        } catch (error) {
          reportFailure(rootObject, error);
        }
      });
      observer.observe(container, { childList: true, subtree: true });
    }

    return { installed: true, observer: observer, unsubscribe: unsubscribe };
  }

  return {
    accessibleTitle: accessibleTitle,
    buildChartModel: buildChartModel,
    enhanceRenderedCards: enhanceRenderedCards,
    install: install,
    readSparklineVotes: readSparklineVotes,
  };
});
