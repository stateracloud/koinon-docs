---
title: Install Agent Substrate
description: Install the pinned Agent Substrate release on the cluster with koinon-api substrate install, before you install Koinon.
area: install-operations
tags: [install, kubernetes, sandbox, isolation]
audience: [operator]
---

Koinon runs every agent sandbox on Agent Substrate. Substrate is a cluster prerequisite. The Koinon chart
does not install it. Install Substrate first with the Koinon installer step, `koinon-api substrate install`.
Then install the chart ([Quickstart](/docs/start/quickstart/)).

This page has the operator part of the step. The full reference, with every option, every check and the
reasons, is
[`docs/dev/substrate-install.md`](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.39/docs/dev/substrate-install.md)
in the Koinon repository at the release tag.

## The pin

Koinon v0.1.0-rc.39 installs and checks Agent Substrate v1.0.1, commit
`20778a6dbb01f13024642851bb592bf67c9fec05`. The preflight accepts only this version. The Substrate images
are `ghcr.io/agent-substrate/substrate/<component>:v1.0.1`. They are pinned by tag, not by digest, because
Substrate publishes no digests with the release.

Substrate releases have no `ate-setup` binary, and `ate-setup` applies the manifests of a source tree. Thus
the installer builds `ate-setup` itself from a git clone of Substrate. It checks that the clone holds the
pinned commit, exports that commit to a temporary directory, builds `ate-setup` there and refuses a build
that does not report exactly the pinned version and commit. It uses nothing else from the clone.

## What you need

- A cluster with Kubernetes 1.37 or later. The preflight fails on an older version.
- A kubeconfig and a context for that cluster. The installer never uses the current context of your shell.
  The identity must be a cluster admin, or an identity in the chart values
  `execution.substrate.workerPolicy.installerIdentities` or `installerGroups` (default groups
  `system:masters` and `kubeadm:cluster-admins`). The installer writes Substrate objects that the chart's
  admission policies let only these identities write.
- On the installer host: git, Go (the version in `go.mod` of the release, Go 1.27.4 at v0.1.0-rc.39), and
  Docker for the `kind` platform only.
