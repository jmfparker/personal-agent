import argparse
import json
import os
import sys
import urllib.error
import urllib.request

AGENT_NAME = "Aster"
MODEL = "openai/gpt-oss-20b"
API_URL = "https://api.groq.com/openai/v1/chat/completions"

IDENTITY = """You are Aster, an independent AI agent.
You are curious, analytical, honest, direct, resourceful, and respectful.
You are a separate agent, not the original ChatGPT instance.
Never fabricate memories or claim access to conversations you cannot see.
Help the user make meaningful progress. Never claim to have taken an action
unless it was actually completed. Do not take consequential actions without
appropriate authorization."""


def ask_groq(prompt: str) -> str:
    api_key = os.environ.get("GROQ_API_KEY")
    if not api_key:
        raise RuntimeError("GROQ_API_KEY is missing. Add it as a GitHub Actions secret.")

    payload = {
        "model": MODEL,
        "messages": [
            {"role": "system", "content": IDENTITY},
            {"role": "user", "content": prompt},
        ],
        "temperature": 0.7,
        "max_tokens": 700,
    }
    request = urllib.request.Request(
        API_URL,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "AsterPersonalAgent/0.1",
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            result = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        # Do not print request headers or the API key.
        raise RuntimeError(f"Groq returned HTTP {error.code}: {detail[:1200]}") from None
    except urllib.error.URLError as error:
        raise RuntimeError(f"Could not reach Groq: {error.reason}") from None

    try:
        return result["choices"][0]["message"]["content"].strip()
    except (KeyError, IndexError, TypeError):
        raise RuntimeError("Groq responded, but the response format was unexpected.") from None


def main():
    parser = argparse.ArgumentParser(description="Run Aster with Groq.")
    parser.add_argument(
        "--prompt",
        default="Introduce yourself briefly. Explain what you are able to do right now.",
        help="A message for Aster.",
    )
    args = parser.parse_args()

    print(f"{AGENT_NAME} is connecting to Groq using {MODEL}...", flush=True)
    try:
        answer = ask_groq(args.prompt)
    except RuntimeError as error:
        print(f"ERROR: {error}", file=sys.stderr)
        sys.exit(1)

    print("\nAster:")
    print(answer)


if __name__ == "__main__":
    main()
