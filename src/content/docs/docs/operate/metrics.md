---
title: Metrics
description: The Prometheus metrics koinon-api, koinon-reconciler, koinon-agentd and koinon-gateway expose, and how to scrape them.
area: install-operations
tags: [metrics]
audience: [operator]
---

Every Koinon component serves Prometheus metrics on `/metrics`, on a port of its own (9090 by
default, `metrics.port`). Nothing requires Prometheus: the endpoints are there, and the chart can
create a `ServiceMonitor` for each
([ADR 0023](https://github.com/stateracloud/koinon/blob/main/docs/adr/0023-observability-and-audit.md),
amendment 2026-10-26).

- The endpoint has **no authentication**, so the chart's NetworkPolicy decides who can reach it (see
  [Letting Prometheus in](#letting-prometheus-in)).
- **No metric has an org, agent, user, ticket or run ID, or a name, as a label value.** Labels come
  from small fixed sets (a state, an outcome, an error kind, an RPC procedure and code). A scrape
  therefore shows how the platform is doing, never whose data it holds.
- Each component has its own registry. Besides the metrics below, each serves the standard Go
  runtime (`go_*`) and process (`process_*`) metrics.

## koinon-reconciler

The reconciler runs as one leading replica; standby replicas report the Go and process metrics only.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `koinon_reconciler_pass_duration_seconds` | histogram | none | Duration of one reconcile pass. |
| `koinon_reconciler_passes_total` | counter | `result`: `ok`, `error` | Passes, by whether any error was reported. |
| `koinon_reconciler_pass_errors_total` | counter | `kind` (below) | Errors in passes. One pass can add several. |
| `koinon_reconciler_state_revisions_total` | counter | none | Revisions of the gateway State stored for the State stream (a revision is stored only when the state changed). |
| `koinon_reconciler_sandboxes` | gauge | `state`: `pending`, `starting`, `ready`, `stopping`, `stopped`, `error`, `deleting`, `deleted`, `retained` | Agent sandboxes by recorded state, set at the end of each pass. |
| `koinon_reconciler_sandbox_creations_held_total` | counter | none | Passes that deferred a sandbox creation or start because the org was at its sandbox creations per minute (counted per pass, not per sandbox). |
| `koinon_reconciler_sandbox_worker_room_held_total` | counter | none | Passes that could not start a sandbox because no Substrate worker had room (counted per pass, not per sandbox). See [Worker capacity](/docs/operate/sandbox-resources/#worker-capacity). |
| `koinon_reconciler_agents_waiting_for_gateway_key` | gauge | none | Agents whose sandbox work the last pass held back because the gateway did not serve their new key yet. |
| `koinon_reconciler_sandbox_repairs_total` | counter | none | Stuck, failed or completed sandboxes deleted to be recreated ([stuck sandboxes](/docs/operate/agent-health/)). |
| `koinon_reconciler_sandbox_repoints_total` | counter | `result`: `repointed`, `refused`, `resume_failed` | Sandboxes given a changed spec in place, with the home kept. A refused repoint goes on with a delete and a restore. |
| `koinon_reconciler_agents_marked_unhealthy_total` | counter | none | Agents marked unhealthy because their sandbox kept failing. |
| `koinon_reconciler_mcp_probes_skipped_total` | counter | none | MCP probes held back because a live koinon-gateway copy did not acknowledge the State revision they need in time, or no stored revision holds their key yet. A count that keeps growing means that a copy cannot apply the revision, or that the State store fails. |
| `koinon_reconciler_front_breaker_open` | gauge | none | 1 while the guest fronts of the sandboxes are silent on more than one worker, or on a large share of the fleet, so the reconciler reverts no sandbox for a silent front (a router or network failure is the likely cause), else 0. The chart alert `KoinonSandboxFrontsSilentAcrossFleet` reads it ([Agent health](/docs/operate/agent-health/#a-sandbox-that-stopped-or-failed)). |
| `koinon_reconciler_front_breaker_trips_total` | counter | none | Times the fleet breaker of the front check opened. |
| `koinon_reconciler_atespaces_recreated_total` | counter | none | Times an org's Substrate atespace was found with a new UID under its recorded name (it was deleted and made again, and its sandboxes are made again). The reconciler log names the org. |
| `koinon_reconciler_legacy_atespaces_total` | counter | `result`: `deleted`, `retained`, `foreign`, `unproven`, `error` | What the clean-up of the old Substrate atespaces (`kw-<16 hex>`) found. `foreign` and `unproven` are left alone, because the access policy does not prove that this install owns them; `error` is retried. |

Any counted error also makes the pass `result="error"`, so `result="ok"` means no error kind increased.

Error `kind` values: `database` (listing orgs, agents or providers failed), `agent_prepare` (an
agent's key or desired state), `provider` (a model provider could not be rendered), `mcp` (an org MCP
server could not be rendered or applied), `spend_limit` (an agent's budget could not be computed),
`provider_keys` (delivering or pruning key files), `state_revision` (storing a revision of the gateway
State failed), and `sandbox` (converging an agent's sandbox).

## koinon-agentd

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `koinon_agentd_runs_claimed_total` | counter | none | Runs this replica claimed (not takeovers). |
| `koinon_agentd_runs_finished_total` | counter | `outcome`: `succeeded`, `failed`, `canceled`, `parked` | Runs this replica ended or parked on approvals. A cancel made by the control plane (a cap, a spend limit, a user) is made by koinon-api and not counted here. |
| `koinon_agentd_takeovers_total` | counter | none | Runs this replica took over after the owner's lease expired or was released. |
| `koinon_agentd_sandbox_wait_duration_seconds` | histogram | none | Time a run waited for its agent's sandbox to be ready, whatever the result (a timeout is observed too). |
| `koinon_agentd_sandbox_wait_cap_total` | counter | `cause`: `image_pull`, `admission`, `no_nodes`, `crash_loop`, `container_create`, `unknown` | Runs failed because their sandbox never became ready within the org's cap. |
| `koinon_agentd_wrap_up_notices_total` | counter | `limit`: `time`, `requests`, `spend` | Runs whose agent was told a run limit is near (about 80% of it), by the limit that was nearest. |
| `koinon_agentd_time_limit_stops_total` | counter | none | Runs this replica stopped at their time limit. The api's wall-clock sweep is the backstop and is not counted. |
| `koinon_agentd_loop_detections_total` | counter | `action`: `nudge`, `stop`; `pattern` | Stuck-agent detections acted on: the agent was told (`nudge`), or the run failed with the class `loop` (`stop`). |
| `koinon_agentd_model_wait_duration_seconds` | histogram | none | Time a run waited, before starting its harness, for the gateway to serve its model (a new provider's key still reaching the gateway). Observed only for runs that waited and were then served or timed out, not for a wait ended by a cancel, a lost lease or a shutdown. |
| `koinon_agentd_run_event_write_failures_total` | counter | `class`: `diagnostic`, `business`; `reason`: `timeout`, `conn`, `transient`, `canceled`, `other` | Run events that could not be written after their tries. A diagnostic event (thoughts, progress, notes) is dropped and the run goes on; a business event (state changes, approvals, the reply) abandons the run, and another worker resumes it. The classes are listed in `internal/runoutcome/eventclass.go`. |

## koinon-api

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `koinon_api_ledger_records_ingested_total` | counter | none | Access-log records recorded as new spend entries. Replays are not counted. |
| `koinon_api_ledger_records_rejected_total` | counter | `reason`: `invalid_agent`, `invalid_request_id`, `missing_key`, `negative_tokens`, `invalid_cost`, `unattributed` | Records that looked charged but were malformed or named an unknown org or agent. |
| `koinon_api_ledger_ingest_lag_seconds` | histogram | none | Time from a request's access-log record to its ingestion, for newly recorded entries. |
| `koinon_api_questions_asked_total` | counter | `target_kind`: `user`, `role`, `channel` | Questions agents asked with `ask_user`, by the kind of target they went to. |
| `koinon_api_rpc_requests_total` | counter | `procedure` (the RPC's full name), `code` (`ok` or the Connect code) | Connect RPCs finished. Requests the auth interceptor refuses are counted (`unauthenticated`). |
| `koinon_login_limiter_total` | counter | `event`: `failed`, `refused` | Password login failures recorded and requests the limiter refused. Behind a proxy, set `api.trustedProxies`, or every client shares one address. |
| `koinon_code_host_polls_total` | counter | `provider`, `outcome`: `not_modified`, `changed`, `error`, `rate_limited` | Polls of code-host resources by the shared pollers that feed triggers. |

The admin API under `/admin/v1` is plain HTTP, not Connect, and is not counted yet.

### Key-encryption keys

koinon-api and koinon-reconciler both export this gauge. They probe the active KEK's wrapping key each
time they read the KEK Secret (at start and about once a minute).

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `koinon_kek_active_reachable` | gauge | `backend`: the adapter name of the active KEK (`local`, or the KMS adapter) | 1 while the key that wraps the active KEK answers this process, else 0. With the default local KEK it is always 1. A 0 means stored secrets cannot be opened after the next restart. If the KMS is down when a pod starts, the pod does not start (fail closed) and never reports 0. |
| `koinon_kek_unbound` | gauge | none | KEKs in the loaded key set that a KMS wrapped before the install binding, so they are not bound to the install ID; set on every load of the key set. Local KEKs are not counted. While it is above 0 the process logs a warning; bind them with `secrets.kek.kms.keyAdmin.rewrapUnbound` or rotate them out ([secret keys](/docs/operate/secret-keys/)). |

### Restore and install identity

These show the state of a restored install ([Back up and restore](/docs/operate/backup-restore/)).

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `koinon_restore_hold` | gauge | none | 1 while the process runs in restore-hold mode and acts on nothing. All three components export it. |
| `koinon_restore_release_pending` | gauge | none | koinon-api only. 1 while it is unheld and a restore release is pending, or removals wait for `restore.acceptImporterDeletions`. The chart alert `KoinonRestoreReleasePending` fires after 15 minutes at 1. |
| `koinon_declarative_held_changes` | gauge | `kind`: `model-provider`, `mcp-server`, `connection`; `action`: `apply`, `remove` | Changes the declarative importer found but did not apply because the install is held. |
| `koinon_install_binding` | gauge | `state`: `same`, `copy`, `unknown` | 1 for the state of this process against the install binding in the database. `copy` on a live install means it lost its mark Secret. |
| `koinon_auth_quarantined_total` | counter | `kind`: `token`, `session` | API tokens and sessions refused because another install issued them (a restored copy). |

### Durable workflows

With `api.durable.enabled`, koinon-api runs its timers and triggers as durable (DBOS) workflows. A
workflow waits for a process of its own *workflow version* (`durable.WorkflowVersion`, an integer that
changes only when a workflow's steps change incompatibly, not on every release). When an upgrade bumps
it, the first new koinon-api carries the older version's pending workflows over, re-running them from
step 0. These gauges show what waits for which version:

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `koinon_durable_workflows_pending` | gauge | `version`: the workflow version (`legacy` for the release-version strings older builds used) | Workflows pending, enqueued or delayed, that wait for a process of that version. The running version always has a series, `0` when nothing waits. |
| `koinon_durable_executors` | gauge | `version` | koinon-api replicas with a fresh heartbeat, by the version they run. |
| `koinon_durable_metrics_read_failing` | gauge | none | 1 while this replica cannot read the counts from the database; the two gauges above are then missing, not zero. |

Every replica reads the same database rows, so every replica reports the same value. Aggregate with
`max by (version)`, never `sum`, or the number is multiplied by the replica count. The values are cached
for 15 seconds.

A rolling upgrade shows the old version's count falling to zero as the carry-over completes. Pending
work that stays at a version with no live executor is stranded: a rollback target that is gone, or a
carry-over that keeps failing (the koinon-api log says why). The chart renders this alert when
`metrics.prometheusRule.enabled` is true (it needs the prometheus-operator `PrometheusRule` CRD;
`metrics.prometheusRule.durableStrandedFor` sets the wait, 15 minutes by default):

```yaml
- alert: KoinonDurableWorkflowsStranded
  expr: |
    max by (version) (koinon_durable_workflows_pending) > 0
    unless on (version)
    max by (version) (koinon_durable_executors > 0)
  for: 15m
- alert: KoinonDurableMetricsUnreadable
  expr: max(koinon_durable_metrics_read_failing) == 1
  for: 10m
```

Without prometheus-operator, load the same two rules into your own Prometheus.

## koinon-gateway: call latency

koinon-gateway serves its metrics on the `stats` port (15020) of the mcp-gateway and the model-gateway
Services. `networkPolicy.metricsFrom` admits the scrapers (see [Letting Prometheus in](#letting-prometheus-in)).
This section lists the latency of model and MCP calls. The gateway exports other metrics too; the
[gateway page](/docs/operate/gateway/) names the ones an operator acts on.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `koinon_gateway_model_request_duration_seconds` | histogram | `result`; `provider_type`: `anthropic`, `openai`, `openrouter`, `other` | Time of a model call that koinon-gateway sent to a provider, from its arrival at koinon-gateway to the end of the answer (to the head of an error answer). |
| `koinon_gateway_model_upstream_duration_seconds` | histogram | `result`; `provider_type` | Time of the same call from its send to the provider to the same end. The difference to the request duration is the time of koinon-gateway before the send. |
| `koinon_gateway_model_time_to_first_token_seconds` | histogram | `provider_type`; `format`: `openai`, `anthropic`, `responses`, `other` | Time of a streamed model call from its arrival at koinon-gateway to the first bytes of the answer's body from the provider. The client can get them a little later, because koinon-gateway holds back a partial event. An answer that is not a stream has no sample. |
| `koinon_gateway_mcp_calls_total` | counter | `outcome`: `ok`, `tool_error`, `refused_grant`, `refused_guard`, `upstream_error`, `card_changed`, `refused_busy` | MCP tool calls that ended, by the outcome of the call's audit row. |
| `koinon_gateway_mcp_call_duration_seconds` | histogram | `outcome` | Time of an MCP tool call from its arrival at koinon-gateway to its end. |

- **`result`** is the result of the call, as in `koinon_gateway_model_requests_total`. A call that
  koinon-gateway refuses itself and never sends to a provider (for example over a budget, with the
  provider's circuit breaker open, or with the gateway copy busy) has no latency sample. The counter
  counts it.
- **Buckets of the two model durations**, in seconds: 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
  30, 60, 120, 300, 600. A model call can last up to the maximum stream length (600 s by default). With
  a longer maximum, a longer call counts in the `+Inf` bucket only.
- **Buckets of the time to first token**, in seconds: 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1,
  0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120.
- **Buckets of the MCP call duration**, in seconds: 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
  60, 120, 300. A call with a person's approval can take two call timeouts, 240 s with the default of
  2 minutes. With a longer call timeout, a longer call counts in the `+Inf` bucket only.
- **An MCP call in the ask tier** includes the wait for the person's decision. A high MCP call duration
  alone therefore does not show a slow MCP server.
- **A `search_tools` call** of an agent with the progressive tool surface counts in both MCP metrics,
  with the outcome of its audit row, as a `tools/call` does. So does a `call_tool` call.

## Scraping

The chart gives each component a metrics Service, `<release>-koinon-<component>-metrics` (port
`metrics`), and a `metrics` container port. If you run prometheus-operator, let the chart create the
`ServiceMonitor`s:

```yaml
metrics:
  serviceMonitor:
    enabled: true
    interval: 30s
    labels:
      release: kube-prometheus-stack
```

(This block is not checked by the docs test, which renders without the CRD.) `metrics.serviceMonitor.enabled` is off by default. Turning it on needs the
`monitoring.coreos.com/v1` `ServiceMonitor` CRD; without it the install fails with a message that
says so, rather than skipping the objects. `labels` are added to each `ServiceMonitor` (many
Prometheus installs only select monitors with their release label), and `interval` overrides the
scrape interval. If the renderer cannot see the CRD (`helm template` pipelines, kustomize
`helmCharts` without `apiVersions`, or an Argo CD first sync that installs the CRD in the same sync),
set `metrics.serviceMonitor.skipCapabilityCheck: true` to render the ServiceMonitors without the check. Without prometheus-operator, point any scraper at the metrics Services.

The same switch scrapes the `stats` ports of koinon-gateway: the chart adds one `ServiceMonitor` for the
mcp-gateway Service and one for the model-gateway Service. The same `labels` and `interval` apply. The
chart alert `KoinonModelKeyEcho` reads a counter of the model gateway, so a scraper of your own must
include the model-gateway port too.

A scraper that is not prometheus-operator, such as VictoriaMetrics' `VMServiceScrape`, needs none of
this: leave `metrics.serviceMonitor.enabled` false, open the ports with `metrics.allowFrom` and
`networkPolicy.metricsFrom`, and point the scraper at the metrics Services (port `metrics`) and at
the `stats` ports of the mcp-gateway and model-gateway Services.

### Letting Prometheus in

With `networkPolicy.enabled` (the default), the metrics port is **closed**: the NetworkPolicies admit
it only from the peers in `metrics.allowFrom`, which is empty by default. A scraper cannot be guessed
(Prometheus usually runs in another namespace), and admitting every pod of the namespace would also
admit whatever else runs there, so nothing is admitted until you name the scraper. Set one value to
open it. Each item is a standard NetworkPolicy `from` peer:

```yaml chart-values
metrics:
  allowFrom:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: monitoring
```

`metrics.allowFrom` covers koinon-api, koinon-reconciler and koinon-agentd. It is separate from
`networkPolicy.metricsFrom`, which admits scrapes of the `stats` ports of the two gateways (name the
scraper in both). Neither depends on `metrics.serviceMonitor.enabled`. On a cluster
whose CNI does not enforce NetworkPolicy the port is open to every pod either way.

## Not built yet

Run traces (ADR 0023 sends them only to an OTLP endpoint an org or platform admin supplies; ADR 0074
routes them through a Koinon trace router to each org's backend, after v0.1.0) and
further metrics: queue depth, model latency per provider entry (the latency histograms above have the
provider type only), the gateways' own metrics in a Koinon
dashboard, and alerting rules.