- A `koinon-api` binary for the host. Releases do not have one yet
  ([koinon#1663](https://github.com/stateracloud/koinon/issues/1663)). Build it from a clone at the tag
  (below).
- The `koinon-api` image of the release as the probe image, for example
  `ghcr.io/stateracloud/koinon/api:0.1.0-rc.39`. The probe pods run it.
- Storage. On `generic`, the bundled object store gets a 10Gi volume and the bundled PostgreSQL a 20Gi
  volume. They use the default StorageClass, or the classes you name. Without a default class, name a class.
- On each node that runs gVisor sandboxes: `user.max_user_namespaces` above 0. Talos sets 0 by default.
- The service-account issuer of the cluster must be reachable from pods. On some Talos and Omni clusters it
  is not. The installer then stops, and its message prints the change to make.
- On each worker node, a filesystem of its own at `/var/lib/ate` (recommended). The homes of the sandboxes
  live there, and v0.1 has no size limit per home. The preflight only warns when `/var/lib/ate` shares the
  root or kubelet filesystem.

## Platforms

`--platform` selects the install route:

| `--platform` | Use it for | Sandbox classes | Verified |
| --- | --- | --- | --- |
| `kind` | a local kind cluster | gVisor; microVM only with KVM on the host | Yes. The Koinon end-to-end test installs Substrate this way, with the gVisor class only. |
| `generic` | any other cluster: Talos, kubeadm, k3s, EKS and others | gVisor only (no `vm` tier) | In part. Checked against the pinned source and a rendered manifest. A full install on a cluster is not verified yet. |
| `gke` | GKE, with GCS for snapshots | as `--sandbox-classes` gives | No. |

Without `--platform`, the installer reads the nodes. It selects `kind` when every node is a kind node, and
`generic` for all other clusters. It never selects `gke`: give it yourself.

On `generic` there is no `vm` isolation tier, because the microVM assets cannot be staged from inside the
cluster yet. Sandboxes run on gVisor (the `hardened` tier by default).

## Run the installer

Build `koinon-api` from a clone at the release tag, and clone Substrate:

```sh
git clone --depth 1 --branch v0.1.0-rc.39 https://github.com/stateracloud/koinon koinon
(cd koinon && go build -o ../koinon-api ./cmd/koinon-api)
git clone https://github.com/agent-substrate/substrate substrate
```

Then run the installer. Give the bucket for the Substrate snapshots and your platform:

```sh
./koinon-api substrate install --substrate-source substrate \
  --kubeconfig ~/.kube/config --context <context> \
  --probe-image ghcr.io/stateracloud/koinon/api:0.1.0-rc.39 \
  --storage-bucket <bucket> --platform generic
```

On `kind`, use the bucket `ate-snapshots`: the kind route makes only that bucket. If the host has no KVM,
also add `--sandbox-classes gvisor`. The end-to-end test does this.

The installer does these steps in this order. When a check fails, it stops before it creates anything of
Substrate:

1. It builds and checks `ate-setup` (above).
2. It checks the Kubernetes version and the service-account issuer.
3. It creates the probe namespace `koinon-substrate-probe` (Pod Security `privileged`) and runs the probe
   pods there: node devices, user namespaces, issuer access and the `/var/lib/ate` filesystem.
4. It creates the Substrate namespace `ate-system` and runs `ate-setup` with the release images of the pin.
5. It adds the Koinon agentd identity to the allow-list of the atenet router, and keeps every identity that
   is already there.
6. It puts the pinned gVisor tarball in the cluster object store, so that the Substrate namespaces need no
   route to the internet (`kind` and `generic`).
7. It runs the full preflight, without the NetworkPolicy probe. The chart runs that probe at `helm install`.

The installer also adds the Koinon provisioner to the global access policy of Substrate. The provisioner
creates the Substrate atespace of each org. `--koinon-namespace` and `--koinon-release` (default `koinon` for
both) name the Koinon install that this grant and the router allow-list are for. Give the namespace and the
release name of your `helm install`.

Some options that you may need:

| Option | When you need it |
| --- | --- |
| `--postgres-storage-class`, `--postgres-storage-size` | The bundled PostgreSQL needs another class or size. |
| `--rustfs-storage-class`, `--rustfs-storage-size` | The bundled object store needs another class or size (`generic` only). |
| `--substrate-node-selector` | The probes must check only the nodes that run sandboxes. |
| `--gvisor-mirror <base-url>` | The installer host cannot reach `storage.googleapis.com`. The pinned checksum protects the file. |
| `--egress-dns-v4-preferred` | The cluster has no IPv6 route, and calls from sandboxes fail at random with 503. |
| `--expected-jwt-issuer <url>` | The issuer that Substrate trusts is not the one of the cluster's discovery document. |

Run the installer again on every upgrade, before `helm upgrade`. It adds the grants that a new Koinon release
needs and keeps the other members of the access policy. A new Substrate pin in the release notes also needs
this run.

## What the chart checks at install

The chart's pre-install and pre-upgrade hook runs the preflight again. `helm install` and `helm upgrade` stop
when:

- the cluster runs Kubernetes below 1.37;
- the Substrate CRDs are missing;
- `ate-api-server` in `ate-system` is missing, not ready, or not the pinned release;
- the atenet router does not allow the atenet client;
- the CloudNativePG operator is missing, when `postgres.mode` is `cnpg`.

The hook does not run the probe pods, because a hook must not create a namespace. It shows those four checks
as warnings. To run them again after the install, for example after you add a node, run
`koinon-api preflight` with `--kubeconfig`, `--context`, `--probe-image` and `--namespace <release namespace>`. On
`generic`, also give `--substrate-vm-tier=false`: there is no `vm` tier to probe.

## Before the first sandbox

The install checks none of these points. Do each one yourself.

1. **Turn on server-side encryption for the snapshot bucket.** Substrate does not encrypt the snapshots.
   Without encryption at rest, every file of a home is plain text in the snapshot objects. For the bundled
   object store, put its volume on an encrypted StorageClass or disk.
2. **Limit who holds the bucket credential.** The credential reads every home. The root key can also write
   and delete every snapshot. Keep it out of CI, out of sandboxes and out of Koinon's namespace. On
   `generic`, the root keys are in the Secret `koinon-rustfs-credentials` in `ate-system`. Limit who can read
   it.
3. **Know that Substrate has no snapshot checksums.** A changed object in the bucket is not found at
   restore. Write access to the bucket gives control of the suspended agents. Use object versioning if you
   must find a change. Do not use object lock: it can block the deletes that Substrate makes.
4. **Size the snapshot store.** Add up the memory in use of all agents that can be suspended at one time,
   plus the home of each. Use the memory limit of each agent as the worst case. Keep free space: a full
   store is not tested yet.
5. **Put the Substrate database on its own disk.** Substrate ends an actor lease when a commit of its
   PostgreSQL stalls for more than about 10 s. A snapshot upload to the same disk can cause that stall. Use
   a `--postgres-storage-class` that maps to another disk than the object store.
6. **Back up the Substrate database yourself.** Substrate keeps its state in its own database
   (`ate-system/postgres`, database `atepg`). The Koinon backup does not include it. To keep the Substrate
   state, back up `atepg` and the snapshot bucket together. Without that backup, Koinon restores the homes
   from its own checkpoints ([Back up and restore](/docs/operate/backup-restore/)) and creates new
   sandboxes.

## One Substrate, one Koinon install

One Substrate holds one Koinon install. The WorkerPool, the worker namespace `ate-workers` and the
ConfigMap `ate-system/koinon-imagecache-ca` have one owner. The chart writes the owner
(`<namespace>/<release>`) in the annotation `koinon.dev/install-owner` of that ConfigMap. A second
`helm install` on the same Substrate fails, and the message names the owner.

`helm uninstall` does not delete that ConfigMap. Before you install Koinon again with another release name
or namespace, delete it:

```sh
kubectl -n ate-system delete configmap koinon-imagecache-ca
```
