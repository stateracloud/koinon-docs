---
title: Back up and restore
description: Back up the database and the encryption keys by hand, restore them into a stopped install, and check the result.
area: install-operations
tags: [backup-restore, encryption, database]
audience: [operator]
---

A Koinon install has five parts that must agree after a restore:

| Part | Where it lives | What loses it |
| --- | --- | --- |
| The database | Postgres: runs, tasks, the ledger, the `dbos` schema (pending workflows and schedules), and every stored credential as ciphertext | A lost volume, a bad upgrade, a dropped table |
| The encryption keys | The Secret `koinon-kek` (or `secrets.kek.existingSecret`), or your KMS | A deleted namespace, a new cluster |
| The gateway recipient key | The Secret `koinon-gateway-recipient-key` (private half; a KMS wraps it on `openbao` and `awskms`, and it is stored as it is on `local`). The database holds only the public keys. An install without `koinon-mcp-gateway` has no such Secret | A deleted namespace, a new cluster |
| The install mark | The Secret `koinon-install-mark` (key `token`), made once by the chart's hook Job: it marks the OpenShell objects this install made, so another install on the same gateway leaves them alone | A deleted namespace |
| The checkpoint bucket | Your S3 bucket: the agents' homes | Nothing in this procedure touches it |

The database alone is not a backup. Provider keys, connection secrets, MCP credentials, trace
credentials and every agent's home-repository password are stored sealed under the keys, so a dump
restored without them opens nothing. MCP credentials are also sealed to the gateway recipient key, so
the key backup alone is not enough for them. Without that Secret `koinon-mcp-gateway` does not become
ready, and each stored MCP credential is lost: each org must enter its MCP credentials again. Losing
the keys loses every home checkpoint as well. Take all three backups (the database, the keys and the
gateway key) together and keep them apart from each other's storage. The gateway key blocks do nothing
on an install that has no gateway recipient key Secret.

This page is the manual procedure for the `cnpg` and `external` database modes. It uses exactly the
commands an automated backup job would run (`pg_dump --format=custom` and `keys export`), and
Koinon's end-to-end test and its automated restore drill on kind run these blocks as written, so they
are known to work.

Every block sets two variables itself, so a block runs on its own: `NS` is the namespace (default
`koinon`) and `REL` is the Helm release (default `koinon`). Export them in your shell to act on another
install. The blocks name the objects `<release>-api`, `<release>-pg`, `<release>-kek` and so on, which is
what the chart makes when the release name contains `koinon`, you set no `fullnameOverride` and no
`secrets.kek.existingSecret`. `helm install` prints the real names.

