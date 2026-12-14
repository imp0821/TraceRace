"""Immutable skill revisions and the per-run evidence that produced them."""

from collections import defaultdict, deque
import json
from uuid import NAMESPACE_URL, uuid5


def step_ids(skill, previous=None):
    steps = skill['content'].get('procedure', [])
    if len(skill.get('stepIds', [])) == len(steps):
        return skill.get('stepIds', [])
    known = defaultdict(deque)
    if previous:
        for text, sid in zip(previous['content'].get('procedure', []), step_ids(previous)):
            known[text].append(sid)
    return [known[text].popleft() if known[text] else str(uuid5(NAMESPACE_URL,
            f"tracerace/{skill['id']}/{skill['version']}/procedure/{i}")) for i, text in enumerate(steps)]


def save_version(db, skill, origin, parent=None, changes=(), run_id=None, observed_version=None):
    skill['stepIds'] = step_ids(skill)
    meta = dict(version=skill['version'], parent=parent, origin=origin, runId=run_id, changes=list(changes),
                createdAt=skill.get('updatedAt') or skill['createdAt'])
    if observed_version is not None:
        meta['observedVersion'] = observed_version
    db.execute('INSERT OR IGNORE INTO skill_versions VALUES (?,?,?,?)',
               (skill['id'], skill['version'], json.dumps(skill, ensure_ascii=False), json.dumps(meta, ensure_ascii=False)))


def select_version(db, latest, checks):
    kinds = {c['kind'] for c in checks}
    rows = db.execute('SELECT snapshot, metadata FROM skill_versions WHERE skill_id=? ORDER BY version DESC', (latest['id'],))
    for row in rows:
        meta = json.loads(row['metadata'])
        snapshot = json.loads(row['snapshot'])
        if meta['origin'] != 'automatic':
            return snapshot
        applicable = [r for r in snapshot.get('rules', []) if r['kind'] in kinds]
        for rule in applicable:
            contradicted = db.execute("""SELECT 1 FROM skill_reviews, json_each(report, '$.observations') o,
                json_each(o.value, '$.testingSteps') s WHERE skill_id=? AND version>=?
                AND json_extract(o.value,'$.outcome')='failed' AND json_extract(o.value,'$.kind')=? AND s.value=? LIMIT 1""",
                (latest['id'], rule['since'], rule['kind'], rule['stepId'])).fetchone()
            if contradicted:
                break
        else:
            if applicable:
                return snapshot
    return latest
