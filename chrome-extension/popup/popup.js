/**
 * UX Feedback Extension — Popup Script
 * Handles demo site approval and controls feedback on the active tab.
 */

document.addEventListener('DOMContentLoaded', async () => {
  const toggleBtn = document.getElementById('toggle-btn');
  const exportBtn = document.getElementById('export-btn');
  const copyBtn = document.getElementById('copy-btn');
  const statusEl = document.getElementById('status');
  const actionStatus = document.getElementById('action-status');
  const commentListEl = document.getElementById('comment-list');
  const feedbackActions = document.getElementById('feedback-actions');
  const demoApproval = document.getElementById('demo-approval');
  const demoSiteHint = document.getElementById('demo-site-hint');
  const enableDemoBtn = document.getElementById('enable-demo-btn');

  function showMode(mode) {
    statusEl.textContent = 'Feedback mode: ' + (mode ? 'ON' : 'OFF');
    statusEl.className = 'status ' + (mode ? 'on' : 'off');
  }

  function commentLine(className, text) {
    const line = document.createElement('div');
    line.className = className;
    line.textContent = text;
    return line;
  }

  function renderComments(comments) {
    exportBtn.disabled = comments.length === 0;
    copyBtn.disabled = comments.length === 0;
    if (!comments.length) {
      commentListEl.replaceChildren(
        commentLine('empty', 'No comments yet. Toggle mode and click an element.'),
      );
      return;
    }
    commentListEl.replaceChildren(...comments.map((comment) => {
      const item = document.createElement('div');
      item.className = 'comment-item';
      const { tagName, selector } = comment.metadata;
      item.append(
        commentLine('meta', '#' + comment.number + ' · ' + tagName +
          ' · ' + (comment.done ? 'Done' : 'Open')),
        commentLine('text', comment.text),
        commentLine('meta', selector),
      );
      return item;
    }));
  }

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) throw new Error('No active tab');
    const tabId = tab.id;
    const tellPage = (type) => chrome.tabs.sendMessage(tabId, { type });

    async function showFeedbackActions() {
      demoApproval.hidden = true;
      feedbackActions.hidden = false;
      toggleBtn.disabled = true;
      const [mode, list] = await Promise.allSettled([
        tellPage('GET_MODE'),
        tellPage('GET_COMMENTS'),
      ]);
      showMode(mode.value?.mode === true);
      renderComments(list.value?.comments || []);
      toggleBtn.disabled = false;
    }

    toggleBtn.addEventListener('click', async () => {
      toggleBtn.disabled = true;
      actionStatus.textContent = '';
      try {
        const reply = await chrome.runtime.sendMessage({ type: 'REQUEST_TOGGLE', tabId });
        if (typeof reply?.mode !== 'boolean') throw new Error('Mode unavailable');
        showMode(reply.mode);
        const list = await tellPage('GET_COMMENTS');
        renderComments(list.comments);
      } catch {
        actionStatus.textContent = 'Could not toggle feedback on this tab.';
      } finally {
        toggleBtn.disabled = false;
      }
    });

    exportBtn.addEventListener('click', async () => {
      actionStatus.textContent = '';
      try {
        const reply = await tellPage('EXPORT_JSON');
        if (!reply?.success) throw new Error('Export unavailable');
        actionStatus.textContent = 'Export started.';
      } catch {
        actionStatus.textContent = 'Could not export feedback from this tab.';
      }
    });

    copyBtn.addEventListener('click', async () => {
      actionStatus.textContent = '';
      try {
        const reply = await tellPage('GET_PLAIN_TEXT');
        await navigator.clipboard.writeText(reply.text);
        actionStatus.textContent = 'Comments copied.';
      } catch {
        actionStatus.textContent = 'Could not copy feedback from this tab.';
      }
    });

    const reply = await chrome.runtime.sendMessage({ type: 'GET_DEMO_SITE', tabId });
    if (reply.error) throw new Error(reply.error);
    const { site } = reply;
    if (!site) {
      statusEl.textContent = 'Open an HTTP or HTTPS demo site.';
    } else if (site.enabled) {
      await showFeedbackActions();
    } else {
      statusEl.textContent = 'Demo site approval required';
      demoSiteHint.textContent = 'Enable feedback only if ' + site.hostname +
        ' is a demo site. Access applies to all pages on this site.';
      demoApproval.hidden = false;
      enableDemoBtn.addEventListener('click', async () => {
        enableDemoBtn.disabled = true;
        actionStatus.textContent = '';
        try {
          const granted = await chrome.permissions.request({ origins: [site.originPattern] });
          if (!granted) {
            actionStatus.textContent = 'Site access was declined.';
            return;
          }
          const enabled = await chrome.runtime.sendMessage({
            type: 'ENABLE_DEMO_SITE', tabId, originPattern: site.originPattern,
          });
          if (!enabled?.success) throw new Error('Site approval unavailable');
          await showFeedbackActions();
        } catch {
          actionStatus.textContent = 'Could not enable feedback on this demo site.';
        } finally {
          enableDemoBtn.disabled = false;
        }
      });
    }
  } catch {
    statusEl.textContent = 'Could not check demo site access.';
  }
});
