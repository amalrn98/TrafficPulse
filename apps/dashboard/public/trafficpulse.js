(function() {
  'use strict';
  if (typeof window === 'undefined') return;

  var currentScript = document.currentScript || document.querySelector('script[data-site-id]');
  var siteId = currentScript ? currentScript.getAttribute('data-site-id') : '';
  var apiHost = currentScript ? (currentScript.getAttribute('data-api-host') || '') : '';
  var autoTrack = currentScript ? currentScript.getAttribute('data-auto-track') !== 'false' : true;
  var respectDnt = currentScript ? currentScript.getAttribute('data-respect-dnt') !== 'false' : true;
  var enableBehaviorAttr = currentScript ? currentScript.getAttribute('data-enable-behavior') : null;
  var disableBiometricsAttr = currentScript ? currentScript.getAttribute('data-disable-biometrics') : null;

  // Behavioral signals are opt-in by default for GDPR/ePrivacy compliance
  var isBehaviorEnabled = enableBehaviorAttr === 'true' || disableBiometricsAttr === 'false';

  function isOptedOut() {
    try {
      if (window.localStorage && window.localStorage.getItem('trafficpulse_opt_out') === '1') {
        return true;
      }
    } catch(e) {}

    if (respectDnt) {
      var nav = navigator || {};
      if (nav.doNotTrack === '1' || window.doNotTrack === '1' || nav.msDoNotTrack === '1') {
        return true;
      }
      if (nav.globalPrivacyControl === true) {
        return true;
      }
    }
    return false;
  }

  if (isOptedOut()) return;

  var startTime = Date.now();
  var mouseCoords = [];
  var scrollCount = 0;
  var interactionCount = 0;
  var clickWithoutPointer = false;
  var lastPointerType;
  var hasDispatched = false;
  var idempotencyKey = 'tp_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9);

  if (isBehaviorEnabled) {
    // Touch and pen taps send compatibility mouse events: they are not a pointer path, so they are
    // not sampled and do not count as a click without a path
    function onPointer(e) { lastPointerType = e.pointerType; }
    window.addEventListener('pointermove', onPointer, { passive: true, capture: true });
    window.addEventListener('pointerdown', onPointer, { passive: true, capture: true });
    function isMousePointer() { return lastPointerType !== 'touch' && lastPointerType !== 'pen'; }

    window.addEventListener('mousemove', function(e) {
      interactionCount++;
      if (mouseCoords.length < 20 && isMousePointer()) {
        mouseCoords.push({ x: e.clientX, y: e.clientY, t: Date.now() });
      }
    }, { passive: true });

    // A pointer click (detail > 0, so not a keyboard activation) with no pointer path before it.
    // Capture phase, so it runs before the page's own click handlers.
    window.addEventListener('click', function(e) {
      if (e.detail > 0 && isMousePointer() && mouseCoords.length < 2) clickWithoutPointer = true;
    }, { passive: true, capture: true });

    window.addEventListener('scroll', function() {
      interactionCount++;
      scrollCount++;
    }, { passive: true });
  }

  // Count key presses only: never log raw key values or form input contents
  window.addEventListener('keydown', function() {
    interactionCount++;
  }, { passive: true });

  function calculateMouseEntropy() {
    if (!isBehaviorEnabled || mouseCoords.length < 3) return 0;
    var angles = [];
    for (var i = 1; i < mouseCoords.length; i++) {
      var dx = mouseCoords[i].x - mouseCoords[i - 1].x;
      var dy = mouseCoords[i].y - mouseCoords[i - 1].y;
      angles.push(Math.atan2(dy, dx));
    }
    var bins = 8;
    var counts = new Array(bins).fill(0);
    for (var j = 0; j < angles.length; j++) {
      var norm = (angles[j] + Math.PI) / (2 * Math.PI);
      var idx = Math.min(Math.floor(norm * bins), bins - 1);
      counts[idx]++;
    }
    var entropy = 0;
    for (var k = 0; k < counts.length; k++) {
      if (counts[k] > 0) {
        var p = counts[k] / angles.length;
        entropy -= p * Math.log2(p);
      }
    }
    return Math.round(entropy * 100) / 100;
  }

  // Straightness (net distance over path length) and the coefficient of variation of the speed
  // between samples. Needs 5 samples. Behavior only.
  function pointerShape() {
    if (!isBehaviorEnabled || mouseCoords.length < 5) return {};
    var path = 0;
    var speeds = [];
    for (var i = 1; i < mouseCoords.length; i++) {
      var d = Math.sqrt(Math.pow(mouseCoords[i].x - mouseCoords[i - 1].x, 2) + Math.pow(mouseCoords[i].y - mouseCoords[i - 1].y, 2));
      path += d;
      speeds.push(d / Math.max(1, mouseCoords[i].t - mouseCoords[i - 1].t));
    }
    if (path === 0) return {};
    var last = mouseCoords[mouseCoords.length - 1];
    var net = Math.sqrt(Math.pow(last.x - mouseCoords[0].x, 2) + Math.pow(last.y - mouseCoords[0].y, 2));
    var mean = 0;
    for (var a = 0; a < speeds.length; a++) mean += speeds[a];
    mean /= speeds.length;
    var variance = 0;
    for (var b = 0; b < speeds.length; b++) variance += (speeds[b] - mean) * (speeds[b] - mean);
    variance /= speeds.length;
    return {
      straightness: Math.round(Math.min(1, net / path) * 1000) / 1000,
      speedCv: mean > 0 ? Math.round(Math.sqrt(variance) / mean * 1000) / 1000 : undefined
    };
  }

  // True when the navigator object looks unmodified: no own properties and native getters
  function navigatorLooksNative(nav) {
    try {
      if (Object.getOwnPropertyNames(nav).length > 0) return false;
      var proto = Object.getPrototypeOf(nav);
      var names = ['webdriver', 'languages', 'plugins'];
      for (var i = 0; i < names.length; i++) {
        var desc = Object.getOwnPropertyDescriptor(proto, names[i]);
        if (desc && desc.get && !/\[native code\]/.test(Function.prototype.toString.call(desc.get))) return false;
      }
      return true;
    } catch(e) { return true; }
  }

  // Rendering engine by feature tests, not by the User-Agent (DEC-046). Undefined when unsure.
  function detectEngine(nav) {
    try {
      if (typeof window.mozInnerScreenX === 'number' || typeof nav.buildID === 'string') return 'gecko';
      if (window.chrome || nav.userAgentData || nav.vendor === 'Google Inc.') return 'blink';
      if (typeof window.GestureEvent === 'function' || nav.vendor === 'Apple Computer, Inc.') return 'webkit';
    } catch(e) {}
    return undefined;
  }

  // Time of a short fixed loop in milliseconds. Recorded only, not scored.
  function measureJsTiming() {
    try {
      var start = performance.now();
      var x = 0;
      for (var i = 0; i < 20000; i++) x += Math.sqrt(i);
      var elapsed = performance.now() - start;
      return x < 0 ? undefined : Math.round(elapsed * 10) / 10;
    } catch(e) { return undefined; }
  }

  function getWebGLRenderer() {
    if (!isBehaviorEnabled) return undefined;
    try {
      var canvas = document.createElement('canvas');
      var gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
      if (!gl) return undefined;
      var ext = gl.getExtension('WEBGL_debug_renderer_info');
      if (ext) return gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
    } catch(e) {}
    return undefined;
  }

  function readReferrer() {
    try { return document.referrer ? document.referrer.slice(0, 2048) : undefined; } catch(e) { return undefined; }
  }

  function readUtmSource() {
    try {
      var m = /[?&]utm_source=([^&#]*)/.exec(location.search || '');
      return m ? decodeURIComponent(m[1].replace(/\+/g, ' ')).slice(0, 128) : undefined;
    } catch(e) { return undefined; }
  }

  function collect() {
    var nav = navigator || {};
    var scr = screen || {};
    var shape = pointerShape();
    return {
      siteId: siteId,
      idempotencyKey: idempotencyKey,
      path: location.pathname || '/',
      method: 'GET',
      userAgent: nav.userAgent || '',
      referer: readReferrer(),
      utmSource: readUtmSource(),
      timestamp: new Date().toISOString(),
      clientSignals: {
        webdriver: !!nav.webdriver,
        hasChromeObject: !!window.chrome,
        hasPlugins: !!(nav.plugins && nav.plugins.length > 0),
        screenConsistency: scr.width > 0 && scr.height > 0,
        navigatorConsistency: navigatorLooksNative(nav),
        languagesPresent: !!(nav.languages && nav.languages.length > 0),
        windowConsistency: window.outerWidth > 0 && window.outerHeight > 0,
        engine: detectEngine(nav),
        jsTimingMs: measureJsTiming(),
        webglRenderer: getWebGLRenderer(),
        mouseEntropy: isBehaviorEnabled ? calculateMouseEntropy() : undefined,
        scrollEntropy: isBehaviorEnabled ? (scrollCount > 0 ? 1 : 0) : undefined,
        pointerStraightness: shape.straightness,
        pointerSpeedCv: shape.speedCv,
        clickWithoutPointer: isBehaviorEnabled ? clickWithoutPointer : undefined,
        interactionCount: interactionCount,
        dwellTimeMs: Date.now() - startTime,
        viewportWidth: window.innerWidth || 0,
        viewportHeight: window.innerHeight || 0
      }
    };
  }

  function flush() {
    if (!siteId || hasDispatched || isOptedOut()) return;
    hasDispatched = true;

    var payload = JSON.stringify(collect());
    var url = (apiHost ? apiHost.replace(/\/$/, '') : '') + '/api/v1/events?siteId=' + encodeURIComponent(siteId);

    var beaconSent = false;
    if (navigator.sendBeacon) {
      try {
        beaconSent = navigator.sendBeacon(url, new Blob([payload], { type: 'application/json' }));
      } catch(e) {
        beaconSent = false;
      }
    }

    if (!beaconSent && window.fetch) {
      window.fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Idempotency-Key': idempotencyKey
        },
        body: payload,
        keepalive: true
      }).catch(function() {});
    }
  }

  window.addEventListener('visibilitychange', function() {
    if (document.visibilityState === 'hidden' && !hasDispatched) flush();
  });
  window.addEventListener('pagehide', function() {
    if (!hasDispatched) flush();
  });

  if (autoTrack && siteId) {
    setTimeout(function() {
      if (!hasDispatched) flush();
    }, 2000);
  }

  window.TrafficPulse = {
    flush: flush,
    collect: collect,
    optOut: function() {
      try {
        if (window.localStorage) window.localStorage.setItem('trafficpulse_opt_out', '1');
      } catch(e) {}
    },
    optIn: function() {
      try {
        if (window.localStorage) window.localStorage.removeItem('trafficpulse_opt_out');
      } catch(e) {}
    }
  };
})();