A restore into the same install is below. For a different cluster, install the same chart version
first (see [Restore into a new install](#restore-into-a-new-install)).

## Back up

### 1. The encryption keys

Export the key set from the running API. The export is a Secret manifest without a namespace:

```sh e1=backup-keys
NS=${NS:-koinon}
REL=${REL:-koinon}
kubectl -n "$NS" exec deploy/"$REL"-api -- koinon-api keys export > koinon-kek-backup.yaml
```

Write down which keys the install holds. `keys status` prints only key IDs and fingerprints, no key
material, so this file can sit beside the backup. After a restore, `keys compare` reads it to check
that the restored key set holds the same keys:

```sh e1=note-keys
NS=${NS:-koinon}
REL=${REL:-koinon}
# Only IDs and fingerprints: no key material. Keep the file with the backup; compare-keys reads it after the restore.
kubectl -n "$NS" exec deploy/"$REL"-api -- koinon-api keys status > koinon-keys-status.txt
```

Check that it holds the active key. This reads the active key's fingerprint from `keys status` and
looks for it in the export. Do it after each export, because a `keys add` and `keys activate` after
the export makes a backup that cannot open what was sealed since:

```sh e1=check-keys
NS=${NS:-koinon}
REL=${REL:-koinon}
fp=$(kubectl -n "$NS" exec deploy/"$REL"-api -- koinon-api keys status | awk '$2 == "active" { print $NF }')
test -n "$fp"
grep -q "fingerprint $fp" koinon-kek-backup.yaml || { echo "the backup does not hold the active key $fp" >&2; false; }
```

**The gateway key (installs with `koinon-mcp-gateway`).** The Secret `<release>-gateway-recipient-key`
holds the private keys that open the MCP credentials in the database, and nothing else holds them. This
block writes it to `koinon-gateway-key-backup.yaml` with mode 0600. Run it before the database dump
(step 2). `GWKEY` sets another Secret name. On the `local` backend the file holds the private keys as
they are; on `openbao` and `awskms` it holds them wrapped, so the target needs the same wrapping key and
policies or the backup does not open. Keep the file as safe as the key backup and never put it in a log
or a ticket. With no Secret the block prints "nothing to back up" and writes no file:

```sh e1=backup-gateway-key
NS=${NS:-koinon}
REL=${REL:-koinon}
GWKEY=${GWKEY:-$REL-gateway-recipient-key}
# Run it before backup-db, as backup-keys. The file holds the wrapped private keys (on the local backend the keys
# as they are): keep it with the KEK backup, never in a log. Without the Secret there is no file.
rm -f koinon-gateway-key-backup.yaml
if kubectl -n "$NS" get secret/"$GWKEY" > /dev/null 2>&1; then
  (umask 077 && kubectl -n "$NS" get secret/"$GWKEY" -o go-template='apiVersion: v1{{"\n"}}kind: Secret{{"\n"}}metadata:{{"\n"}}  name: '"$GWKEY"'{{"\n"}}  labels:{{"\n"}}{{range $k, $v := .metadata.labels}}    {{$k}}: {{printf "%q" $v}}{{"\n"}}{{end}}type: Opaque{{"\n"}}data:{{"\n"}}{{range $k, $v := .data}}  {{$k}}: {{$v}}{{"\n"}}{{end}}' > koinon-gateway-key-backup.yaml)
else
  echo "no gateway recipient key Secret $GWKEY: nothing to back up"
fi
```

If you use a KMS, back up the KMS key as your KMS documents; the Secret then holds only wrapped
keys. The [key runbook](/docs/operate/secret-keys/)
covers rotation, retired keys (keep every key that a database backup still needs) and what a lost key
costs.

### 2. The database

**cnpg mode.** The rendered CloudNativePG Cluster `<release>-pg` has no backup configured. Dump the
database from its primary pod. The database is `postgres.cnpg.database` (default `koinon`); the dump
covers every schema, including `dbos`:

```sh e1=backup-db
NS=${NS:-koinon}
REL=${REL:-koinon}
PRIMARY=$(kubectl -n "$NS" get pod -l cnpg.io/cluster=$REL-pg,cnpg.io/instanceRole=primary -o name)
kubectl -n "$NS" exec "$PRIMARY" -c postgres -- pg_dump --format=custom --dbname=koinon > koinon.dump
```

**external mode.** Take your provider's snapshot, or run `pg_dump --format=custom` as the migration
role against the same database. Use a `pg_dump` of the same major version as the server or newer.

The dump runs while Koinon is up and is consistent as of one instant. Runs, tasks and ledger entries
written after it are not in it.

Check that the dump can be read. `pg_restore --list` reads the whole archive's table of contents and
fails on a truncated file:

```sh e1=verify-dump
NS=${NS:-koinon}
REL=${REL:-koinon}
PRIMARY=$(kubectl -n "$NS" get pod -l cnpg.io/cluster=$REL-pg,cnpg.io/instanceRole=primary -o name)
kubectl -n "$NS" exec -i "$PRIMARY" -c postgres -- pg_restore --list < koinon.dump > /dev/null
```

**The gateway key check.** Run it after the dump. It reads `gateway_recipient_keys` from the primary pod
and fails when a key that is not retired is missing from the backup file. Rows are never deleted, so
such a key was added after the backup. Then run `backup-gateway-key` and `backup-db` again. Do not run
a key `rotate` or `retire` between the Secret backup and the dump:

```sh e1=check-gateway-key
NS=${NS:-koinon}
REL=${REL:-koinon}
# Run it after backup-db. Every gateway key that a stored credential can name (all but retired) is in the backup.
# Rows are never deleted, so a key that the database has and the file does not is a key added after the backup.
PRIMARY=$(kubectl -n "$NS" get pod -l cnpg.io/cluster=$REL-pg,cnpg.io/instanceRole=primary -o name)
ids=$(kubectl -n "$NS" exec "$PRIMARY" -c postgres -- psql --dbname=koinon -Atq -c "SELECT key_id FROM gateway_recipient_keys WHERE state <> 'retired'")
for id in $ids; do
  grep -q "^  $id: " koinon-gateway-key-backup.yaml 2> /dev/null || { echo "the gateway key backup does not hold the key $id: run backup-gateway-key and backup-db again" >&2; false; }
done
```

### 3. The install mark

Export the Secret without its namespace and cluster metadata, so it can be applied elsewhere. It holds
a random token that is not in the database. You need it only to restore as a replacement (see
[Restore into a new install](#restore-into-a-new-install)), but it is small and cheap to keep:

```sh
kubectl -n koinon get secret koinon-install-mark -o json \
  | jq '{apiVersion, kind, type, metadata: {name: .metadata.name}, data}' > koinon-install-mark-backup.json
```

Note the chart version (`helm -n koinon list`). Restore with that version. To restore onto a newer
chart, run `helm upgrade` after the restore so the migration Job brings the schema forward; a dump
never goes back into an older release's pods.

## Restore

Restore into a stopped install. The steps below replace the database with the dump and put the keys
back. Everything written after the backup is lost.

### 1. Stop

**GitOps first:** suspend auto-sync and self-heal for the install before this step, or the controller undoes
every `kubectl scale` below and starts pods against the restored database without the hold. Sync again only
after `restoreHold: true` is in your values (step 3).

The block first waits (up to 15 minutes) for the key-admin Jobs of a new install, because a Job that
writes a key during the restore would add a key that no restored row names. It writes the replica count
of each Deployment (api, reconciler, agentd and `koinon-mcp-gateway`) to `koinon-replicas.txt`, which
the start step reads, so run the start step in the same directory. A count of 0 keeps the note of an
earlier run; with 0 and no note the block fails and says what to add. Then it scales agentd down first,
so it drains, then the reconciler and the API, and last `koinon-mcp-gateway` (it has a database login
and loads the gateway keys; an install without it skips this). The database stays up. Sandboxes keep running while Koinon is stopped, but no run makes progress and no
schedule fires.

```sh e1=stop
NS=${NS:-koinon}
REL=${REL:-koinon}
# A new install's key-admin Jobs (the KEK's and the gateway key's) finish first: a Job that writes a key during the
# restore would add a key that no restored row names.
if test -n "$(kubectl -n "$NS" get job -l app.kubernetes.io/instance=$REL,app.kubernetes.io/component=key-admin -o name)"; then
  kubectl -n "$NS" wait --for=condition=complete job -l app.kubernetes.io/instance=$REL,app.kubernetes.io/component=key-admin --timeout=15m
fi
# Note the replica count of each Deployment in koinon-replicas.txt: start brings each one back to it. A count of 0 is
# from an earlier run of stop: then the note of that run stays. With no note and a count of 0, stop fails.
for d in api reconciler agentd mcp-gateway; do
  kubectl -n "$NS" get deployment/"$REL-$d" > /dev/null 2>&1 || continue
  n=$(kubectl -n "$NS" get deployment/"$REL-$d" -o jsonpath='{.spec.replicas}')
  if test "$n" = 0 && test -f koinon-replicas.txt; then n=$(awk -v d="$d" '$1 == d {print $2}' koinon-replicas.txt); fi
  case "$n" in
    '' | 0 | *[!0-9]*) echo "deployment/$REL-$d runs 0 copies and no note has its count: add \"$d <count>\" to koinon-replicas.txt" >&2; false ;;
  esac
  echo "$d $n"
done > koinon-replicas.txt.new
mv koinon-replicas.txt.new koinon-replicas.txt
kubectl -n "$NS" scale deployment/"$REL"-agentd --replicas=0
kubectl -n "$NS" wait --for=delete pod -l app.kubernetes.io/instance=$REL,app.kubernetes.io/component=agentd --timeout=10m
kubectl -n "$NS" scale deployment/"$REL"-reconciler deployment/"$REL"-api --replicas=0
kubectl -n "$NS" wait --for=delete pod -l "app.kubernetes.io/instance=$REL,app.kubernetes.io/component in (api,reconciler)" --timeout=5m
# koinon-mcp-gateway has a database login and loads the gateway keys: it stops too (an install without it skips this).
if kubectl -n "$NS" get deployment/"$REL"-mcp-gateway > /dev/null 2>&1; then
  kubectl -n "$NS" scale deployment/"$REL"-mcp-gateway --replicas=0
  kubectl -n "$NS" wait --for=delete pod -l app.kubernetes.io/instance=$REL,app.kubernetes.io/component=mcp-gateway --timeout=5m
fi
```

If `wait` prints "no matching resources found", the pods were already gone.

Now put the install in restore-hold mode, before anything starts again. A held install starts, serves
its health checks and answers reads, but acts on nothing: no schedule fires and no pending workflow
is recovered, no run is claimed and no expired run lease is taken over, no sandbox is created,
stopped or recreated, and no code-host scope or price list is fetched. The API also refuses the outward calls an
admin could start (a provider check, a connection test, an MCP server add, a trace destination
test, approving a request, Run now; denying one stays open) until you release the hold. No new work is queued
while it holds: Run now, creating a task or ticket, sending a follow-up message and sending a direct message are all refused. The declarative importer
skips an `mcp-server` Secret that would dial out (a new server or a changed URL) and logs
`held: MCP server <name> not applied until release`; it applies the rest of the Secrets and imports the skipped
one after the release. The hold does not stop sandboxes that are already running: if you restore in place while
sandboxes are live, stop them first (their model calls go through agentgateway, not through Koinon). Without the hold, the first
start would run every due schedule once, let agentd take over every run whose lease ran out while the
install was down, and let the reconciler converge sandboxes against the restored state, all before
you have looked at it. The hold is one environment variable on the three Deployments (they are
scaled to 0, so nothing restarts):

```sh e1=hold
NS=${NS:-koinon}
REL=${REL:-koinon}
kubectl -n "$NS" set env deployment/"$REL"-api deployment/"$REL"-reconciler deployment/"$REL"-agentd KOINON_RESTORE_HOLD=true
```

With Helm or GitOps, skip this command: set the chart value `restoreHold: true` after step 2 and **before
step 3** (see step 3). Step 3 starts one `koinon-api` pod, and an API without the hold would recover pending
workflows and fire schedules against the restored database.

### 2. Restore the database

Drop the schemas the dump will bring back, then load it. `--exit-on-error` stops at the first
problem instead of leaving a half-restored database.

**cnpg mode:**

```sh e1=restore-db
NS=${NS:-koinon}
REL=${REL:-koinon}
PRIMARY=$(kubectl -n "$NS" get pod -l cnpg.io/cluster=$REL-pg,cnpg.io/instanceRole=primary -o name)
kubectl -n "$NS" exec "$PRIMARY" -c postgres -- psql --dbname=koinon -v ON_ERROR_STOP=1 \
  -c 'DROP SCHEMA IF EXISTS dbos CASCADE' -c 'DROP SCHEMA public CASCADE' -c 'CREATE SCHEMA public AUTHORIZATION pg_database_owner' -c 'GRANT USAGE ON SCHEMA public TO PUBLIC'
kubectl -n "$NS" exec -i "$PRIMARY" -c postgres -- pg_restore --dbname=koinon --exit-on-error < koinon.dump
```

**external mode:** restore your provider's snapshot, or run the same two steps with `psql` and
`pg_restore` against your database as a role that owns the schemas.

Restore schema and data together into an empty schema, as above. A data-only restore onto a migrated
database stops on the install ID (see the runbook's "The install binding"). The install ID travels
with the dump, so a restored database and a restored key Secret match in either order.

### 3. Restore the keys

If the Secret is still there and is the one from the backup, there is nothing to do. If it is gone
or newer than the backup, restore the backup. The KEK Secret is guarded (see
[Secret keys](/docs/operate/secret-keys/#the-key-secret-guard)): `kubectl apply` cannot replace one that
exists, and a new install makes its own first key on its first start. So the block checks for the Secret.
If it exists, the block starts one `koinon-api` pod and runs `keys import --yes`, which merges the backup into
it: it adds the backup's keys, makes the backup's active key active and removes none. It refuses a key that
`keys retire` removed (`--allow-retired` adds it, inactive; it never becomes active). If the Secret is gone,
the block creates it with `kubectl apply`. The import needs a database to read the retire events; without
`--database-url` it refuses, unless you add `--no-database`, which skips the retire check with a warning.

**With Helm or GitOps, hold the install before you run this block.** After step 2, and before step 3, run
`helm upgrade <release> <chart> --version <installed-version> -n <namespace> --reuse-values --set restoreHold=true --wait`
(or set `restoreHold: true` in the values your GitOps controller applies, and sync). **If the key Secret is gone,
first run `kubectl -n <namespace> apply -f koinon-kek-backup.yaml`** (no pod is needed), then the upgrade: `koinon-api` refuses to
start without the Secret, so `--wait` would fail. If the Secret exists, upgrade first, then run the block. The block below starts one `koinon-api` pod when the key Secret exists,
and that pod must start held. With the `kubectl set env` way of step 1, the variable is already on the Deployment.

```sh e1=restore-keys
NS=${NS:-koinon}
REL=${REL:-koinon}
# The KEK Secret is guarded: kubectl cannot replace one that exists (admission refuses it), so a Secret that
# is there (the usual case: a new install made its own first KEK) is merged with the backup by koinon-api itself,
# which needs one pod: keys import adds the backup's KEKs, makes its active KEK active and removes none. It
# refuses a KEK that keys retire removed (--allow-retired overrides, inactive). A Secret that is gone is created with apply.
if kubectl -n "$NS" get secret/"$REL"-kek > /dev/null 2>&1; then
  kubectl -n "$NS" scale deployment/"$REL"-api --replicas=1
  kubectl -n "$NS" rollout status deployment/"$REL"-api --timeout=5m
  kubectl -n "$NS" exec -i deploy/"$REL"-api -- koinon-api keys import --yes < koinon-kek-backup.yaml
  kubectl -n "$NS" scale deployment/"$REL"-api --replicas=0
  kubectl -n "$NS" wait --for=delete pod -l app.kubernetes.io/instance=$REL,app.kubernetes.io/component=api --timeout=5m
else
  kubectl -n "$NS" apply -f koinon-kek-backup.yaml
fi
```

**The gateway key.** Run this block after `restore-db`. The restored rows name the keys of the backup,
and the first key of a new install has no row after `restore-db`, so the block makes the Secret equal to
the backup: it replaces the Secret or creates it. It first checks that the file is the Secret `GWKEY`,
and it does nothing without a backup file. The Secret is guarded: only the key-admin service account
(`<release>-gateway-key-admin`, set `GWADMIN` for another name, for example with a `fullnameOverride`)
may write it, so the block runs `kubectl` with `--as` for that account. The person who restores needs
the right to impersonate that account. That right also lets a person write the Secret at any time, so
grant it only for the restore and remove it afterwards. The guard stays on. The block needs no
`koinon-api` pod, so the Helm hold rule above does not change for it:

```sh e1=restore-gateway-key
NS=${NS:-koinon}
REL=${REL:-koinon}
GWKEY=${GWKEY:-$REL-gateway-recipient-key}
# Run it after restore-db. The restored rows name the backup's keys, so the Secret becomes the backup: a new install's
# own first key has no row after restore-db. Without a backup file (no gateway key) there is nothing to do.
if test -f koinon-gateway-key-backup.yaml; then
  grep -qx "  name: $GWKEY" koinon-gateway-key-backup.yaml || { echo "koinon-gateway-key-backup.yaml is not the Secret $GWKEY" >&2; false; }
  AS=system:serviceaccount:$NS:${GWADMIN:-$REL-gateway-key-admin}
  if kubectl -n "$NS" get secret/"$GWKEY" > /dev/null 2>&1; then
    kubectl -n "$NS" replace --as="$AS" -f koinon-gateway-key-backup.yaml
  else
    kubectl -n "$NS" create --as="$AS" -f koinon-gateway-key-backup.yaml
  fi
fi
```

**Copy from a running install.** To fill a second install (a drill, a staging copy, a move to a new
namespace) from a live one without files, stream the source into the target. Both installs must be
up at once, and both variables of the source are required: `SRC_NS` and `SRC_REL`. When the source is on
another cluster, set `SRC_CONTEXT` to its kube context. The block refuses
a source that is the target, because it would wipe the database before it reads it. Run it after the
stop and hold steps on the target; the source keeps running and its database is only read:

A second Koinon install on the same Substrate is refused by `helm install`, and the message names the
owner install. So copy into a separate cluster (with its own Substrate) for a drill, and use `SRC_CONTEXT`
to reach the source.

```sh e1=pipe-db
NS=${NS:-koinon}
REL=${REL:-koinon}
SRC_NS=${SRC_NS:?set SRC_NS to the source install's namespace}
SRC_REL=${SRC_REL:?set SRC_REL to the source install's release}
# SRC_CONTEXT (optional): the kube context of the source install, when it is on another cluster than the target. Substrate holds one Koinon install per cluster.
srck() { kubectl ${SRC_CONTEXT:+--context "$SRC_CONTEXT"} "$@"; }
# Run it after stop and hold. The source keeps running; its database is read, never changed.
test "$SRC_NS/$SRC_REL" != "$NS/$REL" || { echo "the source is the target: it would be wiped before it is read" >&2; false; }
SRC_PRIMARY=$(srck -n "$SRC_NS" get pod -l cnpg.io/cluster=$SRC_REL-pg,cnpg.io/instanceRole=primary -o name)
PRIMARY=$(kubectl -n "$NS" get pod -l cnpg.io/cluster=$REL-pg,cnpg.io/instanceRole=primary -o name)
test -n "$SRC_PRIMARY" && test -n "$PRIMARY"
kubectl -n "$NS" exec "$PRIMARY" -c postgres -- psql --dbname=koinon -v ON_ERROR_STOP=1 \
  -c 'DROP SCHEMA IF EXISTS dbos CASCADE' -c 'DROP SCHEMA public CASCADE' -c 'CREATE SCHEMA public AUTHORIZATION pg_database_owner' -c 'GRANT USAGE ON SCHEMA public TO PUBLIC'
srck -n "$SRC_NS" exec "$SRC_PRIMARY" -c postgres -- pg_dump --format=custom --dbname=koinon | kubectl -n "$NS" exec -i "$PRIMARY" -c postgres -- pg_restore --dbname=koinon --exit-on-error
```

Then copy the keys the same way, and the gateway key with them. This needs one `koinon-api` pod of the
source. The gateway key is read from the source Secret `SRC_GWKEY` (default
`<SRC_REL>-gateway-recipient-key`) and written as the target Secret `GWKEY`, with the key-admin account
(`GWADMIN`), as `restore-gateway-key` does. It creates or replaces the Secret, and does nothing when the
source has none. The target's
`koinon-api` runs only for the import. If the target has no key Secret yet, the Secret is created
under the source's name, so give the target the same release name then:

```sh e1=pipe-keys
NS=${NS:-koinon}
REL=${REL:-koinon}
SRC_NS=${SRC_NS:?set SRC_NS to the source install's namespace}
SRC_REL=${SRC_REL:?set SRC_REL to the source install's release}
# SRC_CONTEXT (optional): the kube context of the source install, when it is on another cluster than the target. Substrate holds one Koinon install per cluster.
srck() { kubectl ${SRC_CONTEXT:+--context "$SRC_CONTEXT"} "$@"; }
# Needs one koinon-api pod of the source. The target's koinon-api runs only for the import, as in restore-keys.
# Without a KEK Secret on the target, apply creates the Secret under the source's name: use the same release name then.
srck -n "$SRC_NS" exec deploy/"$SRC_REL"-api -- koinon-api keys status > /dev/null
if kubectl -n "$NS" get secret/"$REL"-kek > /dev/null 2>&1; then
  kubectl -n "$NS" scale deployment/"$REL"-api --replicas=1
  kubectl -n "$NS" rollout status deployment/"$REL"-api --timeout=5m
  srck -n "$SRC_NS" exec deploy/"$SRC_REL"-api -- koinon-api keys export | kubectl -n "$NS" exec -i deploy/"$REL"-api -- koinon-api keys import --yes
  kubectl -n "$NS" scale deployment/"$REL"-api --replicas=0
  kubectl -n "$NS" wait --for=delete pod -l app.kubernetes.io/instance=$REL,app.kubernetes.io/component=api --timeout=5m
else
  srck -n "$SRC_NS" exec deploy/"$SRC_REL"-api -- koinon-api keys export | kubectl -n "$NS" apply -f -
fi
# The gateway recipient key, as backup-gateway-key and restore-gateway-key do it, named after the target's Secret.
GWKEY=${GWKEY:-$REL-gateway-recipient-key}
SRC_GWKEY=${SRC_GWKEY:-$SRC_REL-gateway-recipient-key}
if srck -n "$SRC_NS" get secret/"$SRC_GWKEY" > /dev/null 2>&1; then
  AS=system:serviceaccount:$NS:${GWADMIN:-$REL-gateway-key-admin}
  verb=create
  if kubectl -n "$NS" get secret/"$GWKEY" > /dev/null 2>&1; then verb=replace; fi
  srck -n "$SRC_NS" get secret/"$SRC_GWKEY" -o go-template='apiVersion: v1{{"\n"}}kind: Secret{{"\n"}}metadata:{{"\n"}}  name: '"$GWKEY"'{{"\n"}}  labels:{{"\n"}}{{range $k, $v := .metadata.labels}}    {{$k}}: {{printf "%q" $v}}{{"\n"}}{{end}}type: Opaque{{"\n"}}data:{{"\n"}}{{range $k, $v := .data}}  {{$k}}: {{$v}}{{"\n"}}{{end}}' | kubectl -n "$NS" "$verb" --as="$AS" -f -
fi
```

koinon-api refuses to start without the Secret and never makes a new key when the database already
holds sealed values (it says "the KEK Secret <namespace>/<name> is missing but the database holds encrypted values that only its keys can open; restore the Secret from your backup ... Nothing was created"). A Secret with the
wrong keys shows in the start-up log and in `keys status`.

### 4. Start, held

The block reads `koinon-replicas.txt`, which the stop step wrote, and scales the API, the reconciler,
agentd and (when it exists) `koinon-mcp-gateway` back to those counts. It fails with "run stop in this
directory first" when the file is missing. The counts matter: with fewer `koinon-api`, reconciler or
`koinon-mcp-gateway` copies than the chart expects, new MCP credentials stay in envelope v1. Start the API
and reconciler first, then agentd. The API, the reconciler and agentd log "restore-hold" and report
`koinon_restore_hold 1` on `/metrics`. `koinon-mcp-gateway` also starts held: `/readyz` answers 200,
and the MCP and model paths refuse requests with 503:

```sh e1=start
NS=${NS:-koinon}
REL=${REL:-koinon}
# Each Deployment goes back to the replica count that stop noted in koinon-replicas.txt. The MCP credential format
# gate counts the copies: with fewer koinon-api, reconciler or koinon-mcp-gateway copies than the chart expects, new
# MCP credentials stay in envelope v1.
test -s koinon-replicas.txt || { echo "koinon-replicas.txt is missing: run stop in this directory first" >&2; false; }
replicas() { awk -v d="$1" '$1 == d {print $2}' koinon-replicas.txt; }
kubectl -n "$NS" scale deployment/"$REL"-api --replicas="$(replicas api)"
kubectl -n "$NS" scale deployment/"$REL"-reconciler --replicas="$(replicas reconciler)"
kubectl -n "$NS" rollout status deployment/"$REL"-api deployment/"$REL"-reconciler --timeout=5m
kubectl -n "$NS" scale deployment/"$REL"-agentd --replicas="$(replicas agentd)"
kubectl -n "$NS" rollout status deployment/"$REL"-agentd --timeout=5m
if kubectl -n "$NS" get deployment/"$REL"-mcp-gateway > /dev/null 2>&1; then
  kubectl -n "$NS" scale deployment/"$REL"-mcp-gateway --replicas="$(replicas mcp-gateway)"
fi
```

With Helm or GitOps, do not run the start block above or the `set env` command from step 1 (you still need step 1's scale-down). The chart value
`restoreHold: true` is already set (before step 3), so the Deployments start held. The chart sets the
replica counts, so the hold upgrade of step 3 brought them back and the key block then scaled the API to 0:
**run the same hold upgrade again** (with `--wait`) to start them all, still held. Do not set the hold before
step 2 ends: an upgrade earlier would start them against a database that step 2 replaces. A GitOps controller with
self-heal would undo a `kubectl scale`. Set it back to `false` to release. Do
not mix the two ways: a variable set with `kubectl set env` is not in the chart, so a Helm upgrade
neither adds nor removes it.

GitOps: sync again (Argo CD: a manual sync; Flux: `flux resume helmrelease <name> -n <namespace>`, which reconciles,
once `restoreHold: true` is in the values). Turn auto-sync and self-heal back on only after the release; for Flux,
the resume turns it back on at this step. With Helm 3 the upgrade restores the replica count after a `kubectl scale`;
with Helm 4 server-side apply, check that the Deployments have their replicas after the upgrade
(`kubectl -n <namespace> get deploy`).

Starting the API again is also what makes it read the restored install ID. Ready means the process
is up and its schema is supported; a held install is Ready and does nothing.

### 5. Rebuild the checkpoint list

The bucket was not restored with the database, so the restored list of home checkpoints is older than
the bucket: it lacks snapshots written since the dump, and it can name snapshots that retention has
since deleted. Rebuild it from the bucket once agentd is up (it is a no-op for an install without
checkpoints):

```sh e1=resync
NS=${NS:-koinon}
REL=${REL:-koinon}
kubectl -n "$NS" exec deploy/"$REL"-api -- koinon-api checkpoints resync --all
```

[After a database restore](/docs/use/home-checkpoints/#after-a-database-restore) says what it changes.
Run it before `keys forget` or any key compromise procedure. This is the one job agentd does while
held: it reads the bucket and writes the checkpoint list, and touches no sandbox.

## Check the result, held

The install is held, so you can look at it before it acts.

1. `kubectl -n koinon get pods`: the API, the reconciler, agentd and `koinon-mcp-gateway` are Ready.
2. `kubectl -n koinon exec deploy/koinon-api -- koinon-api keys status` lists the keys, marks the
   active one and prints no warning about a missing key or a fingerprint that differs.

Check that the restored key set holds every key that the source listed, with the same fingerprints, and
the same active key. It reads the file that the `note-keys` block wrote and exits 1 when a key is
missing or differs. It needs one `koinon-api` pod, so run it after step 4 (Start), while the install is up (the key block scales the API back to 0):

```sh e1=compare-keys
NS=${NS:-koinon}
REL=${REL:-koinon}
# Every KEK the source listed is here with the same fingerprint, and the active KEK is the same (exits 1 otherwise).
# It needs one koinon-api pod, so run it while the install is up, or after restore-keys scales it for keys import.
kubectl -n "$NS" exec -i deploy/"$REL"-api -- koinon-api keys compare < koinon-keys-status.txt
```

Open every stored credential with the restored keys. `keys verify` reads each sealed value (provider
and cost keys, connection secrets, MCP and trace credentials, home-repository passwords), opens it
and prints one line for each that does not. It changes nothing and writes no audit event, and it
does not print a value:

```sh e1=verify-keys
NS=${NS:-koinon}
REL=${REL:-koinon}
kubectl -n "$NS" exec deploy/"$REL"-api -- koinon-api keys verify
```

It exits 1 when a value does not open. `unknown_kek` means the key backup lacks the key that sealed
the value: apply the backup that holds it (step 3) and run it again. `open` means the key is there
but the value does not open, so the database and the keys come from different installs.

Then check the gateway key. `koinon-mcp-gateway` is ready only when it holds the private key of every
key row that is not retired and each key matches its public row, so every MCP credential sealed to
those keys opens. The block waits up to 5 minutes, prints no key material and skips an install without
that Deployment. If it does not become ready, the Secret is missing or wrong: `restore-gateway-key` did
not run, or the backup is of another wrapping key.

```sh e1=verify-gateway-key
NS=${NS:-koinon}
REL=${REL:-koinon}
# koinon-mcp-gateway is ready only when it holds the private key of every key row that is not retired and each
# matches its public row: then every MCP credential sealed to those keys opens. It prints no key material.
if kubectl -n "$NS" get deployment/"$REL"-mcp-gateway > /dev/null 2>&1; then
  kubectl -n "$NS" rollout status deployment/"$REL"-mcp-gateway --timeout=5m
fi
```

Then look at the backlog: sign in and see the queued and running runs, and the schedule triggers with
their next due times. Runs that were running when the backup was taken are `running` with an expired
lease; they wait for the release.

Tighten what the backlog may do on release. An org's cap on runs that start or run at once is read
at every claim, so a lower cap also holds back the runs that are already queued. Show an org's
limits and set a lower cap (`--org` takes the slug or the ID; `0` returns a limit to the default):

```sh
kubectl -n koinon exec deploy/koinon-api -- koinon-api org-limits show --org acme
kubectl -n koinon exec deploy/koinon-api -- koinon-api org-limits set --org acme --max-concurrent-runs 2
```

`--trigger-concurrency` and `--trigger-rate-per-minute` bound the org's share of the trigger queue
the same way, and `--sandbox-creations-per-minute` bounds the sandboxes the reconciler creates or starts for
the org each minute (default 10; more wait, and are not refused). Every change is audited as `org.run_limits.set` (actor `cli`). Raise the cap again
when the backlog has drained.

## Release

When the checks pass, release the hold. Each Deployment restarts without the variable and starts to
act: the DBOS runtime starts and recovers the workflows that were pending in the dump, schedules fire
again on their next due time (a schedule that came due while the install was down fires once), agentd
claims runs and takes over the expired leases, and the reconciler converges the sandboxes.

For example: `CHART=oci://ghcr.io/stateracloud/charts/koinon HELM_ARGS="--version <installed-version> -f values.yaml"`.

```sh e1=release
NS=${NS:-koinon}
REL=${REL:-koinon}
# A hold that the chart set (restoreHold=true, as in values-restore.yaml) is released by the chart: it also mounts the
# deny-all gateway config and passes --restore-hold to koinon-gateway, and `set env` clears none of that (ADR 0107).
# CHART is the chart you installed with (a path, or oci://ghcr.io/stateracloud/charts/koinon with --version in HELM_ARGS).
# A hold that the hold block set with `set env` is cleared by unsetting the variable.
# The values are read first: a failing `helm get values` stops the block (set -e) instead of taking the else branch.
vals=$(helm -n "$NS" get values "$REL" --all)
if grep -qE '^restoreHold: "?true"?$' <<<"$vals"; then
  helm upgrade "$REL" "${CHART:?set CHART to the chart this install uses: its restoreHold=true can only be released by helm}" \
    -n "$NS" --reuse-values --set restoreHold=false ${HELM_ARGS:-} --wait --timeout 10m
fi
# A hold that both routes set is released by both: unsetting an absent variable changes nothing.
kubectl -n "$NS" set env deployment/"$REL"-api deployment/"$REL"-reconciler deployment/"$REL"-agentd KOINON_RESTORE_HOLD-
kubectl -n "$NS" rollout status deployment/"$REL"-api deployment/"$REL"-reconciler deployment/"$REL"-agentd --timeout=5m
```

The block reads the chart values of the release. When `restoreHold` is true it runs the `helm upgrade`
itself, so set `CHART` to the chart you installed with (a path, or `oci://ghcr.io/stateracloud/charts/koinon`)
and `HELM_ARGS` to the other arguments, for example `--version <installed-version> -f values.yaml`. It
fails with a message when `CHART` is unset. A hold that the chart set also mounts the deny-all gateway
config and passes `--restore-hold` to the gateway, and `kubectl set env` changes none of that, so the
chart value is the one that counts for a chart-held install. The block then always unsets the variable
and waits for the rollout, so a hold set both ways is released both ways.

Start a run to prove that a stored provider key is decrypted.

### What the release does to the install

The first start without the hold runs a release step in koinon-api, once for each hold. It:

- **Signs everyone out.** It revokes every session and records `restore.sessions_revoked` with the count.
  A session revoked after the backup would otherwise be valid again. Users sign in again. API tokens are
  not revoked.
- **Applies the importer's removals only when you accept them.** While held, the importer changes
  nothing: it logs `held: would <action> <kind> <name>` for each change, records one Kubernetes Event per
  Secret (reason `HeldNotApplied`) and counts them in `koinon_declarative_held_changes`. A restore into
  a fresh namespace has none of the source's declarative Secrets (providers, MCP servers, connections), so
  the release would remove each of them. Apply those Secrets, or set `restore.acceptImporterDeletions: true`
  for this release and remove it afterwards. Without it the removals wait: the install runs, nothing is
  removed, and `koinon_restore_release_pending` reads 1 (the alert `KoinonRestoreReleasePending` fires after 15
  minutes). A value left set accepts every removal that waits at the next start.
- **Records the release** as `restore.release` in the [install audit](/docs/operate/audit/), with the list of
  removals and whether they were accepted.

Under Helm, the Job `restore-release-check` runs before `helm upgrade` changes any Deployment while
`restoreHold` is false. When a release is pending and its plan holds a removal that
`restore.acceptImporterDeletions` does not accept, the Job fails and the install stays held. It does not
run with `--no-hooks` or a plain `kubectl apply`, and under Argo CD it only previews. The importer holds the
removals in every case.

See what the release will do before you start it. The command reads the database and the declarative
Secrets and calls nothing outward, so it is safe on a held install:

```sh
kubectl -n koinon exec deploy/koinon-api -- koinon-api restore status
```

It prints the binding state (below), the tokens and sessions this install refuses, every outward target
(model providers, MCP servers, code-host connections, trace destinations) with its enabled or disabled
state, the importer's plan, the API tokens that were active at the time of the dump, and what a release
starts for each org: the schedule fires of the first tick, the pending workflows, the runs and the run
limits that apply. `--json` prints the same as JSON. A platform admin can also switch off any
outward target, with the switch on its page in the console or the declarative field `disabled: true`; that
works while held, and enabling a target is refused while held. API tokens that were active at the dump
may have been revoked since: revoke each one that was revoked or reported lost since the backup.

### The install binding

The database records which install it belongs to: the hash of the install mark, and that install's
public URL and checkpoint bucket. At start each component compares its own mark with the record:

| State | Meaning | Effect |
| --- | --- | --- |
| `same` | The record holds this install's mark. | Normal. |
| `copy` | The record holds another mark, or none. This is a restored copy, or a live install that lost its mark Secret. | API tokens and sessions that another install issued are refused (`issued by another install (restored copy)`, counted in `koinon_auth_quarantined_total`). The release step still runs once. |
| `unknown` | No record yet. | A held start writes a record with no mark, so the install becomes a `copy`. An unheld start (the first upgrade of an existing install) claims it. |

`koinon_install_binding{state}` shows the state. Users sign in again on a copy; their sessions are bound to
the copy. A platform admin can re-enable one refused API token (`RebindToken` in the token API) and the
audit records it as `token.rebind`. Org owners and org admins cannot. Automation against a copy needs its
own tokens.

A **live install that lost its mark Secret** is a `copy` from its next start: it refuses its own tokens and
sessions, runs the release step once (everyone is signed out) and its importer queues its removals as
waiting. Apply the mark backup (step 3 of Back up) to get the old mark back, then restart the Deployments.

## Restore into a new install

To restore into another cluster or namespace, create the namespace and the OpenShell client
certificate and install the same chart version with your values, as in the
[Quickstart](/docs/start/quickstart/#2-install). Then follow the Restore steps above from step 1. Apply the key
backup before the first start, if you can: a new install makes its own key Secret on first start,
and step 3 merges yours into it: the backup's keys are added, the new install's first key stays in the Secret, and the backup's active key becomes active.
The gateway key backup goes with it, but apply it with `restore-gateway-key` after `restore-db`, not before
the first start: the guard refuses a plain `kubectl apply`. On a KMS, use the same wrapping key.

Then decide about the install mark. If the new install **replaces** the old one on the same OpenShell
gateway, stop the old install first (scale its Deployments to zero or uninstall it). Two running
installs with the same mark both own the objects, which is the clash this mark prevents (issue 461). Then
apply the mark backup before step 4 (Start), so the new install owns the sandboxes, providers and
workspaces the old one made. The pods read the mark from the Secret only when they start; a pod that is
already running keeps the mark it had until you restart it.

```sh
kubectl -n koinon apply -f koinon-install-mark-backup.json
```

If you restore a **copy next to the live install** (a drill), do not apply it. The copy keeps the
mark its own chart install made, and then it cannot touch the live install's objects. With the live
mark, the copy would own them and could stop and delete them.

A copy also still points at its source's checkpoint bucket unless you change `checkpoints.s3`. Set
`checkpoints.readOnly: true` on the copy before its first start. Then `koinon-agentd` restores homes from the
bucket and lists its snapshots, but writes no snapshot, applies no retention and deletes no repository, and
the kopia repository is opened read-only. Without it the copy writes into the source's repositories and
prunes them. Leave it `false` on a live install and on a replacement that owns the bucket. The chart's
notes warn when `restoreHold` is true, checkpoints are on and `readOnly` is false. Give the copy its own
public URL and OIDC redirect URL too, so a sign-in does not go to the source. `restore status` prints the
recorded targets.

If nobody can sign in to the restored install, see [Recover admin access](/docs/operate/recover-admin-access/).

For a restore into a fresh namespace with its own OpenShell gateway, the chart has a preset,
`values-restore.yaml`: it sets `restoreHold: true` and a gateway ID of its own (`koinon-restore`). Pass it first
and your own values second, and give the new gateway's `openshell.address` and client TLS Secret, never the
source's: two installs on one gateway own each other's objects. Release it with `helm upgrade <release> <chart> --version <installed-version> -n <namespace> --reuse-values --set restoreHold=false --wait`.

Use the same `postgres.mode` as the install the dump came from; a `cnpg` install cannot be pointed at
a database restored somewhere else.

### Two installs on one OpenShell gateway

A restored copy that runs next to the live install on the same gateway computes the same sandbox,
provider and workspace names, because the org and agent IDs are the same. Every OpenShell object Koinon
makes carries an install mark: a hash of a random token in the Secret `koinon-install-mark`, which the
chart's hook Job creates once. The token is not in Postgres, so a restored database does not bring it:
the copy gets its own, whatever its namespace is called and on whatever cluster it runs. A Koinon
install does not adopt, stop, change, exec in or delete an object that has another install's mark. The
reconcile of that agent fails with "owned by another install", the agent's row goes to `error` (so
`koinon-agentd` fails its runs and does not run them in the other install's sandbox), and the live
install is not touched. The copy cannot run those agents on that gateway: give it its own gateway for a
drill that needs running sandboxes.

The Secret outlives `helm uninstall` and upgrades. If it is lost (the namespace is deleted), the install
no longer owns its objects. To take them back, apply the mark you backed up (step 3 of Back up), or
create `koinon-install-mark` again with the old `token`
(`installMark.existingSecret` names a Secret you manage), or delete the install's sandboxes, providers
and workspaces on the gateway so that the reconciler makes them again with the new mark.

Objects made before this mark existed have none, and an unmarked object is open to a second install:
the copy cannot tell it from its own, and can claim, stop or delete it. The live install marks them
over several passes after the upgrade (see [Upgrading](/docs/operate/upgrading/#upgrading-to-install-marked-openshell-objects-issue-461)):
a sandbox is recreated with the mark only when no run holds the agent and within the per-pass recreate
cap, and a provider that a sandbox still attaches is remade only on the pass after that sandbox is gone.
One pass is therefore not enough.

Run a copy on the same gateway only when **every sandbox, provider and provider profile of the live
install carries the mark**. Check it on the live install's reconciler metrics
([Metrics](/docs/operate/metrics/)):

```promql
koinon_openshell_unmarked_objects
koinon_openshell_unmarked_objects_stale
```

The condition is that the first gauge is 0 for each of `kind="sandbox"`, `"provider"` and `"profile"` **and**
the second is 0. A stale value of 1 means the last count of the gateway failed (or none has run yet), so the
zeros may be old. The count runs at most once per resync interval, so after a change wait for one interval before you read it. The count lists the gateway, so it also covers agents that a pass held back or failed
on, and archived (`retained`) sandboxes. The reconciler claims a retained sandbox only when it recreates it,
and an archived agent is not reconciled. Archiving is one way: an archived agent does not come back, so its retained sandbox stays unclaimed.
If you need the second gauge at 0 as well, copy out the home you still need, then delete that sandbox on the
gateway: its home volume is gone with it. If the gauge is not 0, wait: runs that hold an agent finish, and the next passes recreate those sandboxes. To go faster,
raise `reconciler.maxRecreatesPerPass` (default 4) with a `helm upgrade`, or end the runs that hold
the agents. Do not delete the sandboxes on the gateway by hand to speed it up: the reconciler recreates
them, but only on a pass when no run holds the agent, and the home volume is replaced.

### Find the unmarked objects

List the OpenShell objects this install does not own yet, and why. From the reconciler pod:

```bash
kubectl --context <ctx> -n <ns> exec deploy/<release>-reconciler -- koinon-reconciler unmarked list
```

Add `--json` for scripts. Each line is workspace, kind, name and reason. The command only reads, and it
never lists an object that carries another install's mark.

| Reason | Meaning | What to do |
|---|---|---|
| `pending-claim` | An active agent's object, or the profile of a configured harness. The next reconcile claims it. | Nothing; wait for the reconcile. |
| `draft-agent` | A draft agent's object, or a harness profile only draft and archived agents use, that the reconciler claims on its next pass. | Nothing, unless it is still listed after a pass. Then one of these holds: the agent's key Secret no longer matches its recorded key, or the agent has no key; the harness is not rendered by this install; or ownership is off (no install mark, so `koinon_openshell_unmarked_objects_stale` reads 1). Fix that cause, or activate or archive the agent. |
| `archived-agent` | A harness profile only archived agents use (the org pass marks it), or an archived agent's object that its cleanup removes. | Nothing; archiving keeps the org's data. |
| `waits-for-agent` | The reconciler cannot claim it while the agent keeps its status: a draft agent's sandbox in any state other than pending or deleted, with the providers and the GitHub profile it attaches (claimed when the agent is activated; when it is archived, the sandbox is removed, or kept as a retained sandbox under the `retain` home policy), and an archived agent's retained sandbox (nothing claims it: an archived agent stays archived). | Activate or archive the draft agent. For the archived agent, copy out the home you still need, then delete its retained sandbox by hand. |
| `org-not-in-db` | In a workspace that no org of this database owns (a deleted org counts). Nothing of this install claims it. On a gateway shared with another install, the line can belong to that install, which has not claimed its objects yet (its workspace carries no mark yet). | Delete it by hand (below), but not on a shared gateway before you check with the other install; it lists the object under one of its own reasons. |
| `not-reconciler-made` | Not made by the reconciler, or this database has no record of it. Nothing claims it. | Check who made it; delete it only if you are sure it is yours. |

The `pending-claim`, `draft-agent` and `archived-agent` lines clear within a few passes. The
`org-not-in-db` and `not-reconciler-made` lines do not clear by themselves, so they keep
`koinon_openshell_unmarked_objects` above 0. The `waits-for-agent` lines are counted apart, in
`koinon_openshell_unmarked_objects_waiting_for_agent{kind}`, and do not block: 0 in the first gauge means
no object without a known owner is left.

A restored copy of the same database sees those agents in the same status and does not claim their
objects either. Do not activate agents on the copy. Take the drill's backup only after
`koinon_openshell_unmarked_objects` reads 0 for every kind and `koinon_openshell_unmarked_objects_stale`
reads 0. Do not return an agent to draft or archive it on the live install until the drill is over. An
agent that was active in the backup and is draft or archived on the live install is hidden as
`waits-for-agent` here, but the copy sees it active and recreates its sandbox, which deletes the live
home volume. If that happens, keep the copy held (a held reconciler converges no sandbox) and take the
backup again once the gauges read 0.

To delete an `org-not-in-db` object on the gateway, go in this order: sandbox, providers, profiles, then
the workspace. OpenShell refuses to delete a profile that a provider still uses, or a workspace that
still holds objects. There is no `--delete-orphans` yet.

## What to automate, and what is not covered

An automated job runs the same commands on a schedule: a `pg_dump --format=custom`, a `keys export` and
the gateway key export taken together, stored away from the cluster, with the fingerprint check after each. A CNPG
`ScheduledBackup` or your provider's snapshots are the equivalent for the database alone; they still
need the key backup beside them.

Not covered here: the checkpoint bucket's own durability (use your storage provider's versioning or
replication), and a standalone database mode, which has its own backup set
([ADR 0076](https://github.com/stateracloud/koinon/blob/main/docs/adr/0076-database-modes.md)).
Koinon runs an automated restore drill before each release candidate
([ADR 0109](https://github.com/stateracloud/koinon/blob/main/docs/adr/0109-automated-restore-drill.md)). It
seeds a source install, backs up and restores with the blocks on this page into a fresh namespace with its own
gateway, runs the held checks (nothing fires, no run is claimed, `keys verify` passes, the marks differ),
releases it and runs the released checks. It records the restore time (RTO) and the data lost (RPO), and
([ADR 0085](https://github.com/stateracloud/koinon/blob/main/docs/adr/0085-upgrade-compatibility-and-recovery-policy.md))
sets no target for either yet.
