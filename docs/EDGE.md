# Edge connectors (Tier 3)

A CDN or load balancer ends the TLS connection, so application code never sees the handshake. A connector copies what the edge saw into request headers. The server integration forwards them, and the ingestion API stores them. This page covers the headers, the CDN setup for each vendor, what is trusted, and what the fingerprints do today.

The decision record is DEC-033.

## What is read

| Header | Value |
| :--- | :--- |
| `tp-edge` | `cloudflare`, `fastly`, `akamai` or `other` |
| `tp-ja4` | JA4 fingerprint, for example `t13d1516h2_8daaf6152771_b0da82dd1658` |
| `tp-ja3` | JA3 MD5 hash (32 hex characters) |
| `tp-h2` | HTTP/2 fingerprint in the Akamai text format, for example `1:65536;3:1000|15663105|0|m,a,s,p` |
| `tp-tls-version` | `1.0` to `1.3` (`TLSv1.3` is accepted) |
| `tp-alpn` | `h2`, `h3` or `http/1.1` |

Each value is checked against a strict format and dropped when it does not match, so a bad value never reaches the database. JA4 is the key. JA3 is a secondary value only, because Chrome randomizes the order of TLS extensions and one browser then produces many JA3 hashes.

## Trust

- The ingestion API reads these headers only from a request with a valid API key (a server-side integration). The browser sensor cannot send them.
- A visitor can send a `tp-ja4` header to your origin. The CDN rule must overwrite or remove every incoming `tp-*` header. The Cloudflare Worker wrapper does this itself: it drops every incoming copy and sets the values from `request.cf`.
- The Next.js and Express middleware drop `tp-*` headers by default. Set `trustEdgeHeaders: true` only when the CDN rule overwrites them and the origin cannot be reached without passing the CDN. Otherwise a visitor could send a fake fingerprint (and a fake `tp-edge` value).

## Cloudflare

Use the Worker wrapper (`trafficPulseWorker`). It reads:

- `request.cf.tlsVersion` and `request.cf.httpProtocol`, available on every plan.
- `request.cf.botManagement.ja4` and `request.cf.botManagement.ja3Hash`, which need Bot Management (Enterprise). On other plans no fingerprint is stored and only the version and protocol are.

No HTTP/2 fingerprint is read from Cloudflare.

## Fastly

Fastly exposes `tls.client.ja4` and `tls.client.ja3_md5` in VCL (available in `vcl_recv`). Set the headers before the request goes to your origin, and do it first so a visitor's copy is replaced:

```vcl
sub vcl_recv {
  unset req.http.tp-edge;
  unset req.http.tp-ja4;
  unset req.http.tp-ja3;
  unset req.http.tp-h2;
  unset req.http.tp-tls-version;
  unset req.http.tp-alpn;
  set req.http.tp-edge = "fastly";
  set req.http.tp-ja4 = tls.client.ja4;
  set req.http.tp-ja3 = tls.client.ja3_md5;
}
```

Your origin integration (Express or Next.js middleware, with `trustEdgeHeaders: true`) then forwards the headers. The `tp-h2` header can stay empty.

## Akamai

Akamai Bot Manager can add the JA4 client TLS fingerprint to the request as a header whose name you choose (advanced setting `ja4-fingerprint`, one header name). Choose `tp-ja4`. Add `tp-edge: akamai` with a Property Manager rule that sets a request header, and make the same rule remove any incoming `tp-*` header first. Akamai's HTTP/2 fingerprint can be written to `tp-h2` in the text format above where your property exposes it.

Field names and plan requirements were checked against each vendor's published documentation in December 2026. They have not been tested against a live account (see below).

## What the fingerprints do today

- They are stored on the event (`edgeSource`, `ja4`, `ja3`, `h2Fingerprint`, `tlsVersion`, `alpn`). Reporting which tier each site uses comes with the live dashboard work (Phase 3 item 3). On plans without Bot Management, Cloudflare gives only the TLS version and protocol, so a site should count as Tier 3 only when a fingerprint is present.
- A request that is unsure and comes from a non-browser User-Agent or a data centre network enters the review queue as a `tls_fingerprint` item after `REVIEW_MIN_COUNT` sightings. A fingerprint on an ordinary browser request is never queued, so a fingerprint shared by a whole browser family cannot flood the queue (the rule DEC-016 uses for User-Agents).
- A person can approve a fingerprint with a label. That writes a known fact of kind `tls_fingerprint` (also accepted at `/api/v1/admin/known-facts`). A later request with that JA4 (or JA3) is labelled on the fast path as `inferred`, but only when nothing stronger decides it. An approved fingerprint is checked after a signed request, a published IP range, reverse DNS and a declared identity, because many clients share one JA4 (every program on the same HTTP library) and it must never override hard evidence.
- They carry no weight in evidence scoring. A weight needs labelled edge traffic, which does not exist yet.

## Not tested yet

The adapters are tested on fixtures only. Nothing here has run against a live Cloudflare, Fastly or Akamai account. Still to do when accounts exist: confirm the field names and plan limits, record real JA4 values for common browsers and agent frameworks, and measure whether a fingerprint adds accuracy.
