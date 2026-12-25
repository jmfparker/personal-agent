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
