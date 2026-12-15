---
title: Quickstart
description: From helm install to an approved pull request in about 15 minutes.
area: install-operations
tags: [install, models, github, tasks]
audience: [user, operator]
---

You will install Koinon, sign in, add a model provider, connect a GitHub App, create the
repo-helper agent, give it a task and approve the pull request it proposes.

:::caution[Pre-alpha]
Koinon is pre-alpha. It is liable to change in major ways at any release, including its API, database schema and Helm values. There is no schema or upgrade promise before v0.3: an update may need a reinstall. Do not use it for production or for data you cannot lose.
:::

> **Before v0.3 there is no upgrade promise.** An upgrade between any two releases before v0.3.0
> may need a reinstall or manual steps listed in the release notes. Backups of the database and the
> encryption keys, and restoring from them, are supported. See [Upgrading Koinon](/docs/operate/upgrading/).

The clock starts at `helm install`. The prerequisites and the Agent Substrate install are not on it.
Install the prerequisites first ([Prerequisites](/docs/start/prerequisites/)).

You need:

- a cluster with the prerequisites, and `kubectl`, `helm` and `jq` pointed at it;
- a `koinon-api` binary and a clone of Agent Substrate for the installer step
  ([Install Agent Substrate](/docs/start/substrate/));
- a GitHub App installed on one repository you can write to ([GitHub App](/docs/operate/github-app/));
- an OpenRouter API key, or an Ollama server ([Models](/docs/operate/models/));
- Koinon's images and chart, from a release or built from a clone ([Get Koinon](#get-koinon)).

