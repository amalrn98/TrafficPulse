import type { ActorType, ReferralType } from '@trafficpulse/classifier';

/**
 * The five ways an AI vendor reaches a site (README "How AI traffic reaches a site"),
 * plus three control modes so the dataset also holds the traffic the AI modes must be
 * told apart from.
 */
export type AiMode = 'training_crawl' | 'search_index' | 'user_fetch' | 'browser_agent' | 'app_link_click';
export type ControlMode = 'search_crawl' | 'human_visit' | 'script';
export type TrafficMode = AiMode | ControlMode;

export const AI_MODES: readonly AiMode[] = ['training_crawl', 'search_index', 'user_fetch', 'browser_agent', 'app_link_click'];
export const CONTROL_MODES: readonly ControlMode[] = ['search_crawl', 'human_visit', 'script'];

/** Client platforms. `server` is used for clients that run no browser (crawlers, fetchers, scripts). */
export type ClientPlatform = 'android' | 'ios' | 'windows' | 'macos' | 'linux';
export type Platform = ClientPlatform | 'server';
export const CLIENT_PLATFORMS: readonly ClientPlatform[] = ['android', 'ios', 'windows', 'macos', 'linux'];

/**
 * How sure we are that a profile matches what the vendor really sends.
 * - documented: the vendor publishes it (User-Agent, IP list, signing)
 * - observed: seen in real traffic by a harness run with provenance `real_agent`
 * - assumed: our best description until a real-agent run confirms or corrects it
 */
export type ProfileBasis = 'documented' | 'observed' | 'assumed';

/** Where a request's IP address comes from. */
export type IpSource =
  /** An address inside the vendor's published ranges in packages/classifier/data/ip-ranges.json */
  | 'vendor_published'
  /** A cloud or hosting network (the vendor publishes no ranges, or the agent runs in a generic cloud) */
  | 'datacenter'
  /** A home or mobile connection (a person, or an agent running on the person's own device) */
  | 'residential';

/**
 * How a link opened from an AI app is shown.
 * - default_browser: the system browser (desktop apps, most Android and iOS settings)
 * - custom_tab: Android Custom Tabs. Same engine and User-Agent as Chrome, no WebView marker
 * - android_webview: an Android WebView inside the app (`; wv)` token, maybe X-Requested-With)
 * - ios_safari_view: SFSafariViewController. Looks like Safari
 * - ios_webview: WKWebView inside the app. No `Safari/` token in the User-Agent
 */
export type LinkOpen = 'default_browser' | 'custom_tab' | 'android_webview' | 'ios_safari_view' | 'ios_webview';

/** Where a browser agent runs. */
export type AgentHost = 'cloud' | 'local';

/** Browser-sensor signals a profile produces (used by the simulated driver only). */
export interface SensorProfile {
  webdriver: boolean;
  /** Software WebGL renderer (SwiftShader), only reported when behaviour signals are on. */
  softwareRenderer: boolean;
  /** Pointer movement with variety, as a person makes. */
  humanInteraction: boolean;
  /**
   * False when the site has not turned behaviour signals on (the default, DEC-005). The sensor
   * then sends no WebGL renderer, mouse or scroll entropy, and no interaction count, whoever
   * the visitor is. Default true.
   */
  behavior?: boolean;
  /** Pointer movement made by a script: some interaction, with less variety than a person. */
  scripted?: boolean;
}

