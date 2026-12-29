/**
 * TrafficPulse browser sensor.
 * Privacy-first, zero-dependency client telemetry sensor with opt-out,
 * idempotency, and clean teardown support.
 */

export interface TrackerConfig {
  siteId: string;
  apiHost?: string;
  autoTrack?: boolean;
  respectDnt?: boolean;
  /**
   * Set to true to collect behavioural signals (mouse entropy, scroll entropy, and WebGL renderer).
   * Default is false (opt-in required for GDPR and ePrivacy compliance).
   */
  enableBehavior?: boolean;
  /**
   * @deprecated Use enableBehavior instead. Setting disableBiometrics to false equals enableBehavior set to true.
   */
  disableBiometrics?: boolean;
}

export interface CollectedTelemetry {
  siteId: string;
  idempotencyKey: string;
  path: string;
  method: string;
  userAgent: string;
  /** Value of document.referrer for the page view. The server removes query strings. */
  referer?: string;
  /** Value of utm_source from the page URL, when present. */
  utmSource?: string;
  timestamp: string;
  clientSignals: {
    webdriver: boolean;
    hasChromeObject: boolean;
    hasPlugins: boolean;
    screenConsistency: boolean;
    /** Environment checks. Only booleans leave the page, never raw navigator values. */
    navigatorConsistency: boolean;
    languagesPresent: boolean;
    windowConsistency: boolean;
    /** Rendering engine from feature tests (gecko, blink, or webkit). Compared with the User-Agent on the server. */
    engine?: 'gecko' | 'blink' | 'webkit';
    /** Milliseconds taken by a short fixed loop. Recorded only and carries no weight. */
    jsTimingMs?: number;
    webglRenderer?: string;
    mouseEntropy?: number;
    scrollEntropy?: number;
    /** Behavioural checks. Collected only when enableBehavior is true (DEC-005). */
    pointerStraightness?: number;
    pointerSpeedCv?: number;
    clickWithoutPointer?: boolean;
    interactionCount: number;
    dwellTimeMs: number;
    viewportWidth: number;
    viewportHeight: number;
  };
}

interface NavigatorLike {
  userAgent?: string;
  webdriver?: unknown;
  plugins?: { length: number };
  languages?: { length: number };
  doNotTrack?: string;
  msDoNotTrack?: string;
  globalPrivacyControl?: boolean;
  buildID?: unknown;
  userAgentData?: unknown;
  vendor?: string;
  sendBeacon?: (url: string, data?: BodyInit | null) => boolean;
}

interface WindowLike {
  chrome?: unknown;
  doNotTrack?: string;
  mozInnerScreenX?: unknown;
  GestureEvent?: unknown;
  outerWidth?: number;
  outerHeight?: number;
  innerWidth?: number;
  innerHeight?: number;
  scrollY?: number;
  screen?: Screen;
  localStorage?: Storage;
  TrafficPulse?: TrafficPulseTracker;
}

export class TrafficPulseTracker {
  private config: TrackerConfig;
  private startTime: number = Date.now();
  private mouseCoords: Array<{ x: number; y: number; t: number }> = [];
  private scrollDeltas: number[] = [];
  private interactionCount: number = 0;
  private clickWithoutPointer: boolean = false;
  private lastPointerType: string | undefined;
  private hasDispatched: boolean = false;
  /** Path of the active page view. Kept so an SPA view can be sent after the URL changes. */
  private pagePath: string | undefined = typeof location !== 'undefined' ? location.pathname : undefined;
  /** document.referrer applies to the first page view only. Later SPA views come from this site. */
  private isFirstView: boolean = true;
  private currentIdempotencyKey: string = '';
  private isDestroyed: boolean = false;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private origPushState?: typeof history.pushState;
  private wrappedPushState?: typeof history.pushState;
  private listeners: Array<{ target: EventTarget; type: string; handler: EventListenerOrEventListenerObject; capture: boolean }> = [];

  constructor(customConfig?: Partial<TrackerConfig>) {
    this.config = {
      ...this.parseScriptAttributes(),
      ...customConfig,
    };

    this.currentIdempotencyKey = this.generateIdempotencyKey();

    if (typeof window !== 'undefined' && !this.isOptedOut()) {
      this.start();
    }
  }

  private start(): void {
    this.isDestroyed = false;
    if (this.listeners.length === 0) {
      this.initListeners();
    }
    if (this.config.autoTrack !== false && this.config.siteId) {
      this.scheduleFlush(2000);
    }
  }

