(() => {
  'use strict';

  const { project, screen, revision, page: configuredPage, previewPrefix, defaultScreen, apiOrigin } =
    document.currentScript.dataset;
  const scopeName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
  const page = configuredPage ?? (previewPrefix === undefined ? location.pathname : null);

  function isReviewPath(pathname) {
    if (typeof pathname !== 'string' || pathname.length > 512 ||
        !/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/.test(pathname)) return false;
    const segments = pathname.split('/');
    return segments[1] !== '__review' && !segments.some((segment) => segment === '.' || segment === '..');
  }

  function isPreviewPath(pathname) {
    if (pathname === '/') return true;
    if (pathname.length > 512 || !pathname.startsWith('/')) return false;
    try {
      const segments = pathname.slice(1).replace(/\/$/, '').split('/');
      if (!segments.every((segment) => /^[A-Za-z0-9._~!$&'()*+,;=:@%-]+$/.test(segment))) return false;
      const decoded = segments.map(decodeURIComponent);
      return decoded[0].toLowerCase() !== '__review' && decoded.every((segment) =>
        segment !== '.' && segment !== '..' && !/[\/%\\?#\u0000-\u001f\u007f-\u009f]/.test(segment));
    } catch {
      return false;
    }
  }

  const withinPrefix = (pathname) => previewPrefix === '/' || pathname === previewPrefix ||
    pathname.startsWith(previewPrefix + '/');
  if (![project, screen, revision].every((part) => part && scopeName.test(part))) return;
  if (page !== null && !isReviewPath(page)) return;
  if (previewPrefix !== undefined && (!isReviewPath(previewPrefix) ||
      (previewPrefix !== '/' && previewPrefix.endsWith('/')) ||
      !defaultScreen || !scopeName.test(defaultScreen) || (page !== null && !withinPrefix(page)))) return;
  if (document.getElementById('uxfb-web-launch')) return;

  function feedbackOrigin(value) {
    if (value === undefined) return location.origin;
    try {
      const target = new URL(value);
      if (location.protocol === 'https:' && target.protocol === 'https:' &&
          target.origin === value) return target.origin;
    } catch {
      return null;
    }
    return null;
  }

  const origin = feedbackOrigin(apiOrigin);
  if (!origin) return;
  const crossOrigin = origin !== location.origin;
  const allowsPage = () => previewPrefix === undefined ? location.pathname === page
    : isPreviewPath(location.pathname) && withinPrefix(location.pathname);
  const screenForPage = (pathname) => pathname === page ? screen : defaultScreen;
  const assets = location.origin + '/__review';
  const base = origin + '/__review';
  const inbox = base + '/inbox?' + new URLSearchParams({ project });

  function signInLink() {
    const returnTo = crossOrigin ? location.origin + location.pathname : location.pathname;
    return inbox + '&' + new URLSearchParams({ return: returnTo });
  }

  function watchPath(onChange) {
    let pathname = location.pathname;
    const checkPath = () => {
      if (pathname === location.pathname) return;
      pathname = location.pathname;
      onChange();
    };
    window.addEventListener('popstate', checkPath);
    if (window.navigation) {
      window.navigation.addEventListener('currententrychange', checkPath);
    } else {
      // History pushState/replaceState do not emit popstate in older browsers.
      // Capture and API calls also check the live path before doing any work.
      window.setInterval(checkPath, 100);
    }
  }

  async function request(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(url, {
        ...options,
        credentials: crossOrigin ? 'include' : 'same-origin',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (response.status === 401) {
        const expired = new Error('Sign in from the feedback inbox, then return to this page.');
        expired.signInRequired = true;
        throw expired;
      }
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(typeof result?.error === 'string' ? result.error : 'Feedback is temporarily unavailable.');
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  async function readComments(pathname, options) {
    if (pathname !== location.pathname || !allowsPage()) {
      throw new Error('Return to the approved review page.');
    }
    const endpoint = base + '/api/comments?' + new URLSearchParams({ project, page: pathname });
    const response = await request(endpoint, options);
    if (!Array.isArray(response?.comments)) {
      throw new Error('The feedback server returned an unexpected response.');
    }
    return response.comments;
  }

  function capture(target, anchor) {
    const reviewId = target.getAttribute('data-review-id');
    // Only an explicit, unique identifier on the exact node is durable.
    // Generated selectors are structural and carry no attributes or text.
    if (reviewId && scopeName.test(reviewId)) {
      const stable = '[data-review-id="' + reviewId + '"]';
      const elements = document.querySelectorAll(stable);
      if (elements.length === 1 && elements[0] === target) {
        return { ...anchor, selector: stable, reviewId };
      }
    }
    return { ...anchor, reviewId: null };
  }

  function wireOperation(operation) {
    if (operation.kind !== 'add') return operation;
    const { id, text, metadata } = operation.comment;
    const { selector, xpath, tagName, reviewId } = metadata;
    const selectorSteps = reviewId ? [] : selector.split(' > ').map((segment) => {
      const step = /^([A-Za-z][A-Za-z0-9_-]*)(?::nth-of-type\(([1-9][0-9]*)\))?$/.exec(segment);
      if (!step) throw new Error('This element has an unsupported CSS anchor.');
      const [, name, index] = step;
      return { tagName: name, index: index ? Number(index) : undefined };
    });
    if (!xpath.startsWith('/')) throw new Error('This element has an unsupported XPath anchor.');
    const xpathSteps = xpath.slice(1).split('/').map((segment) => {
      const step = /^(?:([A-Za-z][A-Za-z0-9_-]*)|\*\[local-name\(\)="([A-Za-z][A-Za-z0-9_-]*)"\])(?:\[([1-9][0-9]*)\])?$/.exec(segment);
      if (!step) throw new Error('This element has an unsupported XPath anchor.');
      const [, name, localName, index] = step;
      return { tagName: name ?? localName, index: index ? Number(index) : undefined, useLocalName: localName ? true : undefined };
    });
    return {
      kind: 'add',
      comment: { id, text, metadata: { id: metadata.id, tagName, reviewId, selectorSteps, xpathSteps } },
    };
  }

  function resolve(comment, findUnique) {
    const anchor = comment.metadata;
    if (!allowsPage() || comment.page !== location.pathname ||
        comment.screen !== screenForPage(location.pathname)) return null;
    const candidate = findUnique(anchor.selector);
    if (!candidate || candidate.tagName.toLowerCase() !== anchor.tagName) return null;
    if (anchor.reviewId) {
      return candidate.getAttribute('data-review-id') === anchor.reviewId ? candidate : null;
    }
    if (comment.revision !== revision) return null;
    try {
      const result = document.evaluate(
        anchor.xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null
      );
      return result.singleNodeValue === candidate ? candidate : null;
    } catch {
      return null;
    }
  }

  function makeLink(launcher, label, href, title) {
    const link = document.createElement('a');
    link.id = launcher.id;
    link.href = href;
    link.referrerPolicy = 'no-referrer';
    link.textContent = label;
    if (title) link.title = title;
    link.hidden = !allowsPage();
    launcher.replaceWith(link);
    return link;
  }

  function mount() {
    let launcher;
    let onRuntimePathChange;
    let signInRequired = false;
    let pageVisit = 0;

    function updateRoute() {
      if (onRuntimePathChange) onRuntimePathChange();
      else if (launcher) {
        launcher.hidden = !allowsPage();
        if (signInRequired && !launcher.hidden) launcher.href = signInLink();
      }
      else if (allowsPage()) void start();
    }

    async function start() {
      if (document.getElementById('uxfb-web-launch')) return;

      const style = document.createElement('link');
      style.rel = 'stylesheet';
      style.href = assets + '/content.css';
      style.referrerPolicy = 'no-referrer';
      document.head.append(style);

      launcher = document.createElement('button');
      launcher.id = 'uxfb-web-launch';
      launcher.type = 'button';
      launcher.textContent = 'Leave feedback';
      launcher.disabled = true;
      launcher.setAttribute('aria-controls', 'uxfb-sidebar');
      document.body.append(launcher);

      let session;
      try {
        session = await request(base + '/api/session');
        if (!session?.user?.id) throw new Error('The feedback session is unavailable.');
      } catch (error) {
        signInRequired = Boolean(error.signInRequired);
        launcher = signInRequired
          ? makeLink(launcher, 'Sign in to leave feedback', signInLink())
          : makeLink(launcher, 'Feedback inbox', inbox, 'Feedback is temporarily unavailable.');
        return;
      }

      let pendingMutation = Promise.resolve();
      globalThis.uxfbReview = {
        user: session.user,
        launcher,
        inbox,
        capture,
        resolve,
        allowsPage,
        onPathChange(callback) { onRuntimePathChange = callback; },
        load: readComments,
        mutate(pathname, operation) {
          const visit = pageVisit;
          const pending = pendingMutation.then(() => {
            if (visit !== pageVisit || pathname !== location.pathname || !allowsPage()) {
              throw new Error('Return to the approved review page.');
            }
            return readComments(pathname, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ operation: wireOperation(operation), screen: screenForPage(pathname), revision }),
            });
          });
          pendingMutation = pending.catch(() => {});
          return pending;
        },
      };

      const runtime = document.createElement('script');
      runtime.id = 'uxfb-review-runtime';
      runtime.src = assets + '/content.js';
      runtime.referrerPolicy = 'no-referrer';
      runtime.addEventListener('error', () => {
        delete globalThis.uxfbReview;
        launcher = makeLink(launcher, 'Feedback inbox', inbox, 'The feedback widget could not load.');
      }, { once: true });
      document.head.append(runtime);
    }

    watchPath(() => {
      pageVisit++;
      updateRoute();
    });
    updateRoute();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    void mount();
  }
})();
