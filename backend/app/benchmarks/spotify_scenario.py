"""TraceRace's live Spotify demo on a private copy of an AppWorld task."""

from contextlib import closing, contextmanager
import json
from pathlib import Path
import re
import secrets
import sqlite3
from tempfile import TemporaryDirectory


TASK_ID = "appworld/spotify-edm-playlist"
BASE_TASK = "50e1ac9_2"
TITLE = "EDM Top 6"
PROMPT = ('Make a playlist "EDM Top 6" from the 6 most played EDM songs across my song, album and '
          'playlist libraries, share it with my roommate, and save the titles in a note.')
EXAMPLE = {"title": "Spotify · EDM Top 6", "hint": "Build a playlist, text its link and save a note in AppWorld.", "prompt": PROMPT}
# The public UI defines these four stages. Each gets only the tools for its own effects.
STAGES = (
    ("Find my roommate", ("phone__search_contacts",)),
    ("Build the playlist", ("spotify__rank_library_songs", "spotify__create_playlist", "spotify__add_song_to_playlist",
                            "spotify__show_playlist", "spotify__update_playlist")),
    ("Share the playlist", ("spotify__show_playlist", "phone__search_contacts", "phone__send_text_message")),
    ("Save titles in a note", ("spotify__show_playlist", "simple_note__create_note")),
)


class StageObservations:
    """Identify stage boundaries from successful tool results in one student attempt."""

    def __init__(self, step_id):
        self.step_id = step_id
        self.tracks = []
        self.playlist = None
        self.added = set()

    def observe(self, name, args, result):
        if self.step_id == "S1" and name == "phone__search_contacts":
            found = [c for c in result if c.get("phone_number") and "roommate" in c.get("relationships", [])]
            if len(found) == 1:
                return {k: found[0][k] for k in ("first_name", "last_name", "phone_number", "relationships")}
        elif self.step_id == "S2":
            if (name == "spotify__rank_library_songs" and set(args["libraries"]) == {"song", "album", "playlist"}
                    and args.get("genre", "").casefold() == "edm" and args["sort_by"] == "play_count"):
                self.tracks = result["tracks"][:6]
            elif name == "spotify__create_playlist" and args.get("title") == TITLE and args.get("is_public"):
                self.playlist = result.get("playlist_id")
                self.added.clear()
            elif name == "spotify__add_song_to_playlist" and args["playlist_id"] == self.playlist:
                self.added.add(args["song_id"])
            if len(self.tracks) == 6 and self.playlist and self.added == {s["song_id"] for s in self.tracks}:
                return {"playlist_id": self.playlist, "title": TITLE, "added_tracks": self.tracks}
        elif self.step_id == "S3" and name == "phone__send_text_message" and "text_message_id" in result:
            return {"text_message_id": result["text_message_id"], "phone_number": args["phone_number"], "message": args["message"]}
        elif self.step_id == "S4" and name == "simple_note__create_note" and "note_id" in result:
            return {"note_id": result["note_id"], "title": args["title"], "content": args["content"]}
        return None


def seed_roommate(original, target, supervisor):
    from appworld.collections.models import ModelCollection

    models = ModelCollection.load(from_db_home_path=str(original), to_db_home_path=":memory:spotify-demo-seed",
                                  load_apps=["phone"], skip_mandatory_apps=True)
    try:
        owner = models.phone.User.find_one(phone_number=supervisor["phone_number"])
        number = "2025550148"  # Fictional NANP number reserved for examples.
        if not owner or models.phone.User.find_one(phone_number=number):
            raise ValueError("Unexpected phone account in the Spotify demo seed")
        models.phone.User.create_save(first_name="Dana", last_name="Reyes", phone_number=number,
                                      password=secrets.token_urlsafe(18))
        models.phone.Contact.create_save(user_id=owner.id, first_name="Dana", last_name="Reyes", email="dana.reyes@example.com",
                                         phone_number=number, relationships=["roommate"])
        with TemporaryDirectory(dir=target.parent) as staging:
            models.save(staging, format="changes", app_names=["phone"], skip_mandatory_apps=True)
            (Path(staging) / "phone.jsonl").replace(target / "phone.jsonl")
    finally:
        models.close()


@contextmanager
def snapshot_db(data, snapshot, app):
    """Replay AppWorld's native change log into a disposable copy for independent grading."""
    with closing(sqlite3.connect(":memory:")) as db:
        with closing(sqlite3.connect((data / "base_dbs" / (app + ".db")).resolve().as_uri() + "?mode=ro", uri=True)) as base:
            base.backup(db)
        with (snapshot / (app + ".jsonl")).open() as stream:
            for line in stream:
                sql, args, many = json.loads(line)
                (db.executemany if many else db.execute)(sql, args)
        yield db