/** One request profile: what a client sends in one mode. */
export interface ModeProfile {
  basis: ProfileBasis;
  /** Vendor documentation for this profile, when there is one. */
  sourceUrl?: string;
  note?: string;
  /** Fixed User-Agent. Browser modes leave it empty and take it from the platform template. */
  userAgent?: string;
  /** Extra request headers (lower-case names). */
  headers?: Record<string, string>;
  ipSource: IpSource;
  /** With `vendor_published`: the named range list the address comes from (for example OAI-SearchBot). Defaults to the family's first list. */
  rangeList?: string;
  /** AS number used for data centre addresses (simulated network evidence). */
  asn?: number;
  /** The client sends HTTP Message Signatures (Web Bot Auth). */
  signs?: boolean;
  /** Forward-confirmed reverse DNS the vendor supports for this crawler. */
  rdnsHost?: string;
  /** Browser modes only. */
  agentHost?: AgentHost;
  /** Browser modes only: platforms this profile runs on. Defaults to all five. */
  platforms?: readonly ClientPlatform[];
  /** Browser modes only: the browser brand on desktop (Chrome unless set). */
  desktopBrowser?: 'chrome' | 'edge';
  sensor?: SensorProfile;
}

/** How links in the vendor's AI app reach a site. */
export interface LinkClickProfile {
  basis: ProfileBasis;
  sourceUrl?: string;
  note?: string;
  /** Referrer sent with the click, e.g. https://chatgpt.com/ */
  referrer?: string;
  /** utm_source the app adds to outbound links. */
  utmSource?: string;
  /** Android package name of the app, e.g. com.openai.chatgpt */
  androidPackage?: string;
  /** App name used for the in-app browser field, e.g. ChatGPT */
  appName: string;
  /** Expected referralSource, as the dashboard names it, e.g. chatgpt */
  referralSource: string;
  /** How links open per platform. Platforms not listed open in the default browser. */
  linkOpen?: Partial<Record<ClientPlatform, readonly LinkOpen[]>>;
  /** Platforms the app exists on. Defaults to all five. */
  platforms?: readonly ClientPlatform[];
}

/** Everything the harness knows about one vendor, per mode. Unknown modes are left out. */
export interface VendorProfile {
  id: string;
  name: string;
  /** Actor family the classifier is expected to report. */
  family: string;
  modes: {
    training_crawl?: ModeProfile;
    search_index?: ModeProfile;
    user_fetch?: ModeProfile;
    browser_agent?: ModeProfile;
    app_link_click?: LinkClickProfile;
  };
  /** Why a mode has no profile, e.g. "no separate training crawler". Shown in the coverage report. */
  gaps?: Partial<Record<AiMode, string>>;
}

/** Ground truth for one harness event. */
export interface GroundTruth {
  vendor: string;
  family: string;
  mode: TrafficMode;
  platform: Platform;
  /** Expected actor label. */
  actorType: Exclude<ActorType, 'unknown'>;
  /** Expected referral, for visits that come from an AI answer or search result. */
  referralType?: ReferralType;
  referralSource?: string;
  /** In-app browser, when the visit opens inside an app. */
  inApp?: { app: string; linkOpen: LinkOpen };
  agentHost?: AgentHost;
  /** The client runs JavaScript, so the browser sensor can see it. */
  runsJs: boolean;
  basis: ProfileBasis;
  sourceUrl?: string;
}

/** One cell of the matrix: a vendor x mode x platform (x variant) combination. */
export interface HarnessCell {
  /** Stable id, safe in a URL path: vendor.mode.platform[.variant] */
  id: string;
  label: GroundTruth;
  /** Fixed request shape. Built per event by requests.ts. */
  userAgent: string;
  headers: Record<string, string>;
  ipSource: IpSource;
  /** See ModeProfile.rangeList. */
  rangeList?: string;
  asn?: number;
  rdnsHost?: string;
  signs?: boolean;
  referrer?: string;
  utmSource?: string;
  sensor?: SensorProfile;
  /**
   * Session pattern id (see sessions.ts) for multi-page runs, when the cell should behave like something
   * other than its mode. A script that claims an agent's User-Agent uses the pattern of that agent, so the
   * session timing evidence cannot give it away.
   */
  sessionPattern?: string;
  note?: string;
}

/** A mode the matrix cannot fill yet, kept so the coverage report lists it. */
export interface MatrixGap {
  vendor: string;
  mode: AiMode;
  reason: string;
}
