# Aster

Aster is an independent AI assistant powered by Groq. The repository contains:
- `agent.py`: command-line test runner used by GitHub Actions.
- `worker.js`: private chat application for Cloudflare Workers.

## Free mobile chat setup

1. Create a free Cloudflare account at https://dash.cloudflare.com/sign-up.
2. Open **Workers & Pages** and create a Worker named `aster-chat`.
3. Choose **Edit code**, replace the starter code with the complete contents of `worker.js`, then deploy.
4. Open the Worker **Settings > Variables and Secrets** and add these two secrets:
   - `GROQ_API_KEY`: the Groq API key already stored in GitHub.
   - `ASTER_ACCESS_PASSWORD`: create a separate, long random password (at least 24 characters). Do not use your GitHub or Groq password.
5. Save and redeploy if Cloudflare asks.
6. Open the Worker URL on your iPhone. Add it to your Home Screen if you want an app-like shortcut.

The Worker keeps both secrets server-side. The chat transcript is currently stored in the browser's local storage on that device; it is not yet synced to a database or shared across devices. The access password is held in session storage for the current browser session.

## Security

This repository is public, so never commit API keys, access passwords, private chat logs, or personal memory files. Do not use this first version for highly sensitive information. The chat endpoint is password-protected, but it does not yet have account management, per-user rate limits, or a persistent server-side memory database.

Cloudflare Workers Free has usage limits. Groq's free API tier also has model-specific limits. No paid plan is required for this setup.
