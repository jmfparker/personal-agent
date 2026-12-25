# Aster

Aster is an independent AI assistant powered by Groq. The repository contains:
- `agent.py`: command-line test runner used by GitHub Actions.
- `worker.js`: password-protected mobile chat application for Cloudflare Workers.
- `wrangler.jsonc`: Cloudflare deployment configuration.

## Deploy the free mobile chat

1. Create a free Cloudflare account: https://dash.cloudflare.com/sign-up
2. In Cloudflare, open **Workers & Pages** and choose **Create application**.
3. Choose **GitHub** as the source, authorize Cloudflare's GitHub app, and select `jmfparker/personal-agent`.
4. Use `main` as the production branch. The repository's `wrangler.jsonc` configures the Worker name as `aster-chat` and entry point as `worker.js`. Leave the deploy command as `npx wrangler deploy`, then save and deploy.
5. After deployment, open the Worker named `aster-chat`, then go to **Settings > Variables and Secrets**. Add these as runtime secrets:
   - `GROQ_API_KEY`: your Groq API key. GitHub will not show you the saved secret value; copy the key again from the Groq console.
   - `ASTER_ACCESS_PASSWORD`: create a separate, long random password (at least 24 characters). Do not use your GitHub or Groq password.
6. Save the secrets and redeploy if prompted. Open the Worker's `workers.dev` URL on your iPhone. You can use Safari's Share menu and **Add to Home Screen** for an app-like shortcut.

Cloudflare Workers Builds deploys new commits to the connected Worker automatically. Do not add runtime secrets as build-time variables; they belong under the Worker's runtime **Variables and Secrets** settings.

## Security and current limitations

This repository is public, so never commit API keys, access passwords, private chat logs, or personal memory files. The Worker keeps secrets server-side. The chat transcript is currently stored in this browser's local storage on that device; it is not yet synced to a database or shared across devices. The access password is held in session storage for the current browser session.

The chat endpoint is password-protected, but this first version does not yet have account management, per-user rate limits, or a persistent server-side memory database. Avoid highly sensitive information until those safeguards are added.

Cloudflare Workers Free currently includes up to 100,000 requests per day, subject to its other free-tier limits. Groq's free API tier also has model-specific limits. No paid plan is required for this setup.


## Independent runtime architecture

Aster's request path is organized into focused components:

- **Retrieval:** public-web lookup, with successful search results cached in KV for 15 minutes to avoid repeat fetches.
- **Context and memory:** loads the saved conversation and durable profile from KV, then assembles the model context.
- **Reasoning and response:** sends the assembled request to Groq and formats the returned answer.
- **Task planning:** converts a saved task into ordered steps; checking steps remains user-controlled.
- **Resilience layer (`runtime.js`):** centralizes Groq requests, transient-error handling, bounded exponential back-off, metrics, and reusable KV caching.
- **Persistence:** saves chat, memory, tasks, briefings, cache entries, and operational counters in the existing KV namespace.

### Rate limits and retries

The runtime retries transient network failures and HTTP 408, 409, 425, 429, 500, 502, 503, and 504 responses. Back-off starts at 500 ms and doubles, with a maximum of three attempts and a five-second automatic wait ceiling. If Groq indicates that its quota will reset later than that ceiling, Aster returns the rate-limit response immediately rather than repeatedly spending requests against an exhausted quota. This is deliberate: retrying a daily quota exhaustion cannot create more quota.

### Monitoring

The password-protected `GET /metrics` endpoint reports today's upstream Groq attempt count, successes, errors, rate-limit responses, retries, average latency, and the latest 100 sanitized events. Metrics contain no prompts, chat content, passwords, or API keys. Daily aggregates are retained for 14 days; event samples for 7 days. KV is eventually consistent, so counters are operational estimates under simultaneous high concurrency, not billing-grade totals.

### Tests

Run the no-key local test suite with:

```sh
node --test runtime.test.js
```

GitHub Actions runs these tests on every push, alongside syntax checks. The tests simulate transient 429 recovery, a long quota reset, server errors, permanent client errors, and cache hits. They do not consume Groq quota.

### Operating guidelines

1. Cache repeatable retrieval results; do not cache private chat completions by default.
2. Keep prompts and completion limits focused, and avoid unnecessary memory-consolidation calls.
3. Treat long Groq quota resets as a pause condition, not a reason to hammer the API.
4. Inspect `/metrics` periodically and reduce request frequency when 429s or latency rise.
5. Keep external side effects behind explicit user approval. Planning and research can run independently; sending, purchasing, deleting, or changing external accounts cannot.
6. Aster runs within Cloudflare's request lifecycle and free-tier limits. This is not an always-on background computer; scheduled work must use Cloudflare Cron Triggers and stay within their runtime quotas.


## Aster Dev Lab

The password-protected `/dev` page provides controlled development tools:

- **Python execution:** dispatches scripts to a temporary GitHub Actions runner. Python runs in a Docker container with no network, no production secrets, a read-only root filesystem, a 512 MB memory cap, one CPU, a 64-process cap, and a 25-second timeout. The fixed image includes Python 3.12, NumPy, and pandas. Output is returned to Aster through a one-time callback token.
- **Self-improvement proposals:** Aster can read approved source modules and create a separate pull request. For the large `worker.js`, it makes a targeted exact-match patch around a named function or symbol rather than asking the model to rewrite the entire file.
- **Verification:** pull requests trigger the syntax checks and test suite. Aster's merge endpoint refuses to merge unless every reported check has completed successfully.
- **Deployment:** merging a reviewed self-improvement pull request updates `main`, which triggers the normal Cloudflare deployment workflow. The Dev Lab asks for explicit confirmation before merging.
- **Rollback:** the rollback workflow creates a Git revert commit for a selected single-parent production commit and redeploys the reverted source. It preserves Git history and refuses commits that are not ancestors of `main`.

Python code is untrusted even when generated by Aster. It receives no secrets and runs without network access in an ephemeral container. Only NumPy and pandas are installed; package installation and arbitrary network access are deliberately disabled. Python execution is rate-limited by Aster to three jobs per hour. The runner is a GitHub Actions job and may take a minute or two to start.

Self-modification is intentionally review-first: code proposals do not affect production until CI passes and the owner confirms the merge. Rollback is a separate, explicit action. The Dev Lab requires the existing `GITHUB_TOKEN` Worker secret to have Actions, Contents, Pull Requests, and Checks permissions for this repository.
