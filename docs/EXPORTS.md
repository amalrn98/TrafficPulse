# Warehouse Exports

TrafficPulse can hand its classified events to a data warehouse in two ways (DEC-043). Both are off until you use them, and both write the same columns.

## 1. Download

```bash
curl -H "Authorization: Bearer tp_tok_..." \
  "https://dash.example/api/v1/export/events?siteId=<id>&from=2026-01-01T00:00:00Z&to=2026-01-08T00:00:00Z&format=ndjson" \
  -o events.ndjson
```

- Needs the analyst role (an analyst token, an SSO analyst or the admin key). A site-scoped token can export only its sites.
- `from` and `to` are ISO times; the range is `[from, to)`, at most 31 days. Without them you get the last 24 hours.
- `format` is `ndjson` (default) or `csv`. CSV cells that start with `=`, `+`, `-`, `@`, a tab or a carriage return get a leading `'`, so a spreadsheet does not run them as formulas.
- At most `EXPORT_MAX_ROWS` rows per request (default 1,000,000), oldest first. Page with a later `from` for more.
- Each download is written to the audit log (`data.export`).

## 2. Object storage, every hour

Set these on one server process:

```bash
EXPORT_WORKER=true
EXPORT_S3_ENDPOINT=https://s3.us-east-1.amazonaws.com   # or https://<account>.r2.cloudflarestorage.com, https://storage.googleapis.com, http://minio:9000
EXPORT_S3_BUCKET=my-trafficpulse-export
EXPORT_S3_REGION=us-east-1                              # R2: auto
EXPORT_S3_ACCESS_KEY_ID=...
EXPORT_S3_SECRET_ACCESS_KEY=...
```

Each closed hour of each site becomes one gzipped NDJSON file:

```
<EXPORT_S3_PREFIX>events/site_id=<site id>/dt=YYYY-MM-DD/hour=HH.ndjson.gz
```

The path uses Hive-style partitions, so BigQuery, Athena, Snowflake, Databricks and ClickHouse can read `site_id` and `dt` as columns. An hour with no events writes no file.

- The worker runs every `EXPORT_INTERVAL_MIN` minutes (default 15) and exports an hour once it is `EXPORT_LAG_MIN` minutes old (default 10). It works off a backlog 48 hours per site per run.
- A table `ExportCursor` remembers how far each site has been written. A failed upload is retried on the next run; the cursor moves only after a successful upload.
- The key is fixed per site and hour, so a repeated upload overwrites the same file instead of adding a duplicate.
- A new site starts at `EXPORT_START` (default: 24 hours before the process started) or at the hour it was created, whichever is later.
- **Late events are not exported.** An event stored after its hour has been exported (a queue backlog longer than `EXPORT_LAG_MIN`, or an integration that sends with delay) stays in the dashboard but is not in the file. Raise `EXPORT_LAG_MIN` if this matters, or re-export a range with the download endpoint.
- Requests are signed with AWS Signature Version 4 and sent path-style (`<endpoint>/<bucket>/<key>`). Give the key write access to the bucket and prefix only. The endpoint must be https in production unless `EXPORT_S3_ALLOW_HTTP=true` (for a MinIO on a private network).

## Columns

| Column | Notes |
|---|---|
| `id`, `siteId`, `timestamp` | `timestamp` is an ISO time in UTC. |
| `path`, `method`, `statusCode`, `durationMs` | The path is stored without its query string. |
| `actorType`, `actorName`, `actorFamily`, `activityType`, `verificationStatus` | The classification. |
| `confidence`, `confidenceType` | `confidenceType` is `calibrated` for a calibrated model probability, otherwise null (heuristic). |
| `trafficCategory`, `botIdentifier`, `intent`, `vendorId`, `agentMode` | |
| `referralType`, `referralSource` | For example `ai_answer` and `chatgpt`. The referer itself is not exported. |
| `networkType`, `asn`, `ip` | The IP is the masked one stored on the event. |
| `userAgent`, `clientOs`, `clientBrowser`, `clientMobile`, `inAppBrowser`, `inAppName` | |
| `signatureStatus`, `signatureAgent` | Web Bot Auth outcome. |
| `integrationTier`, `sessionId` | |
| `evidence` | Array of evidence codes (space-separated in CSV). |
| `modelName`, `modelTop`, `modelApplied` | Decision model answer, when it ran (DEC-039). |

Not exported: the referer (it can carry query strings), raw client hints and headers, per-class scores, edge fingerprints and demo data.

## Loading examples

BigQuery:

```sql
LOAD DATA INTO trafficpulse.events
FROM FILES (format = 'JSON', uris = ['gs://my-bucket/trafficpulse/events/*'],
            hive_partition_uri_prefix = 'gs://my-bucket/trafficpulse/events')
WITH PARTITION COLUMNS;
```

Snowflake:

```sql
CREATE STAGE tp_stage URL = 's3://my-trafficpulse-export/trafficpulse/events/' CREDENTIALS = (...)
  FILE_FORMAT = (TYPE = JSON COMPRESSION = GZIP);
COPY INTO events FROM @tp_stage MATCH_BY_COLUMN_NAME = CASE_INSENSITIVE;
```

Neither example has been run against a real warehouse yet; the upload was tested against a local server that checks the signature headers, not against S3, R2 or GCS.
