"""In-run undo checkpoints for the isolated Notion task page.

Writes go through a journalled MCP session. Before-images use existing object
IDs, so restoring a checkpoint does not invalidate the student's observations.
Only the reversible subset of the installed MCP server is admitted. Unknown
writes, schema deletion/type conversion and hosted-file replacement are refused
before dispatch. This is not a workspace backup or a cross-run resume format.
"""

import asyncio
from copy import deepcopy
import json
from pathlib import Path
from urllib.parse import quote, unquote
from uuid import UUID, uuid4

import httpx
from mcp.types import CallToolResult, TextContent

from app.checkpoints import CheckpointError, digest, safe_path, write_json


READS = {
    "API-get-user", "API-get-users", "API-get-self", "API-post-search",
    "API-get-block-children", "API-retrieve-a-block", "API-retrieve-a-page",
    "API-retrieve-a-page-property", "API-retrieve-a-database",
    "API-post-database-query", "API-retrieve-a-comment",
}
WRITES = {
    "API-patch-block-children", "API-update-a-block", "API-delete-a-block",
    "API-patch-page", "API-post-page", "API-create-a-database", "API-update-a-database",
}
VALUE_TYPES = {
    "title", "rich_text", "number", "select", "multi_select", "status", "date",
    "people", "files", "checkbox", "url", "email", "phone_number", "relation",
}
BLOCK_FIELDS = {
    **{kind: {"rich_text", "color"} for kind in (
        "paragraph", "bulleted_list_item", "numbered_list_item", "quote", "toggle")},
    **{kind: {"rich_text", "color", "is_toggleable"} for kind in ("heading_1", "heading_2", "heading_3")},
    "to_do": {"rich_text", "checked", "color"},
    "code": {"rich_text", "caption", "language"},
    "callout": {"rich_text", "icon", "color"},
    "equation": {"expression"}, "bookmark": {"url", "caption"},
    "embed": {"url", "caption"}, "table_row": {"cells"},
    "table": {"has_column_header", "has_row_header"},
    "table_of_contents": {"color"},
    **{kind: {"caption", "external", "type", "name"} for kind in ("image", "video", "pdf", "file", "audio")},
}


def notion_id(value):
    try:
        return str(UUID(str(value)))
    except (ValueError, TypeError, AttributeError) as error:
        raise CheckpointError("Expected a Notion object ID") from error


def clean(value):
    """Drop response-only fields; retain IDs in mentions, options and relations."""
    if isinstance(value, list):
        return [clean(v) for v in value]
    if isinstance(value, dict):
        if value.get("type") == "mention" and isinstance(value.get("mention"), dict):
            mention = value["mention"]
            kind = mention.get("type")
            if kind in {"user", "page", "database"}:
                value = {**value, "mention": {"type": kind, kind: {"id": mention[kind]["id"]}}}
        return {k: clean(v) for k, v in value.items() if k not in {"plain_text", "href", "expiry_time"}}
    return value


def hosted_file(value):
    if isinstance(value, dict):
        return value.get("type") in {"file", "file_upload"} or any(hosted_file(v) for v in value.values())
    return isinstance(value, list) and any(hosted_file(v) for v in value)


def restorable(value):
    if hosted_file(value):
        raise CheckpointError("Replacing an existing Notion-hosted file cannot be checkpointed")
    if isinstance(value, list):
        if len(value) > 100:
            raise CheckpointError("This field exceeds Notion's restore request limit")
        for item in value:
            restorable(item)
    elif isinstance(value, dict):
        for item in value.values():
            restorable(item)


def tool_error(result):
    """The installed Notion MCP reports HTTP errors without setting isError."""
    definite = False
    for item in result.content:
        if item.type != "text":
            continue
        try:
            data = json.loads(item.text)
        except (ValueError, TypeError):
            continue
        if isinstance(data, dict) and (data.get("object") == "error" or data.get("status") == "error"
                                      or isinstance(data.get("status"), int) and data["status"] >= 400):
            result.isError = True
            definite = data.get("status") in {400, 401, 403, 404, 405, 413, 429} or data.get("code") in {
                "validation_error", "invalid_json", "invalid_request_url", "invalid_request",
                "unauthorized", "restricted_resource", "object_not_found", "rate_limited", "missing_version"}
    return result, definite


