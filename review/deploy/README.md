# Sandbox review release

Use a separate review build for each application. Its existing application
build supplies the preview files. A central feedback service owns the inbox,
sign-in sessions, and saved notes across enrolled previews.

Get the approved HTTPS origins, image registry and build revision from the
sandbox deployment owner. Route application traffic and widget assets on the
preview host. Route the inbox and API on the feedback host.

| Route | Destination |
| --- | --- |
| Application traffic | The separate, instrumented copy of the application build. Route its sandbox APIs and sign-in callbacks as approved by the application owner. |
| Preview `/__review/widget.js`, `content.js` and `content.css` | Assets packaged with the build, or forwarded with the preview host header. |
| Feedback `/__review/` | The central feedback service. Preserve its HTTPS host header when forwarding requests. |

The preview hostname needs the team's private ingress policy. The current
feedback service uses expiring, single-use invitations for operator-approved
email identities. A company sign-in configuration would replace the
invitation step. The application may require its own sandbox login.

## Prepare an application preview

Package the compiled application once. The widget follows its browser routes
and saves feedback by project, pathname, and deployed revision.

```sh
node review/preview/package.mjs --app app-dist review-dist cx-web BUILD_SHA / https://feedback.example.test
node review/preview/package.mjs check-clean app-dist
```

Choose `/` for a dedicated preview origin. Use the application's router base
if the review copy runs under a prefix. Serve the review artifact with the
application's normal SPA fallback and expose its `/__review/` assets on the
preview origin. If the feedback service is on another origin, its registry
needs the exact preview origin and the preview's CSP needs to allow feedback
requests to it.

The browser session belongs to the central feedback origin. Enrolled previews
on the same site use it through credentialed requests to that service.
Separate sites require a sign-in flow that works with their browser cookie
policies.

A single-screen review build remains supported. A unique `data-review-id`
on a target gives the most reliable anchor if the app layout changes.

```sh
node review/preview/package.mjs app-dist review-dist ex-review direct-debit-types BUILD_SHA /payments/direct-debit
node review/preview/package.mjs check-clean app-dist
```

## Build and render the feedback service

```sh
docker build --file review/deploy/Dockerfile --tag ux-feedback-pilot:local .
```

The image uses a pinned Node 26 base and runs as user 1000. The chart creates
one replica, a ClusterIP service on port 4178, and a ReadWriteOnce persistent
volume for the SQLite directory. Supply the digest from the approved registry
and the exact private origin.

```sh
helm template ux-feedback-pilot review/deploy/chart \
  --namespace APPROVED_NAMESPACE \
  --set-string image=REGISTRY/ux-feedback-pilot@sha256:IMAGE_DIGEST \
  --set-string review.origin=https://review.example.test \
  --set-string review.project=ex-review \
  --set-string review.page=/payments/direct-debit \
  --set-string review.screen=direct-debit-types \
  --set-string review.revision=BUILD_SHA
```

The chart accepts an optional existing harness Secret by name through
`harnessSecret.name` and `harnessSecret.key`. Set
`persistence.storageClassName` if the namespace uses a named storage class.
Keep the service at one replica and mount the entire database directory so
SQLite keeps its WAL with the database.

To enroll app-wide previews, put their entries in `review.previews` in the
Helm values. The server reads it as `REVIEW_PREVIEWS`. Each entry supplies
`origin`, `project`, `page` for the landing route, `screen` for that page's
existing screen key, `revision`, `prefix`, and `defaultScreen`. Match the
project and revision in the packaged artifact. Preserve an existing project's
page and screen key when enabling the rest of its routes.

Before inviting the designers, verify HTTPS and team access, check that the
expected application revision and screen load, and save a sample note. Reopen
the page in a second browser session and check the inbox. Verify the harness
can read the queued record and return a proposal before opening that workflow
to participants.
