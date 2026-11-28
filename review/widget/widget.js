(() => {
  'use strict';

  const { project, screen, revision, page = location.pathname } = document.currentScript.dataset;
  const scopeName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
  if (![project, screen, revision].every((part) => part && scopeName.test(part))) return;
  if (!page.startsWith('/') || page.startsWith('//') || /[?#\\]/.test(page) ||
      new URL(page, location.origin).pathname !== page) return;
  if (document.getElementById('uxfb-web-launch')) return;

  const allowsPage = () => location.pathname === page;
  const base = location.origin + '/__review';
  const inbox = base + '/inbox';
  const commentsEndpoint = base + '/api/comments?' + new URLSearchParams({ project, page });
  const signInLink = inbox + '?' + new URLSearchParams({ return: page });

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
        credentials: 'same-origin',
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
    if (pathname !== page || !allowsPage()) {
      throw new Error('Return to the approved review page.');
    }
    const response = await request(commentsEndpoint, options);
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
    if (!allowsPage() || comment.page !== page || comment.screen !== screen) return null;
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

    function updateRoute() {
      if (onRuntimePathChange) onRuntimePathChange();
      else if (launcher) launcher.hidden = !allowsPage();
      else if (allowsPage()) void start();
    }

    async function start() {
      if (document.getElementById('uxfb-web-launch')) return;

      const style = document.createElement('link');
      style.rel = 'stylesheet';
      style.href = base + '/content.css';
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
        launcher = error.signInRequired
          ? makeLink(launcher, 'Sign in to leave feedback', signInLink)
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
          const pending = pendingMutation.then(() => readComments(pathname, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ operation: wireOperation(operation), screen, revision }),
          }));
          pendingMutation = pending.catch(() => {});
          return pending;
        },
      };

      const runtime = document.createElement('script');
      runtime.id = 'uxfb-review-runtime';
      runtime.src = base + '/content.js';
      runtime.referrerPolicy = 'no-referrer';
      runtime.addEventListener('error', () => {
        delete globalThis.uxfbReview;
        launcher = makeLink(launcher, 'Feedback inbox', inbox, 'The feedback widget could not load.');
      }, { once: true });
      document.head.append(runtime);
    }

    watchPath(updateRoute);
    updateRoute();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    void mount();
  }
})();
