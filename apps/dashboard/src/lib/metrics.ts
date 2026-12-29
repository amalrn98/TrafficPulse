/**
 * Prometheus metrics registry for TrafficPulse.
 * Implements high-performance in-memory counters and latency histograms
 * exportable in standard Prometheus text format.
 */

interface LatencyHistogram {
  buckets: number[]; // Upper bounds in seconds
  bucketCounts: number[];
  count: number;
  sum: number;
}

const HISTOGRAM_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

function createHistogram(): LatencyHistogram {
  return {
    buckets: HISTOGRAM_BUCKETS,
    bucketCounts: new Array(HISTOGRAM_BUCKETS.length).fill(0),
    count: 0,
    sum: 0,
  };
}

function observeHistogram(histogram: LatencyHistogram, durationSec: number) {
  if (!Number.isFinite(durationSec) || durationSec < 0) return;
  histogram.count += 1;
  histogram.sum += durationSec;
  // Store the count in the first bucket that fits. Render accumulates once.
  for (let i = 0; i < histogram.buckets.length; i++) {
    if (durationSec <= histogram.buckets[i]) {
      histogram.bucketCounts[i] += 1;
      break;
    }
  }
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

class MetricsRegistry {
  private ingestRequests: Map<string, number> = new Map();
  private ingestRejections: Map<string, number> = new Map();
  private classificationLatency: LatencyHistogram = createHistogram();
  private dbLatency: LatencyHistogram = createHistogram();
  private decisionLatency: LatencyHistogram = createHistogram();
  private decisionOutcomes: Map<string, number> = new Map();

  /** Records one decision-model call (Layer 4): its outcome and, when it answered, its latency. */
  public recordDecisionModel(outcome: 'applied' | 'not_applied' | 'error' | 'timeout', durationMs?: number) {
    const safeOutcome = escapeLabel(outcome);
    this.decisionOutcomes.set(safeOutcome, (this.decisionOutcomes.get(safeOutcome) || 0) + 1);
    if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0) {
      observeHistogram(this.decisionLatency, durationMs / 1000);
    }
  }

  /**
   * Records an ingestion request.
   */
  public recordIngestRequest(status: 'success' | 'duplicate' | 'error', actorType: string = 'unknown') {
    const key = `status="${escapeLabel(status)}",actor_type="${escapeLabel(actorType)}"`;
    this.ingestRequests.set(key, (this.ingestRequests.get(key) || 0) + 1);
  }

  /**
   * Records an ingestion rejection with a reason code.
   */
  public recordIngestRejection(reason: string) {
    const key = `reason="${escapeLabel(reason)}"`;
    this.ingestRejections.set(key, (this.ingestRejections.get(key) || 0) + 1);
  }

  /**
   * Records classification latency in milliseconds.
   */
  public recordClassificationLatencyMs(durationMs: number) {
    observeHistogram(this.classificationLatency, durationMs / 1000);
  }

  /**
   * Records database write latency in milliseconds.
   */
  public recordDbLatencyMs(durationMs: number) {
    observeHistogram(this.dbLatency, durationMs / 1000);
  }

  /**
   * Renders all collected metrics in Prometheus text format (version 0.0.4).
   */
  public renderPrometheus(): string {
    const lines: string[] = [];

    // 1. Ingest requests total
    lines.push('# HELP trafficpulse_ingest_requests_total Total number of event ingestion requests');
    lines.push('# TYPE trafficpulse_ingest_requests_total counter');
    if (this.ingestRequests.size === 0) {
      lines.push('trafficpulse_ingest_requests_total{status="success",actor_type="unknown"} 0');
    } else {
      for (const [labels, val] of this.ingestRequests.entries()) {
        lines.push(`trafficpulse_ingest_requests_total{${labels}} ${val}`);
      }
    }

    // 2. Ingest rejections total
    lines.push('# HELP trafficpulse_ingest_rejections_total Total number of rejected ingestion requests by reason');
    lines.push('# TYPE trafficpulse_ingest_rejections_total counter');
    if (this.ingestRejections.size === 0) {
      lines.push('trafficpulse_ingest_rejections_total{reason="none"} 0');
    } else {
      for (const [labels, val] of this.ingestRejections.entries()) {
        lines.push(`trafficpulse_ingest_rejections_total{${labels}} ${val}`);
      }
    }

    // 3. Classification latency histogram
    lines.push('# HELP trafficpulse_classification_duration_seconds Epistemic classification latency in seconds');
    lines.push('# TYPE trafficpulse_classification_duration_seconds histogram');
    let cumulative = 0;
    for (let i = 0; i < this.classificationLatency.buckets.length; i++) {
      cumulative += this.classificationLatency.bucketCounts[i];
      lines.push(`trafficpulse_classification_duration_seconds_bucket{le="${this.classificationLatency.buckets[i]}"} ${cumulative}`);
    }
    lines.push(`trafficpulse_classification_duration_seconds_bucket{le="+Inf"} ${this.classificationLatency.count}`);
    lines.push(`trafficpulse_classification_duration_seconds_sum ${this.classificationLatency.sum.toFixed(6)}`);
    lines.push(`trafficpulse_classification_duration_seconds_count ${this.classificationLatency.count}`);

    // 4. DB latency histogram
    lines.push('# HELP trafficpulse_db_duration_seconds Database persistence latency in seconds');
    lines.push('# TYPE trafficpulse_db_duration_seconds histogram');
    let dbCumulative = 0;
    for (let i = 0; i < this.dbLatency.buckets.length; i++) {
      dbCumulative += this.dbLatency.bucketCounts[i];
      lines.push(`trafficpulse_db_duration_seconds_bucket{le="${this.dbLatency.buckets[i]}"} ${dbCumulative}`);
    }
    lines.push(`trafficpulse_db_duration_seconds_bucket{le="+Inf"} ${this.dbLatency.count}`);
    lines.push(`trafficpulse_db_duration_seconds_sum ${this.dbLatency.sum.toFixed(6)}`);
    lines.push(`trafficpulse_db_duration_seconds_count ${this.dbLatency.count}`);

    lines.push('# HELP trafficpulse_decision_model_total Decision-model calls by outcome');
    lines.push('# TYPE trafficpulse_decision_model_total counter');
    for (const [outcome, n] of this.decisionOutcomes) lines.push(`trafficpulse_decision_model_total{outcome="${outcome}"} ${n}`);
    lines.push('# HELP trafficpulse_decision_model_duration_seconds Decision-model latency in seconds');
    lines.push('# TYPE trafficpulse_decision_model_duration_seconds histogram');
    let dmCumulative = 0;
    for (let i = 0; i < this.decisionLatency.buckets.length; i++) {
      dmCumulative += this.decisionLatency.bucketCounts[i];
      lines.push(`trafficpulse_decision_model_duration_seconds_bucket{le="${this.decisionLatency.buckets[i]}"} ${dmCumulative}`);
    }
    lines.push(`trafficpulse_decision_model_duration_seconds_bucket{le="+Inf"} ${this.decisionLatency.count}`);
    lines.push(`trafficpulse_decision_model_duration_seconds_sum ${this.decisionLatency.sum.toFixed(6)}`);
    lines.push(`trafficpulse_decision_model_duration_seconds_count ${this.decisionLatency.count}`);

    return lines.join('\n') + '\n';
  }
}

// Global singleton for the process
export const metricsRegistry = new MetricsRegistry();

