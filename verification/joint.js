import { array, date, id, indexed, must, object, options } from '../policy/values.js';

export const SOURCES = ['boundary', 'terminal'];

const SIDE_CONDITION = { boundary: 'boundary-forwarded', terminal: 'terminal-delivered' };
const CONDITION_SIDE = {
  'boundary-blocked': 'boundary',
  'boundary-forwarded': 'boundary',
  'terminal-delivered': 'terminal'
};
const RANK = { confirmed: 0, pending: 1, drift: 2, conflict: 3 };

function requirement(raw) {
  object(raw, ['contract', 'sources', 'from', 'until']);
  const from = date(raw.from);
  const until = date(raw.until);
  must(until > from && until - from <= 7 * 24 * 3600 * 1000, 'bad_requirement_window',
    '证据要求覆盖时段最长七天');
  const sources = array(raw.sources, SOURCES.length, entry => options(entry, SOURCES), 1);
  must(new Set(sources).size === sources.length, 'duplicate_entry', '允许来源重复');
  return { contract: id(raw.contract), sources: [...sources].sort(), from: raw.from, until: raw.until };
}

export function evidenceRequirements(raw, promised) {
  const list = array(raw, 150, requirement);
  const known = new Set(promised.map(item => item.id));
  for (const entry of list) {
    must(known.has(entry.contract), 'unknown_contract', `证据要求引用了未登记承诺 ${entry.contract}`);
  }
  return [...indexed(list, entry => entry.contract).values()]
    .sort((a, b) => a.contract.localeCompare(b.contract));
}

function tuple(flow) {
  return [flow.from, flow.to, flow.protocol, flow.port].join('/');
}

function overlap(a, b) {
  const start = Math.max(a[0], b[0]);
  const end = Math.min(a[1], b[1]);
  return start <= end ? [start, end] : null;
}

function subtract(period, intervals) {
  let remaining = [period];
  for (const interval of intervals) {
    const next = [];
    for (const [start, end] of remaining) {
      if (interval[1] <= start || interval[0] >= end) {
        next.push([start, end]);
      } else {
        if (start < interval[0]) next.push([start, interval[0]]);
        if (interval[1] < end) next.push([interval[1], end]);
      }
    }
    remaining = next;
  }
  return remaining;
}

function stamp(millis) {
  return new Date(millis).toISOString();
}

function windows(list) {
  return list.map(([start, end]) => [stamp(start), stamp(end)]);
}

function claimView(unit, record) {
  return {
    set: unit.set.digest,
    actor: unit.set.actor,
    record: record.id,
    source: record.source,
    signal: record.signal,
    device: record.device,
    rule: record.rule,
    observedAt: record.observedAt
  };
}

function validClaim(prediction, record) {
  const forward = prediction.forward;
  if (!forward) return false;
  if (record.signal === 'blocked') {
    const deny = forward.trace?.at(-1);
    return forward.result === 'blocked' && forward.at === record.device
      && (record.rule === null || record.rule === deny?.rule);
  }
  if (record.signal === 'forwarded') {
    return forward.result === 'delivered' && (forward.trace ?? []).some(hop =>
      hop.device === record.device && hop.action === 'allow'
      && (record.rule === null || hop.rule === record.rule));
  }
  return forward.result === 'delivered' && prediction.outcome !== 'return_failed';
}

function groupVerdict(kind, prediction, claims) {
  const blocked = claims.filter(item => item.record.signal === 'blocked');
  const forwarded = claims.filter(item => item.record.signal === 'forwarded');
  const delivered = claims.filter(item => item.record.signal === 'delivered');
  if (blocked.length && (forwarded.length || delivered.length)) {
    return { status: 'conflict', claims: [...blocked, ...forwarded, ...delivered].map(viewOf), satisfied: [] };
  }
  const positive = [...blocked, ...forwarded, ...delivered];
  const invalid = positive.filter(item => !validClaim(prediction, item.record));
  if (invalid.length) {
    return { status: 'drift', claims: invalid.map(viewOf), satisfied: [] };
  }
  const satisfied = [];
  if (kind === 'isolated') {
    if (blocked.length) satisfied.push('boundary-blocked');
  } else {
    if (forwarded.length) satisfied.push('boundary-forwarded');
    if (delivered.length) satisfied.push('terminal-delivered');
  }
  return { status: 'ok', claims: [], satisfied };
}

function viewOf(item) {
  return claimView(item.unit, item.record);
}

function flowReview(kind, conditions, prediction, groups, period) {
  const key = tuple(prediction.flow);
  const perGroup = groups.map(group => {
    const claims = [];
    for (const unit of group.units) {
      for (const record of unit.records) {
        if (tuple(record) !== key) continue;
        const at = date(record.observedAt);
        if (at < group.interval[0] || at > group.interval[1]) continue;
        claims.push({ unit, record });
      }
    }
    return { interval: group.interval, ...groupVerdict(kind, prediction, claims) };
  });
  const bad = perGroup.filter(item => item.status === 'conflict' || item.status === 'drift');
  if (bad.length) {
    return {
      status: bad.some(item => item.status === 'conflict') ? 'conflict' : 'drift',
      claims: bad.flatMap(item => item.claims),
      missing: []
    };
  }
  const missing = [];
  for (const condition of conditions) {
    const intervals = perGroup.filter(item => item.satisfied.includes(condition)).map(item => item.interval);
    const lacks = subtract(period, intervals);
    if (lacks.length) {
      missing.push({ flow: prediction.flow, condition, side: CONDITION_SIDE[condition], periods: windows(lacks) });
    }
  }
  return { status: missing.length ? 'pending' : 'confirmed', claims: [], missing };
}

