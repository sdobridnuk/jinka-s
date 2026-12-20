<!-- SPDX-License-Identifier: MIT -->
# AI Teams connection profiles

Set `JINKA_AI_TEAM_PROFILES` to an absolute path to a user-owned JSON file. Restart the Controller after changing the path. Updates to the file are reflected in subsequent AI Teams snapshots. Use `config/ai-team-connections.schema.json` for the file format and `config/ai-team-connections.example.json` for synthetic records. Profile IDs must be unique across the local catalog and the runtime configuration.

AI Teams displays the CLI and adapter revisions, model, route, declared capabilities, separate Supervisor and Worker ratings, advisory budget, observed performance and schedule. A missing, stale or undersampled score appears as `N/A`. The catalog displays one current revision of each profile. Rating records belong to one role, mode, profile revision, model revision, task group and cohort.

`DIRECT` describes official CLI authentication. `PROXY` describes an approved compatible endpoint with its own credential reference. Store only opaque references such as `endpoint:example`, `secret:example` or `env:EXAMPLE_PROVIDER_KEY`. The external integration resolves their values. Reusing the same key reference across different routes is rejected. Compatibility is tied to a profile digest, exact CLI version, adapter revision and protocol. Configuration receipts are distinct from LIVE results.

The eight configuration fixtures cover both modes for Codex CLI, Claude Code, DeepSeek Harness and OpenCode. The fixture versions and models are test inputs. See the supported adapter mechanisms in the official provider documentation. [Codex configuration](https://developers.openai.com/codex/config-reference) · [Claude Code gateways](https://code.claude.com/docs/en/llm-gateway) · [DeepSeek Harness provider configuration](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md) · [OpenCode provider configuration](https://opencode.ai/docs/providers)

Catalog records are advisory and read-only in AI Teams. Spending and execution authorization remain in the external control plane. Before dispatching, an adapter must verify the exact selected profile, the external grant, roles, task group, capabilities, schedule, duration, capacity and durable attempt state. An unresolved attempt stays bound to its original route. The existing product execution policy still applies to every route.

## Windows Codex stage admission

When the catalog is configured, the Windows V2 model broker also requires the signed stage grant to carry a `ConnectionCatalog` record with `ProfileSHA256`, `GrantPolicyRef`, `TaskGroup` and `RequiredCapabilities`. The stage grant issuer supplies the task scope. The local profile must match the signed connection ID, profile revision, CLI version, model and transport. The Windows adapter revision for this contract is 1. The host checks the installed CLI's reported version before launch.

For official login the catalog profile uses `DIRECT`, `OFFICIAL_LOGIN` and `OPENAI_RESPONSES`. For a gateway the profile uses `PROXY`, `PROXY_API_KEY` and `OPENAI_RESPONSES`. Its endpoint reference is `endpoint:<signed connection ID>` and its credential reference is `env:<signed credential name>`. The protected host route still supplies the actual endpoint. Only the exact named credential is eligible. Schedule, limits and previous attempts are checked before a new provider stage. A started stage keeps its verified profile pin through contained release. Independent TEST remains local.
