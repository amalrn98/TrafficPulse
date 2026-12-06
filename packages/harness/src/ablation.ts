import { ClientTelemetrySignals } from '@trafficpulse/classifier';

/**
 * Measurement switch for Phase 2 item 8. With HARNESS_WITHOUT_NEW_SENSOR_CHECKS=1 the harness
 * hides the new sensor fields from the classifier (the payload stored in the dataset is not
 * changed), so the same traffic can be scored before and after the checks. The plugin check
 * reads a field that was always sent, so it is switched off by reporting plugins as present.
 */
const NEW_FIELDS = ['navigatorConsistency', 'languagesPresent', 'windowConsistency', 'jsTimingMs', 'pointerStraightness', 'pointerSpeedCv', 'clickWithoutPointer'] as const;

export function withoutNewChecks(): boolean {
  return process.env.HARNESS_WITHOUT_NEW_SENSOR_CHECKS === '1';
}

export function applyAblation(cs: ClientTelemetrySignals | undefined): ClientTelemetrySignals | undefined {
  if (!cs || !withoutNewChecks()) return cs;
  const copy: Record<string, unknown> = { ...cs };
  for (const f of NEW_FIELDS) delete copy[f];
  copy.hasPlugins = true;
  return copy as ClientTelemetrySignals;
}
