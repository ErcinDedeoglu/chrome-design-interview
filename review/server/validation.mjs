export const pilot = Object.freeze({
  project: 'cx-mock',
  page: '/cx',
  screen: 'cx-home',
  revision: 'mock-cx-v1',
});

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function record(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Expected a JSON object.');
  }
  return value;
}

function boundedText(value, label, limit) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > limit) {
    throw new HttpError(400, `${label} must be between 1 and ${limit} characters.`);
  }
  return text;
}

export function id(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_:-]{1,100}$/.test(value)) {
    throw new HttpError(400, 'Invalid feedback ID.');
  }
  return value;
}

export function scope(project, page, { optionalPage = false } = {}) {
  if (project !== pilot.project || (page !== pilot.page && !(optionalPage && page === null))) {
    throw new HttpError(404, 'Review page not found.');
  }
  return { project, page };
}

function captureAnchor(input, commentId) {
  const candidate = record(input);
  const selector = boundedText(candidate.selector, 'CSS selector', 512);
  const xpath = boundedText(candidate.xpath, 'XPath', 512);
  const tagName = boundedText(candidate.tagName, 'Element tag', 64);
  const reviewId = candidate.reviewId ?? null;
  const structural = /^[A-Za-z][A-Za-z0-9_-]*(?::nth-of-type\([1-9][0-9]*\))?$/;
  const xpathStep = /^(?:[A-Za-z][A-Za-z0-9_-]*|\*\[local-name\(\)="[A-Za-z][A-Za-z0-9_-]*"\])(?:\[[1-9][0-9]*\])?$/;
  const validSelector = reviewId === null
    ? selector.split(' > ').every((step) => structural.test(step))
    : typeof reviewId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(reviewId) &&
      selector === `[data-review-id="${reviewId}"]`;
  if (id(candidate.id) !== commentId ||
      !validSelector || !xpath.startsWith('/') ||
      !xpath.slice(1).split('/').every((step) => xpathStep.test(step)) ||
      !/^[a-z][a-z0-9-]*$/.test(tagName)) {
    throw new HttpError(400, 'Invalid element anchor.');
  }
  return { id: commentId, selector, xpath, tagName, reviewId };
}

export function commentOperation(body) {
  if (body.screen !== pilot.screen || body.revision !== pilot.revision) {
    throw new HttpError(400, 'Unknown review screen or revision.');
  }
  const operation = record(body.operation);
  switch (operation.kind) {
    case 'add': {
      const comment = record(operation.comment);
      const commentId = id(comment.id);
      return {
        kind: 'add',
        id: commentId,
        text: boundedText(comment.text, 'Feedback', 4000),
        metadata: captureAnchor(comment.metadata, commentId),
        screen: pilot.screen,
        revision: pilot.revision,
      };
    }
    case 'edit':
      return { kind: 'edit', id: id(operation.id), text: boundedText(operation.text, 'Feedback', 4000) };
    case 'setDone': {
      if (!Array.isArray(operation.ids) || operation.ids.length > 100 || typeof operation.done !== 'boolean') {
        throw new HttpError(400, 'Invalid feedback completion update.');
      }
      return { kind: 'setDone', ids: [...new Set(operation.ids.map(id))], done: operation.done };
    }
    case 'delete':
      return { kind: 'delete', id: id(operation.id) };
    default:
      throw new HttpError(400, 'Unknown feedback operation.');
  }
}

export function emailAddress(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length > 254 || !/^[a-z0-9][a-z0-9.!#$%&'*+/=?^_`{|}~-]*@[a-z0-9][a-z0-9.-]*\.[a-z]{2,63}$/.test(email)) {
    throw new HttpError(400, 'Enter a valid work email address.');
  }
  return email;
}

export function proposalFor(body) {
  const summary = boundedText(body.summary, 'Proposal summary', 4000);
  const previewUrl = boundedText(body.previewUrl, 'Preview URL', 2048);
  let url;
  try {
    url = new URL(previewUrl);
  } catch {
    throw new HttpError(400, 'Invalid preview URL.');
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    throw new HttpError(400, 'Use an HTTPS or loopback HTTP preview URL.');
  }
  return { summary, previewUrl: url.href };
}
