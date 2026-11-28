/**
 * Shared feedback interface for the Chrome extension and the review widget.
 * The web widget supplies an authenticated transport and a limited anchor.
 */
(function () {
  'use strict';

  const review = document.currentScript?.id === 'uxfb-review-runtime'
    ? globalThis.uxfbReview
    : null;
  // Loopback pages can load the extension and the web widget in separate
  // worlds. Give the explicitly instrumented preview one set of controls.
  if (!review && document.querySelector('script[src="/__review/widget.js"][data-project]')) return;
  if (!review && (typeof chrome === 'undefined' || !chrome.storage?.local)) return;
  if (globalThis.uxfbInitialized) return;
  globalThis.uxfbInitialized = true;
  if (review) delete globalThis.uxfbReview;

  const STORAGE_KEY = 'ux_feedback_comments';
  let mode = false;
  let comments = [];
  let sidebarEl = null;
  let editorEl = null;
  let currentTargetEl = null;
  let currentTargetMetadata = null;
  let editingCommentId = null;
  let onlyOutstanding = false;
  let activeCommentId = null;
  let openCommentId = null;
  let loadedPageKey;
  let storageRevision = 0;
  let reviewPageVisit = 0;
  const uiRoots = new WeakSet();
  const capturedTargets = new Map();
  const flashes = new Map();

  // ── Utilities ──────────────────────────────────────────────────────

  function generateId() {
    return 'c_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  }

  // ── DOM Selector & XPath ───────────────────────────────────────────

  function uniqueIdSelector(el) {
    if (!el.id) return null;
    const selector = '#' + CSS.escape(el.id);
    return querySelectorSafe(selector) === el ? selector : null;
  }

  function getCssSelector(el, structural = false) {
    const path = [];
    let current = el;
    while (current) {
      const idSelector = !structural && uniqueIdSelector(current);
      if (idSelector) {
        path.unshift(idSelector);
        break;
      }
      let segment = CSS.escape(current.localName || current.tagName.toLowerCase());
      if (!structural && current !== document.body && current !== document.documentElement &&
          current.classList.length) {
        // body and html carry state classes (vector-below-page-title, and the
        // like) that appear and disappear as the page scrolls. Baking them into
        // the selector makes a comment on a top-level div unresolvable the
        // moment that class changes, so a second click cannot find it.
        segment += '.' + Array.from(current.classList).map(CSS.escape).join('.');
      }
      const parent = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(
          (c) => c.tagName === current.tagName
        );
        if (siblings.length > 1) {
          const index = siblings.indexOf(current) + 1;
          segment += ':nth-of-type(' + index + ')';
        }
      }
      path.unshift(segment);
      current = parent;
    }
    return path.join(' > ');
  }

  function getXPath(el) {
    const segments = [];
    let current = el;
    while (current) {
      const name = current.localName || current.tagName.toLowerCase();
      let segment = current.namespaceURI === 'http://www.w3.org/1999/xhtml' ||
        !current.namespaceURI ? name : '*[local-name()="' + name + '"]';
      const parent = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(
          (c) => c.tagName === current.tagName
        );
        if (siblings.length > 1) {
          const index = siblings.indexOf(current) + 1;
          segment = segment + '[' + index + ']';
        }
      }
      segments.unshift(segment);
      current = parent;
    }
    return '/' + segments.join('/');
  }

  function getAttributes(el) {
    const attrs = Object.fromEntries(Array.from(el.attributes, (attr) => [attr.name, attr.value]));
    const flash = flashes.get(el);
    if (flash) {
      if (flash.style === null) delete attrs.style;
      else attrs.style = flash.style;
    }
    return attrs;
  }

  function appendUi(node) {
    uiRoots.add(node);
    document.body.appendChild(node);
  }

  function pageText(el, limit) {
    if (el !== document.body && el !== document.documentElement) {
      return el.textContent.trim().slice(0, limit);
    }
    function walk(node) {
      if (uiRoots.has(node)) return '';
      if (node.nodeType === 3) return node.nodeValue;
      return Array.from(node.childNodes).map(walk).join('');
    }
    return (el.childNodes ? walk(el) : el.textContent).trim().slice(0, limit);
  }

  function getComputedStyles(el) {
    const cs = window.getComputedStyle(el);
    // getPropertyValue takes CSS (kebab-case) names; the camelCase key is kept
    // in the output for consumers. Reading camelCase from getPropertyValue
    // silently yields '' in a real browser.
    const important = [
      ['display', 'display'], ['visibility', 'visibility'], ['opacity', 'opacity'],
      ['position', 'position'], ['width', 'width'], ['height', 'height'],
      ['color', 'color'], ['backgroundColor', 'background-color'],
      ['fontSize', 'font-size'], ['fontWeight', 'font-weight'],
      ['textAlign', 'text-align'], ['borderWidth', 'border-width'],
      ['borderRadius', 'border-radius'], ['margin', 'margin'],
      ['padding', 'padding'], ['zIndex', 'z-index'],
    ];
    const styles = {};
    for (const [key, cssProp] of important) {
      styles[key] = cs.getPropertyValue(cssProp).trim();
    }
    return styles;
  }

  function getAncestors(el) {
    const ancestors = [];
    let current = el.parentElement;
    while (current && current !== document.documentElement) {
      ancestors.push({
        tag: current.tagName.toLowerCase(),
        selector: getCssSelector(current),
        text: pageText(current, 100),
      });
      current = current.parentElement;
    }
    return ancestors;
  }

  function getSiblings(el) {
    const parent = el.parentElement;
    if (!parent) return [];
    return Array.from(parent.children)
      .filter((c) => c !== el && !uiRoots.has(c))
      .map((c) => ({
        tag: c.tagName.toLowerCase(),
        selector: getCssSelector(c),
        text: pageText(c, 100),
      }));
  }

  function getRects(el) {
    const rect = el.getBoundingClientRect();
    return {
      viewport: {
        x: rect.x, y: rect.y, width: rect.width, height: rect.height,
        top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left,
      },
      page: {
        x: rect.x + window.scrollX, y: rect.y + window.scrollY,
        width: rect.width, height: rect.height,
      },
    };
  }

  function isVisible(el) {
    if (!el || el === document.documentElement) return true;
    if (el.checkVisibility) {
      return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    }
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function getInteractionState(el) {
    return {
      tagName: el.tagName.toLowerCase(),
      hasFocus: el === document.activeElement,
      isHovered: el.matches(':hover'),
      isFocused: el.matches(':focus'),
      isEnabled: !el.disabled,
      isChecked: el.checked || false,
      isExpanded: el.getAttribute('aria-expanded') || null,
      role: el.getAttribute('role') || null,
      tabIndex: el.tabIndex,
    };
  }

  // ── Metadata Capture ───────────────────────────────────────────────

  function captureElementMetadata(el) {
    if (review) {
      return review.capture(el, {
        id: globalThis.crypto?.randomUUID?.() || generateId(),
        selector: getCssSelector(el, true),
        xpath: getXPath(el),
        tagName: el.tagName.toLowerCase(),
      });
    }
    return {
      id: generateId(),
      selector: getCssSelector(el),
      xpath: getXPath(el),
      tagName: el.tagName.toLowerCase(),
      text: pageText(el, 500),
      attributes: getAttributes(el),
      computedStyle: getComputedStyles(el),
      rects: getRects(el),
      ancestors: getAncestors(el),
      siblings: getSiblings(el),
      visibility: isVisible(el),
      interactionState: getInteractionState(el),
      capturedAt: new Date().toISOString(),
    };
  }

  // ── Persistence ────────────────────────────────────────────────────

  /**
   * Comments are scoped per page (origin + pathname), matching the goal's
   * "comments stored locally per page" decision. A single global key would leak
   * one demo site's comments and badges onto every other site the designer
   * visits, and their selectors would not resolve there.
   */
  function pageStorageKey() {
    if (review) return window.location.pathname;
    return STORAGE_KEY + ':' + window.location.origin + window.location.pathname;
  }

  function updateStoredComments(stored) {
    comments = Array.isArray(stored) ? stored : [];
    const ids = new Set(comments.map((comment) => comment.metadata.id));
    for (const id of capturedTargets.keys()) {
      if (!ids.has(id) && id !== currentTargetMetadata?.id) capturedTargets.delete(id);
    }
    if (!comments.some((comment) => comment.id === activeCommentId)) activeCommentId = null;
    if (!comments.some((comment) => comment.id === openCommentId)) openCommentId = null;
    refreshAllBadges();
    updateSidebar();
  }

  function showReviewError(error) {
    if (error.signInRequired) {
      closeExisting();
      updateStoredComments([]);
    }
    showNotice(error.message);
  }

  function loadComments() {
    if (review && !review.allowsPage()) return;
    const key = pageStorageKey();
    loadedPageKey = key;
    if (review) {
      const revision = ++storageRevision;
      review.load(key).then((stored) => {
        if (revision === storageRevision && key === pageStorageKey() && review.allowsPage()) {
          updateStoredComments(stored);
        }
      }, (error) => {
        if (revision === storageRevision && key === pageStorageKey() && review.allowsPage()) {
          showReviewError(error);
        }
      });
      return;
    }
    const revision = storageRevision;
    chrome.storage.local.get([key], (data) => {
      if (chrome.runtime.lastError) {
        showNotice('Could not load comments. ' + chrome.runtime.lastError.message);
      } else if (revision === storageRevision && key === pageStorageKey()) {
        updateStoredComments(data[key]);
      }
    });
  }

  function onPageAddressChanged() {
    const key = pageStorageKey();
    if (loadedPageKey === key) return;
    if (review) {
      loadedPageKey = key;
      storageRevision++;
      reviewPageVisit++;
      if (!mode) {
        closeEditor();
        closeExisting();
      }
      setMode(false);
      for (const [element, flash] of flashes) clearFlash(element, flash);
      const notice = document.getElementById('uxfb-notice');
      if (notice && uiRoots.has(notice)) {
        clearTimeout(notice._uxfbTimer);
        notice.remove();
      }
      sidebarEl.style.display = 'none';
      review.launcher.hidden = !review.allowsPage();
      updateStoredComments([]);
      loadComments();
      return;
    }
    setMode(false);
    updateStoredComments([]);
    loadComments();
  }

  function canUseReviewPage() {
    if (!review) return true;
    if (loadedPageKey !== pageStorageKey()) onPageAddressChanged();
    return review.allowsPage();
  }

  function onCommentsChanged(changes, area) {
    const change = changes[pageStorageKey()];
    if (area !== 'local' || !change) return;
    storageRevision++;
    updateStoredComments(change.newValue);
  }

  function mutateComments(operation, callback) {
    if (review) {
      if (!canUseReviewPage()) {
        callback?.({ success: false });
        return;
      }
      const key = pageStorageKey();
      const revision = storageRevision;
      const visit = reviewPageVisit;
      review.mutate(key, operation).then((stored) => {
        if (visit !== reviewPageVisit || key !== pageStorageKey() || !review.allowsPage()) return;
        if (revision === storageRevision) {
          storageRevision++;
          updateStoredComments(stored);
        } else {
          loadComments();
        }
        callback?.({ success: true });
      }, (error) => {
        if (visit === reviewPageVisit && key === pageStorageKey() && review.allowsPage()) {
          showReviewError(error);
          callback?.({ success: false });
        }
      });
      return;
    }
    chrome.runtime.sendMessage({ type: 'MUTATE_COMMENTS', operation }, (response) => {
      const error = chrome.runtime.lastError?.message || response?.error;
      if (!response?.success || error) {
        showNotice('Could not update comments. ' + (error || 'Try again.'));
        if (callback) callback({ success: false });
        return;
      }
      if (callback) callback(response);
    });
  }

  // ── Badge Rendering ────────────────────────────────────────────────
  //
  // Badges live in a dedicated overlay appended to <body>, never inside the
  // commented element. Appending a badge to the target would mutate that
  // element's children and inline styles, which then leaks into
  // getSiblings/getAncestors/getComputedStyles for every comment captured
  // afterwards and corrupts the AI-ready export.

  function getBadgeLayer() {
    let layer = document.getElementById('uxfb-badge-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'uxfb-badge-layer';
      appendUi(layer);
    }
    return layer;
  }

  // Several comments can now share one element, so badges are offset leftwards
  // by their index instead of stacking on the same pixel.
  function positionBadge(badge, el, index) {
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.bottom <= 0 ||
        rect.top >= window.innerHeight || rect.right <= 0 ||
        rect.left >= window.innerWidth) {
      badge.style.display = 'none';
      return;
    }
    const sidebarLeft = sidebarEl && sidebarEl.style.display !== 'none'
      ? sidebarEl.getBoundingClientRect().left : window.innerWidth;
    const rightEdge = sidebarLeft > 48 ? sidebarLeft : window.innerWidth;
    badge.style.display = 'flex';
    badge.style.left = Math.max(12, Math.min(rect.right, rightEdge) - 14 - index * 28) + 'px';
    badge.style.top = Math.max(12, rect.top - 12) + 'px';
  }

  function renderBadge(el, number, index) {
    const layer = getBadgeLayer();
    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = 'uxfb-badge';
    badge.dataset.uxfbTarget = number;
    badge.dataset.uxfbIndex = index || 0;
    badge.textContent = number;
    badge.title = 'UX Feedback #' + number;
    positionBadge(badge, el, index);
    layer.appendChild(badge);
  }

  function removeBadges() {
    const layer = document.getElementById('uxfb-badge-layer');
    if (layer) layer.innerHTML = '';
  }

  function repositionBadges() {
    if (!canUseReviewPage()) return;
    const layer = document.getElementById('uxfb-badge-layer');
    if (layer) {
      comments.forEach((comment) => {
        const el = resolveElement(comment);
        const badge = layer.querySelector(
          '.uxfb-badge[data-uxfb-target="' + comment.number + '"]'
        );
        if (badge && el) positionBadge(badge, el, Number(badge.dataset.uxfbIndex) || 0);
        if (badge && !el) badge.style.display = 'none';
      });
    }
    // The pinned outline has to track its element too, or scrolling while
    // writing leaves the highlight floating over the wrong spot.
    if (editorEl && currentTargetEl) drawHover(currentTargetEl);
  }

  function refreshAllBadges() {
    removeBadges();
    // Count how many comments land on each element so their badges can fan out.
    const perElement = new Map();
    comments.forEach((comment) => {
      const el = resolveElement(comment);
      if (!el) return;
      const index = perElement.get(el) || 0;
      perElement.set(el, index + 1);
      renderBadge(el, comment.number, index);
    });
  }

  function querySelectorSafe(selector) {
    if (!selector) return null;
    try {
      const matches = document.querySelectorAll(selector);
      return matches.length === 1 ? matches[0] : null;
    } catch (err) {
      return null;
    }
  }

  function resolveElement(comment) {
    const meta = comment.metadata;
    if (capturedTargets.has(meta.id)) {
      const captured = capturedTargets.get(meta.id).deref();
      return captured?.isConnected ? captured : null;
    }
    if (review) {
      const candidate = review.resolve(comment, querySelectorSafe);
      return candidate && !isUi(candidate) ? candidate : null;
    }

    const attrs = Object.entries(meta.attributes || {}).filter(([name]) =>
      /^(id|name|type|role|aria-label|title|href|src|for|alt|data-[\w-]+)$/.test(name));
    const sameElement = (el) => el.tagName.toLowerCase() === meta.tagName &&
      attrs.every(([name, value]) => el.getAttribute(name) === value);
    const sameText = (el) => pageText(el, 500) === meta.text;
    const id = meta.attributes?.id;
    const byId = id && querySelectorSafe('#' + CSS.escape(id));
    if (byId && !uiRoots.has(byId) && sameElement(byId) && sameText(byId)) return byId;
    if (!id && meta.tagName === 'body') return document.body;
    if (!id && meta.tagName === 'html') return document.documentElement;

    // A positional selector can keep matching after siblings move. Require a
    // unique current match for the captured text and identifying attributes.
    let scope = document;
    for (const ancestor of meta.ancestors || []) {
      if (!ancestor.selector.startsWith('#') || ancestor.selector.includes(' > ')) continue;
      const stable = querySelectorSafe(ancestor.selector);
      if (stable && stable.tagName.toLowerCase() === ancestor.tag && !uiRoots.has(stable)) {
        scope = stable;
        break;
      }
    }
    const pathMatch = querySelectorSafe(meta.selector);
    try {
      const candidates = Array.from(scope.querySelectorAll(CSS.escape(meta.tagName)))
        .filter((el) => !isUi(el) && sameElement(el) && sameText(el));
      if (candidates.length !== 1) return null;
      const candidate = candidates[0];
      // Empty, unattributed elements have no fingerprint for relocation.
      return meta.text || attrs.length || candidate === pathMatch ? candidate : null;
    } catch (err) {
      return null;
    }
  }

  function isUi(el) {
    for (let node = el; node; node = node.parentElement) {
      if (uiRoots.has(node)) return true;
    }
    return false;
  }

  // ── Sidebar Panel ──────────────────────────────────────────────────

  function injectSidebar() {
    if (sidebarEl) return;
    sidebarEl = document.createElement('div');
    sidebarEl.id = 'uxfb-sidebar';
    sidebarEl.innerHTML = `
      <div id="uxfb-sidebar-header">
        <h2>UX Feedback</h2>
        <span id="uxfb-sidebar-count">0</span>
        <button id="uxfb-outstanding-filter" class="">Outstanding only</button>
        <button id="uxfb-close-sidebar" title="Hide the UX Feedback panel">×</button>
      </div>
      <div id="uxfb-capture-bar">
        <button id="uxfb-capture-toggle" class="uxfb-off">Start commenting</button>
        <p id="uxfb-capture-hint">Click the button, then click any element on the page.</p>
      </div>
      <div id="uxfb-shortcuts">
        <button id="uxfb-nav-prev" title="Previous comment">\u2039 Prev</button>
        <button id="uxfb-mark-done" title="Mark the current comment done" disabled>Done</button>
        <button id="uxfb-nav-next" title="Next comment">Next \u203a</button>
      </div>
      <div id="uxfb-sidebar-comments"></div>
    `;
    appendUi(sidebarEl);
    if (review) {
      const inbox = document.createElement('a');
      inbox.id = 'uxfb-review-inbox';
      inbox.href = review.inbox;
      inbox.referrerPolicy = 'no-referrer';
      inbox.textContent = 'Feedback inbox';
      sidebarEl.querySelector('#uxfb-capture-bar').appendChild(inbox);
    }

    // The capture toggle is the only in-panel way to start commenting. Without
    // it the toolbar icon was the sole entry point, which nobody discovers.
    sidebarEl.querySelector('#uxfb-outstanding-filter').addEventListener('click', () => {
      onlyOutstanding = !onlyOutstanding;
      updateSidebar();
    });
    sidebarEl.querySelector('#uxfb-capture-toggle').addEventListener('click', () => {
      setMode(!mode);
    });
    // The same three moves the J/K/R keys make, as visible buttons. The keys
    // still work; the buttons are for designers who will never read a legend.
    sidebarEl.querySelector('#uxfb-nav-prev').addEventListener('click', () => {
      moveActiveComment(-1);
    });
    sidebarEl.querySelector('#uxfb-nav-next').addEventListener('click', () => {
      moveActiveComment(1);
    });
    sidebarEl.querySelector('#uxfb-mark-done').addEventListener('click', () => {
      if (activeCommentId) toggleCommentDone(activeCommentId);
    });
    // x hides the panel outright rather than silently disabling capture behind a
    // control that reads as "close". Turning capture back on reveals it again.
    sidebarEl.querySelector('#uxfb-close-sidebar').addEventListener('click', () => {
      setMode(false);
      sidebarEl.style.display = 'none';
      if (review) {
        review.launcher.hidden = !review.allowsPage();
        if (!review.launcher.hidden) review.launcher.focus();
      }
      repositionBadges();
    });
  }

  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  /**
   * Group comments by the element they point at.
   *
   * A designer thinks in terms of what they can see on the page, not CSS
   * selectors, so each group is titled by the element's own text; the selector
   * is kept alongside it because that is what the exported JSON needs.
   */
  function groupComments() {
    const groups = new Map();
    comments.forEach((c) => {
      const el = resolveElement(c);
      const key = el || c.id;
      let g = groups.get(key);
      if (!g) {
        g = {
          el: el,
          comments: [],
          text: ((review && el ? pageText(el, 64) : c.metadata.text) || '').replace(/\s+/g, ' ').trim(),
          tagName: c.metadata.tagName,
          selector: c.metadata.selector,
        };
        groups.set(key, g);
      }
      g.comments.push(c);
    });
    return Array.from(groups.values());
  }

  function isDone(comment) {
    return comment.done === true;
  }

  function canChange(comment) {
    return !review || comment.author?.id === review.user.id;
  }

  function toggleCommentDone(commentId) {
    const c = comments.find((x) => x.id === commentId);
    if (!c || !canChange(c)) return;
    mutateComments({ kind: 'setDone', ids: [c.id], done: !isDone(c), at: new Date().toISOString() });
  }

  function setGroupDone(changeable, done) {
    const ids = changeable.map((comment) => comment.id);
    if (!ids.length) return;
    mutateComments({ kind: 'setDone', ids, done, at: new Date().toISOString() });
  }

  function groupTitle(group) {
    const t = group.text;
    if (t) {
      return t.length > 64 ? t.slice(0, 64) + '…' : t;
    }
    return group.tagName + (group.selector ? ' — ' + group.selector.slice(0, 40) : '');
  }

  function updateSidebar() {
    if (!sidebarEl) return;
    const container = sidebarEl.querySelector('#uxfb-sidebar-comments');
    const all = comments;
    const doneCount = all.filter(isDone).length;

    // Header badge shows progress: outstanding out of total.
    const countEl = sidebarEl.querySelector('#uxfb-sidebar-count');
    countEl.textContent = doneCount === all.length && all.length > 0
      ? all.length + ' ✓' : (all.length - doneCount) + '/' + all.length;

    const filterBtn = sidebarEl.querySelector('#uxfb-outstanding-filter');
    if (filterBtn) {
      filterBtn.textContent = onlyOutstanding ? 'Show all' : 'Outstanding only';
      filterBtn.className = onlyOutstanding ? 'uxfb-on-filter' : '';
    }

    // Prev/Next need comments to move between; Done needs a current comment.
    const prevBtn = sidebarEl.querySelector('#uxfb-nav-prev');
    const nextBtn = sidebarEl.querySelector('#uxfb-nav-next');
    const doneBtn = sidebarEl.querySelector('#uxfb-mark-done');
    if (prevBtn) prevBtn.disabled = all.length === 0;
    if (nextBtn) nextBtn.disabled = all.length === 0;
    if (doneBtn) {
      const active = comments.find((c) => c.id === activeCommentId);
      doneBtn.disabled = !active || !canChange(active);
      doneBtn.textContent = active && isDone(active) ? 'Not done' : 'Done';
    }

    container.innerHTML = '';

    if (all.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'uxfb-empty';
      empty.textContent = mode
        ? 'No comments yet. Click any element on the page to leave the first one.'
        : 'No comments yet. Press "Start commenting", then click any element.';
      container.appendChild(empty);
      return;
    }

    let groups = groupComments();
    if (onlyOutstanding) {
      groups = groups
        .map((g) => ({ ...g, comments: g.comments.filter((c) => !isDone(c)) }))
        .filter((g) => g.comments.length > 0);
      if (groups.length === 0) {
        const done = document.createElement('p');
        done.className = 'uxfb-empty';
        done.textContent = 'Everything is marked done. Nothing outstanding.';
        container.appendChild(done);
        return;
      }
    }

    groups.forEach((group) => {
      const gDone = group.comments.filter(isDone).length;
      const gTotal = group.comments.length;
      const allDone = gDone === gTotal;
      const changeable = group.comments.filter(canChange);
      const allChangeableDone = changeable.length > 0 && changeable.every(isDone);

      const card = document.createElement('div');
      card.className = 'uxfb-group' + (allDone ? ' uxfb-group-done' : '');

      const head = document.createElement('div');
      head.className = 'uxfb-group-head';
      // Built with textContent rather than interpolated HTML: comment text is
      // user input and must never be parsed as markup.
      const gDoneBtn = document.createElement('button');
      gDoneBtn.className = 'uxfb-group-check';
      gDoneBtn.disabled = !changeable.length;
      gDoneBtn.title = 'Mark ' + (review ? 'your comments ' : 'all ') +
        (allChangeableDone ? 'not done' : 'done');
      gDoneBtn.setAttribute('aria-pressed', String(allChangeableDone));
      gDoneBtn.textContent = allChangeableDone ? '\u2713' : '';
      head.appendChild(gDoneBtn);

      const titleEl = document.createElement('span');
      titleEl.className = 'uxfb-group-title';
      titleEl.textContent = groupTitle(group) + (group.el ? '' : ' — element unavailable');
      head.appendChild(titleEl);

      const countEl2 = document.createElement('span');
      countEl2.className = 'uxfb-group-count';
      countEl2.textContent = gDone + '/' + gTotal;
      head.appendChild(countEl2);

      const jumpBtn = document.createElement('button');
      jumpBtn.className = 'uxfb-sidebar-scroll';
      jumpBtn.title = group.el ? 'Scroll to element' : 'Element unavailable';
      jumpBtn.disabled = !group.el;
      jumpBtn.textContent = '\u2197';
      head.appendChild(jumpBtn);
      card.appendChild(head);

      const body = document.createElement('div');
      body.className = 'uxfb-group-body';

      group.comments.forEach((comment) => {
        const row = document.createElement('div');
        row.className = 'uxfb-row' + (isDone(comment) ? ' uxfb-row-done' : '') +
          (openCommentId === comment.id || activeCommentId === comment.id
            ? ' active' : '');
        row.dataset.uxfbId = comment.id;
        const rowDone = document.createElement('button');
        rowDone.className = 'uxfb-check';
        rowDone.disabled = !canChange(comment);
        rowDone.title = 'Mark ' + (isDone(comment) ? 'not done' : 'done');
        rowDone.setAttribute('aria-pressed', String(isDone(comment)));
        row.appendChild(rowDone);

        const numEl = document.createElement('span');
        numEl.className = 'uxfb-row-number';
        numEl.textContent = '#' + comment.number;
        row.appendChild(numEl);

        const textEl = document.createElement('span');
        textEl.className = 'uxfb-row-text';
        textEl.textContent = comment.text;
        row.appendChild(textEl);
        if (review && comment.author?.name) {
          textEl.title = comment.author.name;
        }

        const editBtn = document.createElement('button');
        editBtn.className = 'uxfb-row-edit';
        editBtn.title = 'Edit';
        editBtn.textContent = '\u270e';
        editBtn.hidden = !canChange(comment);
        row.appendChild(editBtn);

        const delBtn = document.createElement('button');
        delBtn.className = 'uxfb-row-delete';
        delBtn.title = 'Delete';
        delBtn.textContent = '\u2715';
        delBtn.hidden = !canChange(comment);
        row.appendChild(delBtn);
        rowDone.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleCommentDone(comment.id);
        });
        editBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          startEditingComment(comment, e);
        });
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          removeComment(comment);
        });
        row.addEventListener('click', () => {
          activeCommentId = comment.id;
          openCommentId = comment.id;
          updateSidebar();
          scrollToElement(comment);
        });
        body.appendChild(row);
      });

      card.appendChild(body);
      gDoneBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setGroupDone(changeable, !allChangeableDone);
      });
      jumpBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        scrollToElement(group.comments[0]);
      });
      head.addEventListener('click', () => {
        const showing = card.style.display !== 'none' && !card.classList.contains('uxfb-collapsed');
        card.classList.toggle('uxfb-collapsed', showing);
      });
      container.appendChild(card);
    });
  }

  // ── Comment Editor ─────────────────────────────────────────────────

  function openEditor(el, x, y, initialText, commentId) {
    if (!canUseReviewPage()) return;
    closeEditor();
    // Likewise, opening a new comment must dismiss any existing-comments popover.
    closeExisting();
    currentTargetEl = el;
    editingCommentId = commentId || null;
    currentTargetMetadata = null;
    if (!commentId && el) {
      currentTargetMetadata = captureElementMetadata(el);
    }
    // Keep the target outlined for as long as its comment is being written.
    // Clearing the highlight here left the designer writing blind, unsure
    // which element the words would attach to.
    if (el) drawHover(el);
    editorEl = document.createElement('div');
    editorEl.id = 'uxfb-editor';
    editorEl.style.position = 'fixed';
    editorEl.style.zIndex = '100001';
    editorEl.innerHTML = `
      <div id="uxfb-editor-header">
        <h3 id="uxfb-editor-heading">New comment</h3>
        <button id="uxfb-editor-close">\u00d7</button>
      </div>
      <textarea id="uxfb-editor-text" placeholder="Describe your feedback about this element\u2026" rows="4"></textarea>
      <div id="uxfb-editor-options">
        <button id="uxfb-editor-save">Save</button>
      </div>
    `;
    appendUi(editorEl);
    placeOnScreen(editorEl, x, y);

    const textarea = editorEl.querySelector('#uxfb-editor-text');
    if (initialText) {
      textarea.value = initialText;
    }
    // The click that opened this editor was already the designer's "I want to
    // type here" gesture; making them click again into the box is dead work.
    textarea.focus();
    if (initialText) textarea.select();
    const editing = commentId
      ? comments.find((c) => c.id === commentId)
      : null;
    editorEl.querySelector('#uxfb-editor-heading').textContent = editing
      ? 'Edit comment #' + editing.number
      : 'New comment';

    editorEl.querySelector('#uxfb-editor-close').addEventListener('click', closeEditor);
    editorEl.querySelector('#uxfb-editor-save').addEventListener('click', saveComment);
  }

  function closeEditor() {
    if (editorEl) {
      editorEl.remove();
      editorEl = null;
    }
    currentTargetEl = null;
    currentTargetMetadata = null;
    editingCommentId = null;
    clearHover();
  }

  function saveComment() {
    if (!canUseReviewPage()) return;
    if (!editorEl || (!currentTargetMetadata && !editingCommentId)) return;
    const editor = editorEl;
    const save = editor.querySelector('#uxfb-editor-save');
    if (save.disabled) return;

    const textarea = editor.querySelector('#uxfb-editor-text');
    const text = textarea.value.trim();
    if (!text) { closeEditor(); return; }

    const id = editingCommentId || currentTargetMetadata.id;
    const now = new Date().toISOString();
    const operation = editingCommentId ? { kind: 'edit', id, text, at: now } : {
      kind: 'add',
      comment: { id, text, done: false, metadata: currentTargetMetadata,
        createdAt: now, updatedAt: now, editHistory: [] },
    };
    if (operation.kind === 'add' && currentTargetEl?.isConnected) {
      capturedTargets.set(currentTargetMetadata.id, new WeakRef(currentTargetEl));
    }

    save.disabled = true;
    textarea.readOnly = true;
    if (review) save.textContent = 'Saving…';
    mutateComments(operation, ({ success }) => {
      save.disabled = false;
      textarea.readOnly = false;
      if (review) save.textContent = 'Save';
      if (!success) return;
      if (editorEl === editor) closeEditor();
      openCommentId = id;
      updateSidebar();
    });
  }

  // ── Delete Comment ─────────────────────────────────────────────────

  /** Re-open the editor on an existing comment so its text can be corrected. */
  function startEditingComment(comment, event) {
    if (!canChange(comment)) return;
    const el = resolveElement(comment);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const point = anchorPoint(event, el);
    openEditor(el, point.x, point.y, comment.text, comment.id);
  }

  function removeComment(comment) {
    if (!canChange(comment)) return;
    if (!window.confirm('Delete comment #' + comment.number + '?\n\n"' +
      comment.text + '"')) {
      return;
    }
    deleteComment(comment.id);
  }

  function deleteComment(commentId, callback) {
    mutateComments({ kind: 'delete', id: commentId }, callback);
  }

  // ── Element Navigation & Flash ─────────────────────────────────────

  function scrollToElement(comment) {
    if (!canUseReviewPage()) return;
    const el = resolveElement(comment);
    if (!el) {
      // Silent failure here would leave the designer thinking the element is
      // still on the page when it is gone — surface it instead.
      showNotice(
        'Cannot find element #' + (comment.number || '?') + ' on this page (' +
        (comment.metadata.tagName || 'unknown') + '). The page may have changed.'
      );
      return;
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
    flashElement(el);
  }

  function flashElement(el) {
    const flash = flashes.get(el) || {
      outline: el.style.outline, offset: el.style.outlineOffset,
      style: el.getAttribute('style'), timer: null,
    };
    clearTimeout(flash.timer);
    el.style.outline = '3px solid #4285f4';
    el.style.outlineOffset = '2px';
    flash.timer = setTimeout(() => clearFlash(el, flash), 2000);
    flashes.set(el, flash);
  }

  function clearFlash(el, flash) {
    clearTimeout(flash.timer);
    el.style.outline = flash.outline;
    el.style.outlineOffset = flash.offset;
    if (flash.style === null && el.getAttribute('style') === '') el.removeAttribute('style');
    flashes.delete(el);
  }

  function showNotice(text) {
    let notice = document.getElementById('uxfb-notice');
    if (!notice) {
      notice = document.createElement('div');
      notice.id = 'uxfb-notice';
      appendUi(notice);
    }
    notice.textContent = text;
    notice.classList.add('uxfb-notice-visible');
    clearTimeout(notice._uxfbTimer);
    notice._uxfbTimer = setTimeout(() => {
      notice.classList.remove('uxfb-notice-visible');
    }, 4000);
  }

  // ── Hover Highlight ────────────────────────────────────────────────
  //
  // While picking, the element under the cursor is outlined and labelled so the
  // designer can see exactly what they are about to anchor a comment to. The
  // highlight lives in its own overlay layer, never on the target itself, for
  // the same reason badges do not.

  let hoverEl = null;
  let hoverFrame = null;

  function getHoverLayer() {
    let layer = document.getElementById('uxfb-hover-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'uxfb-hover-layer';
      const box = document.createElement('div');
      box.id = 'uxfb-hover-box';
      const label = document.createElement('div');
      label.id = 'uxfb-hover-label';
      layer.appendChild(box);
      layer.appendChild(label);
      appendUi(layer);
    }
    return layer;
  }

  /** A short, human-readable description of what would be commented on. */
  function describeElement(el) {
    if (!el || el.nodeType !== 1) return '';
    let text = el.tagName.toLowerCase();
    if (el.id) {
      text += '#' + el.id;
    } else if (el.classList && el.classList.length) {
      text += '.' + el.classList[0];
    }
    const own = pageText(el, 100).replace(/\s+/g, ' ');
    if (own) {
      text += '  "' + (own.length > 28 ? own.slice(0, 28) + '…' : own) + '"';
    }
    // Count only comments on this exact element. An ancestor's comments belong
    // to the ancestor; claiming them here would make a child look already
    // commented and the designer could not tell what a click would anchor to.
    const n = commentsFor(el).length;
    if (n > 0) {
      text += '  ·  ' + n + (n === 1 ? ' comment' : ' comments');
    }
    return text;
  }

  function drawHover(el) {
    if (!canUseReviewPage()) return;
    const layer = getHoverLayer();
    const box = layer.querySelector('#uxfb-hover-box');
    const label = layer.querySelector('#uxfb-hover-label');
    if (!el || !el.isConnected) { clearHover(); return; }
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) { clearHover(); return; }
    layer.style.display = 'block';
    box.style.left = r.left + 'px';
    box.style.top = r.top + 'px';
    box.style.width = r.width + 'px';
    box.style.height = r.height + 'px';
    label.textContent = describeElement(el);
    // Prefer above the element; flip below when it would leave the viewport.
    const above = r.top - 20;
    label.style.left = Math.max(4, Math.min(r.left, window.innerWidth - 240)) + 'px';
    label.style.top = (above < 4 ? r.bottom + 4 : above) + 'px';
  }

  function clearHover() {
    const layer = document.getElementById('uxfb-hover-layer');
    if (layer) layer.style.display = 'none';
    hoverEl = null;
  }

  // A short delay before the preview appears, so sweeping the cursor across a
  // page does not flash a popover at every element.
  let hoverPreviewTimer = null;

  let pointerX = null;
  let pointerY = null;

  function onHoverMove(e) {
    if (!canUseReviewPage() || !mode) return;
    if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      pointerX = e.clientX;
      pointerY = e.clientY;
    }
    // While a comment is being written, the highlight stays pinned to the
    // element the words will attach to — including when the pointer is inside
    // the editor itself.
    if (editorEl) {
      clearTimeout(hoverPreviewTimer);
      return;
    }
    const t = e.target;
    // Never highlight our own UI, or the designer cannot hover past it.
    if (t && isUi(t)) {
      // Travelling into the popover must NOT dismiss it: cancel any pending
      // swap and leave the current popover alone.
      clearTimeout(hoverPreviewTimer);
      clearHover();
      return;
    }
    if (t === hoverEl) return;
    hoverEl = t;
    clearTimeout(hoverPreviewTimer);
    // Coalesce to one paint per frame; mousemove fires far faster than the
    // screen refreshes.
    if (hoverFrame) return;
    hoverFrame = requestAnimationFrame(() => {
      hoverFrame = null;
      drawHover(hoverEl);
      scheduleHoverPreview(hoverEl);
    });
  }

  function scheduleHoverPreview(el) {
    clearTimeout(hoverPreviewTimer);
    hoverPreviewTimer = setTimeout(() => {
      // Never take over a comment the user is currently writing.
      if (!canUseReviewPage() || editorEl) return;
      // Only now, after resting on the new element, is the current popover
      // retargeted. Passing over other elements in transit never closes it.
      closeExisting();
      // Preview the element under the pointer, never an ancestor. A comment on
      // a container must not pop up while the designer is aiming at a child.
      const list = commentsFor(el);
      if (!list.length) return;
      const point = (pointerX != null)
        ? { x: pointerX, y: pointerY }
        : anchorPoint(null, el);
      showExistingComments(el, list, point.x, point.y);
    }, 300);
  }

  /** Close the popover on a click outside it, never on mere movement. */
  function onDocumentMouseDown(e) {
    const t = e.target;
    if (t && t.closest && t.closest(
      '#uxfb-existing, #uxfb-sidebar, #uxfb-editor')) {
      return;
    }
    closeExisting();
  }

  // ── Click Interception ─────────────────────────────────────────────

  function onPageClick(e) {
    if (!canUseReviewPage()) return;
    // A numbered badge is the visible handle for an element's comments, so
    // clicking it must show them. Falling through to the "our own UI" early
    // return here made the badges look broken.
    const badge = e.target.closest && e.target.closest('.uxfb-badge');
    if (badge && isUi(badge)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      const comment = comments.find(
        (c) => c.number === Number(badge.dataset.uxfbTarget));
      const el = comment && resolveElement(comment);
      if (!el) {
        badge.remove();
        updateSidebar();
        showNotice('The element for this badge is unavailable.');
        return;
      }
      const list = commentsFor(el);
      if (!list.length) return;
      const point = anchorPoint(e, el);
      showExistingComments(el, list, point.x, point.y);
      return;
    }
    if (!mode || isUi(e.target)) return;

    e.preventDefault();
    e.stopImmediatePropagation();

    // A click anchors to the element under the pointer, not to the nearest
    // commented ancestor. Walking up made a comment on a container (and, at
    // the extreme, on body) swallow every click inside it, so a designer
    // could not comment a heading inside a div that already had a note.
    let target = e.target;
    if (target && target.nodeType !== 1) target = target.parentElement;
    if (!target || target.nodeType !== 1) return;
    // Anchor the card to the click, which is always on screen. Using the
    // element's center puts the card thousands of pixels below the fold when
    // the target is a top-level div, so the click looks like it did nothing.
    const point = anchorPoint(e, target);

    // This exact element already has comments: show them first, so a second
    // comment on the same element is a deliberate choice.
    const existing = commentsFor(target);
    if (existing.length > 0) {
      showExistingComments(target, existing, point.x, point.y);
      return;
    }
    openEditor(target, point.x, point.y);
  }

  /**
   * A point that is inside the viewport. Prefer the pointer. Fall back to a
   * spot on the element that is still on screen — never the geometric center
   * of a multi-thousand-pixel container.
   */
  function anchorPoint(e, el) {
    if (e && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      return { x: e.clientX, y: e.clientY };
    }
    if (!el) return { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    const r = el.getBoundingClientRect();
    return {
      x: Math.max(8, Math.min(r.left + Math.min(Math.max(r.width, 0) / 2, 48),
        window.innerWidth - 48)),
      y: Math.max(8, Math.min(Math.max(r.top, 0) + 24, window.innerHeight - 48)),
    };
  }

  /** Every comment anchored to this exact element. */
  function commentsFor(el) {
    if (!el || el.nodeType !== 1) return [];
    return comments.filter((c) => resolveElement(c) === el);
  }

  /**
   * Popover listing the comments already attached to an element, plus a way to
   * add another. Shown both as a hover preview and on click, so the hover state
   * is exactly what the click would open.
   */
  function showExistingComments(el, list, x, y) {
    closeExisting();
    // The editor is the other answer to a click; never show both at once.
    closeEditor();
    const pop = document.createElement('div');
    pop.id = 'uxfb-existing';

    const head = document.createElement('div');
    head.className = 'uxfb-existing-head';
    const title = document.createElement('span');
    title.className = 'uxfb-existing-title';
    title.textContent = list.length === 1
      ? '1 comment on this element' : list.length + ' comments on this element';
    head.appendChild(title);
    const closeBtn = document.createElement('button');
    closeBtn.className = 'uxfb-existing-close';
    closeBtn.title = 'Close';
    closeBtn.textContent = '\u00d7';
    head.appendChild(closeBtn);
    pop.appendChild(head);

    list.forEach((c) => {
      const row = document.createElement('div');
      row.className = 'uxfb-existing-row' + (isDone(c) ? ' is-done' : '');

      const check = document.createElement('button');
      check.className = 'uxfb-check';
      check.disabled = !canChange(c);
      check.title = isDone(c) ? 'Mark not done' : 'Mark done';
      check.setAttribute('aria-pressed', String(isDone(c)));
      check.addEventListener('click', (ev) => {
        ev.stopPropagation();
        toggleCommentDone(c.id);
      });
      row.appendChild(check);

      const text = document.createElement('span');
      text.className = 'uxfb-existing-text';
      text.textContent = c.text;
      row.appendChild(text);

      const edit = document.createElement('button');
      edit.className = 'uxfb-existing-edit';
      edit.title = 'Edit';
      edit.textContent = '\u270e';
      edit.hidden = !canChange(c);
      edit.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeExisting();
        startEditingComment(c, ev);
      });
      row.appendChild(edit);

      const del = document.createElement('button');
      del.className = 'uxfb-existing-delete';
      del.title = 'Delete';
      del.textContent = '\u2715';
      del.hidden = !canChange(c);
      del.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeExisting();
        removeComment(c);
      });
      row.appendChild(del);

      pop.appendChild(row);
    });

    const add = document.createElement('button');
    add.className = 'uxfb-existing-add';
    add.textContent = '+ Add another comment';
    add.hidden = !mode;
    add.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeExisting();
      openEditor(el, x, y);
    });
    pop.appendChild(add);

    appendUi(pop);
    // offsetHeight is 0 until the card is in the document, so clamp after append.
    placeOnScreen(pop, x, y);
    closeBtn.addEventListener('click', closeExisting);
  }

  /**
   * Keep a fixed card inside the viewport. Flipping above an off-screen point
   * is not enough: the center of a top-level div is often below the fold, and
   * both "below the point" and "above the point" are then off-screen too.
   */
  function placeOnScreen(node, x, y) {
    const margin = 8;
    const width = node.offsetWidth || 300;
    const height = node.offsetHeight || 180;
    const left = Math.max(margin, Math.min(
      x - width / 2, window.innerWidth - width - margin));
    let top = y + 12;
    if (top + height > window.innerHeight - margin) top = y - height - 12;
    top = Math.max(margin, Math.min(top, window.innerHeight - height - margin));
    node.style.left = left + 'px';
    node.style.top = top + 'px';
  }

  function closeExisting() {
    const pop = document.getElementById('uxfb-existing');
    if (pop) pop.remove();
  }

  // ── Toggle Mode ────────────────────────────────────────────────────

  function toggleMode() {
    setMode(!mode);
  }

  /**
   * Enter or leave feedback mode explicitly.
   *
   * Mode changes capture and hover. Saved comments and badges remain
   * available outside capture mode.
   */
  function setMode(next) {
    if (next && !canUseReviewPage()) return;
    const wasMode = mode;
    mode = next;
    // Wire listeners only on an actual transition. Re-adding them on every
    // setMode(true) leaked duplicate handlers until they shadowed each other.
    if (mode && !wasMode) {
      document.addEventListener('mousemove', onHoverMove, true);
      refreshAllBadges();
    } else if (wasMode) {
      document.removeEventListener('mousemove', onHoverMove, true);
      closeEditor();
      clearHover();
      closeExisting();
      clearTimeout(hoverPreviewTimer);
    }
    if (!review) {
      chrome.runtime.sendMessage(
        { type: 'MODE_STATE', mode: mode },
        function () { void chrome.runtime.lastError; }
      );
    }
    updateCaptureControls();
  }

  /** Reflect capture state on the in-panel toggle and its hint. */
  function updateCaptureControls() {
    if (!sidebarEl) return;
    const btn = sidebarEl.querySelector('#uxfb-capture-toggle');
    const hint = sidebarEl.querySelector('#uxfb-capture-hint');
    if (btn) {
      btn.textContent = mode ? 'Stop commenting' : 'Start commenting';
      btn.className = mode ? 'uxfb-on' : 'uxfb-off';
    }
    if (hint) {
      hint.textContent = mode
        ? 'Capture on — click any element on the page to comment.'
        : 'Click the button, then click any element on the page.';
    }
    // Entering capture is also how a hidden panel comes back.
    if (mode && sidebarEl) {
      sidebarEl.style.display = 'flex';
      if (review) review.launcher.hidden = true;
      repositionBadges();
    }
  }

  // ── Export JSON ────────────────────────────────────────────────────

  function buildExportData() {
    const page = {
      url: window.location.href,
      title: document.title,
      pathname: window.location.pathname,
      hostname: window.location.hostname,
    };
    return {
      // `page` carries the AC-4 contract (page.url). `pageContext` is kept as
      // the richer alias so existing consumers keep working.
      page: page,
      pageContext: {
        ...page,
        exportedAt: new Date().toISOString(),
      },
      comments: comments.map((c) => {
        const el = resolveElement(c);
        return {
          id: c.id,
          number: c.number,
          text: c.text,
          element: {
            selector: el ? getCssSelector(el) : '',
            xpath: el ? getXPath(el) : '',
            tagName: c.metadata.tagName,
            text: c.metadata.text,
            attributes: c.metadata.attributes,
            computedStyle: c.metadata.computedStyle,
            rects: c.metadata.rects,
            ancestors: c.metadata.ancestors,
            siblings: c.metadata.siblings,
            visibility: c.metadata.visibility,
            interactionState: c.metadata.interactionState,
          },
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
          editHistory: c.editHistory,
        };
      }),
    };
  }

  /**
   * Hand the payload to the background worker, which owns the actual download.
   *
   * Creating a Blob URL and clicking a temporary <a download> from a content
   * script is unreliable: verified against a genuinely loaded extension, the
   * anchor was created with the right filename and a valid
   * Blob{type:"application/json"}, yet Chrome never initiated a download, while
   * the identical code in the page's main world downloaded fine. Doing it from
   * the service worker through chrome.downloads also keeps the work off the
   * page and avoids leaving a temporary anchor in the DOM.
   */
  function exportJson(callback) {
    const data = buildExportData();
    const filename =
      `ux-feedback-${window.location.hostname}-${Date.now()}.json`;
    chrome.runtime.sendMessage(
      { type: 'DOWNLOAD_EXPORT', payload: data, filename: filename },
      (response) => {
        const error = chrome.runtime.lastError;
        callback(error ? { success: false, error: error.message } : response);
      }
    );
  }

  // ── Copy to Plain Text ─────────────────────────────────────────────

  function buildPlainText() {
    let text = 'UX Feedback — ' + document.title + '\n';
    text += 'URL: ' + window.location.href + '\n';
    text += 'Comments: ' + comments.length + '\n\n';
    comments.forEach((c) => {
      text += '#' + c.number + ' ' + c.text + '\n';
      const el = resolveElement(c);
      text += el
        ? '  Selector: ' + getCssSelector(el) + '\n  XPath: ' + getXPath(el) + '\n'
        : '  Element unavailable on the current page\n';
      text += '  Element: ' + c.metadata.tagName + '\n\n';
    });
    return text;
  }

  // ── Keyboard ───────────────────────────────────────────────────────
  //
  // Five bindings, chosen because they converge across Pastel, Wake and the
  // xNet commenting spec rather than being invented here:
  //   Esc        close what is open, else leave comment mode
  //   Alt+C      toggle comment mode
  //   J / K      next / previous comment
  //   R          mark the focused comment done
  //   Cmd/Ctrl+Enter  submit the comment being written

  function isTypingTarget(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    return tag === 'textarea' || tag === 'input' ||
      (tag === 'select') || el.isContentEditable === true;
  }

  function moveActiveComment(delta) {
    if (comments.length === 0) return;
    const ordered = comments.slice().sort((a, b) => a.number - b.number);
    const current = ordered.findIndex((c) => c.id === activeCommentId);
    const next = current === -1
      ? (delta > 0 ? 0 : ordered.length - 1)
      : (current + delta + ordered.length) % ordered.length;
    const target = ordered[next];
    activeCommentId = target.id;
    openCommentId = target.id;
    updateSidebar();
    scrollToElement(target);
    const row = docRowFor(target.id);
    if (row && row.scrollIntoView) {
      row.scrollIntoView({ block: 'nearest' });
    }
  }

  function docRowFor(commentId) {
    if (!sidebarEl) return null;
    const rows = sidebarEl.querySelectorAll('.uxfb-row');
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].dataset && rows[i].dataset.uxfbId === commentId) return rows[i];
    }
    return null;
  }

  function onKeyDown(e) {
    if (!canUseReviewPage()) return;
    // Enter submits only with a modifier: an annotation tool is used to write
    // prose, so a bare Enter must stay a newline.
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      if (editorEl) {
        e.preventDefault();
        saveComment();
      }
      return;
    }

    if (e.key === 'Escape') {
      // Scoped: close the topmost thing first, only then leave comment mode.
      if (editorEl) { closeEditor(); return; }
      if (document.getElementById('uxfb-existing')) { closeExisting(); return; }
      if (mode) { e.preventDefault(); setMode(false); }
      return;
    }

    if (isTypingTarget(e.target)) return;

    if (!review && e.altKey && (e.key === 'c' || e.key === 'C')) {
      e.preventDefault();
      toggleMode();
      return;
    }

    // Comment-navigation keys only mean something while capturing.
    if (!mode) return;

    if (e.key === 'j' || e.key === 'J') { e.preventDefault(); moveActiveComment(1); return; }
    if (e.key === 'k' || e.key === 'K') { e.preventDefault(); moveActiveComment(-1); return; }

    if (e.key === 'r' || e.key === 'R') {
      if (!activeCommentId) return;
      e.preventDefault();
      toggleCommentDone(activeCommentId);
    }
  }

  // ── Message Handler ────────────────────────────────────────────────

  function handleMessage(msg, sender, sendResponse) {
    switch (msg.type) {
      case 'TOGGLE_MODE':
        toggleMode();
        sendResponse({ mode: mode });
        break;
      case 'SET_MODE':
        // Used by the background worker and popup to set an explicit state
        // rather than blind-flipping, so all entry points agree on the result.
        setMode(!!msg.mode);
        sendResponse({ mode: mode });
        break;
      case 'GET_MODE':
        sendResponse({ mode: mode });
        break;
      case 'EXPORT_JSON':
        exportJson(sendResponse);
        return true;
      case 'GET_PLAIN_TEXT':
        sendResponse({ text: buildPlainText() });
        break;
      case 'DELETE_COMMENT':
        deleteComment(msg.commentId, sendResponse);
        return true;
      case 'GET_COMMENTS':
        sendResponse({ comments: comments });
        break;
      case 'GET_EXPORT_DATA':
        // Same payload exportJson() serialises, without triggering a download.
        sendResponse({ export: buildExportData() });
        break;
      default:
        sendResponse({ unknown: true });
    }
    return false;
  }

  // ── Init ───────────────────────────────────────────────────────────

  function init() {
    // AC-1: the sidebar is present on every page load, without the designer
    // having to toggle anything first. Restored comments and their badges are
    // rendered into it as soon as storage resolves.
    injectSidebar();
    if (review) {
      sidebarEl.style.display = 'none';
      review.launcher.hidden = !review.allowsPage();
      uiRoots.add(review.launcher);
      review.launcher.addEventListener('click', () => {
        if (!canUseReviewPage()) return;
        setMode(true);
        loadComments();
      });
      review.launcher.disabled = false;
      loadedPageKey = pageStorageKey();
      review.onPathChange(onPageAddressChanged);
      window.addEventListener('focus', () => {
        if (loadedPageKey !== pageStorageKey()) onPageAddressChanged();
        else loadComments();
      });
    } else {
      chrome.storage.onChanged.addListener(onCommentsChanged);
      chrome.runtime.onMessage.addListener(handleMessage);
    }
    loadComments();
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onDocumentMouseDown, true);
    document.addEventListener('click', onPageClick, true);
    window.addEventListener('scroll', repositionBadges, true);
    window.addEventListener('resize', repositionBadges);
    if (!review) window.navigation?.addEventListener('currententrychange', onPageAddressChanged);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
