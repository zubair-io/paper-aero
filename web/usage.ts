export interface UsageRow {
  endpoint_id: string;
  model: string;
  session_id: string;
  input: number;
  output: number;
  cached: number;
  ms: number;
  usd: number | null;
  outcome: string;
}

export interface UsageSummary {
  endpoint_id: string;
  model: string;
  requests: number;
  sessions: number;
  verified_sessions: number;
  passed_sessions: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  total_tokens: number;
  total_ms: number;
  known_usd: number;
  unknown_price_count: number;
  mean_latency_ms: number;
  output_tokens_per_sec: number;
  quality: number | null;
}

interface Accumulator {
  requests: number;
  input: number;
  output: number;
  cached: number;
  ms: number;
  usd: number;
  unknownPrices: number;
  sessions: Set<string>;
  passedSessions: Set<string>;
  knownSessions: Set<string>;
}

/**
 * Aggregate usage by endpoint and model.
 *
 * Quality is the fraction of verified sessions whose last passed/failed outcome
 * was passed, using chronological input order. Sessions with only unknown
 * outcomes are not verified, and quality is null when a group has no verified
 * sessions. Throughput uses total output tokens
 * over total request duration, and is 0 when that duration is zero.
 */
export function summarize(rows: UsageRow[]): UsageSummary[] {
  const groups = new Map<string, Map<string, Accumulator>>();

  for (const row of rows) {
    let models = groups.get(row.endpoint_id);
    if (!models) {
      models = new Map<string, Accumulator>();
      groups.set(row.endpoint_id, models);
    }

    let group = models.get(row.model);
    if (!group) {
      group = {
        requests: 0,
        input: 0,
        output: 0,
        cached: 0,
        ms: 0,
        usd: 0,
        unknownPrices: 0,
        sessions: new Set<string>(),
        passedSessions: new Set<string>(),
        knownSessions: new Set<string>(),
      };
      models.set(row.model, group);
    }

    group.requests += 1;
    group.input += row.input;
    group.output += row.output;
    group.cached += row.cached;
    group.ms += row.ms;
    group.sessions.add(row.session_id);

    if (row.usd === null) {
      group.unknownPrices += 1;
    } else {
      group.usd += row.usd;
    }

    if (row.outcome === "passed") {
      group.passedSessions.add(row.session_id);
      group.knownSessions.add(row.session_id);
    } else if (row.outcome === "failed") {
      group.knownSessions.add(row.session_id);
      group.passedSessions.delete(row.session_id);
    }
  }

  const summaries: UsageSummary[] = [];
  for (const [endpoint_id, models] of groups) {
    for (const [model, group] of models) {
      summaries.push({
        endpoint_id,
        model,
        requests: group.requests,
        sessions: group.sessions.size,
        verified_sessions: group.knownSessions.size,
        passed_sessions: group.passedSessions.size,
        input_tokens: group.input,
        output_tokens: group.output,
        cached_tokens: group.cached,
        total_tokens: group.input + group.output,
        total_ms: group.ms,
        known_usd: group.usd,
        unknown_price_count: group.unknownPrices,
        mean_latency_ms: group.ms / group.requests,
        output_tokens_per_sec:
          group.ms > 0 ? (group.output * 1000) / group.ms : 0,
        quality:
          group.knownSessions.size === 0
            ? null
            : group.passedSessions.size / group.knownSessions.size,
      });
    }
  }

  return summaries;
}
