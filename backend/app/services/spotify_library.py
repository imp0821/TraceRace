"""Read a user's Spotify libraries through the authenticated AppWorld APIs."""

import asyncio

from mcp.types import Tool

from app.services.appworld import unpack_result
from app.speculative import finish_tool_call


LIBRARY_QUERY = "spotify__rank_library_songs"
DEMO_ACTIONS = {"phone__search_contacts", "phone__send_text_message", "spotify__create_playlist",
                "spotify__add_song_to_playlist", "spotify__show_playlist", "spotify__update_playlist",
                "simple_note__create_note"}


class SpotifyLibrary:
    def __init__(self, session, tools, supervisor):
        self.session = session
        self.native = {tool.name: tool for tool in tools}
        self.supervisor = supervisor
        self.tokens = {}

    def tools(self, demo):
        available = []
        for name, tool in self.native.items():
            if not demo:
                available.append(tool)
            elif name in DEMO_ACTIONS:
                schema = tool.inputSchema
                available.append(tool.model_copy(update={"inputSchema": {**schema,
                    "properties": {k: v for k, v in schema["properties"].items() if k != "access_token"},
                    "required": [k for k in schema.get("required", []) if k != "access_token"]}}))
        available.append(Tool(name=LIBRARY_QUERY,
            description="Rank songs from the current user's own libraries. Reads every page, expands albums and playlists, "
                        "deduplicates song IDs and uses each track's own genre and play count. Returns ranked tracks.",
            inputSchema={"type": "object", "properties": {
                "libraries": {"type": "array", "items": {"enum": ["song", "album", "playlist"]}, "minItems": 1, "uniqueItems": True},
                "genre": {"type": "string"}, "sort_by": {"enum": ["play_count", "title"]},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100}},
                "required": ["libraries", "sort_by", "limit"], "additionalProperties": False},
            outputSchema={"type": "object", "properties": {
                "libraryTrackCounts": {"type": "object", "additionalProperties": {"type": "integer"}},
                "uniqueTracksScanned": {"type": "integer"},
                "tracks": {"type": "array", "items": {"type": "object", "properties": {
                    "song_id": {"type": "integer"}, "title": {"type": "string"},
                    "genre": {"type": "string"}, "play_count": {"type": "integer"}},
                    "required": ["song_id", "title", "genre", "play_count"]}}},
                "required": ["libraryTrackCounts", "uniqueTracksScanned", "tracks"]}))
        return available

    async def read(self, name, arguments):
        output = await finish_tool_call(self.session, name, arguments)
        data, failed = unpack_result(output.model_dump(mode="json", by_alias=True), self.native[name].outputSchema)
        if failed:
            raise ValueError(f"AppWorld could not complete {name}")
        return data

    async def token(self, app):
        if app not in self.tokens:
            accounts = await self.read("supervisor__show_account_passwords", {})
            account = next((a for a in accounts if a["account_name"] == app), None)
            if account is None:
                raise ValueError(f"No {app} account for the current AppWorld user")
            login = await self.read(app + "__login", {
                "username": self.supervisor["phone_number" if app == "phone" else "email"], "password": account["password"]})
            self.tokens[app] = login["access_token"]
        return self.tokens[app]

    async def call(self, name, arguments):
        if name != LIBRARY_QUERY:
            token = await self.token(name.split("__", 1)[0])
            output = await finish_tool_call(self.session, name, {**arguments, "access_token": token})
            return output.model_dump(mode="json", by_alias=True, exclude_none=True)
        token = await self.token("spotify")
        ids = set()
        counts = {}
        for library in arguments["libraries"]:
            library_ids = set()
            page = 0
            seen = set()
            while True:
                rows = await self.read(f"spotify__show_{library}_library", {
                    "access_token": token, "page_index": page, "page_limit": 20})
                row_ids = {row[library + "_id"] for row in rows}
                if seen.intersection(row_ids):
                    raise ValueError("Inconsistent pagination from the Spotify library")
                seen.update(row_ids)
                for row in rows:
                    library_ids.update([row["song_id"]] if library == "song" else row["song_ids"])
                if len(rows) < 20:
                    break
                page += 1
            counts[library] = len(library_ids)
            ids.update(library_ids)
        tracks = []
        ordered = sorted(ids)
        for start in range(0, len(ordered), 8):
            page = await asyncio.gather(*(self.read("spotify__show_song", {"song_id": i}) for i in ordered[start:start + 8]))
            for song in page:
                if not arguments.get("genre") or song["genre"].casefold() == arguments["genre"].casefold():
                    tracks.append({k: song[k] for k in ("song_id", "title", "genre", "play_count")})
        tracks.sort(key=lambda s: ((-s["play_count"] if arguments["sort_by"] == "play_count" else s["title"].casefold()), s["song_id"]))
        return {"structuredContent": {"libraryTrackCounts": counts, "uniqueTracksScanned": len(ids),
                                      "tracks": tracks[:arguments["limit"]]}, "content": []}
