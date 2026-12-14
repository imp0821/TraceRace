"""Compare baseline/replay evidence and choose a useful set inside the semantic candidate pool."""

from collections import defaultdict
from decimal import Decimal
from hashlib import sha256
from itertools import combinations

from app.trace_effects import COLUMNS, WRITE, relevant_effect, thread_target
from app.trace_retrieval import UTILITY_WEIGHT
from app.result_check_schema import NativeCheck, check_scope


def coverage_context(service, step):
    if step.result_check is not None and not isinstance(step.result_check, NativeCheck):
        return check_scope(service, step.result_check)
    target = thread_target(step, service)
    if target:
        return 'gmail_thread_ids:' + '+'.join(sorted(set(target['folders'])))
    for role in (COLUMNS, WRITE):
        if relevant_effect(role, service, step):
            return role
    normalized_goal = ' '.join(step.instruction.casefold().split())
    return service + '/goal/' + sha256(normalized_goal.encode()).hexdigest()[:20]


def compare_attempts(first, current, bindings, committed):
    by_effect = defaultdict(list)
    for ref in bindings:
        by_effect[ref['effect']].append(ref)
    # A retry that copies an already known ID into the output has not demonstrated
    # incremental utility from a historical *lookup* instruction.
    old = set(first['known']) | set(current['known']) | {e['unit'] for e in first['evidence']}
    old.update('thread:' + item for item in first['threadIds'] or [])
    if 'check' in first:
        old.update('record:' + key for key in first['check']['deliveredKeys'])
        if (first['check']['operation'] != 'collect' and current['check']['expectedValue'] is not None
                and first['check']['deliveredValue'] is not None and
                Decimal(first['check']['deliveredValue']) == Decimal(current['check']['expectedValue'])):
            old.update(current['seen'])
    old.update(u for u in first['seen'] if u.startswith(('thread:', 'record:')))
    delivered = {(r['unit'], r['effect'], r['callId']): r for r in current['evidence']}
    witnesses, gains, roles, members = [], defaultdict(set), defaultdict(set), set()
    for row in current['reads']:
        unit, effect = row['unit'], row['effect']
        refs = [r for r in by_effect[effect]
                if (not r.get('paths') or unit.removeprefix('file:').rsplit('#', 1)[0] in r['paths'])
                and all(row.get('selectors', {}).get(k) == v for k, v in r.get('selectors', {}).items())]
        if not refs:
            continue
        if effect.startswith(('records:', 'planned:')) or effect == WRITE:
            specific = [r for r in refs if r.get('selectors') or r.get('paths')]
            if specific:
                refs = specific
            else:
                # Separately worded advice for the same generic method may refer to
                # different arguments. Require a shared clause or a single source.
                clauses = defaultdict(set)
                for ref in refs:
                    clauses[(ref['section'], ref['item'])].add(ref['traceId'])
                if len(set(map(frozenset, clauses.values()))) > 1:
                    continue
        proof = delivered.get((unit, effect, row['callId']))
        if unit in old:
            status = 'already_observed'
        elif not proof:
            status = 'observed_only'
        elif not proof['inScope']:
            status = 'wrong_scope'
        else:
            status = 'delivered' if committed else 'rolled_back'
        witnesses.append({'unit': unit, 'effect': effect, 'callId': row['callId'], 'status': status, 'sources': refs})
        if status not in {'delivered', 'wrong_scope'}:
            continue
        for ref in refs:
            for fid in ref['fragments']:
                members.add((fid, ref['traceId'], ref['stepId'], effect, status))
                if status == 'delivered':
                    gains[fid].add(unit)
                    roles[fid].add(effect)
    pairs = []
    for a, b in combinations(sorted(gains), 2):
        left, right = gains[a], gains[b]
        both = left & right
        if left - right and right - left:
            kind = 'complementary'
        elif left == right:
            kind = 'duplicate'
        else:
            kind = 'left_contained' if left < right else 'right_contained'
        pairs.append({'left': a, 'right': b, 'kind': kind, 'leftOnly': sorted(left - right),
                      'rightOnly': sorted(right - left), 'shared': sorted(both),
                      'leftEffects': sorted(roles[a]), 'rightEffects': sorted(roles[b])})
    return {'witnesses': witnesses, 'relations': pairs, 'members': [dict(fragmentId=f, traceId=t, stepId=s,
            effect=e, status=v) for f, t, s, e, v in sorted(members)],
            'status': 'evaluated' if members else 'no_observed_gain'}


def retrieval_history(profile, service, step):
    scope = coverage_context(service, step)
    effects = defaultdict(set)
    harms = defaultdict(set)
    scope_effects = defaultdict(set)
    observations = defaultdict(dict)
    for row in profile['members']:
        role = row['effect']
        fid = row['fragment_id']
        if row['status'] == 'delivered':
            scope_effects[(row['scope'], fid)].add(role)
            if relevant_effect(role, service, step) and (not role.startswith(('records:', 'planned:')) or row['scope'] == scope):
                effects[fid].add(role)
        if row['scope'] == scope:
            counts = observations[(fid, role)]
            counts[row['status']] = max(counts.get(row['status'], 0), row['observations'])
    for (fid, role), counts in observations.items():
        if counts.get('wrong_scope', 0) > counts.get('delivered', 0):
            harms[fid].add(role)
    pairs = []
    for row in profile['relations']:
        old = row['scope']
        compatible = old == scope
        if old.startswith('gmail_thread_ids:') and scope.startswith('gmail_thread_ids:') and old != scope:
            narrower = set(scope.split(':')[1].split('+')) < set(old.split(':')[1].split('+'))
            roles = scope_effects[(old, row['left'])] | scope_effects[(old, row['right'])]
            compatible = narrower and all(relevant_effect(role, service, step) for role in roles)
        if compatible and row['left'] in effects and row['right'] in effects:
            pairs.append({k: row[k] for k in ('left', 'right', 'kind', 'observations')})
    return {'scope': scope, 'effects': {k: sorted(v) for k, v in effects.items()},
            'wrongScope': {k: sorted(v) for k, v in harms.items()}, 'relations': pairs,
            'previousOverlap': [dict(row) for row in profile['relations'] if row['kind'] in
                                {'duplicate', 'left_contained', 'right_contained'}]}


