// A tab sends a change by comment ID, so its snapshot cannot replace newer
// comments from another tab. The worker serializes changes to each page.
const pendingByPage = new Map();

function applyCommentOperation(comments, operation) {
  switch (operation.kind) {
    case 'add':
      if (comments.some((comment) => comment.id === operation.comment.id)) return comments;
      return [...comments, { ...operation.comment, number: comments.length + 1 }];
    case 'edit': {
      const previous = comments.find((comment) => comment.id === operation.id);
      if (!previous) throw new Error('This comment was deleted in another tab.');
      if (previous.text === operation.text) return comments;
      const edited = {
        ...previous,
        text: operation.text,
        updatedAt: operation.at,
        editHistory: [...(previous.editHistory || []), {
          field: 'text', oldValue: previous.text, newValue: operation.text, at: operation.at,
        }],
      };
      return comments.map((comment) => comment === previous ? edited : comment);
    }
    case 'setDone':
      return comments.map((comment) => operation.ids.includes(comment.id)
        ? { ...comment, done: operation.done, updatedAt: operation.at }
        : comment);
    case 'delete':
      return comments.filter((comment) => comment.id !== operation.id)
        .map((comment, index) => ({ ...comment, number: index + 1 }));
    default:
      throw new Error('Unknown comment operation.');
  }
}

export function mutateComments(message, sender) {
  if (!sender.tab || !sender.url) {
    return Promise.resolve({ success: false, error: 'Open the demo page to change its comments.' });
  }
  const url = new URL(sender.url);
  const key = 'ux_feedback_comments:' + url.origin + url.pathname;
  const previous = pendingByPage.get(key) || Promise.resolve();
  const pending = previous.then(async () => {
    const data = await chrome.storage.local.get(key);
    const comments = Array.isArray(data[key]) ? data[key] : [];
    const updated = applyCommentOperation(comments, message.operation);
    if (updated !== comments) await chrome.storage.local.set({ [key]: updated });
    return { success: true };
  }).catch((error) => ({ success: false, error: error.message }));
  pendingByPage.set(key, pending);
  pending.then(() => {
    if (pendingByPage.get(key) === pending) pendingByPage.delete(key);
  });
  return pending;
}
