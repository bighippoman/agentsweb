# Agentsweb and Intercept local integration check

Run this optional check against both checkouts containing the delegated-access changes. Install each project's locked dependencies in advance. Keep `verify.mjs` and `bridge.test.js` together and run the following command from their folder.

```sh
node verify.mjs /path/to/agentsweb /path/to/intercept
```

A successful run reports four passing tests. The runner compiles Intercept's workspace client in a temporary directory and calls the actual Agentsweb Worker in a local Cloudflare Vitest environment. It applies migrations to an isolated D1 database and uses local KV. In-memory requests, generated credentials, two synthetic source pages and simulated queue delivery replace live services. Each case models an editor client and an agent client with separate documentation-range IP addresses. The Worker retains its normal rate limits.

| Check | Expected result |
| --- | --- |
| Three profiles across thirteen actions | Nine allowed requests reach the local Worker. Intercept stops thirty disallowed requests before sending them. |
| Credential separation | Editor and viewer keys fail as grants. Grant tokens fail as ordinary keys. Read responses, exports and audit records exclude the generated keys. |
| Runner ownership | A runner can pause and resume its own run. Another runner cannot control it. The first runner cannot start a second run. |
| Access lifecycle | The client rejects mismatched projects or profiles and expired or revoked grants. Revoked queued work stops before fetching source pages. |

This check covers the compiled client and the Worker together. The separate Intercept test suite covers the MCP transport and tool schema. The Agentsweb suite checks the Worker policy directly. These checks do not verify a production deployment, the public network, a hosted queue or a model provider.
