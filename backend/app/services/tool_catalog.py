"""Expose actual MCP schemas, loading larger tool catalogs on demand."""

import json
import re

DISCOVER = "discover_environment_tools"
DISCOVERY_SCHEMA = {"type": "function", "function": {
    "name": DISCOVER,
    "description": "Find tools in the current task environment and load their exact schemas for use on the next turn. Use exact names or a short search query.",
    "parameters": {"type": "object", "properties": {
        "names": {"type": "array", "items": {"type": "string"}, "maxItems": 8},
        "query": {"type": "string"},
    }, "additionalProperties": False},
}}


async def list_all_tools(session):
    tools, seen = [], set()
    cursor = None
    while True:
        page = await session.list_tools(cursor=cursor)
        tools.extend(page.tools)
        cursor = page.nextCursor
        if not cursor:
            return tools
        if cursor in seen:
            raise ValueError("MCP server repeated its tool-list cursor")
        seen.add(cursor)


class ToolCatalog:
    def __init__(self, available, guidance: dict[str, str]):
        self.output_schemas = {tool.name: getattr(tool, 'outputSchema', None) for tool in available}
        self.schemas = {tool.name: {"type": "function", "function": {
            "name": tool.name, "description": guidance.get(tool.name, "") + (tool.description or ""),
            "parameters": tool.inputSchema,
        }} for tool in available}
        self.lazy = len(json.dumps(list(self.schemas.values()))) > 24000
        # The environment determines the tool set, independently of user input.
        self.active = sorted(self.schemas)[:6] if self.lazy else list(self.schemas)

    def search(self, query: str, limit: int = 8) -> list[str]:
        tokens = set(re.findall(r"[a-z0-9]+", query.lower()))
        def score(name):
            description = self.schemas[name]["function"]["description"].lower()
            words = set(re.findall(r"[a-z0-9]+", name.lower() + " " + description))
            return len(tokens & words) + 3 * len(tokens & set(name.lower().split("_")))
        return sorted(self.schemas, key=lambda name: (-score(name), name))[:limit]

    def summary(self) -> str:
        return "\n".join(name + ": " + schema["function"]["description"].replace("\n", " ")[:140]
                         for name, schema in self.schemas.items())

    @property
    def tools(self) -> list[dict]:
        return ([DISCOVERY_SCHEMA] if self.lazy else []) + [self.schemas[name] for name in self.active]

    def discover(self, arguments: dict) -> dict:
        names = arguments.get("names")
        if names is None:
            if not isinstance(arguments.get("query"), str) or not arguments["query"].strip():
                raise ValueError("Provide tool names or a search query")
            names = self.search(arguments["query"])
        if not isinstance(names, list) or not 1 <= len(names) <= 8 or any(not isinstance(n, str) or n not in self.schemas for n in names):
            raise ValueError("Provide one to eight known tool names from this environment's catalog")
        self.active = list(dict.fromkeys(names))
        return {"isError": False, "content": [{"type": "text", "text": json.dumps({
            "loadedTools": self.active, "schemas": [self.schemas[name]["function"] for name in self.active],
        }, ensure_ascii=False)}]}

    def permits(self, name: str) -> bool:
        return name in self.active
