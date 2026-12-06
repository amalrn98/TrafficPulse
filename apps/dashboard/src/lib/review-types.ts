/** Review item kinds. Shared by the server code and the dashboard page. */
export type ReviewKind = 'user_agent' | 'asn' | 'session' | 'tls_fingerprint';

export const REVIEW_KINDS: readonly ReviewKind[] = ['user_agent', 'asn', 'session', 'tls_fingerprint'];

/** Labels a reviewer can give. */
export const ACTOR_TYPES_FOR_REVIEW = ['human_browser', 'ai_crawler', 'ai_agent', 'search_crawler', 'automation_tool'] as const;
