(() => {
  'use strict';

  const { project, screen, revision } = document.currentScript.dataset;
  const scopeName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
  if (![project, screen, revision].every((part) => part && scopeName.test(part))) return;
  if (document.getElementById('uxfb-web-launch')) return;

  const base = location.origin + '/__review';
  const inbox = base + '/inbox';
  const commentsEndpoint = (page) => base + '/api/comments?' +
    new URLSearchParams({ project, page });
  const signInLink = () => inbox + '?' + new URLSearchParams({ return: location.pathname });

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

  async function readComments(page, options) {
    const response = await request(commentsEndpoint(page), options);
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

  function resolve(comment, findUnique) {
    const anchor = comment.metadata;
    if (comment.screen !== screen) return null;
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
    launcher.replaceWith(link);
  }

  async function mount() {
    if (document.getElementById('uxfb-web-launch')) return;

    const style = document.createElement('link');
    style.rel = 'stylesheet';
    style.href = base + '/content.css';
    style.referrerPolicy = 'no-referrer';
    document.head.append(style);

    const launcher = document.createElement('button');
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
      if (error.signInRequired) makeLink(launcher, 'Sign in to leave feedback', signInLink());
      else makeLink(launcher, 'Feedback inbox', inbox, 'Feedback is temporarily unavailable.');
      return;
    }

    let pendingMutation = Promise.resolve();
    globalThis.uxfbReview = {
      user: session.user,
      launcher,
      inbox,
      capture,
      resolve,
      load: readComments,
      mutate(page, operation) {
        const pending = pendingMutation.then(() => readComments(page, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operation, screen, revision }),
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
      makeLink(launcher, 'Feedback inbox', inbox, 'The feedback widget could not load.');
    }, { once: true });
    document.head.append(runtime);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    void mount();
  }
})();
