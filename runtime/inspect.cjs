"use strict";
/**
 * Standalone inspector for Playwright page.evaluate.
 *
 * module.exports = function inspect(expected) — the exported function is
 * fully self-contained (no imports, no closure deps) so it can be serialized
 * and evaluated inside the page.
 *
 * expected: required plain-text substring that must appear on the page
 *           (whitespace-normalized comparison).
 *
 * Returns: { errors: string[], width: number, height: number }
 *
 * Detected problems:
 *   - blank document (no body text)
 *   - missing expected text
 *   - horizontal page overflow > 2px
 *   - visible, enabled buttons/links clipped horizontally outside the viewport
 *     or clipped by an overflow:hidden/clip ancestor
 *   - visible broken images
 *
 * Avoids false positives for horizontally scrollable strips (overflow-x
 * auto/scroll/overlay ancestors), hidden controls, and vertical scrolling.
 * Bounded: max 10 errors, max 200 scanned elements; never throws.
 */
module.exports = function inspect(expected) {
  var MAX_ERRORS = 10;
  var MAX_SCANNED = 200;
  var MAX_DEPTH = 30;
  var errors = [];
  var width = 0;
  var height = 0;
  var scanned = 0;

  function push(msg) {
    if (errors.length < MAX_ERRORS) errors.push(msg);
  }
  function budget() {
    return scanned < MAX_SCANNED && errors.length < MAX_ERRORS;
  }
  function norm(s) {
    return String(s == null ? "" : s)
      .replace(/\s+/g, " ")
      .trim();
  }
  function describe(el) {
    var t = norm(
      el.textContent ||
        el.value ||
        (el.getAttribute && el.getAttribute("aria-label")) ||
        "",
    );
    if (t.length > 60) t = t.slice(0, 60) + "\u2026";
    return t ? '"' + t + '"' : "";
  }
  function styleOf(el) {
    return window.getComputedStyle(el);
  }
  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    var cs;
    try {
      cs = styleOf(el);
    } catch (e) {
      return false;
    }
    if (
      cs.display === "none" ||
      cs.visibility === "hidden" ||
      cs.visibility === "collapse"
    )
      return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function isEnabled(el) {
    if ("disabled" in el && el.disabled) return false;
    if (el.getAttribute && el.getAttribute("aria-disabled") === "true")
      return false;
    return true;
  }
  // Ancestor that scrolls horizontally on purpose (intentional strip).
  function inScrollable(el) {
    var p = el.parentElement;
    var depth = 0;
    while (p && depth < MAX_DEPTH) {
      var cs;
      try {
        cs = styleOf(p);
      } catch (e) {
        return false;
      }
      if (
        cs.overflowX === "auto" ||
        cs.overflowX === "scroll" ||
        cs.overflowX === "overlay"
      )
        return true;
      p = p.parentElement;
      depth++;
    }
    return false;
  }
  // Nearest ancestor clipping horizontally (overflow hidden/clip).
  function hiddenClipper(el) {
    var p = el.parentElement;
    var depth = 0;
    while (p && depth < MAX_DEPTH) {
      var cs;
      try {
        cs = styleOf(p);
      } catch (e) {
        return null;
      }
      if (cs.overflowX === "hidden" || cs.overflowX === "clip") return p;
      p = p.parentElement;
      depth++;
    }
    return null;
  }

  try {
    width = window.innerWidth || 0;
    height = window.innerHeight || 0;

    if (typeof expected !== "string" || expected.trim() === "") {
      push(
        "expected: a non-empty plain-text substring is required but was not provided",
      );
      return { errors: errors, width: width, height: height };
    }
    var target = norm(expected);

    // --- blank document / missing expected text -------------------------
    var body = document.body;
    // innerText still includes transparent text and offscreen labels. Require
    // matching text in a rendered region of the captured viewport.
    var visible = [];
    if (body) {
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let n = 0; n < 5000 && walker.nextNode(); n++) {
        const node = walker.currentNode;
        if (!node.data.trim()) continue;
        const parent = node.parentElement;
        if (
          !parent ||
          !parent.checkVisibility({
            opacityProperty: true,
            visibilityProperty: true,
          })
        )
          continue;
        if (styleOf(parent).color === "rgba(0, 0, 0, 0)") continue;
        range.selectNodeContents(node);
        if (
          Array.from(range.getClientRects()).some(
            (r) =>
              r.width > 0 &&
              r.height > 0 &&
              r.bottom > 0 &&
              r.top < height &&
              r.right > 0 &&
              r.left < width,
          )
        )
          visible.push(node.data);
      }
    }
    var bodyText = norm(visible.join(" "));
    if (!body || bodyText === "") {
      push("blank document: no visible text in body");
    } else if (bodyText.indexOf(target) === -1) {
      push('missing expected text: "' + target + '"');
    }

    // --- horizontal page overflow (> 2px tolerance) ----------------------
    var docEl = document.documentElement;
    if (docEl && docEl.scrollWidth > width + 2) {
      push(
        "horizontal page overflow: scrollWidth " +
          docEl.scrollWidth +
          "px exceeds innerWidth " +
          width +
          "px",
      );
    }

    // --- visible enabled buttons / links clipped horizontally ------------
    var controls = document.querySelectorAll(
      'a[href], button, input[type="button"], input[type="submit"], input[type="reset"], [role="button"]',
    );
    for (var i = 0; i < controls.length; i++) {
      if (!budget()) break;
      var el = controls[i];
      scanned++;
      if (!isVisible(el) || !isEnabled(el)) continue;
      if (inScrollable(el)) continue; // intentional horizontally scrollable strip
      var r = el.getBoundingClientRect();
      var tag = el.tagName.toLowerCase();
      if (r.right > width + 2 || r.left < -2 || r.right < -2) {
        push(
          "control clipped outside viewport horizontally: <" +
            tag +
            "> " +
            describe(el),
        );
      } else {
        var clipper = hiddenClipper(el);
        if (clipper) {
          var cr = clipper.getBoundingClientRect();
          if (r.left < cr.left - 2 || r.right > cr.right + 2) {
            push(
              "control clipped by overflow:hidden ancestor: <" +
                tag +
                "> " +
                describe(el),
            );
          }
        }
      }
    }

    // --- visible broken images --------------------------------------------
    var imgs = document.querySelectorAll("img");
    for (var j = 0; j < imgs.length; j++) {
      if (!budget()) break;
      var img = imgs[j];
      scanned++;
      if (!isVisible(img)) continue;
      if (img.complete && img.naturalWidth === 0) {
        push(
          'broken image: "' +
            (img.getAttribute("alt") || "image").slice(0, 80) +
            '"',
        );
      }
    }
  } catch (e) {
    push("inspect error: " + (e && e.message ? e.message : String(e)));
  }

  if (errors.length > MAX_ERRORS) errors = errors.slice(0, MAX_ERRORS);
  return { errors: errors, width: width, height: height };
};
