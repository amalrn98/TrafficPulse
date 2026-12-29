'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { ACTOR_TYPES_FOR_REVIEW } from '@/lib/review-types';

interface ReviewSample {
  eventId: string;
  timestamp: string;
  path: string;
  userAgent: string;
  actorType: string;
  confidence: number;
  evidence: string[];
  networkType: string | null;
  asn: number | null;
}

interface ReviewItem {
  id: string;
  kind: 'user_agent' | 'asn' | 'session' | 'tls_fingerprint';
  key: string;
  count: number;
  lastSeen: string;
  currentLabel: string;
  confidence: number;
  suggestedValue: string | null;
  samples: ReviewSample[];
}

interface Summary {
  pending: number;
  approved: number;
  rejected: number;
  collecting: number;
}

const KIND_LABELS: Record<ReviewItem['kind'], string> = {
  user_agent: 'User-Agent',
  asn: 'Network (ASN)',
  tls_fingerprint: 'TLS fingerprint',
  session: 'Session',
};

const ACTOR_LABELS: Record<string, string> = {
  human_browser: 'Human',
  ai_crawler: 'AI crawler',
  ai_agent: 'AI agent',
  search_crawler: 'Search crawler',
  automation_tool: 'Automation',
  unknown: 'Unknown',
};

/**
 * Review queue panel. Everything shown here (User-Agent text, paths, evidence) comes from
 * visitors and is untrusted: it is rendered as plain text and never acted on.
 */
export function ReviewQueue({ siteId, isDemo, adminKey }: { siteId?: string; isDemo: boolean; adminKey?: string }) {
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const authHeaders = useCallback((): Record<string, string> => (adminKey ? { 'X-Admin-Key': adminKey } : {}), [adminKey]);

  const load = useCallback(async () => {
    const params = new URLSearchParams({ status: 'pending', limit: '20' });
    if (siteId) params.set('siteId', siteId);
    if (isDemo) params.set('demo', 'true');
    try {
      const res = await fetch(`/api/v1/admin/review?${params.toString()}`, { headers: authHeaders() });
      if (!res.ok) {
        if (res.status !== 401 && res.status !== 403) {
          setError(`Failed to load review queue (${res.status}).`);
        }
        return;
      }
      const json = await res.json();
      setItems(json.items || []);
      setSummary(json.summary || null);
      setError('');
    } catch {
      setError('Unable to reach server for review queue updates.');
    }
  }, [siteId, isDemo, authHeaders]);

  useEffect(() => {
    let active = true;
    const initialTimer = setTimeout(() => {
      if (active) void load();
    }, 0);
    const t = setInterval(load, 30000);
    return () => {
      active = false;
      clearTimeout(initialTimer);
      clearInterval(t);
    };
  }, [load]);

  const decide = async (item: ReviewItem, body: Record<string, unknown>) => {
    setBusy(item.id);
    setError('');
    try {
      const res = await fetch('/api/v1/admin/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ id: item.id, ...body }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json.message || json.error || `Request failed (${res.status})`);
        return;
      }
      await load();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="bg-[#0f172a]/90 border border-slate-800/80 rounded-xl p-5 shadow-xs">
      <div className="flex items-baseline justify-between mb-1">
        <h3 className="text-sm font-semibold text-slate-200">Review queue</h3>
        {summary && (
          <span className="text-[11px] text-slate-500">
            {summary.pending} waiting, {summary.approved} approved, {summary.rejected} rejected
          </span>
        )}
      </div>
      <p className="text-[11px] text-slate-500 mb-3">
        Identifiers and sessions the classifier could not settle. Approving a User-Agent or network adds a known fact, so the next request is labelled at once.
        Approved items are exported as labelled examples (<code>/api/v1/admin/review/export</code>). Text below comes from visitors.
      </p>
      {error && <p role="alert" className="text-xs text-rose-400 mb-2">{error}</p>}
      {items.length === 0 ? (
        <p className="text-[11px] text-slate-500">Nothing to review.</p>
      ) : (
        <ul className="space-y-3">
          {items.map((item) => (
            <ReviewRow key={item.id} item={item} busy={busy === item.id} onDecide={(body) => decide(item, body)} />
          ))}
        </ul>
      )}
    </div>
  );
}

function ReviewRow({ item, busy, onDecide }: { item: ReviewItem; busy: boolean; onDecide: (body: Record<string, unknown>) => void }) {
  const [actorType, setActorType] = useState<string>('automation_tool');
  const [actorName, setActorName] = useState<string>(item.suggestedValue && item.kind === 'user_agent' ? item.suggestedValue : '');
  const [factValue, setFactValue] = useState<string>(item.suggestedValue || '');
  const sample = item.samples[0];

  return (
    <li className="border border-slate-800/80 rounded-lg p-3">
      <div className="flex justify-between gap-3 text-xs mb-1">
        <span className="text-slate-400">{KIND_LABELS[item.kind]}</span>
        <span className="text-slate-500">
          {item.count.toLocaleString()} requests, now {ACTOR_LABELS[item.currentLabel] || item.currentLabel} ({Math.round(item.confidence * 100)}%)
        </span>
      </div>
      <code className="block break-all text-[11px] text-slate-300 bg-slate-900/60 rounded px-2 py-1 mb-2">
        {item.kind === 'session' && sample ? sample.userAgent : item.key}
      </code>
      {sample && (
        <p className="text-[11px] text-slate-500 mb-2 break-all">
          {sample.networkType ? `${sample.networkType}${sample.asn ? ` AS${sample.asn}` : ''}. ` : ''}
          Evidence: {sample.evidence.slice(0, 6).join(', ') || 'none'}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select value={actorType} onChange={(e) => setActorType(e.target.value)} className="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-slate-200" aria-label="Label">
          {ACTOR_TYPES_FOR_REVIEW.map((t) => (
            <option key={t} value={t}>
              {ACTOR_LABELS[t]}
            </option>
          ))}
        </select>
        <input value={actorName} onChange={(e) => setActorName(e.target.value)} placeholder="Name, e.g. ExampleBot" className="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-slate-200 w-40" aria-label="Actor name" />
        {item.kind === 'user_agent' && (
          <input value={factValue} onChange={(e) => setFactValue(e.target.value)} placeholder="Token to match" className="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-slate-200 w-36" aria-label="Token to match" />
        )}
        <button
          type="button"
          disabled={busy || !actorName.trim()}
          onClick={() => onDecide({ action: 'approve', actorType, actorName: actorName.trim(), factValue: factValue.trim() || undefined })}
          className="px-2.5 py-1 rounded bg-indigo-600 text-white disabled:opacity-40"
        >
          Approve
        </button>
        <button type="button" disabled={busy} onClick={() => onDecide({ action: 'reject' })} className="px-2.5 py-1 rounded border border-slate-700 text-slate-300 disabled:opacity-40">
          Reject
        </button>
      </div>
    </li>
  );
}
