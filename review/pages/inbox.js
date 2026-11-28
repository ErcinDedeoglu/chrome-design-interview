(() => {
  'use strict';

  const api = '/__review/api';
  const { reviewProject: defaultProject, reviewPage: previewPage } = document.body.dataset;
  const status = document.getElementById('inbox-status');
  const error = document.getElementById('inbox-error');
  const signInCard = document.getElementById('sign-in-card');
  const signInForm = document.getElementById('sign-in-form');
  const inviteInput = document.getElementById('invite-token');
  const signOutButton = document.getElementById('sign-out');
  const inboxActions = document.getElementById('inbox-actions');
  const projectLabel = document.getElementById('inbox-project-label');
  const projectSelect = document.getElementById('inbox-project');
  const signedInUser = document.getElementById('signed-in-user');
  const refreshButton = document.getElementById('refresh-feedback');
  const feedback = document.getElementById('feedback');
  const empty = document.getElementById('feedback-empty');
  const list = document.getElementById('feedback-list');

  const parameters = new URLSearchParams(window.location.search);
  const returnTo = parameters.get('return');
  const requestedProject = parameters.get('project');
  const invitation = new URLSearchParams(window.location.hash.slice(1)).get('invite');
  if (invitation !== null) {
    inviteInput.value = invitation;
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  let user = null;
  let project = defaultProject;
  let refreshVersion = 0;
  let previews = [{ origin: location.origin, project: defaultProject, page: previewPage, prefix: null }];

  function node(tag, className, content) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (content !== undefined) element.textContent = content;
    return element;
  }

  async function request(path, body) {
    const options = { credentials: 'same-origin', cache: 'no-store' };
    if (body !== undefined) {
      options.method = 'POST';
      options.headers = { 'Content-Type': 'application/json' };
      options.body = JSON.stringify(body);
    }
    const response = await fetch(api + path, options);
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const message = typeof data?.error === 'string' ? data.error : 'The review service returned an error.';
      throw Object.assign(new Error(message), { status: response.status });
    }
    return data;
  }

  const previewRegistry = request('/previews').then((data) => {
    if (Array.isArray(data?.previews) && data.previews.length) previews = data.previews;
  }).catch(() => {});

  function isPreviewPath(pathname) {
    if (pathname === '/') return true;
    if (pathname.length > 512 || !pathname.startsWith('/')) return false;
    const segments = pathname.slice(1).replace(/\/$/, '').split('/');
    if (!segments.every((segment) => /^[A-Za-z0-9._~!$&'()*+,;=:@%-]+$/.test(segment))) return false;
    const decoded = segments.map(decodeURIComponent);
    return decoded[0].toLowerCase() !== '__review' && decoded.every((segment) =>
      segment !== '.' && segment !== '..' && !/[\/%\\?#\u0000-\u001f\u007f-\u009f]/.test(segment));
  }

  function registeredReturn() {
    if (!returnTo || returnTo.startsWith('//')) return null;
    try {
      const target = new URL(returnTo, location.origin);
      if (target.username || target.password || target.search || target.hash) return null;
      if (!isPreviewPath(target.pathname)) return null;
      const preview = previews.find(({ origin, page, prefix }) => origin === target.origin &&
        (target.pathname === page || prefix === '/' ||
          (prefix && (target.pathname === prefix || target.pathname.startsWith(prefix + '/')))));
      return preview ? target.href : null;
    } catch {
      return null;
    }
  }

  function setProject(nextProject) {
    const preview = previews.find((entry) => entry.project === nextProject);
    if (!preview) return;
    project = nextProject;
    const destination = new URL(preview.page, preview.origin).href;
    for (const link of document.querySelectorAll('[data-review-preview-link]')) link.href = destination;
    projectSelect.value = nextProject;
  }

  function setupProjectSelector() {
    const projects = [...new Set(previews.map((preview) => preview.project))];
    projectSelect.replaceChildren(...projects.map((entry) => {
      const option = node('option', '', entry);
      option.value = entry;
      return option;
    }));
    projectLabel.hidden = projects.length < 2;
    setProject(projects.includes(requestedProject) ? requestedProject : defaultProject);
  }

  function showError(message = '') {
    error.textContent = message;
    error.hidden = !message;
  }

  function showSignIn() {
    user = null;
    signOutButton.hidden = true;
    inboxActions.hidden = true;
    feedback.hidden = true;
    list.replaceChildren();
    signedInUser.textContent = '';
    signInCard.hidden = false;
    status.textContent = '';
  }

  async function openInbox(currentUser) {
    inviteInput.value = '';
    user = currentUser;
    signedInUser.textContent = currentUser.name;
    signInCard.hidden = true;
    inboxActions.hidden = false;
    signOutButton.hidden = false;
    await previewRegistry;
    if (user !== currentUser) return;
    const target = registeredReturn();
    if (target) {
      window.location.assign(target);
      return;
    }
    setupProjectSelector();
    await refreshFeedback();
  }

  function addDetail(container, label, value) {
    if (!value) return;
    const detail = node('dd');
    detail.append(node('code', '', value));
    container.append(node('dt', '', label), detail);
  }

  function contextDetails(comment) {
    const details = node('details', 'note-details');
    const fields = node('dl');
    addDetail(fields, 'Screen', comment.screen);
    addDetail(fields, 'Page', comment.page);
    addDetail(fields, 'Revision', comment.revision);
    addDetail(fields, 'Element', comment.metadata?.reviewId || comment.metadata?.tagName);
    addDetail(fields, 'Selector', comment.metadata?.selector);
    addDetail(fields, 'XPath', comment.metadata?.xpath);
    details.append(node('summary', '', 'Element and build details'), fields);
    return details;
  }

  function safePreviewUrl(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      const url = new URL(value, window.location.origin);
      if (url.username || url.password) return null;
      return url.protocol === 'https:' || url.origin === window.location.origin ? url.href : null;
    } catch {
      return null;
    }
  }

  function proposalDetails(proposal) {
    const details = node('div', 'note-proposal');
    details.append(node('p', '', proposal.summary));
    const url = safePreviewUrl(proposal.previewUrl);
    if (url) {
      const link = node('a', 'action action-soft', 'Open proposed preview');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      details.append(link);
    }
    return details;
  }

  function formatDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.valueOf()) ? '' : new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium', timeStyle: 'short',
    }).format(date);
  }

  function renderNote(comment) {
    const states = { open: 'Open', ready: 'Ready for AI', proposed: 'Proposal available' };
    const note = node('li', 'surface feedback-note');
    note.dataset.commentId = comment.id;

    const head = node('div', 'feedback-note-head');
    const byline = node('p', 'feedback-byline');
    byline.append(node('strong', '', comment.author?.name || 'Reviewer'));
    const date = formatDate(comment.createdAt);
    if (date) byline.append(document.createTextNode(` · ${date}`));
    const badge = node('span', 'review-state', states[comment.reviewStatus] || 'Open');
    badge.dataset.state = comment.reviewStatus;
    head.append(byline, badge);
    note.append(head, node('p', 'feedback-text', comment.text), contextDetails(comment));

    if (comment.proposal) note.append(proposalDetails(comment.proposal));
    if (user.role === 'reviewer' && comment.reviewStatus === 'open') {
      const actions = node('div', 'note-actions');
      const ready = node('button', 'action action-primary', 'Ready for AI');
      ready.type = 'button';
      ready.addEventListener('click', () => markReady(comment, ready));
      actions.append(ready);
      note.append(actions);
    }
    return note;
  }

  async function markReady(comment, button) {
    const currentUser = user;
    const currentProject = project;
    showError();
    button.disabled = true;
    try {
      const result = await request('/ready', { project: comment.project, page: comment.page, id: comment.id });
      if (user !== currentUser || project !== currentProject || !button.isConnected) return;
      const note = renderNote(result.comment);
      button.closest('li').replaceWith(note);
      if (document.activeElement === document.body) {
        note.tabIndex = -1;
        note.focus({ preventScroll: true });
      }
      status.textContent = 'Feedback is ready for the harness.';
    } catch (failure) {
      if (user !== currentUser || project !== currentProject) return;
      if (failure.status === 401) showSignIn();
      showError(`Could not mark feedback ready. ${failure.message}`);
    } finally {
      button.disabled = false;
    }
  }

  async function refreshFeedback() {
    const currentUser = user;
    const currentProject = project;
    const version = ++refreshVersion;
    refreshButton.disabled = true;
    status.textContent = 'Loading feedback…';
    showError();
    try {
      const { comments } = await request('/comments?' + new URLSearchParams({ project: currentProject }));
      if (user !== currentUser || version !== refreshVersion) return;
      list.replaceChildren(...comments.map(renderNote));
      empty.hidden = comments.length > 0;
      feedback.hidden = false;
      status.textContent = comments.length === 1 ? '1 review note' : `${comments.length} review notes`;
    } catch (failure) {
      if (user !== currentUser || version !== refreshVersion) return;
      if (failure.status === 401) showSignIn();
      status.textContent = '';
      showError(`Could not load feedback. ${failure.message}`);
    } finally {
      if (version === refreshVersion) refreshButton.disabled = false;
    }
  }

  signInForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = signInForm.querySelector('button[type="submit"]');
    const token = inviteInput.value.trim();
    if (!token) {
      showError('Enter an invitation code.');
      return;
    }
    submit.disabled = true;
    showError();
    try {
      const result = await request('/sign-in', { token });
      await openInbox(result.user);
    } catch (failure) {
      showError(`Could not sign in. ${failure.message}`);
    } finally {
      submit.disabled = false;
    }
  });

  refreshButton.addEventListener('click', refreshFeedback);
  projectSelect.addEventListener('change', () => {
    setProject(projectSelect.value);
    list.replaceChildren();
    feedback.hidden = true;
    void refreshFeedback();
  });
  signOutButton.addEventListener('click', async () => {
    signOutButton.disabled = true;
    showError();
    try {
      await request('/sign-out', {});
      showSignIn();
    } catch (failure) {
      if (failure.status === 401) showSignIn();
      showError(`Could not sign out. ${failure.message}`);
    } finally {
      signOutButton.disabled = false;
    }
  });

  request('/session').then(({ user: currentUser }) => openInbox(currentUser)).catch((failure) => {
    showSignIn();
    if (failure.status !== 401) showError(`Could not check your session. ${failure.message}`);
  });
})();
