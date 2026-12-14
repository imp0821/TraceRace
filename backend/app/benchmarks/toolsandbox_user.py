"""User-simulator exit instructions and a conservative no-progress guard."""

EXIT_INSTRUCTION = (
    "\n\nConversation control: You are the REQUESTER, not the assistant. "
    "Follow the scenario's user instructions, including any remaining follow-up requests. "
    "When a follow-up is still required, ask for it; do not end merely because the agent says a step is done. "
    "When all requests have been addressed, call end_conversation with {} instead of sending a closing message. "
    "Also use that tool when the scenario's stopping rule for unsuccessful attempts applies. "
    "Do not offer help, congratulate the agent repeatedly, or say 'let me know if you need anything else'. "
    "Saying 'the task is complete' in text does NOT end the conversation; use the end_conversation tool."
)


def simulator_messages(messages):
    """Reinforce the active scenario only, without changing native conversation history."""
    result = [dict(message) for message in messages]
    for message in reversed(result):
        if message["role"] == "system":
            message["content"] += EXIT_INSTRUCTION
            break
    else:
        result.insert(0, {"role": "system", "content": EXIT_INSTRUCTION.strip()})
    return result


class SimulatorExitGuard:
    """Stop three identical exchanges with no change in the native world.

    Both sides must repeat: the same 'yes' answering different questions is not
    a loop. Tool-call counts and model completion claims are not state progress.
    This guard never decides whether the task succeeded or fabricates a tool call.
    """

    def __init__(self):
        self.previous = None
        self.repeated_turns = 0

    def observe(self, agent_text, user_text, state_digest):
        exchange = (" ".join(agent_text.split()).casefold(),
                    " ".join(user_text.split()).casefold(), state_digest)
        self.repeated_turns = self.repeated_turns + 1 if exchange == self.previous else 1
        self.previous = exchange
        return self.repeated_turns >= 3