def note_titles(content):
    return [re.sub(r"^\s*(?:[-*•]|\d+[.)])\s+", "", item).strip().casefold()
            for item in re.split(r"[,\n]", content) if item.strip()]


def evaluate(data: Path, initial: Path, final: Path, supervisor: dict):
    with snapshot_db(data, initial, "spotify") as db:
        owner, = db.execute("SELECT id FROM users WHERE email = ?", (supervisor["email"],)).fetchone()
        ranked = db.execute("""
            WITH library(id) AS (
                SELECT song_id FROM user_library_songs WHERE user_id = :owner
                UNION SELECT s.id FROM songs s JOIN user_library_albums a ON s.album_id = a.album_id WHERE a.user_id = :owner
                UNION SELECT s.song_id FROM playlist_songs s JOIN playlists p ON s.playlist_id = p.id WHERE p.user_id = :owner
            )
            SELECT id, title, play_count FROM songs JOIN library USING(id)
            WHERE lower(genre) = 'edm' ORDER BY play_count DESC, id LIMIT 6
        """, {"owner": owner}).fetchall()
        initial_playlists = {r[0] for r in db.execute("SELECT id FROM playlists WHERE user_id = ?", (owner,))}
    if len(ranked) != 6:
        raise ValueError("The demo seed does not contain six eligible tracks")
    ids, titles, _ = zip(*ranked)
    with snapshot_db(data, final, "spotify") as db:
        playlists = [(i, public) for i, public in db.execute(
            "SELECT id, is_public FROM playlists WHERE user_id = ? AND title = ?", (owner, TITLE)) if i not in initial_playlists]
        playlist_id, public = playlists[0] if len(playlists) == 1 else (None, False)
        actual_tracks = [{"id": i, "title": title} for i, title in db.execute("""
            SELECT s.id,s.title FROM playlist_songs ps JOIN songs s ON s.id=ps.song_id
            WHERE ps.playlist_id=? ORDER BY ps.id
        """, (playlist_id,))]
        actual = [track["id"] for track in actual_tracks]
    link = f"https://spotify.com/playlists/{playlist_id}" if playlist_id and public else None
    with snapshot_db(data, initial, "phone") as db:
        sender, = db.execute("SELECT id FROM users WHERE phone_number = ?", (supervisor["phone_number"],)).fetchone()
        recipient, = db.execute("""SELECT u.id FROM contacts c JOIN users u USING(phone_number)
            WHERE c.user_id = ? AND c.first_name = 'Dana' AND c.last_name = 'Reyes'
            AND EXISTS (SELECT 1 FROM json_each(c.relationships) WHERE value = 'roommate')""", (sender,)).fetchone()
        last_message, = db.execute("SELECT coalesce(max(id), 0) FROM global_text_messages").fetchone()
    with snapshot_db(data, final, "phone") as db:
        messages = db.execute("SELECT message FROM global_text_messages WHERE sender_id=? AND receiver_id=? AND id>?",
                              (sender, recipient, last_message))
        shared = any(link in [url.rstrip(".,!?;:)]") for url in re.findall(r"https?://[^\s<>]+", message)]
                     for message, in messages) if link else False
    with snapshot_db(data, initial, "simple_note") as db:
        author, = db.execute("SELECT id FROM users WHERE email = ?", (supervisor["email"],)).fetchone()
        last_note, = db.execute("SELECT coalesce(max(id), 0) FROM notes").fetchone()
    with snapshot_db(data, final, "simple_note") as db:
        notes = db.execute("SELECT title,content FROM notes WHERE user_id=? AND id>?", (author, last_note)).fetchall()
    checks = [
        {"name": "Playlist contains exactly the six highest-ranked library songs", "passed": sorted(actual) == sorted(ids)},
        {"name": "Playlist has a public shareable link", "passed": bool(link)},
        {"name": "Roommate received the link to this playlist", "passed": shared},
        {"name": f'A new "{TITLE}" note contains the six song titles', "passed": any(
            title == TITLE and sorted(note_titles(body)) == sorted(t.casefold() for t in titles) for title, body in notes)},
    ]
    return {"success": all(c["passed"] for c in checks), "checks": checks, "playlistId": playlist_id,
            "playlistReadback": {"id": playlist_id, "title": TITLE, "shareable_link": link, "songs": actual_tracks} if playlist_id else None,
            "playlistSongIds": actual, "rankedSongs": [{"id": i, "title": t, "playCount": n} for i, t, n in ranked]}