function contractReview(clause, requirement, findings, sets, snapshot) {
  const period = [date(requirement.from), date(requirement.until)];
  const predictions = findings.filter(item => item.contract === clause.id && item.flow);
  const tuples = new Set(predictions.map(item => tuple(item.flow)));
  const excluded = new Map();
  const units = new Map();
  const note = (set, record, reason) => {
    const key = `${set.digest}/${reason}`;
    if (!excluded.has(key)) excluded.set(key, { set: set.digest, actor: set.actor, reason, records: [] });
    excluded.get(key).records.push(record.id);
  };
  for (const set of sets) {
    for (const record of set.observations) {
      if (!tuples.has(tuple(record))) continue;
      if (set.snapshot !== snapshot) {
        note(set, record, 'different_snapshot');
        continue;
      }
      if (!requirement.sources.includes(record.source)) {
        note(set, record, 'source_not_allowed');
        continue;
      }
      const at = date(record.observedAt);
      if (at < period[0] || at > period[1]) {
        note(set, record, 'outside_period');
        continue;
      }
      if (!units.has(set.digest)) units.set(set.digest, { set, records: [] });
      units.get(set.digest).records.push(record);
    }
  }
  const unitList = [...units.values()]
    .map(unit => ({ ...unit, window: [date(unit.set.from), date(unit.set.until)] }))
    .sort((a, b) => a.window[0] - b.window[0] || a.window[1] - b.window[1]
      || a.set.digest.localeCompare(b.set.digest));
  if (requirement.sources.length > 1) {
    for (const unit of unitList) {
      const present = [...new Set(unit.records.map(record => record.source))];
      for (const side of present) {
        const others = requirement.sources.filter(item => item !== side);
        const partner = unitList.some(other => overlap(other.window, unit.window)
          && other.records.some(record => others.includes(record.source)));
        if (!partner) {
          for (const record of unit.records.filter(item => item.source === side)) {
            note(unit.set, record, 'no_common_window');
          }
        }
      }
    }
  }
  const groups = [];
  for (const unit of unitList) {
    const last = groups.at(-1);
    const common = last && overlap(last.interval, unit.window);
    if (common) {
      last.interval = common;
      last.units.push(unit);
    } else {
      groups.push({ interval: unit.window, units: [unit] });
    }
  }
  for (const group of groups) {
    group.interval = overlap(group.interval, period) ?? group.interval;
    for (const unit of group.units) {
      for (const record of unit.records) {
        const at = date(record.observedAt);
        if (at < group.interval[0] || at > group.interval[1]) note(unit.set, record, 'outside_common_window');
      }
    }
  }
  const conditions = clause.kind === 'isolated' ? ['boundary-blocked']
    : requirement.sources.map(side => SIDE_CONDITION[side]);
  const flows = [];
  const missing = [];
  const claims = [];
  let status = 'confirmed';
  for (const prediction of predictions) {
    const result = flowReview(clause.kind, conditions, prediction, groups, period);
    flows.push({ flow: prediction.flow, status: result.status });
    missing.push(...result.missing);
    claims.push(...result.claims);
    if (RANK[result.status] > RANK[status]) status = result.status;
  }
  if (!predictions.length) {
    status = 'pending';
    for (const condition of conditions) {
      missing.push({ flow: null, condition, side: CONDITION_SIDE[condition], periods: windows([period]) });
    }
  }
  return {
    contract: clause.id,
    kind: clause.kind,
    sources: requirement.sources,
    period: [requirement.from, requirement.until],
    status,
    flows,
    missing,
    claims,
    excluded: [...excluded.values()]
  };
}

export function jointReview({ snapshot, promised, requirements, sets, findings }) {
  const contracts = [];
  for (const requirement of requirements) {
    const clause = promised.find(item => item.id === requirement.contract);
    contracts.push(contractReview(clause, requirement, findings, sets, snapshot));
  }
  return {
    snapshot,
    passed: contracts.every(item => item.status === 'confirmed' || item.status === 'pending'),
    contracts,
    sets: sets.map(set => ({
      digest: set.digest,
      snapshot: set.snapshot,
      actor: set.actor,
      at: set.at,
      window: [set.from, set.until],
      records: set.observations.length
    }))
  };
}

export function blockers(result) {
  return result.contracts
    .filter(item => item.status === 'conflict' || item.status === 'drift')
    .map(item => ({ contract: item.contract, kind: item.kind, status: item.status, claims: item.claims }));
}

export function submissionEffects(before, after, set) {
  const touched = new Set(set.observations.map(tuple));
  const prior = new Map(before.contracts.map(item => [item.contract, item]));
  const effects = [];
  for (const current of after.contracts) {
    const flows = new Set(current.flows.map(item => tuple(item.flow)));
    if (![...touched].some(key => flows.has(key))) continue;
    const previous = prior.get(current.contract);
    const filled = [];
    for (const old of previous?.missing ?? []) {
      const key = old.flow ? tuple(old.flow) : '';
      const now = current.missing.find(item => (item.flow ? tuple(item.flow) : '') === key
        && item.condition === old.condition);
      const remaining = (now?.periods ?? []).map(([start, end]) => [date(start), date(end)]);
      const spans = remaining.reduce((left, interval) => left.flatMap(span => subtract(span, [interval])),
        old.periods.map(([start, end]) => [date(start), date(end)]));
      if (spans.length) {
        filled.push({ flow: old.flow, condition: old.condition, periods: windows(spans) });
      }
    }
    effects.push({
      contract: current.contract,
      kind: current.kind,
      before: previous?.status ?? 'pending',
      after: current.status,
      filled,
      missing: current.missing
    });
  }
  return effects;
}