The shell commands in blocks marked `e1` are the ones the end-to-end test runs. They install from a
clone of the repository, so run them from its root. If you install from a release, see
[Get Koinon](#get-koinon) for the `helm install` line to use instead.

:::caution[Platforms]
The end-to-end test runs these steps on kind only. The `generic` platform (any cluster that is not kind or
GKE) is checked against the pinned Substrate source, but a full install on a cluster is not verified yet.
GKE is not verified. `generic` has no `vm` isolation tier: sandboxes run on gVisor.
:::

## 1. Write your values

Save this as `values.yaml`. Set `image.registry` and `image.tag` to where the images are
([Get Koinon](#get-koinon)).

```yaml chart-values
# From a release these are the defaults (ghcr.io/stateracloud/koinon, the chart's own version), so you
# can leave the image block out. Set them if you built and pushed the images yourself.
image:
  registry: registry.example.com/koinon
  tag: v0.1.0

execution:
  substrate:
    allowUnhardened: true
```

`execution.substrate.allowUnhardened: true` is required: the chart refuses to render without it. The
Substrate overlay of the harness image has not yet run in a real Substrate actor with recorded probe
results. The Substrate addresses (`controlAddress`, `routerAddress`, `tokenAudience`) have defaults that
fit the install of step 2.

If you install the chart from a clone, also give the digest of your `sandbox-substrate` image
([Build from source](#build-from-source)). The reconciler does not start without it. A released chart
carries the digest of its release, so a release install needs no digest value.

```yaml
harnesses:
  opencode:
    image:
      digest: sha256:<the digest of your sandbox-substrate image>
```

The model provider is not a chart value. You add it in the UI after you sign in (step 4), and
[Models](/docs/operate/models/) explains the options. `koinon-api` creates the key-encryption keys that
protect stored provider keys on its first start (the chart renders none); see [Back up the encryption keys](#back-up-the-encryption-keys).

On kind, add these lines and leave the rest. kind has no KVM, so sandboxes run at the `dev` tier (gVisor).
The smaller sandbox size lets more sandboxes fit on the one default worker (4 CPU, 8704Mi):

```yaml chart-values
execution:
  substrate:
    allowUnhardened: true
    defaultTier: dev

sandbox:
  resources:
    default:
      cpu: {request: 50m, limit: 500m}
      memory: {request: 256Mi, limit: 1Gi}
    bounds:
      cpu:
        request: {min: 50m, max: "2"}
        limit: {min: 100m, max: "4"}
      memory:
        request: {min: 256Mi, max: 8Gi}
        limit: {min: 512Mi, max: 8Gi}
    memoryRequestEqualsLimit: false
```

## 2. Install

Install Agent Substrate first. This step is not on the clock. Set the variables, then run the installer
([Install Agent Substrate](/docs/start/substrate/) explains each step and option):

- `SUBSTRATE_SOURCE`: a clone of `github.com/agent-substrate/substrate` that holds the pinned commit;
- `KUBECONFIG_FILE` and `CONTEXT`: the kubeconfig file and the context of the cluster;
- `PROBE_IMAGE`: the `koinon-api` image, for example `ghcr.io/stateracloud/koinon/api:0.1.0-rc.41`;
- `BUCKET`: the bucket for the Substrate snapshots (`ate-snapshots` on kind);
- `PLATFORM`: `kind` for a kind cluster, or `generic`.

```sh e1=substrate-install
koinon-api substrate install --substrate-source "$SUBSTRATE_SOURCE" --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" --probe-image "$PROBE_IMAGE" --storage-bucket "$BUCKET" --platform "$PLATFORM"
```

On kind without KVM, add `--sandbox-classes gvisor` to the command. The end-to-end test does this. Before
the first sandbox, do the points in
[Before the first sandbox](/docs/start/substrate/#before-the-first-sandbox): the install checks none of
them.

Create the namespace:

```sh e1=namespace
kubectl create namespace koinon --dry-run=client -o yaml | kubectl apply -f -
```

Install the chart. This is the start of the 15 minutes.

```sh e1=install
helm install koinon charts/koinon --namespace koinon -f values.yaml --wait --timeout 10m
```

The chart runs the preflight, then creates the generated passwords (the database roles and the
bootstrap admin) and the certificate of the image cache if they do not exist, then the database
migration. Then it starts the API, the reconciler, agentd and koinon-gateway. It also creates the worker
namespace `ate-workers`, the WorkerPool `koinon-gvisor` and the image cache for the sandbox images. If
the preflight fails, its message names what is missing and how to fix it. The install notes print the
next two commands.

## 3. Sign in

Read the one-time password of the bootstrap admin (user `admin`):

```sh e1=password
kubectl -n koinon get secret koinon-bootstrap-admin -o jsonpath='{.data.password}' | base64 -d
```

Open the UI on http://localhost:8080. Leave this command running in its own terminal:

```sh e1=open
kubectl -n koinon port-forward svc/koinon-api 8080:8080
```

The browser steps below are run by the Playwright spec
[`web/e2e-real/task-stream.spec.ts`](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.41/web/e2e-real/task-stream.spec.ts)
against a real install, and the sign-in by its helper `session.ts`. The label names in bold are the spec's
own. A check in CI fails when a bold label here is not in the spec.

1. Open http://localhost:8080/. On the page **Sign in to Koinon**, enter the password and press
   **Sign in**.
2. On **Choose a new password**, enter the one-time password as the **Current password**. Enter a new
   one twice, in **New password** and **Repeat new password**. Press **Change password**.
   You land on the **Overview**, the home screen. The inbox is under **Inbox** in the main menu. You are
   the owner of the default org.

## 4. Add a model provider

Agents call a model through koinon-gateway, with a key that never reaches their sandbox. You add the
provider in the UI.

1. In the sidebar, under **Settings**, open **Providers** and press **Add provider**.
2. Enter a **Name** (for example `openrouter`), choose the **Provider type** (OpenRouter or Ollama),
   check the **URL** and enter your **API key**. For Ollama, use your server's URL and leave the key
   empty. Press **Add provider**. Koinon encrypts the key and never shows it again.
3. On the new provider press **Add model**. Enter the **Model name** (for OpenRouter, for example
   `deepseek/deepseek-v4.1-flash`) and press **Add model**. The model appears as `default/<model name>`.

Koinon prices a model from its default price list and uses the price for budgets. If the list does not
have your model, open **Prices** under **Settings** and press **Add price**
([Prices](/docs/operate/prices/)). For OpenRouter you can also turn on the
routing guard, which sends the model only to hosts that keep no data. The first model of the org is the
default for every agent. A new provider is not served at once. The Providers page shows its serving
status: wait until it says Serving before you start a run, so do this step early. If the URL is refused,
the form says why; see
[Models](/docs/operate/models/#add-a-provider-in-the-ui).

### Declare the provider with a Secret instead

A GitOps install can skip the UI and declare the provider with a Secret in Koinon's namespace. Save
this as `model-provider.yaml`, with your OpenRouter key (or an Ollama URL), and apply it. It can be
applied before or after the install. A provider declared this way is read-only in the UI.

```yaml model-provider
apiVersion: v1
kind: Secret
metadata:
  name: openrouter
  namespace: koinon
  labels:
    koinon.dev/secret-type: model-provider
    koinon.dev/org: default
stringData:
  name: openrouter
  provider: openrouter
  url: https://openrouter.ai/api/v1
  apiKey: sk-or-replace-me
  models: |
    - name: deepseek/deepseek-v4.1-flash
      guard: true
```

Koinon prices this model from its default price list, and uses the price for budgets
([Prices](/docs/operate/prices/)). `guard: true` is the routing guard. The first model of the org is the
default for every agent.


```sh e1=model-provider
kubectl apply -f model-provider.yaml
```

## 5. Connect GitHub

Create a GitHub App first. [GitHub App](/docs/operate/github-app/) lists the permissions.

1. Open the Connections page, press **Add connection** and choose **Add GitHub**.
2. Enter a **Name**, the **App ID**, the **Installation ID** and the **Private key** (the `.pem`
   file's text).
3. Press **Create and test connection**. Koinon signs in as the App, lists the repositories of the
   installation and shows them under **Installation repositories**. A failed check shows its message.

## 6. Create the repo-helper agent

1. Open **Overview** (or **Agents**) and press **New agent**.
2. Choose the **Repo helper** template. The template gives the agent read access to one
   repository, the right to propose pull requests and issue comments (each needs your approval), a
   30-minute cap on a run and a spend limit of $10.00 per day.
3. Choose the **OpenCode** harness, then **Next**. OpenCode is the only harness in v0.1.
4. Pick the repository in **Repository 1**, then **Next**.
5. Press **Create draft**, then **Activate**.

The agent's model is the first model of the org's providers. It starts with the template's spend limit
as its own daily limit, which an admin can change ([Budgets](/docs/operate/budgets/)). See
[Changing in v0.1](#changing-in-v01).

## 7. Create a task

1. On the agent's page, follow **Hand it a task from the inbox**.
2. Enter a **Title** and a **First message (optional)**. For example: "Add hello.md" and "Please add
   a hello.md that says hello from koinon."
3. Press **Create task**. The task opens as a conversation next to the inbox. Follow **Open task**
   to see its page.

Koinon starts a sandbox for the agent. The agent clones the repository (read-only), makes the
change and calls `create_pull_request`. Its reply streams into the task's timeline. The first run
takes longer, because the sandbox starts from nothing. When no Substrate worker has room for the sandbox,
the agent shows "Waiting for a free worker" and the run waits in the queue.

## 8. Approve

The call parks the run. The task waits on you and shows an approval card with the branch, the title and
every changed file. Nothing has reached GitHub yet.

1. Read the files in the card.
2. Press **Approve**.

Koinon creates the branch, the commit and the pull request through the GitHub API, exactly once. The
run resumes. The agent posts the pull request URL on the task and the run ends as `succeeded`.
Open the pull request on GitHub. The **Run costs** section of the task shows the tokens and the
spend of the run.

## Where next

- [Tasks and the inbox](/docs/use/tasks-and-inbox/), and how agents ask you questions
  ([Questions from agents](/docs/use/ask-user/));
- start work without a person: [Triggers](/docs/use/triggers/);
- stop approving the same action again and again: [Scoped approvals](/docs/use/scoped-approvals/);
- use your own code host: [GitHub Enterprise Server](/docs/operate/ghes/) or [Gitea](/docs/operate/gitea/);
- keep agents' homes across restarts: [Home checkpoints](/docs/use/home-checkpoints/).

## Changing in v0.1

Providers, models, prices and budgets per org have UI pages, Secrets and an admin API under
`/admin/v1` (plan items PV1, PV2, BG1 and W4). One gateway, koinon-gateway, serves the model path and
the MCP path ([Gateway](/docs/operate/gateway/)).

[ADR 0056](https://github.com/stateracloud/koinon/blob/main/docs/adr/0056-model-providers-pricing-and-budgets-per-org.md)
and [ADR 0097](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.41/docs/adr/0097-koinon-owned-gateway.md) have
the decisions.

## Back up the encryption keys

`koinon-api` created a Secret, `koinon-kek`, on its first start, with the key that encrypts the provider
keys and connection secrets in the database. (The chart renders no key material, so a re-render can
never replace it.) Back it up now. Without it those values cannot be read, and the backup of
the database does not help.

```sh
kubectl -n koinon get secret koinon-kek -o yaml > koinon-kek-backup.yaml
```

Keep the file where you keep your other secrets. The database needs a backup too, and the two must be
taken together: [Back up and restore](/docs/operate/backup-restore/) has both. Rotation and the compromise procedure are in the
[runbook](/docs/operate/secret-keys/).

## GitOps (Argo CD, Flux)

The chart renders the same manifests every time: it reads nothing from the cluster, so it renders no
password. The generated passwords come from a hook Job, `koinon-api ensure-secrets`, that creates a
Secret only if it is missing and never changes an existing one. Argo CD runs it as a PreSync hook and
Flux's helm-controller as a Helm hook. The gateways get their configuration from koinon-api, not from a
chart object. Syncing an unchanged release changes no password and no gateway configuration.

Argo CD renders every sync as an install, so the database migration cannot be a Helm hook there.
The chart marks it for Argo as a Sync hook in sync wave 1, recreated on every sync, and puts the
koinon Deployments in wave 2. A sync therefore runs the preflight and the password Job (PreSync),
brings up the database, runs the migration, and only then rolls out the new pods. Argo needs
nothing from you: use the chart as it is, with Argo's Helm source. A sync that changes nothing reruns
the migration, which does nothing; the Job shows in the Application as a hook.
Flux's helm-controller runs real installs and upgrades and uses the Helm hooks.

To manage the passwords yourself, set `postgres.cnpg.existingSecrets.<role>` (Secrets with the keys
`username` and `password`, type `kubernetes.io/basic-auth`), `bootstrapAdmin.existingSecret`,
`api.otlpTracesToken.existingSecret` (a Secret with a `token` key: the bearer token of agentd's run
spans), `installMark.existingSecret`, `execution.substrate.guestKey.existingSecret` and, with the image
cache, `execution.substrate.imageCache.tls.existingSecret`. With all of them set the chart renders no
hook Job.

The Secrets the Job created are not owned by the release, so `helm uninstall` leaves them (as it
leaves `koinon-kek`). To start over, delete them: `kubectl -n koinon delete secret -l
koinon.dev/release=koinon,koinon.dev/generated=password`.

An install made with an earlier chart had the chart render these Secrets, so `helm upgrade` would
delete them after the hook keeps them. Before that first upgrade, mark them to be kept:
`kubectl -n koinon annotate secret koinon-db-migrate koinon-db-api koinon-db-reconciler
koinon-db-agentd koinon-bootstrap-admin helm.sh/resource-policy=keep`.

## Get Koinon

### From a release

A release tag (for example `v0.1.0-rc.41`) publishes `api`, `reconciler`, `agentd`, `gateway`, `sandbox` (the
OpenCode harness image) and `sandbox-substrate` (its Substrate overlay, which sandboxes run) to
`ghcr.io/stateracloud/koinon`, and the chart to
`oci://ghcr.io/stateracloud/koinon/charts/koinon`, all at the version of the tag without the `v`. The
packages are public and the releases are signed, so you can pull them without credentials. To check a
signature (cosign v3, tags without the `v`):

```sh
cosign verify ghcr.io/stateracloud/koinon/api:0.1.0-rc.41 \
  --certificate-identity-regexp '^https://github.com/stateracloud/koinon/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Only a mirror or a private
copy needs a pull Secret. After you create the namespace in step 2, give the cluster one for that registry
(the example uses `ghcr.io`):

```sh
echo "$GITHUB_TOKEN" | helm registry login ghcr.io -u "$GITHUB_USER" --password-stdin
kubectl -n koinon create secret docker-registry ghcr-pull --docker-server=ghcr.io \
  --docker-username="$GITHUB_USER" --docker-password="$GITHUB_TOKEN"
```

Add `global: {imagePullSecrets: [{name: ghcr-pull}]}` to `values.yaml`. It covers every pod the Koinon
chart renders, the database included. It does not cover the sandbox images: Substrate's node agent pulls
them through the chart's image cache, and at v0.1.0-rc.41 the cache holds no registry credential
([koinon#1665](https://github.com/stateracloud/koinon/issues/1665)). So the sandbox images must be
pullable without credentials, or come from your own mirror. To pull through Artifactory, Nexus or Harbor
instead, see [Private registries and mirrors](/docs/operate/private-registries/). Leave out the `image` block (the
registry defaults to `ghcr.io/stateracloud/koinon` and the tag to the chart's version), and install the
chart in step 2 from the registry instead of the clone:

```sh
helm install koinon oci://ghcr.io/stateracloud/koinon/charts/koinon --version 0.1.0-rc.41 \
  --namespace koinon -f values.yaml --wait --timeout 10m
```

### Build from source

Build and push the images yourself and install the chart from the clone. You
need Go, `ko`, Docker with buildx, Node and pnpm, and a registry your cluster can pull from. Run this
from the root of the clone. Replace `registry.example.com/koinon` and `v0.1.0` with your registry and
a tag, the same ones as `image.registry` and `image.tag` in `values.yaml`.

```sh
# 1. The web UI. koinon-api embeds web/dist when built with the webui tag.
pnpm -C web install --frozen-lockfile
pnpm -C web build

# 2. The four Koinon images: registry.example.com/koinon/api:v0.1.0, /reconciler, /agentd and /gateway.
for name in api reconciler agentd gateway; do
  KO_DOCKER_REPO=registry.example.com/koinon/$name GOFLAGS=-tags=webui \
    ko build --bare --tags v0.1.0 ./cmd/koinon-$name
done

# 3. The OpenCode harness image: registry.example.com/koinon/sandbox:v0.1.0.
docker buildx build --load --build-context common=harnesses/common \
  --tag registry.example.com/koinon/sandbox:v0.1.0 harnesses/opencode
docker push registry.example.com/koinon/sandbox:v0.1.0

# 4. Its Substrate overlay, which sandboxes run: registry.example.com/koinon/sandbox-substrate:v0.1.0.
make guest-launcher
hack/harness-substrate-build.sh registry.example.com/koinon/sandbox:v0.1.0 \
  registry.example.com/koinon/sandbox-substrate:v0.1.0
docker push registry.example.com/koinon/sandbox-substrate:v0.1.0
docker inspect --format '{{index .RepoDigests 0}}' registry.example.com/koinon/sandbox-substrate:v0.1.0
```

Set `harnesses.opencode.image.digest` in `values.yaml` to the `sha256:` digest that the last command
prints. The chart uses the repository `sandbox-substrate` next to `sandbox` and pins it by this digest:
Substrate runs only an image pinned by digest.

Without `-tags=webui`, `koinon-api` serves no UI. Without `--bare` and one repository per image, `ko` gives the images
other names than the chart expects. The chart takes the harness image tag from `image.tag`. The images
have to be pullable by the cluster; add `global.imagePullSecrets` for a private registry (see
[Private registries and mirrors](/docs/operate/private-registries/)).

The end-to-end test does not run this build. It builds with `ko` without the `webui` tag and loads
the images straight into kind, and its browser suite goes through the Vite dev server. It builds the
overlay with the same `hack/harness-substrate-build.sh` and pushes it to the registry of the kind cluster.

## Not built yet

- A recorded run with a real model (plan item REL2).

## How these steps are tested

The commands in the blocks marked `e1` are the ones Koinon's end-to-end test runs, in a kind cluster,
for the release named in the label at the top of every page. This site checks on every change that
its pages show the same commands as that release. Four things differ in the test: `values.yaml`
holds the kind values with a fake GitHub instead of github.com, the model provider is a fake model
server instead of OpenRouter, its `kubectl` and `helm` add the kind context, and the installer runs
with `--platform kind` and the gVisor class only.
