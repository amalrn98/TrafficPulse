/**
 * Example: Cloudflare Workers integration
 *
 * Deploy with: wrangler deploy
 *
 * Required Cloudflare Secrets (set via wrangler secret put):
 *   TRAFFICPULSE_SITE_ID   - Your registered site ID
 *   TRAFFICPULSE_API_KEY   - Your site API key
 *   TRAFFICPULSE_API_HOST  - URL of your TrafficPulse instance
 */
import { trafficPulseWorker } from '@trafficpulse/middleware';

interface Env {
  TRAFFICPULSE_SITE_ID: string;
  TRAFFICPULSE_API_KEY: string;
  TRAFFICPULSE_API_HOST: string;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const wrapped = trafficPulseWorker(
      async (): Promise<Response> => {
        // Put your existing worker handler here.
        // The middleware adds classification headers to the HTTP response:
        //   X-TrafficPulse-ActorType
        //   X-TrafficPulse-Verification
        //   X-TrafficPulse-Bot (when a bot identifier matches)
        //   X-TrafficPulse-Category (legacy)
        return new Response('Hello from Cloudflare Worker with TrafficPulse', {
          headers: { 'Content-Type': 'text/plain' },
        });
      },
      {
        siteId: env.TRAFFICPULSE_SITE_ID,
        apiKey: env.TRAFFICPULSE_API_KEY,
        apiHost: env.TRAFFICPULSE_API_HOST,
      }
    );
    return wrapped(request, env, ctx);
  },
};
