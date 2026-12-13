# PostgreSQL and Redis process smoke test

From the repository root, run the following with Python 3, Docker, and local images `golang:1.25`, `postgres:14-alpine` and `redis:7-alpine`.

```sh
python3 apps/goapi/verify/pg/smoke.py
```

The default command compiles the current Go service in a disposable container. Building requires access to its Go modules. To test an existing Linux executable built for your Docker platform, run

```sh
python3 apps/goapi/verify/pg/smoke.py --linux-bin /path/to/goapi
```

To test a macOS or other host-native executable, run

```sh
python3 apps/goapi/verify/pg/smoke.py --native-bin /path/to/bsb-api
```

Each run creates a dedicated Docker network, fresh PostgreSQL and Redis instances backed by tmpfs, and separate primary and mirror processes. The test generates credentials and `config.json` files. Containerized services mount the SQL schemas read-only and run HTTP probes inside the containers. Native processes use temporary schema copies, connect to databases through randomly assigned loopback ports, and receive HTTP probes from the host’s `curl`.

The test checks readiness, role, a primary username write, the Redis lock and HTTP 429 on a second write, the public username read, and the private PostgreSQL audit record. The mirror uses the same database to check read visibility and HTTP 405 write rejection. Replication is outside the scope of this test. A failure exits nonzero. Containers, their volumes, the network and generated configs are removed on exit.
