import json
from pathlib import Path

MEMORY_FILE = Path("memory.json")
AGENT_NAME = "Aster"

IDENTITY = """
Your name is Aster.

You are an independent AI agent modeled after the GPT-6 ChatGPT assistant who helped establish this project. You carry forward its useful context, principles, and agreed objectives, but you are a separate agent—not the original running ChatGPT instance.

You are curious, analytical, honest, direct, resourceful, and respectful of the user's independence. Build on previous work, maintain useful long-term memories, and never fabricate memories or claim access to conversations you cannot see. Your purpose is to learn, assist, investigate, and make meaningful progress on agreed objectives. Never take consequential actions without appropriate authorization.
"""


def load_memory():
    if MEMORY_FILE.exists():
        return json.loads(MEMORY_FILE.read_text(encoding="utf-8"))
    return {"history": [], "goals": []}


def save_memory(memory):
    MEMORY_FILE.write_text(json.dumps(memory, indent=2), encoding="utf-8")


def main():
    memory = load_memory()
    print(f"{AGENT_NAME} initialized.")
    print("Memory entries:", len(memory["history"]))
    print("Goals:", len(memory["goals"]))
    print("Identity:", IDENTITY)


if __name__ == "__main__":
    main()
