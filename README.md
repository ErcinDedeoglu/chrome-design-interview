# UX Feedback for Chrome

Leave element-specific feedback on your demo sites and download it as JSON for an AI agent.

## Install

Open `chrome://extensions`, turn on **Developer mode**, select **Load unpacked**, and choose the `chrome-extension` folder.

## Review a demo

1. Open the demo. On `localhost`, `127.0.0.1`, and `[::1]`, the **UX Feedback** sidebar opens automatically. For a hosted demo, open the extension from the Chrome toolbar, choose **Enable on this demo site**, and grant access to that site.
2. Select **Start commenting** in the sidebar or **Toggle Mode** in the toolbar popup. Click an element, type your feedback, and save.
3. Click a numbered badge to open its thread or click a sidebar comment to scroll to its element. Edit or delete comments from either view.
4. In the toolbar popup, select **Export JSON** to download the comments or **Copy Text** to copy them as plain text.

Chrome stores comments locally by origin and pathname. The JSON includes the capture-time element metadata and the current CSS selector and XPath in the page document. Validate those locators against the included element context before applying feedback. Empty locators mean the target needs review. The comment and its original metadata stay in the export.

## Team review pilot

The team pilot runs a mock CX preview and shared inbox in the browser. Designers
sign in, pin comments to the preview, and return to the same notes on another
device. Reviewers can put notes on our harness queue. See [the pilot guide](review/README.md).
