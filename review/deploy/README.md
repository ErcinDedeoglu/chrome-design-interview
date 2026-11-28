# Sandbox review release

Use a separate private preview host and review release for one application
screen. The existing application build supplies the preview files. The
feedback service owns the inbox, sign-in sessions, and saved notes.

Get the approved HTTPS origin, image registry and build revision from the
sandbox deployment owner. The preview has two routes on that origin.

| Route | Destination |
| --- | --- |
| Application traffic | The separate, instrumented copy of the application build. Route its sandbox APIs and sign-in callbacks as approved by the application owner. |
| `/__review/` | The feedback service. Preserve the preview's HTTPS host header when forwarding to the service. |

The preview hostname needs the team's private ingress policy. The current
feedback service uses expiring, single-use invitations for operator-approved
email identities. A company sign-in configuration would replace the
invitation step. The application may require its own sandbox login.

## Prepare the application copy

Use the exact application pathname and revision that the reviewers will open.
The widget loads on the selected page. A unique `data-review-id` on a target
gives the most reliable anchor if the app layout changes.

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

Before inviting the designers, verify HTTPS and team access, check that the
expected application revision and screen load, and save a sample note. Reopen
the page in a second browser session and check the inbox. Verify the harness
can read the queued record and return a proposal before opening that workflow
to participants.
