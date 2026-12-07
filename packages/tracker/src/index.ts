/**
 * TrafficPulse Micro-Sensor Tracker
 * Privacy-preserving, zero-dependency client telemetry sensor with opt-out,
 * idempotency, and clean teardown support.
 */

export interface TrackerConfig {
  siteId: string;
  apiHost?: string;
  autoTrack?: boolean;
  respectDnt?: boolean;
  /**
   * Set to true to enable behavioral signal collection (mouse entropy, scroll entropy, WebGL renderer).
   * Default: false (opt-in required for GDPR/ePrivacy compliance).
   */
  enableBehavior?: boolean;
  /**
   * @deprecated Use enableBehavior instead. disableBiometrics=false is equivalent to enableBehavior=true.
   */
  disableBiometrics?: boolean;
}

export interface CollectedTelemetry {
  siteId: string;
  idempotencyKey: string;
  path: string;
  method: string;
  userAgent: string;
  /** document.referrer of the page view (query strings are removed by the server). */
  referer?: string;
  /** utm_source of the page URL, if present. */
  utmSource?: string;
  timestamp: string;
  clientSignals: {
    webdriver: boolean;
    hasChromeObject: boolean;
    hasPlugins: boolean;
    screenConsistency: boolean;
    /** Environment checks: booleans only, no raw navigator values leave the page. */
    navigatorConsistency: boolean;
    languagesPresent: boolean;
    windowConsistency: boolean;
    /** Engine found by feature tests (gecko, blink, webkit), compared with the User-Agent on the server. */
    engine?: 'gecko' | 'blink' | 'webkit';
    /** Milliseconds a short fixed loop took. Recorded only, carries no weight. */
    jsTimingMs?: number;
    webglRenderer?: string;
    mouseEntropy?: number;
    scrollEntropy?: number;
    /** Behavior checks, collected only when behavior is enabled (DEC-005). */
    pointerStraightness?: number;
    pointerSpeedCv?: number;
    clickWithoutPointer?: boolean;
    interactionCount: number;
    dwellTimeMs: number;
    viewportWidth: number;
    viewportHeight: number;
  };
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
  /** Path of the page view being measured; kept so an SPA view can be sent after the URL changed. */
  private pagePath: string | undefined = typeof location !== 'undefined' ? location.pathname : undefined;
  /** document.referrer belongs to the first page view only; later SPA views come from this site. */
  private isFirstView: boolean = true;
  private currentIdempotencyKey: string = '';
  private isDestroyed: boolean = false;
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
      this.initListeners();
      if (this.config.autoTrack !== false && this.config.siteId) {
        // Schedule non-blocking telemetry flush after initial page settle
        setTimeout(() => {
          if (!this.hasDispatched && !this.isDestroyed) {
            this.flush();
          }
        }, 2000);
      }
    }
  }

  private generateIdempotencyKey(): string {
    const rand = Math.random().toString(36).substring(2, 9);
    return `tp_${Date.now()}_${rand}`;
  }

  /**
   * Checks whether the user has opted out via Do Not Track (DNT), GPC, or explicit opt-out preference.
   */
  public isOptedOut(): boolean {
    if (typeof window === 'undefined') return true;

    // Check localStorage opt-out flag
    try {
      if (window.localStorage && window.localStorage.getItem('trafficpulse_opt_out') === '1') {
        return true;
      }
    } catch {
      // Storage access blocked by browser privacy policy
    }

    // Check Do Not Track and Global Privacy Control if configured
    if (this.config.respectDnt !== false) {
      const nav = window.navigator as any;
      const win = window as any;
      // Do Not Track
      if (nav.doNotTrack === '1' || win.doNotTrack === '1' || nav.msDoNotTrack === '1') {
        return true;
      }
      // Global Privacy Control (GPC)
      if (nav.globalPrivacyControl === true) {
        return true;
      }
    }

    return false;
  }

  /**
   * Explicitly sets opt-out preference and ceases telemetry collection.
   */
  public optOut(): void {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem('trafficpulse_opt_out', '1');
      }
    } catch {
      // Storage access blocked
    }
    this.teardown();
  }

  /**
   * Clears opt-out preference.
   */
  public optIn(): void {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem('trafficpulse_opt_out');
      }
    } catch {
      // Storage access blocked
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
      (document.currentScript as HTMLScriptElement) ||
      (typeof document.querySelector === 'function' ? document.querySelector('script[data-site-id]') : null);

    const disableBiometrics = currentScript?.getAttribute('data-disable-biometrics');
    const enableBehavior = currentScript?.getAttribute('data-enable-behavior');

    return {
      siteId: currentScript?.getAttribute('data-site-id') || '',
      apiHost: currentScript?.getAttribute('data-api-host') || '',
      autoTrack: currentScript?.getAttribute('data-auto-track') !== 'false',
      respectDnt: currentScript?.getAttribute('data-respect-dnt') !== 'false',
      enableBehavior: enableBehavior === 'true' || disableBiometrics === 'false',
      disableBiometrics: disableBiometrics === 'true' || enableBehavior === 'false',
    };
  }

  private addTrackedListener(target: EventTarget, type: string, handler: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean): void {
    target.addEventListener(type, handler, options);
    // removeEventListener needs the same capture flag, or a capture listener stays attached
    const capture = typeof options === 'boolean' ? options : !!options?.capture;
    this.listeners.push({ target, type, handler, capture });
  }

  private initListeners(): void {
    if (typeof window === 'undefined') return;

    // Interaction listeners (only if behavior is enabled)
    if (this.isBehaviorEnabled()) {
      // Mouse movement (throttled to 20 samples maximum)
      // Touch and pen taps send compatibility mouse events: they are not a pointer path, so they
      // are not sampled and do not count as a click without a path.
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

      // A pointer click (detail > 0, so not a keyboard activation) with no pointer path before it.
      // Capture phase: it must run before the page's own handler, which may call pushState and
      // reset the path for the next page view.
      const clickHandler = (e: Event) => {
        if ((e as MouseEvent).detail > 0 && this.isMousePointer() && this.mouseCoords.length < 2) this.clickWithoutPointer = true;
      };
      this.addTrackedListener(window, 'click', clickHandler, { passive: true, capture: true });

      // Scroll interaction
      const scrollHandler = () => {
        this.interactionCount++;
        if (this.scrollDeltas.length < 20) {
          this.scrollDeltas.push(window.scrollY);
        }
      };
      this.addTrackedListener(window, 'scroll', scrollHandler, { passive: true });
    }

    // Key presses count only - NEVER logs key contents, characters, or form input
    const keyHandler = () => {
      this.interactionCount++;
    };
    this.addTrackedListener(window, 'keydown', keyHandler, { passive: true });

    // Page lifecycle listeners (with strict deduplication guard)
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

    // Single-Page-App (SPA) navigation listeners
    const origPushState = typeof history !== 'undefined' ? history.pushState : undefined;
    if (origPushState && typeof history !== 'undefined') {
      this.origPushState = origPushState;
      const wrapper = (...args: Parameters<typeof history.pushState>) => {
        // Send the page view being left if its beacon has not gone out yet.
        if (!this.hasDispatched && !this.isDestroyed) this.flush();
        origPushState.apply(history, args);
        this.handleSpaNavigation();
      };
      this.wrappedPushState = wrapper;
      history.pushState = wrapper;
    }

    const popstateHandler = () => {
      // The URL has already changed; pagePath still names the page being left.
      if (!this.hasDispatched && !this.isDestroyed) this.flush();
      this.handleSpaNavigation();
    };
    this.addTrackedListener(window, 'popstate', popstateHandler);
  }

  private handleSpaNavigation(): void {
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

    setTimeout(() => {
      if (!this.hasDispatched && !this.isDestroyed) {
        this.flush();
      }
    }, 1500);
  }

  /**
   * Calculates Shannon entropy of directional vector changes in mouse movements.
   */
  private calculateMouseEntropy(): number {
    if (this.mouseCoords.length < 3) return 0;

    const angles: number[] = [];
    for (let i = 1; i < this.mouseCoords.length; i++) {
      const dx = this.mouseCoords[i].x - this.mouseCoords[i - 1].x;
      const dy = this.mouseCoords[i].y - this.mouseCoords[i - 1].y;
      angles.push(Math.atan2(dy, dx));
    }

    const bins = 8;
    const counts = new Array(bins).fill(0);
    angles.forEach((a) => {
      const normalized = (a + Math.PI) / (2 * Math.PI);
      const binIdx = Math.min(Math.floor(normalized * bins), bins - 1);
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
   * Straightness (net distance over path length, 0 to 1) and the coefficient of variation of
   * the speed between samples. Scripted pointer moves tend to be straight and evenly timed.
   * Needs at least 5 samples; otherwise both are undefined.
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

  /** False after a touch or pen event; true for a mouse, or when the browser sent no pointer event. */
  private isMousePointer(): boolean {
    return this.lastPointerType !== 'touch' && this.lastPointerType !== 'pen';
  }

  /** True when the navigator object looks unmodified: no own properties, native getters. */
  private static navigatorLooksNative(nav: any): boolean {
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

  /** Time of a short fixed loop, in milliseconds. Not scored. */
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
      // Ignored in restricted environments
    }
    return undefined;
  }

  /**
   * The rendering engine, found by features only that engine has, not by the User-Agent:
   * mozInnerScreenX or buildID for Gecko, window.chrome, userAgentData or the Google vendor for
   * Blink, GestureEvent or the Apple vendor for WebKit. Undefined when no test is clear.
   */
  public static detectEngine(win: any, nav: any): 'gecko' | 'blink' | 'webkit' | undefined {
    try {
      if (typeof win.mozInnerScreenX === 'number' || typeof nav.buildID === 'string') return 'gecko';
      if (win.chrome || nav.userAgentData || nav.vendor === 'Google Inc.') return 'blink';
      if (typeof win.GestureEvent === 'function' || nav.vendor === 'Apple Computer, Inc.') return 'webkit';
    } catch {
      // fall through
    }
    return undefined;
  }

  /** The visitor's referrer for this page view, or undefined for direct visits. */
  public static readReferrer(): string | undefined {
    try {
      const r = typeof document !== 'undefined' ? document.referrer : '';
      return r ? r.slice(0, 2048) : undefined;
    } catch {
      return undefined;
    }
  }

  /** utm_source of the current page URL, or undefined. */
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
    const nav = typeof navigator !== 'undefined' ? navigator : ({} as Navigator);
    const win = typeof window !== 'undefined' ? window : ({} as Window);
    const scr = typeof screen !== 'undefined' ? screen : ((win as any).screen || ({} as Screen));

    const webdriver = !!(nav as any).webdriver;
    const hasChromeObject = !!(win as any).chrome;
    const hasPlugins = !!(nav.plugins && nav.plugins.length > 0);
    const screenConsistency = scr.width > 0 && scr.height > 0 && scr.colorDepth > 0;
    const behaviorEnabled = this.isBehaviorEnabled();
    const shape = behaviorEnabled ? this.calculatePointerShape() : {};
    const navigatorConsistency = TrafficPulseTracker.navigatorLooksNative(nav);
    const languagesPresent = !!((nav as any).languages && (nav as any).languages.length > 0);
    // Headless builds can report an outer window of 0. Outer versus inner size is not compared: page zoom changes it.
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

  public flush(): void {
    if (!this.config.siteId || this.isDestroyed || this.isOptedOut()) return;

    // Immediately mark dispatched to avoid race condition between visibilitychange and pagehide
    this.hasDispatched = true;

    const payload = this.collectSignals();
    // siteId in the query lets the server answer the CORS preflight for the right domain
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

    if (!beaconSent && typeof fetch !== 'undefined') {
      fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Idempotency-Key': this.currentIdempotencyKey,
        },
        body: jsonStr,
        keepalive: true,
      }).catch(() => {});
    }
  }

  /**
   * Cleans up event listeners and stops tracking on this instance.
   */
  public teardown(): void {
    this.isDestroyed = true;
    if (this.origPushState && typeof history !== 'undefined') {
      // Only restore if our wrapper is still the active one. If another tracker (or library)
      // wrapped on top of it, leave the chain alone: our wrapper becomes a no-op once destroyed.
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

// Global initialization in browser
if (typeof window !== 'undefined') {
  const win = window as any;
  if (!win.TrafficPulse) {
    win.TrafficPulse = new TrafficPulseTracker();
  }
}

export default TrafficPulseTracker;
