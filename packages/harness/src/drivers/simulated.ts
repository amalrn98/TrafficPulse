import { TestSite, Tier, VisitObservations, harnessPath, newVisitId } from '../site';
import { beaconHeaders, cellUrl, rawGet, rawPost, simulatedSensorPayload, varyCell } from '../requests';
import { HarnessCell } from '../types';

/**
 * Replays a cell's profile with plain HTTP: one page request with exactly the profile's
 * headers (seen by the middleware), and, for clients that run JavaScript, the sensor
 * beacon built from the profile (seen by the browser sensor tier).
 */
export async function runSimulatedVisit(site: TestSite, runId: string, cell: HarnessCell, sequence: number, timeoutMs = 3000): Promise<VisitObservations | undefined> {
  const visitId = newVisitId();
  const path = harnessPath(runId, cell.id, visitId);
  const { userAgent, headers } = varyCell(cell, sequence);
  await rawGet(cellUrl(site.origin, path, cell), userAgent, headers, cell.referrer);

  const tiers: Tier[] = ['middleware'];
  if (cell.label.runsJs && cell.sensor) {
    tiers.push('browser_sensor');
    await rawPost(`${site.origin}/api/v1/events?siteId=harness-site`, userAgent, beaconHeaders(headers), simulatedSensorPayload(cell, path, userAgent, sequence));
  }
  await site.waitFor(cell.id, visitId, tiers, timeoutMs);
  return site.visits.get(`${cell.id}/${visitId}`);
}
