# Cache

This chapter describes the Python/Vue release stack. See the [Go and React architecture](../ARCHITECTURE.md#go-process-and-service-ownership) for the implementation on the rewrite branch.

PostgreSQL and the applied resource model remain authoritative. [SharedCache](../../app/server/src/mp_crm/core/cache/shared.py) bounds cache I/O and treats backend errors and timeouts as misses for reads. The Redis implementation is a replaceable adapter. Business record access still goes through authorized database queries.

The Redis adapter uses redis-py to configure its blocking pool from the endpoint
URL. Application validation limits endpoints to TCP or TLS and rejects query
options and fragments. The adapter preserves literal hostnames and rejects a
nonempty database path that redis-py cannot parse. Pool limits, deadlines, retry
behavior and binary responses are controlled by the application.

A [cache key](../../app/server/src/mp_crm/core/cache/key.py) carries deployment namespace, consumer namespace, identity and authoritative revision. Consumer revisions prevent stale values from being mistaken for current data. Old entries expire by TTL. Prepared metadata, policy inputs, access plans and session state use explicit snapshot codecs and revision proofs.

Changes to a cached model should update the authoritative revision and prove that consumers reject incompatible snapshots. See [cache publication tests](../../app/server/tests/test_cache_publication.py) and [runtime proof tests](../../app/server/tests/test_runtime_cache_proof_postgres.py).

The revision observer has independent bounded connection acquisition,
SQL sampling and fresh-sample waiting budgets. Revision freshness is
measured from the beginning of the SQL sample, not from connection
checkout. Waiting for the observer never authorizes expired revision
proofs; consumers fail closed when no fresh sample is available.

During initial authentication publication, the observer can recover from a
failed sample within the existing fresh-sample budget. Requests keep the
ordinary fail-closed behavior.

Publication refresh owners stop accepting work as soon as shutdown begins.
An active refresh has a brief window to finish and release its connection;
shutdown then cancels and joins any remaining work before closing the pool.