  private scheduleFlush(delayMs: number): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      if (!this.hasDispatched && !this.isDestroyed) {
        this.flush();
      }
    }, delayMs);
  }

  private generateIdempotencyKey(): string {
    const uuid = typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : '';
    if (uuid) {
      return `tp_${uuid}`;
    }
    const rand = Math.random().toString(36).substring(2, 9);
    return `tp_${Date.now()}_${rand}`;
  }

  /**
   * Check whether the visitor opted out via Do Not Track (DNT), GPC, or local preference.
   */
  public isOptedOut(): boolean {
    if (typeof window === 'undefined') return true;

    try {
      if (window.localStorage && window.localStorage.getItem('trafficpulse_opt_out') === '1') {
        return true;
      }
    } catch {
      // Storage access is blocked by browser privacy policy.
    }

    if (this.config.respectDnt !== false) {
      const nav = window.navigator as unknown as NavigatorLike;
      const win = window as unknown as WindowLike;
      if (nav.doNotTrack === '1' || win.doNotTrack === '1' || nav.msDoNotTrack === '1') {
        return true;
      }
      if (nav.globalPrivacyControl === true) {
        return true;
      }
    }

    return false;
  }

  /**
   * Save the opt-out preference and stop telemetry collection.
   */
  public optOut(): void {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem('trafficpulse_opt_out', '1');
      }
    } catch {
      // Storage access is blocked.
    }
    this.teardown();
  }

  /**
   * Clear the opt-out preference and resume collection if DNT and GPC allow it.
   */
  public optIn(): void {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem('trafficpulse_opt_out');
      }
    } catch {
      // Storage access is blocked.
    }
    if (typeof window !== 'undefined' && !this.isOptedOut() && this.isDestroyed) {
      this.hasDispatched = false;
      this.currentIdempotencyKey = this.generateIdempotencyKey();
      this.start();
    }
  }

  private isBehaviorEnabled(): boolean {
    if (this.config.enableBehavior === true) return true;
    if (this.config.enableBehavior === undefined && this.config.disableBiometrics === false) return true;
    return false;
  }

  private parseScriptAttributes(): TrackerConfig {
    if (typeof document === 'undefined') {
      return { siteId: '' };
    }
    const currentScript =
      (document.currentScript as HTMLScriptElement | null) ||
      (typeof document.querySelector === 'function' ? document.querySelector('script[data-site-id]') : null);

    const disableBiometricsAttr = currentScript?.getAttribute('data-disable-biometrics');
    const enableBehaviorAttr = currentScript?.getAttribute('data-enable-behavior');

    let enableBehavior: boolean | undefined;
    if (enableBehaviorAttr === 'true') enableBehavior = true;
    else if (enableBehaviorAttr === 'false') enableBehavior = false;

    let disableBiometrics: boolean | undefined;
    if (disableBiometricsAttr === 'true') disableBiometrics = true;
    else if (disableBiometricsAttr === 'false') disableBiometrics = false;

    return {
      siteId: currentScript?.getAttribute('data-site-id') || '',
      apiHost: currentScript?.getAttribute('data-api-host') || '',
      autoTrack: currentScript?.getAttribute('data-auto-track') !== 'false',
      respectDnt: currentScript?.getAttribute('data-respect-dnt') !== 'false',
      enableBehavior,
      disableBiometrics,
    };
  }

  private addTrackedListener(
    target: EventTarget,
    type: string,
    handler: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions | boolean
  ): void {
    target.addEventListener(type, handler, options);
    // removeEventListener requires the same capture flag, or capture listeners stay attached.
    const capture = typeof options === 'boolean' ? options : !!options?.capture;
    this.listeners.push({ target, type, handler, capture });
  }

  private initListeners(): void {
    if (typeof window === 'undefined') return;

    if (this.isBehaviorEnabled()) {
      // Touch and pen taps emit compatibility mouse events. Ignore them for pointer paths.
      const pointerHandler = (e: Event) => {
        this.lastPointerType = (e as PointerEvent).pointerType;
      };
      this.addTrackedListener(window, 'pointermove', pointerHandler, { passive: true, capture: true });
      this.addTrackedListener(window, 'pointerdown', pointerHandler, { passive: true, capture: true });

      const mouseHandler = (e: Event) => {
        const me = e as MouseEvent;
        this.interactionCount++;
        if (this.mouseCoords.length < 20 && this.isMousePointer()) {
          this.mouseCoords.push({ x: me.clientX, y: me.clientY, t: Date.now() });
        }
      };
      this.addTrackedListener(window, 'mousemove', mouseHandler, { passive: true });

      // Capture phase runs before page handlers that might call pushState and reset the path.
      const clickHandler = (e: Event) => {
        if ((e as MouseEvent).detail > 0 && this.isMousePointer() && this.mouseCoords.length < 2) {
          this.clickWithoutPointer = true;
        }
      };
      this.addTrackedListener(window, 'click', clickHandler, { passive: true, capture: true });

      const scrollHandler = () => {
        this.interactionCount++;
        if (this.scrollDeltas.length < 20) {
          this.scrollDeltas.push(window.scrollY);
        }
      };
      this.addTrackedListener(window, 'scroll', scrollHandler, { passive: true });
    }

    // Count key presses only. Never collect key values, characters, or form input.
    const keyHandler = () => {
      this.interactionCount++;
    };
    this.addTrackedListener(window, 'keydown', keyHandler, { passive: true });

    if (this.config.autoTrack === false) {
      return;
    }

    const visibilityHandler = () => {
      if (document.visibilityState === 'hidden' && !this.hasDispatched) {
        this.flush();
      }
    };
    this.addTrackedListener(document, 'visibilitychange', visibilityHandler);

    const pagehideHandler = () => {
      if (!this.hasDispatched) {
        this.flush();
      }
    };
    this.addTrackedListener(window, 'pagehide', pagehideHandler);

    // Single-page application navigation hooks.
    const origPushState = typeof history !== 'undefined' ? history.pushState : undefined;
    if (origPushState && typeof history !== 'undefined') {
      this.origPushState = origPushState;
      const wrapper = (...args: Parameters<typeof history.pushState>) => {
        const prevPayload =
          !this.hasDispatched && !this.isDestroyed && this.config.siteId && !this.isOptedOut()
            ? this.collectSignals()
            : undefined;
        origPushState.apply(history, args);
        if (prevPayload) {
          this.hasDispatched = true;
          this.sendPayload(prevPayload);
        }
        this.handleSpaNavigation();
      };
      this.wrappedPushState = wrapper;
      history.pushState = wrapper;
    }

    const popstateHandler = () => {
      // The URL already changed. pagePath still holds the page being left.
      if (!this.hasDispatched && !this.isDestroyed) this.flush();
      this.handleSpaNavigation();
    };
    this.addTrackedListener(window, 'popstate', popstateHandler);
  }

  private handleSpaNavigation(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.hasDispatched = false;
    this.isFirstView = false;
    this.pagePath = typeof location !== 'undefined' ? location.pathname : undefined;
    this.startTime = Date.now();
    this.mouseCoords = [];
    this.scrollDeltas = [];
    this.interactionCount = 0;
    this.clickWithoutPointer = false;
    this.lastPointerType = undefined;
    this.currentIdempotencyKey = this.generateIdempotencyKey();

    if (this.config.autoTrack !== false && this.config.siteId && !this.isDestroyed) {
      this.scheduleFlush(1500);
    }
  }

  /**
   * Calculate Shannon entropy of direction changes in mouse movements.
   */
  private calculateMouseEntropy(): number {
    if (this.mouseCoords.length < 3) return 0;

    const angles: number[] = [];
    for (let i = 1; i < this.mouseCoords.length; i++) {
      const dx = this.mouseCoords[i].x - this.mouseCoords[i - 1].x;
      const dy = this.mouseCoords[i].y - this.mouseCoords[i - 1].y;
      if (dx === 0 && dy === 0) continue;
      angles.push(Math.atan2(dy, dx));
    }
    if (angles.length === 0) return 0;

    const bins = 8;
    const counts = new Array<number>(bins).fill(0);
    angles.forEach((a) => {
      const normalised = (a + Math.PI) / (2 * Math.PI);
      const binIdx = Math.min(Math.floor(normalised * bins), bins - 1);
      counts[binIdx]++;
    });

    let entropy = 0;
    const total = angles.length;
    counts.forEach((c) => {
      if (c > 0) {
        const p = c / total;
        entropy -= p * Math.log2(p);
      }
    });

    return Math.round(entropy * 100) / 100;
  }

  /**
   * Measure straightness (net distance divided by path length, from 0 to 1) and speed variation.
   * Scripted pointer moves tend to be straight and evenly timed.
   * Needs at least 5 samples. Otherwise both fields are undefined.
   */
  private calculatePointerShape(): { straightness?: number; speedCv?: number } {
    const c = this.mouseCoords;
    if (c.length < 5) return {};
    let path = 0;
    const speeds: number[] = [];
    for (let i = 1; i < c.length; i++) {
      const d = Math.hypot(c[i].x - c[i - 1].x, c[i].y - c[i - 1].y);
      path += d;
      speeds.push(d / Math.max(1, c[i].t - c[i - 1].t));
    }
    if (path === 0) return {};
    const net = Math.hypot(c[c.length - 1].x - c[0].x, c[c.length - 1].y - c[0].y);
    const mean = speeds.reduce((a, b) => a + b, 0) / speeds.length;
    const variance = speeds.reduce((a, b) => a + (b - mean) * (b - mean), 0) / speeds.length;
    return { straightness: Math.min(1, net / path), speedCv: mean > 0 ? Math.sqrt(variance) / mean : undefined };
  }

  /** Return false after a touch or pen event, and true for a mouse or missing pointer event. */
  private isMousePointer(): boolean {
    return this.lastPointerType !== 'touch' && this.lastPointerType !== 'pen';
  }

  /** Return true when the navigator object has no own properties and keeps native getters. */
  private static navigatorLooksNative(nav: NavigatorLike): boolean {
    try {
      if (Object.getOwnPropertyNames(nav).length > 0) return false;
      const proto = Object.getPrototypeOf(nav);
      for (const name of ['webdriver', 'languages', 'plugins']) {
        const getter = Object.getOwnPropertyDescriptor(proto, name)?.get;
        if (getter && !/\[native code\]/.test(Function.prototype.toString.call(getter))) return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  /** Measure the duration of a short fixed loop in milliseconds. Not scored. */
  private static measureJsTiming(): number | undefined {
    try {
      if (typeof performance === 'undefined' || typeof performance.now !== 'function') return undefined;
      const start = performance.now();
      let x = 0;
      for (let i = 0; i < 20000; i++) x += Math.sqrt(i);
      const elapsed = performance.now() - start;
      return x < 0 ? undefined : Math.round(elapsed * 10) / 10;
    } catch {
      return undefined;
    }
  }

  private getWebGLRenderer(): string | undefined {
    try {
      const canvas = document.createElement('canvas');
      const gl =
        canvas.getContext('webgl') ||
        (canvas.getContext('experimental-webgl') as WebGLRenderingContext | null);
      if (!gl) return undefined;

      const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
      if (debugInfo) {
        return String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) || '');
      }
    } catch {
      // WebGL can be disabled in restricted environments.
    }
    return undefined;
  }

  /**
   * Detect the rendering engine from browser features instead of the User-Agent.
   * Return undefined when no test gives a clear answer.
   */
  public static detectEngine(win: WindowLike, nav: NavigatorLike): 'gecko' | 'blink' | 'webkit' | undefined {
    try {
      if (typeof win.mozInnerScreenX === 'number' || typeof nav.buildID === 'string') return 'gecko';
      if (win.chrome || nav.userAgentData || nav.vendor === 'Google Inc.') return 'blink';
      if (typeof win.GestureEvent === 'function' || nav.vendor === 'Apple Computer, Inc.') return 'webkit';
    } catch {
      // Feature inspection failed. Return undefined.
    }
    return undefined;
  }

  /** Return the referrer URL for this page view, or undefined for direct visits. */
  public static readReferrer(): string | undefined {
    try {
      const r = typeof document !== 'undefined' ? document.referrer : '';
      return r ? r.slice(0, 2048) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Return the utm_source query parameter from the current URL, or undefined. */
  public static readUtmSource(): string | undefined {
    try {
      if (typeof location === 'undefined' || !location.search) return undefined;
      const v = new URLSearchParams(location.search).get('utm_source');
      return v ? v.slice(0, 128) : undefined;
    } catch {
      return undefined;
    }
  }

  public collectSignals(): CollectedTelemetry {
    const nav = (typeof navigator !== 'undefined' ? navigator : {}) as unknown as NavigatorLike;
    const win = (typeof window !== 'undefined' ? window : {}) as unknown as WindowLike;
    const scr = typeof screen !== 'undefined' ? screen : (win.screen || ({ width: 0, height: 0, colorDepth: 0 } as Screen));

    const webdriver = !!nav.webdriver;
    const hasChromeObject = !!win.chrome;
    const hasPlugins = !!(nav.plugins && nav.plugins.length > 0);
    const screenConsistency = scr.width > 0 && scr.height > 0 && scr.colorDepth > 0;
    const behaviorEnabled = this.isBehaviorEnabled();
    const shape = behaviorEnabled ? this.calculatePointerShape() : {};
    const navigatorConsistency = TrafficPulseTracker.navigatorLooksNative(nav);
    const languagesPresent = !!(nav.languages && nav.languages.length > 0);
    // Headless builds can report an outer window of 0. Do not compare outer and inner size because zoom changes it.
    const windowConsistency = (win.outerWidth ?? 0) > 0 && (win.outerHeight ?? 0) > 0;

    return {
      siteId: this.config.siteId,
      idempotencyKey: this.currentIdempotencyKey,
      path: this.pagePath ?? (typeof location !== 'undefined' ? location.pathname : '/'),
      method: 'GET',
      userAgent: nav.userAgent || '',
      referer: this.isFirstView ? TrafficPulseTracker.readReferrer() : undefined,
      utmSource: TrafficPulseTracker.readUtmSource(),
      timestamp: new Date().toISOString(),
      clientSignals: {
        webdriver,
        hasChromeObject,
        hasPlugins,
        screenConsistency,
        navigatorConsistency,
        languagesPresent,
        windowConsistency,
        engine: TrafficPulseTracker.detectEngine(win, nav),
        jsTimingMs: TrafficPulseTracker.measureJsTiming(),
        webglRenderer: behaviorEnabled ? this.getWebGLRenderer() : undefined,
        mouseEntropy: behaviorEnabled ? this.calculateMouseEntropy() : undefined,
        scrollEntropy: behaviorEnabled ? (this.scrollDeltas.length > 0 ? 1 : 0) : undefined,
        pointerStraightness: shape.straightness !== undefined ? Math.round(shape.straightness * 1000) / 1000 : undefined,
        pointerSpeedCv: shape.speedCv !== undefined ? Math.round(shape.speedCv * 1000) / 1000 : undefined,
        clickWithoutPointer: behaviorEnabled ? this.clickWithoutPointer : undefined,
        interactionCount: this.interactionCount,
        dwellTimeMs: Date.now() - this.startTime,
        viewportWidth: win.innerWidth || 0,
        viewportHeight: win.innerHeight || 0,
      },
    };
  }

  private sendPayload(payload: CollectedTelemetry): boolean {
    // Include siteId in the query so the server answers CORS preflight for the correct domain.
    const endpoint =
      (this.config.apiHost || '').replace(/\/$/, '') +
      '/api/v1/events?siteId=' +
      encodeURIComponent(this.config.siteId);
    const jsonStr = JSON.stringify(payload);

    let beaconSent = false;
    if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
      try {
        const blob = new Blob([jsonStr], { type: 'application/json' });
        beaconSent = navigator.sendBeacon(endpoint, blob);
      } catch {
        beaconSent = false;
      }
    }

    if (beaconSent) return true;

    if (typeof fetch !== 'undefined') {
      fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Idempotency-Key': payload.idempotencyKey,
        },
        body: jsonStr,
        keepalive: true,
      }).catch(() => {});
      return true;
    }

    return false;
  }

  public flush(): void {
    if (!this.config.siteId || this.isDestroyed || this.isOptedOut()) return;

    const payload = this.collectSignals();
    // Mark dispatched before sending to stop duplicate sends from visibilitychange and pagehide.
    this.hasDispatched = true;
    const sent = this.sendPayload(payload);
    if (!sent) {
      this.hasDispatched = false;
    }
  }

  /**
   * Remove event listeners, clear pending timers, and stop tracking on this instance.
   */
  public teardown(): void {
    this.isDestroyed = true;
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.origPushState && typeof history !== 'undefined') {
      // Restore pushState only if this wrapper is still active at the top of the chain.
      if (history.pushState === this.wrappedPushState) {
        history.pushState = this.origPushState;
      }
      this.origPushState = undefined;
      this.wrappedPushState = undefined;
    }
    for (const { target, type, handler, capture } of this.listeners) {
      target.removeEventListener(type, handler, capture);
    }
    this.listeners = [];
  }
}

// Start one global instance in browser environments.
if (typeof window !== 'undefined') {
  const win = window as unknown as WindowLike;
  if (!win.TrafficPulse) {
    win.TrafficPulse = new TrafficPulseTracker();
  }
}

export default TrafficPulseTracker;
