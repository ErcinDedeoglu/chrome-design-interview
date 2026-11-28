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
const slug = /^[a-z][a-z0-9-]{0,63}$/;
const buildRevision = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isReviewPage(page) {
  if (typeof page !== 'string' || page.length > 512 ||
      !/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/.test(page)) return false;
  const segments = page.split('/');
  return segments[1].toLowerCase() !== '__review' && !segments.some((segment) => segment === '.' || segment === '..');
}

export function configuredReview(environment) {
  const fields = Object.entries(reviewFields);
  if (fields.every(([, name]) => environment[name] === undefined)) return pilot;
  if (fields.some(([, name]) => typeof environment[name] !== 'string' || !environment[name])) {
    throw new Error('Set REVIEW_PROJECT, REVIEW_PAGE, REVIEW_SCREEN, and REVIEW_REVISION together.');
  }

  const review = Object.fromEntries(fields.map(([field, name]) => [field, environment[name]]));
  if (!slug.test(review.project) || !slug.test(review.screen)) {
    throw new Error('REVIEW_PROJECT and REVIEW_SCREEN must be lowercase slugs.');
  }
  if (!buildRevision.test(review.revision)) {
    throw new Error('REVIEW_REVISION must identify the deployed build.');
  }
  if (!isReviewPage(review.page)) {
    throw new Error('REVIEW_PAGE must be an exact preview pathname outside /__review.');
  }
  return Object.freeze(review);
}

export function configuredOrigin(value, field = 'REVIEW_ORIGIN') {
  if (!value) return null;
  const invalid = new Error(`${field} must be one HTTPS origin.`);
  if (typeof value !== 'string') throw invalid;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw invalid;
  }
  if (url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) throw invalid;
  return url;
}

export function isPreviewPath(page, prefix) {
  if (typeof page !== 'string' || page.length > 512 ||
      !/^\/(?:[A-Za-z0-9._~!$&'()*+,;=:@%-]+(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%-]+)*\/?)?$/.test(page) ||
      !(prefix === '/' || page === prefix || page.startsWith(prefix + '/'))) return false;
  try {
    const segments = page.split('/').slice(1).map(decodeURIComponent);
    return segments[0].toLowerCase() !== '__review' && segments.every((segment) =>
      segment !== '.' && segment !== '..' && !/[/%\\?#\u0000-\u001f\u007f-\u009f]/.test(segment));
  } catch {
    return false;
  }
}

export function configuredPreviews(value, centralOrigin, legacy) {
  if (value === undefined) {
    return [{ ...legacy, origin: centralOrigin?.origin ?? null, prefix: null }];
  }
  if (!centralOrigin) throw new Error('Set HTTPS REVIEW_ORIGIN with REVIEW_PREVIEWS.');
  let entries;
  try {
    entries = JSON.parse(value);
  } catch {
    throw new Error('REVIEW_PREVIEWS must be a JSON array.');
  }
  if (!Array.isArray(entries) || !entries.length) {
    throw new Error('REVIEW_PREVIEWS must contain at least one preview.');
  }

  const projects = new Set();
  const origins = new Set();
  const previews = entries.map((entry) => {
    const { origin, project, page, screen, revision, prefix, defaultScreen } = entry ?? {};
    const previewOrigin = configuredOrigin(origin, 'Preview origin');
    if (!previewOrigin) throw new Error('Set an HTTPS origin for each preview.');
    if (typeof project !== 'string' || !slug.test(project) ||
        typeof screen !== 'string' || !slug.test(screen) ||
        typeof revision !== 'string' || !buildRevision.test(revision) || !isReviewPage(page)) {
      throw new Error('Each preview needs a project, page, screen, and deployed revision.');
    }
    if (prefix !== undefined || defaultScreen !== undefined) {
      if (!isReviewPage(prefix) || (prefix !== '/' && prefix.endsWith('/')) || !isPreviewPath(page, prefix) ||
          typeof defaultScreen !== 'string' || !slug.test(defaultScreen)) {
        throw new Error('Preview prefix and default screen must describe the approved preview paths.');
      }
    }
    if (projects.has(project) || origins.has(previewOrigin.origin)) {
      throw new Error('Each preview needs a distinct project and origin.');
    }
    projects.add(project);
    origins.add(previewOrigin.origin);
    return Object.freeze({ origin: previewOrigin.origin, project, page, screen, revision,
      prefix: prefix ?? null, defaultScreen });
  });

  if (legacy !== pilot && !previews.some((preview) => preview.project === legacy.project &&
      preview.page === legacy.page && preview.screen === legacy.screen)) {
    throw new Error('The preview registry must preserve the configured project, page, and screen.');
  }
  return previews;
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
  if (!review || project !== review.project) throw new HttpError(404, 'Review page not found.');
  if (optionalPage && page === null) {
    return review.prefix ? { project, page: null, prefix: review.prefix } : { project, page: review.page };
  }
  if (page !== review.page && !(review.prefix && isPreviewPath(page, review.prefix))) {
    throw new HttpError(404, 'Review page not found.');
  }
  return { project, page };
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
