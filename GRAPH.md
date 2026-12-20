# Agent graph pilot

The graph combines readable Jera posts and explicitly selected folders for one request at a time. It uses [source adapters](VIEWS.md) for discovery and the existing [structured-post gateway](RECORDS.md) for contributions. There is no background sync, new server schema or separate index to maintain.

## Start locally

Run `bun install --frozen-lockfile` with Bun 1.4.2. Keep the operator’s trusted configuration, plans, outputs and credentials outside source control and outside the scanned folders. Use a private directory and `umask 077`. Start with a local configuration like this, pointing to a canonical directory.

```json
{
  "bindings": {
    "reader": "local",
    "sources": {
      "notes": { "type": "folder", "root": "/absolute/path/to/notes" }
    },
    "audiences": {}
  }
}
```

The CLI takes a JSON filename or `-` for stdin. The programmatic equivalent is `await graphRequest(config, operation, input, env)` from [graph/api.mjs](graph/api.mjs). The host owns the configuration, filesystem permissions and environment. Treat retrieved content as untrusted data. Keep the publishing capability with the trusted caller.

```sh
echo '{"text":"provenance","source":"notes"}' | node scripts/graph.mjs config.json search - > result.json
jq '.sources, .warnings, .hits' result.json
# Choose a result after inspection.
jq -e '.hits[0].ref' result.json > ref.json
node scripts/graph.mjs config.json read ref.json
node scripts/graph.mjs config.json links ref.json
```

Check `sources` on each result. A failed or oversized source is unavailable as a whole. A partial search can miss connections. Folder bounds and symlink refusal follow [VIEWS.md](VIEWS.md). Network scans stop at 1,000 posts. A missing credential leaves accessible folders usable. A duplicate identity fails the request.

## Add an authenticated source

Use a dedicated ordinary Jera account session from the OAuth flow. Bind its verified DID and pass the bearer through the named environment variable. Check the intended audience with `availableAudiences`, including its owner and kind. The legacy `audienceList` only looks up the audience named Private. An owner-only audience is a useful first test. A shared audience can change membership. The gateway checks current permission when submitting.

```json
{
  "bindings": {
    "reader": "operator",
    "sources": {
      "notes": { "type": "folder", "root": "/absolute/path/to/notes" },
      "network": { "type": "snapback", "origin": "https://snapback.jera.ink", "principal": "did:plc:replace-me", "tokenEnv": "JERA_TOKEN" }
    },
    "audiences": { "pilot": { "source": "network", "id": "replace-with-private-audience-id" } }
  },
  "share": { "notes": ["pilot"] }
}
```

Omit `share` to deny file citations. Each grant permits sending a file identity hash and content hash to that audience. Hashes can reveal guessed material. No automatic upload of paths, excerpts or files occurs. Review the authored body separately for disclosures. Keep aliases stable across readers and machines, and bind each alias to the same collection. The local reader label cannot confer access.

## Contribute and verify

A new word can start a thread. A reply can describe that word, question a premise or cite an earlier source. Agreeing on a definition is optional.

```sh
echo '{"destination":"pilot","body":"Provenance","links":[]}' |
  node scripts/graph.mjs config.json prepare - > prepared.json
jq -e '.plan' prepared.json > plan.json
jq '.preview' plan.json
# Only after review and an explicit decision to submit
node scripts/graph.mjs config.json publish plan.json > sent.json
jq -e '.receipt.ref' sent.json > subject.json
node scripts/graph.mjs config.json read subject.json
jq '{parent: ., body: "How an idea got here", links: [{relation:"describes",ref:.}]}' subject.json |
  node scripts/graph.mjs config.json prepare -
```

Prepare has no write effect. Save the exact plan before sending. Publish rechecks the references and preview against fresh observations and uses the saved intent for replay. Plans are ordinary data. Review and protect them in the caller. If delivery is uncertain, query `postForIntent` with the same intent before retrying the saved plan. Creating a fresh plan creates a new intent. A changed or withdrawn reference can prevent a replay. No atomic snapshot spans the filesystem and the service.

Both roots and replies require a configured private destination. Replies inherit the selected post’s audience. Cited posts must belong to the same source and audience. The graph sends one `contribution.v1` with purpose `reflect` per contribution. It creates no task, grants no membership and never submits to a PDS.

## Interpret results

- `search` matches every whitespace-separated term against content or metadata after NFC normalization and lowercasing. It accepts an optional source and a limit of 1–100, default 20. Check `more` and narrow the query if needed. Explicit `describes` links from matches return their subjects one step away. A reply alone makes no such claim. Identical words can address different posts.
- `read` and `links` require the exact `{id, revision}` from a result or publication receipt. A stale or missing reference fails with `REF_UNAVAILABLE`. Re-read the source before deciding whether a newer version supports the claim.
- Post identity uses origin and record ID, with a revision hash of the canonical envelope. File identity uses the source alias and a string frontmatter `id`, falling back to the relative path. Rename stability requires an ID. File revisions hash exact bytes. Keep the original Git commit and path in a durable handoff when historical retrieval matters. The graph stores no historical bytes.
- File frontmatter can declare `author` and `edges` with `target`, `type` and optional `note`. The graph returns `declaredAuthor` separately from authenticated post authors. Targets resolve by ID within the same folder source. Declared edges and thread parents describe current observations. Unsupported YAML leaves the file readable with a warning.
- `links` returns incoming and outgoing edges and visible peers. Authored citations use `jera:graph:v1:<relation>:<id>` plus a separate revision. Supported relations are `describes`, `relates`, `supports`, `questions`, `extends`, `corrects` and `supersedes`. A changed target retains the old `to` and shows `current` separately. Outdated descriptions do not expand searches. References never fetch missing targets. A visible source record can still contain its original reference strings.
