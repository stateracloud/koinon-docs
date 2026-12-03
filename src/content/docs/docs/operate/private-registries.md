---
title: Private registries and mirrors
description: Pull Koinon's images with credentials or through a pull-through registry such as Artifactory, Nexus or Harbor.
area: install-operations
tags: [registry, helm-chart]
audience: [operator]
---

Koinon runs a lot of images. Three are Koinon's own, and the rest come from other projects. An
air-gapped or locked-down cluster needs two things: credentials to pull from a private registry, and
a way to pull everything through one internal registry. The chart has a value for each. The sandbox
images are the exception: Agent Substrate's node agent (atelet) pulls them, through one image source
that has its own values (see [Sandbox images](#sandbox-images)).

## Values

```yaml chart-values
global:
  # Pull Secrets (type kubernetes.io/dockerconfigjson, in the release namespace) for every pod the
  # chart renders, and for the CNPG Postgres Cluster. [regcred] works too.
  imagePullSecrets:
    - name: regcred
  # One host for everything...
  imageRegistry: artifactory.example.com/proxy
  # ...or one entry per upstream. A host listed here wins over imageRegistry.
  registryMirrors:
    ghcr.io: artifactory.example.com/ghcr-remote
    docker.io: artifactory.example.com/docker-remote
```

Use `imageRegistry` or `registryMirrors`, or both. `imagePullSecrets` at the top level of the values
still works. It is deprecated, and the chart merges it with `global.imagePullSecrets`.

## The rewrite rule

Every image reference the chart renders goes through one rule:

1. The registry host is the first path element if it contains a `.` or a `:`, or is `localhost`.
   Anything else is on `docker.io`, and a bare `name` is `docker.io/library/name`.
2. If `registryMirrors` has an entry for the host, the host is replaced with that value.
3. Otherwise, if `imageRegistry` is set, the host is replaced with that.
4. Otherwise the reference is untouched.

The path, tag and digest are kept, so a digest pin still verifies through a pull-through cache.
Values may carry a path prefix. With `--set`, escape the dots in a host key:
`--set 'global.registryMirrors.ghcr\.io=artifactory.example.com/ghcr-remote'`.

| Reference | `registryMirrors: {ghcr.io: art.example.com/ghcr-remote}` | `imageRegistry: art.example.com/proxy` |
| --- | --- | --- |
| `ghcr.io/stateracloud/koinon/api:1.0.0` | `art.example.com/ghcr-remote/stateracloud/koinon/api:1.0.0` | `art.example.com/proxy/stateracloud/koinon/api:1.0.0` |
| `ghcr.io/cloudnative-pg/postgresql:18.6-system-trixie@sha256:…` | `art.example.com/ghcr-remote/cloudnative-pg/postgresql:18.6-system-trixie@sha256:…` | `art.example.com/proxy/cloudnative-pg/postgresql:18.6-system-trixie@sha256:…` |
| `quay.io/org/img:1` | unchanged | `art.example.com/proxy/org/img:1` |
| `postgres:18` | unchanged | `art.example.com/proxy/library/postgres:18` |

### What the rewrite covers

| Image | Where |
| --- | --- |
| `api`, `reconciler`, `agentd` | the three Deployments |
| `api` | the migrate, ensure-secrets and preflight Jobs, and the preflight probe pods (`--probe-image`) |
| `gateway` | the two koinon-gateway Deployments (model and MCP) |
| PostgreSQL | `postgres.cnpg.imageName` (the CNPG `Cluster`), in cnpg mode |
| Zot | `execution.substrate.imageCache.image`, the image cache |
| Substrate worker | `execution.substrate.workerPool.workerImage`, or the pinned `ghcr.io/agent-substrate/substrate/ateworker-<class>:v1.0.1` |

The harness images (`sandbox-substrate` and any other harness) are not in this list. The
`global.*` values rewrite only the images of the chart's own pods. The sandbox images have a rewrite of
their own (next section).

`image.registry` is the upstream the Koinon images are published at, `ghcr.io/stateracloud/koinon`. The rewrite
starts from it, so leave it at its default when you use `imageRegistry` or `registryMirrors`. If you
copied the images to your own registry with `hack/mirror-release.sh` and set `image.registry` to it
without a mirror setting, nothing is rewritten and that keeps working.

### Which registry shape fits

- **Artifactory**: one remote repository per upstream, `art.example.com/<repo-key>/<path>` (or one host
  per repository). Use `registryMirrors` with `ghcr.io` and `docker.io` entries. A virtual repository
  that aggregates the upstreams works with `imageRegistry` as long as the paths are the upstream ones.
- **Harbor**: a proxy-cache project per upstream, `harbor.example.com/<project>/<path>`. Use
  `registryMirrors`. Harbor wants `library/` on Docker Hub official images, which the rule adds.
- **Nexus**: a Docker proxy repository per upstream, on its own port or host
  (`nexus.example.com:8082/<path>`). Use `registryMirrors` with a host and port per upstream.

Check a reference by hand before you rely on it: `docker pull <rewritten reference>`.

## Sandbox images

Substrate's node agent, atelet, pulls the image of every sandbox. The Substrate namespaces have no route to
the internet, so atelet pulls from one image source only. By default this is the image cache of the chart:
a Zot pull-through registry in Koinon's namespace (`execution.substrate.imageCache`, on by default).

- **The rewrite.** The Substrate driver changes the registry of each sandbox image to
  `<release>-imagecache.<namespace>.svc:5000/<host>/...`. It keeps the path, the tag and the digest.
  atelet checks the digest, so the cache cannot change the content of an image.
- **The upstreams.** The cache pulls only from the hosts in `imageCache.upstreams` (default `ghcr.io`,
  `docker.io` and `quay.io`), on port 443. A sandbox image on another host is not rewritten, and atelet
  cannot pull it. To add a host, add an entry with its `host` and `url`. A registry on plain HTTP needs
  `allowHTTP: true`, and a registry in a private range or on another port also needs a rule in
  `imageCache.egress.extra` (`{cidr: <range>, port: <port>}`).
- **TLS.** The ensure-secrets hook Job makes the certificate of the cache (Secret
  `<release>-imagecache-tls`), or you give your own in `imageCache.tls.existingSecret`. The hook Job
  `<release>-imagecache-ca` copies its CA into the ConfigMap `ate-system/koinon-imagecache-ca`, and the
  Substrate installer makes atelet trust that ConfigMap. After a change of the CA, run `helm upgrade` at
  once: until then every pull through the cache fails with `x509: certificate signed by unknown authority`.
- **Choose the name once.** The rewritten image name is part of the template hash of every sandbox. A new
  release name, namespace, port or upstream list changes every template.

Values for a private upstream registry that the cache reaches on plain HTTP:

```yaml chart-values
execution:
  substrate:
    allowUnhardened: true
    imageCache:
      upstreams:
        - {host: registry.example.internal:5000, url: "http://10.20.0.15:5000", allowHTTP: true}
        - {host: ghcr.io, url: "https://ghcr.io"}
        - {host: docker.io, url: "https://registry-1.docker.io"}
        - {host: quay.io, url: "https://quay.io"}
      egress:
        extra:
          - {cidr: 10.20.0.15/32, port: 5000}
```

**No registry credentials for sandbox images.** At v0.1.0-rc.39 the image cache holds no credential, and
the chart has no pull Secret for sandbox images. So a sandbox image must be pullable without credentials
from its upstream, or come from your own mirror (below). A credential path is tracked in
[koinon#1665](https://github.com/stateracloud/koinon/issues/1665).

### Your own mirror (air gap)

To use your own registry or mirror instead of the cache:

1. Set `execution.substrate.imageCache.enabled: false`.
2. Name the mirror for the sandbox images in `execution.substrate.imageMirrors` (a map from registry host to
   mirror prefix) or `execution.substrate.imageRegistry`. The rules are those of `global.registryMirrors`
   and `global.imageRegistry` above.
3. Allow atelet to reach it: `execution.substrate.workerNetworkPolicy.imageSource.cidrs` and `.port`.

The chart refuses the cache and your own source together. atelet pulls from the mirror without
credentials, so the mirror must serve the images without them. The mirror must also be at a private
RFC 1918 address or serve TLS: a plain-HTTP registry at another address fails in atelet with "server gave
HTTP response to HTTPS client".

## When the pull fails

A sandbox image that atelet cannot pull leaves the sandbox waiting. After the org's wait cap the run fails
with the class `sandbox_unavailable`. Koinon names the cause from what it can read: the image-pull cause
(**the image could not be pulled**) needs a reason or a message from Substrate that names the pull. When it
has none, the cause is **the cause is unknown**. Check the atelet logs in `ate-system` and the Zot logs of
the cache for the registry's own error. The reconciler reads the worker namespace for causes
([How Koinon finds the cause](/docs/operate/agent-health/#how-koinon-finds-the-cause)).

## Components the chart does not install

Koinon's chart cannot change another release's values. Point these at the mirror in their own charts:

| Component | Setting |
| --- | --- |
| Agent Substrate control plane (`ate-system`) | `ghcr.io/agent-substrate/substrate/<component>:v1.0.1`, pinned by tag. `koinon-api substrate install` deploys them; give a mirror with its `--image-repo` option. If you do, set `execution.substrate.workerPool.workerImage` or `global.registryMirrors` too, or the worker pool pulls from `ghcr.io`. On kind the installer pulls the images into the nodes first. |
| The gVisor tarball | The installer host fetches it from `storage.googleapis.com`; give a mirror with `--gvisor-mirror <base-url>`. The pinned checksum protects the file. |
| CloudNativePG operator | its chart's `image.repository` and `imagePullSecrets` |

Substrate and the CNPG operator are installed before Koinon, so their images are yours to place
([Install Agent Substrate](/docs/start/substrate/)).

## Node-level mirrors and credentials

You can leave all image references alone and configure the nodes instead. containerd reads a
`hosts.toml` per registry from its `config_path` directory (`/etc/containerd/certs.d/ghcr.io/hosts.toml`,
or `_default/hosts.toml` for every registry) that names a mirror:

```toml
server = "https://ghcr.io"

[host."https://art.example.com/v2/ghcr-remote"]
  capabilities = ["pull", "resolve"]
  override_path = true
```

`hosts.toml` carries TLS settings, not credentials. The kubelet supplies those: pull Secrets, or a
[kubelet credential provider](https://kubernetes.io/docs/tasks/administer-cluster/kubelet-credential-provider/).
Image references stay unchanged, so digests keep working. This does not reach the sandbox images: atelet pulls them itself, from its
one image source. The cost is node access,
and every pod on the node can pull with the node's credentials.
