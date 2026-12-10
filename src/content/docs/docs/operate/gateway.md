---
title: Gateway
description: How koinon-gateway serves the model, MCP and egress paths, how agents reach a code host, and how to upgrade from agentgateway.
area: install-operations
tags: [gateway, models, mcp, egress, helm-chart, upgrade]
audience: [operator]
---

koinon-gateway sits between the sandboxes and the outside. It holds the provider keys and the MCP
credentials, and it forwards the model calls and the MCP calls of the agents. On the model path it
meters each call, stops a key at its budget and charges after each call. The sandbox never holds a
provider key or an MCP credential. There is one gateway and there are no modes: agentgateway, and
with it `gateway.mode`, is removed
([ADR 0097](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/adr/0097-koinon-owned-gateway.md),
[release notes](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/releases/v0.1.md#the-previous-gateway-driver-is-removed-1334)).

## What runs

The chart runs koinon-gateway as two Deployments, each with its own Service:

- the **MCP gateway** (`gateway.mcp.koinon`): the approved MCP calls of koinon-api, the MCP calls of
  the agents, and the live check of the MCP tools of an agent. The MCP leak guard runs in this
  process. Its egress listener (`gateway.mcp.koinon.egress`, on by default, port 8081) carries the git
  and package manager requests of the agents ([Code hosts](#code-hosts)).
- the **model gateway** (`gateway.model.koinon`): the model calls of the agents.

Each Deployment has two replicas and a PodDisruptionBudget (`maxUnavailable: 1`). The pods keep no
state, so a rollout or a node drain loses nothing. The image is the Koinon `gateway` image, at the
version of the chart.

On SIGTERM a pod turns not ready at once and keeps serving for `shutdownDelaySeconds`. Then it
refuses new calls and lets the calls in flight finish for up to `drainTimeoutSeconds`. A tool call can
wait up to 120 seconds for an approval and then run for up to 120 seconds, so the chart refuses an
MCP drain timeout below 240 seconds (the default is 270).

Each copy gets its configuration from koinon-api: the models, the keys of each agent with their
limits, and the MCP routes. A copy is ready only while it can show that it applied the newest
revision. If koinon-api or its database is not available for more than 10 seconds, every copy
turns not ready, and model and MCP calls stop until koinon-api is back.

The guest of a sandbox holds no gateway key. atenet-egress, the egress of Agent Substrate, adds an
actor token to each call from the guest, and only koinon-gateway checks that token. The gateway
listeners admit only the atenet-egress pods from the Substrate namespace
(`execution.substrate.workerNetworkPolicy.atenetEgressSelector` selects them).

## Values

The defaults work for most installs. This block shows the values that you are most likely to set:
the replicas, and one internal model upstream (an Ollama server in `10.7.0.0/24`).

```yaml chart-values
gateway:
  mcp:
    koinon:
      replicas: 2
  model:
    koinon:
      replicas: 2

egress:
  allowedInternalHosts: ["ollama.lab.example.com:11434"]

networkPolicy:
  gatewayEgressTo:
    - to: [{ipBlock: {cidr: 10.7.0.0/24}}]
      ports: [{port: 11434}]
```

## Internal upstreams

With `networkPolicy.enabled` (the default) the gateways can reach DNS, koinon-api and the public
internet only. In `cnpg` mode the MCP gateway can also reach Postgres on port 5432. The private, shared, link-local and loopback ranges are carved out. A model provider,
an MCP server or a code host inside your network needs two values:

- `egress.allowedInternalHosts`: the host, as written in the provider, server or connection URL, with an optional
  port. Without it, Koinon refuses the URL
  ([Provider URLs](/docs/operate/secret-keys/#provider-urls)).
- `networkPolicy.gatewayEgressTo`: a NetworkPolicy egress rule for the address and the port. Without
  it, the gateway cannot connect.

Keep the two lists in agreement: the policy matches addresses, not names. The rules apply to the two
gateways.

Two other cases need a `networkPolicy.gatewayEgressTo` rule:

- With `postgres.mode=external`, the MCP gateway gets to its database through this list. The list
  also applies to the model gateway, so keep the rule to the address and the port of the database.
- A KMS inside the private ranges (for example an OpenBao in the cluster) that wraps the gateway key
  ([below](#the-gateway-key)). AWS KMS is public and needs no rule.

See [Models](/docs/operate/models/) and [MCP servers](/docs/operate/mcp-servers/#upstream-hosts).

## Code hosts

Agents reach a code host through koinon-gateway, not from koinon-api. git in the sandbox sends each
request as plain HTTP to the egress listener of the MCP gateway. atenet-egress adds the actor token
outside the guest. koinon-gateway matches the routes of the agent, adds the forge credential and makes
the HTTPS connection to the code host. So the URL policy, the NetworkPolicy and the TLS roots of the
gateway pod apply to git. With the egress listener off, an agent reaches no host.

koinon-api calls the code host itself for the connection test, for its API calls and for the push
after an approval. Its network can differ from the network of the gateway: the chart restricts the
egress of koinon-gateway, not the egress of koinon-api. So a code host that koinon-api reaches can
still fail for every agent. The [connection test](#the-connection-test) tests both paths.

### Internal code hosts

A code host whose name resolves to an internal address needs the two values of
[Internal upstreams](#internal-upstreams):

- `egress.allowedInternalHosts` takes host names. Add the host, as written in the base URL of the
  connection, when its name resolves to a private, shared, link-local, loopback or other
  special-purpose address. An entry without a port allows every port of the host. Without the entry,
  Koinon refuses the base URL, and koinon-gateway refuses the host with `upstream_policy`.
- `networkPolicy.gatewayEgressTo` takes address ranges and ports. Add the addresses of the code host
  and its port when `networkPolicy.enabled` is on (the default) and the address is in a range that
  the policy carves out. Without the rule, the gateway pod cannot connect: the connection times out
  (`upstream_connect_timeout`), or some network plugins refuse it (`upstream_refused`).

Use a host name in the base URL of the connection, not an IP address. The egress routes of agents take
a host name only. This block allows a Gitea server at `git.lab.example.com` in `10.8.0.0/24`:

```yaml chart-values
egress:
  allowedInternalHosts: ["git.lab.example.com"]

networkPolicy:
  gatewayEgressTo:
    - to: [{ipBlock: {cidr: 10.8.0.0/24}}]
      ports: [{port: 443}]
```

### A private CA

- Put the private CA of a code host in the CA bundle of its connection
  ([Gitea](/docs/operate/gitea/), [GitHub Enterprise Server](/docs/operate/ghes/)). koinon-gateway
  verifies the forge routes of that connection with the system roots, plus
  `gateway.mcp.koinon.egress.caBundle`, plus the bundle of the connection. The bundle adds to the
  roots. It does not replace them. koinon-api uses the same bundle for its own calls.
- The bundle of a connection applies only to the forge routes of that connection. It never applies
  to a host-pattern route or to the routes of another org.
- `gateway.mcp.koinon.egress.caBundle` holds the platform-wide roots: a CA that every org must trust,
  for example the CA of a TLS-inspecting proxy of the platform. It applies to every upstream of the
  egress listener. The chart refuses to render a value that holds no PEM certificate.
- A CA bundle holds PEM `CERTIFICATE` blocks only: at least one, at most 256 KiB in all, and each
  block must parse as an X.509 certificate. koinon-api refuses a bundle that does not parse when you
  save it.
- When a stored bundle does not parse in koinon-gateway, the gateway closes the forge routes of that
  connection with 503 `ca_bundle_unavailable`. It never opens such a route with the platform roots
  alone. The other connections and the other orgs are still served. The gateway log names the route,
  and the egress apply counts as failed
  (`koinon_gateway_state_revisions_applied_total{half="egress",result="failed"}`). Set the CA bundle
  of the connection again.

### Refusal reasons

When koinon-gateway cannot complete a request of an agent to a code host, it answers with an HTTP
error and puts a fixed reason in the response header `Koinon-Egress-Refusal`. An exact route (a route
to one host, such as the forge routes of a connection) sends these reasons:

| Reason | Status | Meaning | Check |
| --- | --- | --- | --- |
| `upstream_policy` | 502 | The URL policy of the gateway refused the host by name, or refused each address that the host resolves to. | `egress.allowedInternalHosts`. Write the fully qualified name of the host. A Service in Koinon's own namespace is never allowed. |
| `upstream_dns` | 502 | The DNS lookup answered that the name does not exist, or gave no address. | The host name in the base URL of the connection, and the DNS of the gateway pod. |
| `upstream_dns_temporary` | 502 | The DNS lookup gave no answer about the name: a timeout or a server failure. | The DNS of the cluster. Try again later. |
| `upstream_connect_timeout` | 502 | The connection to an allowed address timed out. | For an internal address, `networkPolicy.gatewayEgressTo` (the likely cause). Else, that the host is up and that the network of the gateway pod reaches it. |
| `upstream_refused` | 502 | The allowed address refused the connection. | That the host is up and listens on the port. For an internal address, also `networkPolicy.gatewayEgressTo`: some network plugins refuse a connection that a NetworkPolicy blocks. |
| `upstream_tls` | 502 | The gateway could not verify the certificate of the host. | The CA bundle of the connection, and `gateway.mcp.koinon.egress.caBundle` ([A private CA](#a-private-ca)). |
| `ca_bundle_unavailable` | 503 | The stored CA bundle of the connection does not parse. | Set the CA bundle of the connection again. |
| `upstream_error` | 502 | Any other upstream failure. | The gateway log. |

A host-pattern route (`*` or `*.example.com`) sends `upstream_error` for every upstream failure, never
the detailed reason. The gateway log line `egress request` (field `result`) and the metric
`koinon_gateway_egress_requests_total{class,reason}` keep the detailed reason for both kinds of route.

### The connection test

The connection test of a code host runs the checks of the connector from koinon-api. When those
checks run, it then runs the `gateway` check: koinon-gateway sends one request to the code host, as
agents reach it. The request is one `GET /` to the web host of the connection (`github.com`, or the
host of the base URL), with no credential. It goes through the URL policy, the NetworkPolicy and the
roots of the gateway pod, plus the CA bundle of the connection. It follows no redirect, reads only the
status line and takes at most 20 seconds. Any HTTP answer passes, because
401, 403 and 404 are normal without a credential: "koinon-gateway reached `<host>` (HTTP `<status>`), as
agents reach it."

A failure fails the check, so the connection is failing, as git fails for agents. Each failure names
what to change:

| Result | The message names |
| --- | --- |
| `upstream_policy` | For an internal address: "Add the host to egress.allowedInternalHosts." Else: write the fully qualified name of the host, a Service in Koinon's own namespace is never allowed, and an internal host goes in `egress.allowedInternalHosts`. |
| `upstream_connect_timeout` | For an internal address: "The NetworkPolicy of koinon-gateway likely blocks it: add the address range to networkPolicy.gatewayEgressTo." Else: make sure that the host is up and that the network of the gateway pod can reach it. |
| `upstream_refused` | Make sure that the host is up and listens on the port. For an internal address also: "Some network plugins refuse a connection that a NetworkPolicy blocks: if the host is up, add the address range to networkPolicy.gatewayEgressTo." |
| `upstream_tls` | Without a CA bundle: "If a private CA signs it, set the connection's CA bundle." With one: "Make sure that the bundle holds the CA that signs the host's certificate." |
| `ca_bundle_unavailable` | "koinon-gateway cannot read the connection's CA bundle. Set it again with the PEM certificates of the CA." |
| `upstream_dns` | "Write the fully qualified name of the host, and make sure that the DNS of the gateway pod resolves it." |
| `upstream_error` | "The gateway log names the cause." |

An internal address is an address in a range that the URL policy denies unless the platform allows
it. "Likely" means that the NetworkPolicy cause is inferred: a timeout cannot prove it, because the
host can be down too.

These results give a warning, not a failure. A warning check passes, so it never makes a connection
failing:

- koinon-api has no probe URL for the gateway: "Koinon did not test `<host>` through koinon-gateway, as
  agents reach it: koinon-api has no probe URL for the gateway." The chart sets the probe URL when the
  egress listener is on.
- koinon-gateway does not run the probe, for example because it does not answer: "Koinon could not
  test `<host>` through koinon-gateway, as agents reach it (`<why>`)."
- `upstream_dns_temporary`: "Test the connection again later."
- a result that this version of Koinon does not know: "koinon-gateway tested `<host>` and gave a result
  that this version of Koinon does not know."

When the host resolves, from koinon-api, to an internal address, the first two warnings add: "Agents
likely fail unless egress.allowedInternalHosts names the host and networkPolicy.gatewayEgressTo allows
the address range." The warning names the class of the address, never the address.

When the probe URL is set, a base URL with an IP address fails the check, and koinon-api does not ask
the gateway: "Agents cannot reach `<address>` through koinon-gateway: their egress routes take a host
name, not an IP address. Set the base URL of the connection to the host name of the code host."

koinon-api calls the probe with the platform probe key, on the main port of the MCP gateway. The
ensure-secrets hook Job makes the key in the Secret `<fullname>-egress-probe-key`, with the keys
`token` and `token.sha256` (`sha256:` and the hex SHA-256 of the token). To use your own Secret, name
it in `gateway.mcp.koinon.egress.probeKey.existingSecret`. It must have both keys. koinon-api mounts
only `token`, and koinon-gateway mounts only `token.sha256`, so the gateway never holds the key. To
rotate the key, write a new `token` and its `token.sha256` together. Both read the file on each probe,
so no restart is needed.

## A gateway that your platform runs

Koinon does not configure a gateway of a different product. If your platform already runs a gateway
(for example kgateway, agentgateway or an API management product), put it behind koinon-gateway:

- as a provider base URL, with the key of the platform as the provider key
  ([Models](/docs/operate/models/)). The Koinon prices and budgets still apply.
- as an MCP server URL, with its own credential ([MCP servers](/docs/operate/mcp-servers/)).

koinon-gateway is always in front, because the budget stop and the leak guard must see every call
([ADR 0097, decision 10](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/adr/0097-koinon-owned-gateway.md#10-gateways-a-platform-already-runs)).

## The gateway key

koinon-api seals each stored MCP credential to the public half of the gateway recipient key. Only
the MCP gateway holds the private half. The key is on by default
(`gateway.mcp.koinon.recipientKey.enabled`).

- A KMS key wraps the private key. Use a KMS key that is different from the KEK
  (`recipientKey.kms.openbao.key`, default `koinon-gateway`, or `recipientKey.kms.awskms.keyId`).
  With AWS KMS the render fails until you set `keyId`.
- With the local KMS backend the Secret holds the private key as it is, and koinon-api can read it.
  Then nothing keeps the key from koinon-api, and the install reports "custody local". Use a KMS for
  the custody boundary.
- The MCP gateway has its own database login: `postgres.cnpg.existingSecrets.mcpgateway`, or the key
  `postgres.external.keys.mcpgateway` (default `mcpgateway-uri`) with `postgres.mode=external`. The
  key lifecycle has two more logins (`gwkeyadmin`, `reseal`).

The KMS policies, the rotation and the database logins are in
[The gateway recipient key](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/dev/gateway-recipient-key.md).
The backup of the key is in [Back up and restore](/docs/operate/backup-restore/).

## Upgrade from agentgateway

An upgrade to `v0.1.0-rc.42` has a required stop at `v0.1.0-rc.41`. It applies to every install, also an
install that never ran agentgateway. Do these steps in this order.
They follow the release notes. No test runs them, but the Koinon repository tests the `stop` and
`start` blocks that they use. The source is the release notes
([stop at v0.1.0-rc.41 and run keys seal-mcp](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/releases/v0.1.md#stop-at-v010-rc41-and-run-koinon-api-keys-seal-mcp-before-the-upgrade-1151),
[the egress listener is on by default](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/releases/v0.1.md#the-egress-listener-of-the-gateway-is-on-by-default-1743),
[the previous gateway driver is removed](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/releases/v0.1.md#the-previous-gateway-driver-is-removed-1334),
[the shared gateway token is removed](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/releases/v0.1.md#the-shared-gateway-token-is-removed-1623),
[Substrate needs koinon-gateway](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/releases/v0.1.md#substrate-needs-koinon-gateway-on-the-model-and-mcp-paths-1489)).

### The required stop: seal the MCP credentials

No component of `v0.1.0-rc.42` serves an MCP credential in envelope v1, the format of an earlier
release. Such a credential is not served until `koinon-api keys seal-mcp` seals it to the gateway
recipient key. So seal the stored credentials with a release that still serves v1, before you upgrade:

1. Upgrade to `v0.1.0-rc.41`. Any release from `v0.1.0-rc.30` to `v0.1.0-rc.41` also works. An install
   on one of them can stay where it is.
2. Keep `gateway.mcp.koinon.recipientKey.enabled=true` (the default). Wait until the gateway recipient
   key Job has activated a key. With the switch off, no key is ever active and `keys seal-mcp` cannot
   run. On `v0.1.0-rc.30` to `v0.1.0-rc.35` the Job also needs the default `gateway.mcp.driver=koinon`.
3. Count the credentials that would move:

   ```sh
   kubectl -n <namespace> exec deploy/<release>-api -- koinon-api keys seal-mcp --dry-run
   ```

4. Move them:

   ```sh
   kubectl -n <namespace> exec deploy/<release>-api -- koinon-api keys seal-mcp
   ```

5. Check the result. The MCP credentials line must show `0 in v1`:

   ```sh
   kubectl -n <namespace> exec deploy/<release>-api -- koinon-api keys verify
   ```

An upgrade from `v0.1.0-rc.27` or an earlier release candidate straight to `v0.1.0-rc.42` is not
supported. `v0.1.0-rc.28` and `v0.1.0-rc.29` have the command, but their chart activates no key with
the default values: stop at `v0.1.0-rc.41`.

### The values

1. Remove `gateway.mode`, `gateway.standalone.*`, `gateway.model.driver` and `gateway.mcp.driver` from
   your values. The values schema refuses them.
2. Remove `api.otlpToken` (for example `api.otlpToken.existingSecret`). The values schema refuses it.
   Each gateway pod now authenticates to koinon-api with the projected ServiceAccount token of its
   own pod.
3. Give koinon-gateway its own Postgres login, a member of the group role `koinon_gateway` and of no
   other role. With `postgres.mode=external`, put its URI in the Secret under the key
   `postgres.external.keys.mcpgateway` (default `mcpgateway-uri`). The render fails when the key is not set.
4. Make a wrapping key for the gateway recipient key, different from the KEK
   ([The gateway key](#the-gateway-key)).
   - OpenBao: a transit key (default `koinon-gateway`) and two roles, `gateway` and `keyAdmin`
     (defaults `koinon-gateway` and `koinon-gateway-key-admin`). The gateway role can only decrypt.
     The key-admin role can encrypt and decrypt. Do not grant `create`.
   - AWS KMS: a symmetric key in `recipientKey.kms.awskms.keyId`, with `kms:Decrypt` for the gateway
     role and `kms:Encrypt` and `kms:Decrypt` for the key-admin role.
5. Make sure that `execution.substrate.workerNetworkPolicy.atenetEgressSelector` selects the
   atenet-egress pods.
6. If your install process must approve cluster-scoped objects, approve the new ClusterRole and
   ClusterRoleBinding (`<api name>-tokenreview-<namespace>`). They give koinon-api `create` on
   `tokenreviews` and nothing more.
7. If you upgrade with `--reuse-values`, set the egress listener
   ([The egress listener after the upgrade](#the-egress-listener-after-the-upgrade)).

### Stop, migrate, start

Upgrade to `v0.1.0-rc.42` with a stop, migrate, start. Stop the install with the `stop` block of
[Back up and restore](/docs/operate/backup-restore/#1-stop), run `helm upgrade`, then start the install
again with the `start` block of [the same page](/docs/operate/backup-restore/#4-start-held).

The upgrade drops a table that the pods of an earlier release write. A pod of an earlier release
stays not Ready on the new schema. The stop makes the upgrade safe: no pod of the earlier release runs
while the migration Job runs.

The migration Job refuses the upgrade while a v1 MCP credential remains. It then applies no migration.
It refuses whether or not a gateway recipient key is active. The chart has no value that turns this
check off. The log of the migration Job shows `koinon-api failed` and an error that starts with
`stored MCP credentials are still envelope v1: <n> credential(s)`, where `<n>` is the count. Do the
steps of [the required stop](#the-required-stop-seal-the-mcp-credentials), then upgrade again.

### After the upgrade

- Run `keys verify` again with the new release:

  ```sh
  kubectl -n <namespace> exec deploy/<release>-api -- koinon-api keys verify
  ```

  A koinon-api pod of the earlier release that still ran after the migration Job checked can have
  stored a credential in v1. If the MCP credentials line shows more than `0 in v1`, run
  `koinon-api keys seal-mcp` with the new release (try `--dry-run` first), and check again.
- koinon-api refuses a new MCP credential with `Unavailable` (REST 503) until the gateway recipient
  key Job has activated a key. Try again when the Job is done.
- The chart no longer uses the Secret `koinon-otlp-token`. You can delete it.

### The egress listener after the upgrade

`gateway.mcp.koinon.egress.enabled` is `true` by default from `v0.1.0-rc.42`. An earlier chart had it
off.

- `helm upgrade -f values.yaml` of an install that never set the value turns the listener on.
- `helm upgrade --reuse-values` keeps the default of the earlier chart, so the listener stays off.
  Then an agent reaches no host, and koinon-api refuses a network or registry `environment_request`
  with the reason `no_egress_listener`. Hosts that are already stored stay, and have no effect.

To turn the listener on with `--reuse-values`, add `--set gateway.mcp.koinon.egress.enabled=true`, or
put this in your values file:

```yaml chart-values
gateway:
  mcp:
    koinon:
      egress:
        enabled: true
```

To keep the listener off on purpose, set `gateway.mcp.koinon.egress.enabled: false` in your values
file.

## Decisions

- [ADR 0097](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/adr/0097-koinon-owned-gateway.md):
  a Koinon-owned gateway (accepted). Its amendments of 2026-12-09 hold the egress refusal reasons, the
  CA bundle of a connection on the egress routes and the connection test through the gateway.
- [ADR 0062](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/adr/0062-code-host-connectors.md):
  the code-host connectors, and the CA bundle of a connection on the gateway path (amendment of
  2026-12-09).
- [ADR 0132](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/adr/0132-remove-previous-gateway-driver.md):
  the removal of agentgateway in v0.1, the configuration from koinon-api and the readiness of a copy
  (accepted). It holds the detail.