def schema(properties):
    return {unquote(p["id"]): clean({k: v for k, v in p.items() if k != "id"})
            for p in properties.values()}


def private_json(path, value):
    temporary = path.with_name(".tmp-" + uuid4().hex)
    temporary.touch(mode=0o600)
    try:
        write_json(temporary, value)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


class NotionSnapshots:
    def __init__(self, run_dir, *, root_id=None, token=None, session=None, client=None):
        self.root = Path(run_dir) / "snapshots"
        self.journal = Path(run_dir) / "notion-journal"
        self.root_id = notion_id(root_id) if root_id else None
        self.session = session
        self.client = client
        self._owns_client = client is None
        if token is not None and client is None:
            self.client = httpx.AsyncClient(base_url="https://api.notion.com/v1", timeout=40,
                headers={"Authorization": "Bearer " + token, "Notion-Version": "2022-06-28"})
        self.entries = []
        self.lock = asyncio.Lock()
        self.started = False
        self.poisoned = False

    async def close(self):
        if self._owns_client and self.client is not None:
            await self.client.aclose()

    async def request(self, method, path, *, body=None, params=None):
        for attempt in range(5):
            try:
                response = await self.client.request(method, path, json=body, params=params)
            except httpx.HTTPError as error:
                raise CheckpointError("Notion checkpoint API transport failed") from error
            if response.status_code == 429 and attempt < 4:
                try:
                    delay = min(15, max(0.5, float(response.headers.get("Retry-After", "1"))))
                except ValueError:
                    delay = 1
                await asyncio.sleep(delay)
                continue
            if not response.is_success:
                raise CheckpointError(f"Notion checkpoint API returned HTTP {response.status_code}")
            return response.json()
        raise CheckpointError("Notion checkpoint API rate limit did not clear")

    async def pages(self, method, path, body=None):
        result, cursor, seen = [], None, set()
        while True:
            args = {"page_size": 100, **({"start_cursor": cursor} if cursor else {})}
            value = await self.request(method, path, body={**(body or {}), **args} if method == "POST" else None,
                                       params=args if method == "GET" else None)
            if value.get("object") != "list":
                return value
            result.extend(value["results"])
            if not value.get("has_more"):
                return result
            cursor = value.get("next_cursor")
            if not cursor or cursor in seen:
                raise CheckpointError("Notion pagination did not advance")
            seen.add(cursor)

    async def get(self, kind, object_id):
        return await self.request("GET", f"/{kind}s/{notion_id(object_id)}")

    async def scoped(self, kind, object_id):
        value = await self.get(kind, object_id)
        current, seen = value, set()
        for _ in range(100):
            ident = notion_id(current["id"])
            if ident == self.root_id:
                return value
            if ident in seen:
                break
            seen.add(ident)
            parent = current.get("parent", {})
            ptype = parent.get("type")
            if ptype not in {"page_id", "block_id", "database_id"}:
                break
            current = await self.get(ptype.removesuffix("_id"), parent[ptype])
            if current.get("type") == "synced_block" and current["synced_block"].get("synced_from"):
                raise CheckpointError("Writes through synced blocks cannot be checkpointed")
        raise CheckpointError("Notion tool access must stay inside this run's task page")

    async def members(self, listing):
        kind, ident = listing["kind"], listing["id"]
        values = await self.pages("POST", f"/databases/{ident}/query") if kind == "database" else await self.pages(
            "GET", f"/blocks/{ident}/children")
        return [notion_id(v["id"]) for v in values]

    async def property_value(self, page, prop):
        kind = prop["type"]
        value = prop.get(kind)
        if kind in {"relation", "people", "title", "rich_text"}:
            values = await self.pages("GET", f'/pages/{page["id"]}/properties/{quote(unquote(prop["id"]), safe="")}')
            value = [v[kind] for v in values] if isinstance(values, list) else values.get(kind)
        if kind in {"relation", "people"}:
            value = sorted(({"id": v["id"]} for v in value), key=lambda v: v["id"])
        elif kind == "multi_select":
            value = sorted(({"id": v["id"]} for v in value), key=lambda v: v["id"])
        elif kind in {"select", "status"} and value is not None:
            value = {"id": value["id"]}
        return {kind: clean(value)}

    async def project(self, view, obj=None):
        obj = obj or await self.get(view["kind"], view["id"])
        result = {k: clean(obj.get(k)) for k in view["fields"] if k != "properties"}
        for key, fields in view.get("nested", {}).items():
            result[key] = {field: clean(obj[key].get(field)) for field in fields}
        if "properties" in view["fields"]:
            if view["kind"] == "database":
                result["properties"] = schema(obj["properties"])
            else:
                by_id = {unquote(p["id"]): p for p in obj["properties"].values()}
                result["properties"] = {}
                for ident in view["property_ids"]:
                    if ident not in by_id:
                        raise CheckpointError("A checkpointed Notion property disappeared")
                    result["properties"][ident] = await self.property_value(obj, by_id[ident])
        return result

    async def view(self, entry, kind, obj, fields, property_ids=(), nested=None):
        ident = notion_id(obj["id"])
        found = next((v for v in entry["views"] if (v["kind"], v["id"]) == (kind, ident)), None)
        if found:
            found["fields"] = sorted(set(found["fields"]) | set(fields))
            found["property_ids"] = sorted(set(found.get("property_ids", [])) | set(property_ids))
            found["before"] = await self.project(found, obj)
            restorable(found["before"])
            return
        value = {"kind": kind, "id": ident, "fields": sorted(fields), "property_ids": sorted(property_ids)}
        if nested:
            value["nested"] = {key: sorted(fields) for key, fields in nested.items()}
        value["before"] = await self.project(value, obj)
        restorable(value["before"])
        entry["views"].append(value)

    async def database_view(self, entry, ident, fields=("properties",)):
        obj = await self.scoped("database", ident)
        await self.view(entry, "database", obj, fields)
        return obj

    async def relation_targets(self, entry, properties, database=None, page=None):
        """Capture the other end of bidirectional relations before a write."""
        for key, new in properties.items():
            if not isinstance(new, dict) or "relation" not in new:
                continue
            if database is None:  # Schema creation: a dual relation adds a peer column.
                relation = new["relation"]
                if not isinstance(relation, dict) or "database_id" not in relation:
                    raise CheckpointError("Expected a relation database ID")
                await self.database_view(entry, relation["database_id"])
                continue
            prop = self.find_property(database, key)
            if prop["type"] != "relation" or not isinstance(new["relation"], list):
                raise CheckpointError("Expected relation page IDs")
            relation = prop["relation"]
            await self.scoped("database", relation["database_id"])
            ids = {notion_id(v["id"]) for v in new["relation"]}
            if page:
                current_prop = self.find_property(page, prop["id"])
                ids.update(notion_id(v["id"]) for v in (await self.property_value(page, current_prop))["relation"])
            peer = relation.get("dual_property", {}).get("synced_property_id")
            for ident in sorted(ids):
                target = await self.scoped("page", ident)
                if peer:
                    await self.view(entry, "page", target, ("properties",), (unquote(peer),))

    @staticmethod
    def find_property(obj, key):
        for name, prop in obj.get("properties", {}).items():
            if name == key or unquote(prop["id"]) == unquote(key):
                return prop
        raise CheckpointError("Unknown Notion property")

    async def listing(self, entry, kind, ident):
        value = {"kind": kind, "id": notion_id(ident)}
        value["before"] = await self.members(value)
        entry["listing"] = value

    async def order_before_archive(self, entry, obj):
        parent = obj.get("parent", {})
        ptype = parent.get("type")
        if ptype not in {"page_id", "block_id", "database_id"}:
            raise CheckpointError("Cannot verify the archived object's parent")
        # The task root's parent is the shared Eval Hub. Never enumerate or
        # modify that hub as part of a task checkpoint.
        if notion_id(obj["id"]) == self.root_id:
            raise CheckpointError("Archiving the task root cannot be checkpointed")
        order = {"kind": "database" if ptype == "database_id" else "block", "id": notion_id(parent[ptype])}
        order["before"] = await self.members(order)
        # Notion unarchives an ordinary child at the END of its parent. The
        # public API cannot move existing blocks back to their old position.
        # Database queries have no content order; other parents require a tail
        # deletion so the same IDs and original order remain restorable.
        if order["kind"] == "block" and order["before"][-1:] != [notion_id(obj["id"])]:
            raise CheckpointError("Only the last child can be archived with rollback; Notion cannot restore a middle child's position")
        entry["order"] = order

    @staticmethod
    def guard_children(value):
        if isinstance(value, list):
            for item in value:
                NotionSnapshots.guard_children(item)
        elif isinstance(value, dict):
            if "id" in value and value.get("object") == "block":
                raise CheckpointError("Appending existing blocks cannot be checkpointed")
            if value.get("synced_from"):
                raise CheckpointError("Linked synced blocks cannot be checkpointed")
            for item in value.values():
                NotionSnapshots.guard_children(item)

    async def plan(self, name, args):
        entry = {"id": uuid4().hex, "tool": name, "views": [], "created": [], "uncertain": False}
        if name in {"API-update-a-block", "API-delete-a-block", "API-patch-block-children"}:
            obj = await self.scoped("block", args["block_id"])
            if obj.get("type") == "synced_block":
                raise CheckpointError("Synced block writes cannot be checkpointed")
            if name == "API-patch-block-children":
                if set(args) - {"block_id", "children", "after"}:
                    raise CheckpointError("Unsupported append arguments")
                self.guard_children(args.get("children", []))
                await self.listing(entry, "block", obj["id"])
                if args.get("after") and notion_id(args["after"]) not in entry["listing"]["before"]:
                    raise CheckpointError("Append position must be a child of the target block")
            else:
                fields = {"archived"} if name == "API-delete-a-block" else set(args) - {"block_id", "type"}
                kind = obj["type"]
                if set(args) - {"block_id", "type", "archived", kind}:
                    raise CheckpointError("Block type conversion or unknown fields cannot be checkpointed")
                if kind in fields:
                    if kind not in BLOCK_FIELDS or set(args[kind]) - BLOCK_FIELDS[kind]:
                        raise CheckpointError("This block update cannot be checkpointed")
                    if args.get("type", kind) != kind:
                        raise CheckpointError("Block type conversion cannot be checkpointed")
                if name == "API-delete-a-block" or args.get("archived") is True:
                    await self.order_before_archive(entry, obj)
                if kind in {"child_page", "child_database"}:
                    if fields != {"archived"}:
                        raise CheckpointError("Use the page or database update tool for this object")
                    entity = "page" if kind == "child_page" else "database"
                    await self.view(entry, entity, await self.get(entity, obj["id"]), fields)
                else:
                    await self.view(entry, "block", obj, fields, nested={kind: args[kind]} if kind in fields else None)
        elif name == "API-patch-page":
            if set(args) - {"page_id", "properties", "icon", "cover", "archived"}:
                raise CheckpointError("This page update cannot be checkpointed")
            obj = await self.scoped("page", args["page_id"])
            if args.get("archived") is True:
                await self.order_before_archive(entry, obj)
            props = args.get("properties", {})
            ids = []
            for key, value in props.items():
                prop = self.find_property(obj, key)
                if prop["type"] not in VALUE_TYPES or not isinstance(value, dict) or set(value) - {prop["type"], "type"}:
                    raise CheckpointError("Unsupported page property update")
                ids.append(unquote(prop["id"]))
            if props and obj.get("parent", {}).get("type") == "database_id":
                db = await self.database_view(entry, obj["parent"]["database_id"])
                await self.relation_targets(entry, props, database=db, page=obj)
            await self.view(entry, "page", obj, set(args) - {"page_id"}, ids)
        elif name in {"API-post-page", "API-create-a-database"}:
            allowed = {"parent", "properties", "children", "icon", "cover"} if name == "API-post-page" else {
                "parent", "properties", "title", "description", "is_inline", "icon", "cover"}
            if set(args) - allowed:
                raise CheckpointError("Unsupported creation arguments")
            parent = args.get("parent", {})
            ptype = "database_id" if parent.get("database_id") else "page_id"
            kind, ident = ptype.removesuffix("_id"), notion_id(parent.get(ptype))
            obj = await self.scoped(kind, ident)
            await self.listing(entry, "database" if kind == "database" else "block", ident)
            self.guard_children(args.get("children", []))
            if kind == "database":
                await self.view(entry, "database", obj, ("properties",))
                await self.relation_targets(entry, args.get("properties", {}), database=obj)
            elif name == "API-create-a-database":
                await self.relation_targets(entry, args.get("properties", {}))
        elif name == "API-update-a-database":
            if set(args) - {"database_id", "properties", "title", "description"}:
                raise CheckpointError("This database update cannot be checkpointed")
            obj = await self.database_view(entry, args["database_id"], set(args) - {"database_id"})
            existing = obj["properties"]
            for key, value in args.get("properties", {}).items():
                old = next((p for n, p in existing.items() if n == key or unquote(p["id"]) == unquote(key)), None)
                if old is None:
                    await self.relation_targets(entry, {key: value})
                    continue
                if value is None:
                    raise CheckpointError("Deleting an existing database property cannot be checkpointed; archive rows instead")
                kind = old["type"]
                if set(value) - {"name", "type", kind} or value.get("type", kind) != kind:
                    raise CheckpointError("Database property type conversion cannot be checkpointed")
                settings = value.get(kind, {})
                if kind == "relation" and settings and clean(settings) != clean(old[kind]):
                    raise CheckpointError("Changing an existing relation configuration cannot be checkpointed")
                if kind == "status" and settings:
                    raise CheckpointError("Changing status groups cannot be checkpointed")
                if kind in {"select", "multi_select"} and "options" in settings:
                    options = settings["options"]
                    for option in old[kind]["options"]:
                        match = next((v for v in options if v.get("id") == option["id"] or
                                      v.get("name", "").strip().casefold() == option["name"].strip().casefold()), None)
                        if match is None or match.get("name", option["name"]) != option["name"]:
                            raise CheckpointError("Removing or renaming existing select options cannot be checkpointed")
        else:
            raise CheckpointError("This write tool has no Notion checkpoint implementation")
        return entry

    async def list_tools(self, *args, **kwargs):
        result = await self.session.list_tools(*args, **kwargs)
        result.tools = [tool for tool in result.tools if tool.name in READS | WRITES]
        return result

    async def read(self, name, args):
        for key, kind in (("block_id", "block"), ("page_id", "page"), ("database_id", "database")):
            if key in args:
                await self.scoped(kind, args[key])
        result, _ = tool_error(await self.session.call_tool(name, args))
        if name == "API-post-search" and not result.isError:
            for item in result.content:
                if item.type != "text":
                    continue
                data = json.loads(item.text)
                kept = []
                for obj in data.get("results", []):
                    try:
                        await self.scoped(obj["object"], obj["id"])
                    except CheckpointError:
                        continue
                    kept.append(obj)
                data["results"] = kept
                item.text = json.dumps(data, ensure_ascii=False)
            result.structuredContent = None
        return result

    async def call_tool(self, name, arguments=None, **kwargs):
        args = deepcopy(arguments or {})
        async with self.lock:
            if self.poisoned:
                raise CheckpointError("Notion checkpoint state is uncertain; stop this run")
            try:
                if name in READS:
                    return await self.read(name, args)
                if name not in WRITES or not self.started:
                    raise CheckpointError("Notion writes require an active checkpoint and a reversible tool")
                entry = await self.plan(name, args)
            except (CheckpointError, KeyError, TypeError, ValueError) as error:
                message = str(error) if isinstance(error, CheckpointError) else "Invalid Notion checkpoint tool arguments"
                return CallToolResult(isError=True, content=[TextContent(type="text", text=message)])
            self.journal.mkdir(mode=0o700, parents=True, exist_ok=True)
            path = self.journal / (entry["id"] + ".json")
            private_json(path, entry)  # Durable intent must precede dispatch.
            self.entries.append(entry)
            try:
                result, definite = tool_error(await self.session.call_tool(name, args, **kwargs))
                if result.isError and not definite:
                    entry["uncertain"] = True
                    self.poisoned = True
                return result
            except BaseException:
                entry["uncertain"] = True
                self.poisoned = True
                raise
            finally:
                try:
                    if "listing" in entry:
                        current = await self.members(entry["listing"])
                        entry["created"] = [v for v in current if v not in entry["listing"]["before"]]
                except BaseException:
                    entry["uncertain"] = True
                    self.poisoned = True
                private_json(path, entry)

    async def created_evidence(self, ident, seen=None):
        seen = seen if seen is not None else set()
        ident = notion_id(ident)
        if ident in seen:
            return []
        if len(seen) >= 1000:
            raise CheckpointError("Notion readback is too large")
        seen.add(ident)
        block = await self.get("block", ident)
        kind = block.get("type")
        data = {"id": ident, "object": "block", "type": kind, "archived": block.get("archived", False),
                "content": clean(block.get(kind, {}))}
        rows = [data]
        if kind in {"child_page", "child_database"}:
            obj = await self.get("page" if kind == "child_page" else "database", ident)
            data["properties"] = clean(obj.get("properties", {}))
            if kind == "child_database":
                for page in await self.pages("POST", f"/databases/{ident}/query"):
                    rows.extend(await self.created_evidence(page["id"], seen))
        if block.get("has_children") and not block.get("archived") and kind != "child_database":
            for child in await self.pages("GET", f"/blocks/{ident}/children"):
                rows.extend(await self.created_evidence(child["id"], seen))
        return rows

    async def capture(self, checkpoint_id, state, previous=None):
        async with self.lock:
            if self.poisoned or any(e["uncertain"] for e in self.entries):
                raise CheckpointError("Cannot commit an uncertain Notion write")
            if not self.started:
                await self.scoped("page", self.root_id)
                self.started = True
            self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
            destination = safe_path(self.root, checkpoint_id)
            if destination.exists():
                raise CheckpointError("Checkpoint already exists")
            start = len(previous.get("journal", [])) if previous else 0
            changes, seen = [], set()
            for entry in self.entries[start:]:
                for view in entry["views"]:
                    after = await self.project(view)
                    if after != view["before"]:
                        changes.append({"id": view["id"], "object": view["kind"],
                                        "before": view["before"], "after": after})
                for ident in entry["created"]:
                    changes.extend({"id": v["id"], "object": v["object"], "before": None, "after": v}
                                   for v in await self.created_evidence(ident, seen))
            records = [{"id": e["id"], "sha256": digest(self.journal / (e["id"] + ".json"))} for e in self.entries]
            temporary = self.root / (".tmp-" + uuid4().hex)
            temporary.mkdir(mode=0o700)
            try:
                private_json(temporary / "state.json", state)
                private_json(temporary / "notion.json", changes)
                manifest = {"schemaVersion": 1, "id": checkpoint_id, "kind": "notion", "resumable": False,
                    "rootPageId": self.root_id, "journal": records,
                    "changes": [{"path": f'{c["object"]}/{c["id"]}',
                                 "operation": "added" if c["before"] is None else "deleted" if c["after"].get("archived") else "modified",
                                 "before": {"type": c["object"]} if c["before"] is not None else None,
                                 "after": None if c["after"].get("archived") else {"type": c["object"]}}
                                for c in changes],
                    "stateSha256": digest(temporary / "state.json"), "notionSha256": digest(temporary / "notion.json")}
                private_json(temporary / "manifest.json", manifest)
                temporary.rename(destination)
            except BaseException:
                import shutil
                shutil.rmtree(temporary)
                raise
            return manifest

    def load(self, checkpoint_id):
        folder = safe_path(self.root, checkpoint_id)
        try:
            manifest = json.loads((folder / "manifest.json").read_text())
            state = json.loads((folder / "state.json").read_text())
            valid = (manifest.get("schemaVersion") == 1 and manifest.get("kind") == "notion"
                     and manifest.get("id") == checkpoint_id and not manifest.get("resumable")
                     and digest(folder / "state.json") == manifest.get("stateSha256")
                     and digest(folder / "notion.json") == manifest.get("notionSha256"))
            for item in manifest.get("journal", []):
                valid = valid and digest(safe_path(self.journal, item["id"] + ".json")) == item["sha256"]
        except (OSError, ValueError, KeyError, TypeError) as error:
            raise CheckpointError("Notion checkpoint is unreadable") from error
        if not valid:
            raise CheckpointError("Notion checkpoint failed integrity check")
        return manifest, state

    def evidence(self, checkpoint_id):
        self.load(checkpoint_id)
        return json.loads((safe_path(self.root, checkpoint_id) / "notion.json").read_text())

    async def restore_schema(self, view):
        desired = view["before"].get("properties", {})
        current = schema((await self.get("database", view["id"]))["properties"])
        if not set(desired).issubset(current):
            raise CheckpointError("An existing Notion database property was deleted")
        changes = {ident: None for ident in current.keys() - desired.keys()}
        for ident, prop in desired.items():
            if prop == current[ident]:
                continue
            kind = prop["type"]
            value = {"name": prop["name"]}
            if prop.get(kind) != current[ident].get(kind):
                value[kind] = prop[kind]
            changes[ident] = value
        if changes:
            await self.request("PATCH", f'/databases/{view["id"]}', body={"properties": changes})

    async def undo(self, entry):
        if "listing" in entry:
            current = await self.members(entry["listing"])
            created = set(current) - set(entry["listing"]["before"])
            for ident in created:
                await self.request("DELETE", f"/blocks/{ident}")
        # Unarchive first, then schema, then values. Relation writes can affect
        # both endpoints, so verify only after all before-images are restored.
        for view in entry["views"]:
            if view["before"].get("archived") is False:
                await self.request("PATCH", f'/{view["kind"]}s/{view["id"]}', body={"archived": False})
        for view in entry["views"]:
            if view["kind"] == "database" and "properties" in view["fields"]:
                await self.restore_schema(view)
        for view in reversed(entry["views"]):
            body = deepcopy(view["before"])
            if view["kind"] == "database":
                body.pop("properties", None)
            if body:
                await self.request("PATCH", f'/{view["kind"]}s/{view["id"]}', body=body)
        for attempt in range(5):
            matches = all([await self.project(v) == v["before"] for v in entry["views"]])
            if "listing" in entry:
                current = await self.members(entry["listing"])
                before = entry["listing"]["before"]
                matches = matches and (set(current) == set(before) if entry["listing"]["kind"] == "database" else current == before)
            if "order" in entry:
                order = entry["order"]
                current = await self.members(order)
                matches = matches and (set(current) == set(order["before"]) if order["kind"] == "database" else current == order["before"])
            if matches:
                return
            await asyncio.sleep(0.5 * (attempt + 1))
        raise CheckpointError("Notion restore readback does not match the checkpoint")

    async def rollback(self, checkpoint_id):
        async with self.lock:
            manifest, _ = self.load(checkpoint_id)
            baseline = [v["id"] for v in manifest["journal"]]
            if manifest["rootPageId"] != self.root_id or [v["id"] for v in self.entries[:len(baseline)]] != baseline:
                raise CheckpointError("Notion checkpoint does not belong to the current task state")
            undo = self.entries[len(baseline):]
            try:
                for entry in undo:
                    persisted = json.loads((self.journal / (entry["id"] + ".json")).read_text())
                    if persisted != entry:
                        raise CheckpointError("Notion undo journal failed integrity check")
                for entry in reversed(undo):
                    await self.undo(entry)
                if self.poisoned or any(e["uncertain"] for e in undo):
                    raise CheckpointError("Notion write completion was uncertain; restored observed state but replay is blocked")
            except BaseException:
                self.poisoned = True
                raise
            self.entries = self.entries[:len(baseline)]
            return manifest
