export const pilot = Object.freeze({
  project: 'cx-mock',
  page: '/cx',
  screen: 'cx-home',
  revision: 'mock-cx-v1',
});

const reviewFields = {
  project: 'REVIEW_PROJECT',
  page: 'REVIEW_PAGE',
  screen: 'REVIEW_SCREEN',
  revision: 'REVIEW_REVISION',
};

export function isReviewPage(page) {
  if (typeof page !== 'string' || page.length > 512 ||
      !/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/.test(page)) return false;
  const segments = page.split('/');
  return segments[1] !== '__review' && !segments.some((segment) => segment === '.' || segment === '..');
}

export function configuredReview(environment) {
  const fields = Object.entries(reviewFields);
  if (fields.every(([, name]) => environment[name] === undefined)) return pilot;
  if (fields.some(([, name]) => typeof environment[name] !== 'string' || !environment[name])) {
    throw new Error('Set REVIEW_PROJECT, REVIEW_PAGE, REVIEW_SCREEN, and REVIEW_REVISION together.');
  }

  const review = Object.fromEntries(fields.map(([field, name]) => [field, environment[name]]));
  const slug = /^[a-z][a-z0-9-]{0,63}$/;
  if (!slug.test(review.project) || !slug.test(review.screen)) {
    throw new Error('REVIEW_PROJECT and REVIEW_SCREEN must be lowercase slugs.');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(review.revision)) {
    throw new Error('REVIEW_REVISION must identify the deployed build.');
  }
  if (!isReviewPage(review.page)) {
    throw new Error('REVIEW_PAGE must be an exact preview pathname outside /__review.');
  }
  return Object.freeze(review);
}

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

export function scope(review, project, page, { optionalPage = false } = {}) {
  if (project !== review.project || (page !== review.page && !(optionalPage && page === null))) {
    throw new HttpError(404, 'Review page not found.');
  }
  return { project, page: review.page };
}

function anchorSteps(value, { xpath = false, allowEmpty = false } = {}) {
  if (!Array.isArray(value) || value.length > 256 || (!allowEmpty && value.length === 0)) {
    throw new HttpError(400, 'Invalid element anchor steps.');
  }
  return value.map((input) => {
    const step = record(input);
    const { tagName, index, useLocalName } = step;
    if (Object.keys(step).some((key) => key !== 'tagName' && key !== 'index' && !(xpath && key === 'useLocalName')) ||
        typeof tagName !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(tagName) ||
        (index !== undefined && (!Number.isSafeInteger(index) || index < 1)) ||
        (useLocalName !== undefined && typeof useLocalName !== 'boolean')) {
      throw new HttpError(400, 'Invalid element anchor step.');
    }
    if (!xpath) return index === undefined ? tagName : `${tagName}:nth-of-type(${index})`;
    const name = useLocalName ? `*[local-name()="${tagName}"]` : tagName;
    return index === undefined ? name : `${name}[${index}]`;
  });
}

function structuredAnchor(candidate, reviewId) {
  if ('selector' in candidate || 'xpath' in candidate) {
    throw new HttpError(400, 'Send one element anchor format.');
  }
  const selector = anchorSteps(candidate.selectorSteps, { allowEmpty: reviewId !== null });
  if (reviewId !== null && selector.length > 0) {
    throw new HttpError(400, 'A stable review ID cannot include CSS anchor steps.');
  }
  const xpath = anchorSteps(candidate.xpathSteps, { xpath: true });
  return {
    selector: reviewId === null ? selector.join(' > ') : `[data-review-id="${reviewId}"]`,
    xpath: '/' + xpath.join('/'),
  };
}

function captureAnchor(input, commentId) {
  const candidate = record(input);
  const tagName = boundedText(candidate.tagName, 'Element tag', 64);
  const reviewId = candidate.reviewId ?? null;
  if (reviewId !== null && (typeof reviewId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(reviewId))) {
    throw new HttpError(400, 'Invalid element review ID.');
  }
  const paths = 'selectorSteps' in candidate || 'xpathSteps' in candidate
    ? structuredAnchor(candidate, reviewId) : candidate;
  const selector = boundedText(paths.selector, 'CSS selector', 512);
  const xpath = boundedText(paths.xpath, 'XPath', 512);
  const structural = /^[A-Za-z][A-Za-z0-9_-]*(?::nth-of-type\([1-9][0-9]*\))?$/;
  const xpathStep = /^(?:[A-Za-z][A-Za-z0-9_-]*|\*\[local-name\(\)="[A-Za-z][A-Za-z0-9_-]*"\])(?:\[[1-9][0-9]*\])?$/;
  const validSelector = reviewId === null
    ? selector.split(' > ').every((step) => structural.test(step))
    : selector === `[data-review-id="${reviewId}"]`;
  if (id(candidate.id) !== commentId ||
      !validSelector || !xpath.startsWith('/') ||
      !xpath.slice(1).split('/').every((step) => xpathStep.test(step)) ||
      !/^[a-z][a-z0-9-]*$/.test(tagName)) {
    throw new HttpError(400, 'Invalid element anchor.');
  }
  return { id: commentId, selector, xpath, tagName, reviewId };
}

export function commentOperation(review, body) {
  if (body.screen !== review.screen || body.revision !== review.revision) {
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
        screen: review.screen,
        revision: review.revision,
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