def trace_deltas(witnesses):
    """Share one unit's credit among its alternative sources, even across repeated tool calls."""
    contributors = defaultdict(set)
    for row in witnesses:
        if row['status'] in {'delivered', 'wrong_scope'}:
            contributors[(row['unit'], row['status'])].update(r['traceId'] for r in row['sources'])
    deltas = defaultdict(float)
    for (_, status), traces in contributors.items():
        share = (0.1 if status == 'delivered' else -0.1) / (len(contributors) * len(traces))
        for trace in traces:
            deltas[trace] += share
    return {trace: change for trace, change in sorted(deltas.items()) if abs(change) > 1e-12}


def same_complete_experience(left, right):
    # Within one immutable native trace, the same full steps include failures, returns and model messages.
    # A matching operation summary, matching outputs or equal sets of tool names cannot establish this.
    fields = ('trace_id', 'service', 'task_id', 'title', 'instruction', 'success_criteria', 'step_ids',
              'operation_ids', 'step_members', 'depends_on', 'dependency_step_ids', 'observed_before',
              'tools', 'tool_error_count', 'task_verified', 'subtask_verified_independently')
    return (bool(left.get('step_ids')) and all((left.get('step_members') or {}).get(str(i)) for i in left['step_ids'])
            and left.get('provenance') == right.get('provenance')
            and all(key in left and key in right and left[key] == right[key] for key in fields))


def select_coverage(candidates, k, history, matches=None):
    history = history or {'scope': None, 'effects': {}, 'relations': [], 'wrongScope': {}}
    matches = matches or {}
    for card in candidates:
        card.pop('coverage_selection', None)
        card.pop('coverage_excluded', None)
    pairs = defaultdict(dict)
    for edge in history['relations']:
        left, right, kind = edge['left'], edge['right'], edge['kind']
        for a, b in ((left, right), (right, left)):
            relation = kind
            if kind in {'left_contained', 'right_contained'}:
                contained = left if kind == 'left_contained' else right
                relation = 'contained' if a == contained else 'contains'
            counts = pairs[(a, b)]
            counts[relation] = counts.get(relation, 0) + edge['observations']
    remaining = list(candidates)
    selected, covered, requested = [], set(), set()
    while remaining and len(selected) < k:
        options = []
        for card in remaining:
            fid = card['fragment_id']
            identical = [c['fragment_id'] for c in selected if same_complete_experience(c, card)]
            if identical:
                card['coverage_excluded'] = {'reason': 'identical_complete_evidence', 'by': identical}
                continue
            new = set(history['effects'].get(fid, [])) - covered
            links = {c['fragment_id']: pairs[(fid, c['fragment_id'])] for c in selected
                     if pairs[(fid, c['fragment_id'])]}
            margins = {other: v.get('complementary', 0) + v.get('contains', 0) -
                              v.get('duplicate', 0) - v.get('contained', 0) for other, v in links.items()}
            complement = sum(margin > 0 for margin in margins.values())
            additional = [m for m in matches.get(fid, []) if m['id'] not in requested]
            harm = history['wrongScope'].get(fid, [])
            # Keep the normal first retrieval. Compare prospective contributions against this particular selection.
            priority = (len(additional) if selected else 0, not bool(harm), bool(new or complement), len(new), complement,
                        card['rank_score'])
            relative = [c['fragment_id'] for c in selected]
            overlaps = [row for row in history.get('previousOverlap', []) if
                        (row['left'] == fid and row['right'] in relative or row['right'] == fid and row['left'] in relative)]
            reason = ('anchor' if not selected else 'current_requirement' if additional else
                      'historical_coverage' if new or complement else 'rank')
            detail = {'reason': reason, 'relativeTo': relative, 'currentRequirements': additional,
                      'previousOverlap': overlaps, 'newEffects': sorted(new), 'scope': history['scope'], 'wrongScopeEffects': harm,
                      'relations': [{'with': other, 'counts': counts} for other, counts in links.items()]}
            options.append((priority, card, detail))
        if not options:
            break
        # Top-K is a budget. Unknown pairs remain eligible. Only reorder close semantic candidates.
        floor = max(card['rank_score'] for _, card, _ in options) - UTILITY_WEIGHT
        _, choice, detail = max((option for option in options if option[1]['rank_score'] >= floor),
                                key=lambda option: option[0])
        choice['coverage_selection'] = detail
        covered.update(detail['newEffects'])
        requested.update(m['id'] for m in detail['currentRequirements'])
        selected.append(choice)
        remaining.remove(choice)
    return selected
