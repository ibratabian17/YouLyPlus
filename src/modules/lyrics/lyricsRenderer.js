class LyricsPlusRenderer {
  /**
   * Static regular expressions and segmenter shared across all instances
   * to eliminate object allocation and compilation overhead.
   */
  static _RTL_RE = /[\u0600-\u06FF\u0750-\u077F\u0590-\u05FF\u08A0-\u08FF\uFB50-\uFDCF\uFDF0-\uFDFF\uFE70-\uFEFF]/;
  static _CJK_RE = /[\u4E00-\u9FFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\uAC00-\uD7AF]/;
  static _NEED_SPLIT_RE = /[\u4E00-\u9FFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF]/;
  static _LATIN_RE = /^[\p{Script=Latin}\p{N}\p{P}\p{S}\s]*$/u;
  static _BIDI_CHECK_RE = /[\p{Script=Latin}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}]/u;
  static _LETTER_OR_NUM_RE = /[\p{L}\p{N}]/u;
  static _NEED_SPLIT_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
  static _NEED_SPLIT_ONLY_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30FC\p{P}\p{S}\s]+$/u;
  static _JOIN_TAIL_RE = /[\p{Script=Arabic}\p{M}]$/u;
  static _JOIN_HEAD_RE = /^[\p{Script=Arabic}\p{M}]/u;
  static _TRAILING_PUNCT_RE = /^[!?.,;:~…‥。、！？]/;
  static _FONT_SIZE_RE = /(\d+(?:\.\d+)?)px/;
  static _WHITESPACE_ONLY_RE = /^\s+$/;
  static _SEGMENTER = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : null;
  static _fontSizeCache = new Map();
  static _MASK_LEAD_TRIM = 1;
  static _WORD_OFFSET_MS = -100;
  static _NATIVE_SCROLL_DISTANCE_RATIO = 2;
  static _SCROLL_LEAD_GAP_MIN = 200;
  static _SCROLL_LEAD_GAP_MAX = 750;
  static _SCROLL_LEAD_MIN = 480;
  static _SCROLL_LEAD_MAX = 750;
  static _SPRING_GAP_MIN_MS = 0;
  static _SPRING_GAP_MAX_MS = 2500;
  static _SPRING_ZETA_TIGHT_GAP = 0.85;
  static _SPRING_ZETA_WIDE_GAP = 0.73;
  static _POSITION_CLASSES = [
    "lyrics-activest", "post-active-line", "next-active-line",
    "prev-1", "prev-2", "prev-3", "prev-4",
    "next-1", "next-2", "next-3", "next-4",
  ];
  static _POSITION_SELECTOR = "." + LyricsPlusRenderer._POSITION_CLASSES.join(", .");
  static _isFirefox = typeof navigator !== "undefined" && (
    /firefox|fxios/i.test(navigator.userAgent) ||
    (typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("-moz-appearance", "none"))
  );

  /**
   * Helper function to segment text into graphemes efficiently.
   * Reuses static Intl.Segmenter instance.
   * @param {string} text - The input text string.
   * @returns {string[]} - Array of graphemes.
   */
  static _segmentGraphemes(text) {
    if (!text) return [];
    const merged = [];
    const punctRe = LyricsPlusRenderer._TRAILING_PUNCT_RE;
    const add = (char) => {
      if (merged.length > 0 && punctRe.test(char)) {
        merged[merged.length - 1] += char;
      } else {
        merged.push(char);
      }
    };
    if (LyricsPlusRenderer._SEGMENTER) {
      for (const s of LyricsPlusRenderer._SEGMENTER.segment(text)) add(s.segment);
    } else {
      for (const ch of text) add(ch);
    }
    return merged;
  }

  /**
   * Helper function to count graphemes including punctuation marks.
   * Unlike _segmentGraphemes, this does not merge trailing punctuation.
   * @param {string} text - The input text string.
   * @returns {number} - Number of graphemes.
   */
  static _countGraphemes(text) {
    if (!text) return 0;
    if (LyricsPlusRenderer._SEGMENTER) {
      let count = 0;
      for (const _ of LyricsPlusRenderer._SEGMENTER.segment(text)) count++;
      return count;
    }
    return Array.from(text).length;
  }

  _mergeJoiningSyllables(syllabus, getText) {
    if (!syllabus || syllabus.length < 2) return syllabus;
    const TAIL = LyricsPlusRenderer._JOIN_TAIL_RE;
    const HEAD = LyricsPlusRenderer._JOIN_HEAD_RE;
    const groups = [];
    let cur = [syllabus[0]];
    for (let i = 1; i < syllabus.length; i++) {
      const prev = syllabus[i - 1];
      const s = syllabus[i];
      const pt = getText(prev) || "";
      const st = getText(s) || "";
      const joins =
        pt && st &&
        !!prev.isBackground === !!s.isBackground &&
        !prev.isLineEnding &&
        Number.isFinite(prev.time) && Number.isFinite(s.time) &&
        TAIL.test(pt) && HEAD.test(st);
      if (joins) cur.push(s);
      else { groups.push(cur); cur = [s]; }
    }
    groups.push(cur);
    if (groups.length === syllabus.length) return syllabus;

    return groups.map((g) => {
      if (g.length === 1) return g[0];
      const first = g[0];
      const last = g[g.length - 1];
      let end = first.time + first.duration;
      for (const p of g) end = Math.max(end, p.time + p.duration);
      const hasRoman = g.some((p) => p.romanizedText);
      const merged = Object.assign({}, first, {
        text: g.map((p) => p.text || "").join(""),
        romanizedText: hasRoman
          ? g.map((p) => p.romanizedText || p.text || "").join("")
          : first.romanizedText,
        time: first.time,
        duration: Math.max(0, end - first.time),
        _parts: g,
      });
      if ("isLineEnding" in last) merged.isLineEnding = last.isLineEnding;
      return merged;
    });
  }

  _buildSegments(s, isOriginal, stripParens) {
    if (!s || !s._parts) return null;
    return s._parts.map((p) => {
      let t = this._getDataText(p, isOriginal) || "";
      if (stripParens) t = t.replace(/[()]/g, "");
      return { text: t, time: p.time, duration: p.duration };
    });
  }

  static _isNeedSplitOnly(text) {
    return !!text &&
      LyricsPlusRenderer._NEED_SPLIT_CHAR_RE.test(text) &&
      LyricsPlusRenderer._NEED_SPLIT_ONLY_RE.test(text);
  }

  static _segmentNeedSplit(text) {
    const out = [];
    const seg = LyricsPlusRenderer._SEGMENTER;
    const wsRe = LyricsPlusRenderer._WHITESPACE_ONLY_RE;
    const add = (ch) => {
      if (out.length && wsRe.test(ch)) out[out.length - 1] += ch;
      else out.push(ch);
    };
    if (seg) for (const x of seg.segment(text)) add(x.segment);
    else for (const ch of text) add(ch);
    return out;
  }

  /**
   * Helper function to extract numeric font size in pixels from computed font string.
   * Caches results in static map.
   * @param {string} font - Font string (e.g. "700 24px Roboto").
   * @returns {number} - Font size in pixels.
   */
  static _getFontSizePx(font) {
    let size = LyricsPlusRenderer._fontSizeCache.get(font);
    if (size !== undefined) return size;
    const match = font.match(LyricsPlusRenderer._FONT_SIZE_RE);
    size = match ? parseFloat(match[1]) : 16;
    LyricsPlusRenderer._fontSizeCache.set(font, size);
    return size;
  }

  static _SPRING_EASING_CACHE = new Map();

  static _cubicBezierY(t, x1, y1, x2, y2) {
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    let u = t;
    for (let i = 0; i < 8; i++) {
      const x = ((ax * u + bx) * u + cx) * u - t;
      const dx = (3 * ax * u + 2 * bx) * u + cx;
      if (Math.abs(dx) < 1e-6) break;
      u -= x / dx;
    }
    return ((ay * u + by) * u + cy) * u;
  }

  static _getSpringEasing(peakTimeMs, zeta = 0.78, settleTailMs = 400, mass = 1) {
    peakTimeMs = Math.max(10, Math.round(peakTimeMs / 20) * 20);
    settleTailMs = Math.max(10, Math.round(settleTailMs / 20) * 20);
    const key = `${peakTimeMs}:${zeta}:${settleTailMs}:${mass}`;
    const cached = LyricsPlusRenderer._SPRING_EASING_CACHE.get(key);
    if (cached) return cached;

    const peakTimeS = peakTimeMs / 1000;
    const settleTailS = settleTailMs / 1000;
    const omegaD = Math.PI / peakTimeS;
    const omega0 = omegaD / Math.sqrt(1 - zeta * zeta);
    const decayRate = zeta * omega0;
    const dt = 1 / 120;

    let peakValue = 1;
    for (let t = 0; t <= peakTimeS; t += dt) {
      peakValue = 1 - Math.exp(-decayRate * t) * (Math.cos(omegaD * t) + (decayRate / omegaD) * Math.sin(omegaD * t));
    }

    const points = [];
    for (let t = 0; t <= peakTimeS; t += dt) {
      const u = t / peakTimeS;
      points.push(peakValue * LyricsPlusRenderer._cubicBezierY(u, 0.41, 0, 0.12, 0.99));
    }

    for (let t = dt; t <= settleTailS; t += dt) {
      const u = t / settleTailS;
      points.push(1 + (peakValue - 1) * 0.5 * (1 + Math.cos(Math.PI * u)));
    }

    points.push(1);
    const easing = `linear(${points.map((v) => v.toFixed(4)).join(",")})`;
    const result = { easing, duration: Math.round((peakTimeS + settleTailS) * 1000) };
    const springCache = LyricsPlusRenderer._SPRING_EASING_CACHE;
    if (springCache.size >= 64) springCache.delete(springCache.keys().next().value);
    springCache.set(key, result);
    return result;
  }

  /**
   * Constructor for the LyricsPlusRenderer.
   * Initializes state variables and sets up the initial environment for the lyrics display.
   * @param {object} uiConfig - Configuration for UI element selectors.
   */
  constructor(uiConfig) {
    this.lyricsAnimationFrameId = null;
    this.currentPrimaryActiveLine = null;
    this._resetGapState();
    this.lastPrimaryActiveLine = null;
    this.currentFullscreenFocusedLine = null;
    this.lastTime = 0;
    this.offsetLatency = 0;

    this.uiConfig = uiConfig;
    this.lyricsContainer = null;
    this.cachedLyricsLines = [];
    this.cachedSyllables = [];
    this.activeLineIds = new Set();
    this._suggestedLineOffsetMs = -500;
    this._scrollBaseDurationMs = 750;
    this._scrollGapT = null;
    this._cachedPreLeadMs = 0;
    this._pendingPreLead = null;
    this._preLeadTargetLine = null;
    this._preLeadTargetIdx = -1;
    this._preLeadExpiresAtMs = -Infinity;
    this._lastHighlightTime = undefined;
    this._lastPredictiveTime = undefined;
    this._lastTickMediaMs = undefined;
    this._lastTickWallMs = undefined;
    this._activeLineIndices = [];
    this._prevActiveLineIndices = [];
    this._lastActiveGroupEndIndex = 0;
    this.visibleLineIds = new Set();
    this.fontCache = Object.create(null);
    this._containerFontCache = null;
    this._trackStyleCache = new Map();
    this._textWidthCache = new Map();
    this._textWidthCount = 0;
    this._maskObservedLines = new Set();

    this.textWidthCanvas = null;
    this.textWidthCtx = null;
    this._lastCtxFont = null;

    this.visibilityObserver = null;
    this.resizeObserver = null;
    this.containerObserver = null;
    this._debouncedResizeHandler = this._debounce(
      this._handleContainerResize,
      120,
      { leading: true, trailing: true }
    );

    this.translationButton = null;
    this.reloadButton = null;
    this.dropdownMenu = null;
    this.optionsDropdown = null;
    this.userOffsetMs = 0;
    this.currentLyrics = null;
    this._userSelectedProvider = null;
    this.availableProviders = new Set();
    this._notFoundProviders = new Set();
    this.saveLyricsOffsetFn = null;
    this.getProviderContextFn = null;
    this._toastElement = null;
    this._toastTimeout = null;
    this.buttonsWrapper = null;
    this._boundContainerClickHandler = this._onContainerClick.bind(this);

    this.scrollEventHandlerAttached = false;
    this.currentScrollOffset = 0;
    this.userScrollIdleTimer = null;
    this.isUserControllingScroll = false;

    this._boundUserInteractionHandler = this._onUserInteraction.bind(this);
    this._boundTouchStartHandler = this._onTouchStart.bind(this);
    this._boundTouchMoveHandler = this._onTouchMove.bind(this);

    this._touchStartY = 0;
    this._touchStartX = 0;

    this._lastActiveIndex = 0;
    this._tempActiveLines = [];
    this._deactivatingLines = [];
    this._activatingLines = [];
    this._bgShifts = [];
    this._bgShifts = [];
    this._activeIndices = [];
    this._rtlVocalContainers = [];
    this._lastContainerWidth = 0;
    this._lastContainerFont = "";
    this._rtlNeedsInitialLayout = false;
    this._lineById = new Map();
    this._positionClassedLines = [];
    this._nextPositionClassedLines = [];
    this._lastPastLineIndex = -1;
    this._animatingLines = [];
    this._visibilityChanges = [];
    this._springConfigCache = null;
    this._elevationConfigCache = null;
    this._appliedScrollDurStr = null;
    this._appliedScrollEasing = null;
    this._lastScrollDurationMs = 400;
    this._cachedGapHeight = 0;
    this._renderedState = null;
    this._renderedLyricLines = null;

    this.wakeLock = null;
    this._wakeLockPending = false;
    this._isContainerIntersecting = false;
    this._explicitPlaybackState = null;
    this._lastTickTime = 0;
    this._tickWatchdogTimer = null;
    this._syncTimerId = null;
    this._clockAnchorMediaSec = 0;
    this._clockAnchorPerfMs = null;
    this._clockPlaybackRate = 1;
    this._clockIsPlaying = false;
    this._boundSyncPlayer = null;
    this._wakeLockListenersAttached = false;
    this._setupWakeLockListeners();

    this._getContainer();
  }

  _setupWakeLockListeners() {
    if (this._wakeLockListenersAttached) return;
    this._wakeLockListenersAttached = true;

    this._boundWakeLockMediaHandler = (event) => {
      if (event && event.target && (event.target.tagName === 'VIDEO' || event.target.tagName === 'AUDIO')) {
        const el = event.target;
        if (el.closest?.('amp-ambient-video') || el.hasAttribute('data-loop')) return;
        const playerEl = this._getPlayerElement();
        if (playerEl && el !== playerEl) return;
        if (this.uiConfig?.player && el.matches && !el.matches(this.uiConfig.player) && document.querySelector(this.uiConfig.player)) {
          return;
        }
        const playing = !el.paused && !el.ended;
        this._explicitPlaybackState = playing;
        this._clockIsPlaying = playing;
        if (typeof el.currentTime === 'number' && Number.isFinite(el.currentTime)) {
          this._clockAnchorMediaSec = el.currentTime;
          this._clockAnchorPerfMs = performance.now();
        }
        if (typeof el.playbackRate === 'number' && el.playbackRate > 0) {
          this._clockPlaybackRate = el.playbackRate;
        }
        this._syncActiveAnimationsPlaybackState(playing, this._getEffectivePlaybackRate());
        if (!this.uiConfig?.disableNativeTick) {
          if (playing) {
            this._runScheduledSync(event.type === 'seeked');
          } else {
            this._cancelScheduledSync();
          }
        } else if (playing) {
          if (event.type === 'seeked') {
            this._runScheduledSync(true);
          } else if (!this._syncTimerId && !this.lyricsAnimationFrameId) {
            this._scheduleNextSync();
          }
        } else {
          this._cancelScheduledSync();
        }
        this._updateWakeLock();
      }
    };

    this._boundWakeLockVisibilityHandler = () => {
      if (document.hidden) {
        this._cancelScheduledSync();
      } else if (this.cachedLyricsLines && this.cachedLyricsLines.length > 0) {
        this._runScheduledSync(false);
      }
      this._updateWakeLock();
    };

    document.addEventListener('play', this._boundWakeLockMediaHandler, true);
    document.addEventListener('playing', this._boundWakeLockMediaHandler, true);
    document.addEventListener('pause', this._boundWakeLockMediaHandler, true);
    document.addEventListener('waiting', this._boundWakeLockMediaHandler, true);
    document.addEventListener('seeked', this._boundWakeLockMediaHandler, true);
    document.addEventListener('ratechange', this._boundWakeLockMediaHandler, true);
    document.addEventListener('ended', this._boundWakeLockMediaHandler, true);
    document.addEventListener('visibilitychange', this._boundWakeLockVisibilityHandler);
  }

  _isLyricsOpen() {
    if (!this.lyricsContainer || !this.lyricsContainer.isConnected) {
      return false;
    }
    if (typeof this._isContainerIntersecting === 'boolean') {
      return this._isContainerIntersecting;
    }
    return this.lyricsContainer.offsetWidth > 0 || this.lyricsContainer.offsetHeight > 0;
  }

  _isSongPlaying() {
    if (typeof this.uiConfig?.isPlaying === 'function') {
      try {
        return !!this.uiConfig.isPlaying();
      } catch (e) { }
    }
    const player = this._getPlayerElement();
    if (player && typeof player.paused === 'boolean') {
      return !player.paused && !player.ended;
    }
    if (typeof this._explicitPlaybackState === 'boolean') {
      return this._explicitPlaybackState;
    }
    return !!this._clockIsPlaying;
  }

  _shouldHoldWakeLock() {
    return !document.hidden && this._isLyricsOpen() && this._isSongPlaying();
  }

  _updateWakeLock() {
    if (this._shouldHoldWakeLock()) {
      this._requestWakeLock();
    } else {
      this._releaseWakeLock();
    }
  }

  setPlaybackState(isPlaying) {
    const nextPlaying = !!isPlaying;
    const currentMediaSec = this._getEffectivePlayerTimeSec();
    this._clockAnchorMediaSec = currentMediaSec;
    this._clockAnchorPerfMs = performance.now();
    this._explicitPlaybackState = nextPlaying;
    this._clockIsPlaying = nextPlaying;
    this._syncActiveAnimationsPlaybackState(nextPlaying, this._getEffectivePlaybackRate());
    if (!this.uiConfig?.disableNativeTick) {
      if (nextPlaying) {
        this._runScheduledSync(false);
      } else {
        this._cancelScheduledSync();
      }
    } else if (nextPlaying) {
      if (!this._syncTimerId && !this.lyricsAnimationFrameId) {
        this._scheduleNextSync();
      }
    } else {
      this._cancelScheduledSync();
    }
    this._updateWakeLock();
  }

  async _requestWakeLock() {
    if (!('wakeLock' in navigator) || this.wakeLock || this._wakeLockPending) return;
    if (!this._shouldHoldWakeLock()) return;

    this._wakeLockPending = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!this._shouldHoldWakeLock()) {
        lock.release().catch(() => {});
        if (this.wakeLock === lock) this.wakeLock = null;
        return;
      }
      this.wakeLock = lock;
      lock.addEventListener('release', () => {
        if (this.wakeLock === lock) this.wakeLock = null;
      });
    } catch (err) {
      console.warn(`LYPLUS: Wakelock error: ${err.name}, ${err.message}`);
    } finally {
      this._wakeLockPending = false;
    }
  }

  _releaseWakeLock() {
    const lock = this.wakeLock;
    if (!lock) return;
    this.wakeLock = null;
    lock.release().catch(err => {
      console.warn(`LYPLUS: Wakelock release error: ${err.name}, ${err.message}`);
    });
  }

  _setupContainerObserver() {
    if (!this.lyricsContainer) return;

    if (!this.containerObserver) {
      this.containerObserver = new IntersectionObserver((entries) => {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          this._isContainerIntersecting = entry.isIntersecting;
          if (entry.isIntersecting) {
            if (this._rtlNeedsInitialLayout && this._rtlVocalContainers && this._rtlVocalContainers.length > 0) {
              this._lastContainerWidth = this.lyricsContainer.clientWidth || 0;
              this._layoutAllRtlVisualRowRomanizations();
              this._invalidateMaskAnimators();
            }
          }
          this._updateWakeLock();
        }
      }, { threshold: 0.01 });
      this.containerObserver.observe(this.lyricsContainer);
    }
  }

  /**
   * Generic debounce utility.
   * @param {Function} func - The function to debounce.
   * @param {number} delay - The debounce delay in milliseconds.
   * @returns {Function} - The debounced function.
   */
  _debounce(func, delay, { leading = false, trailing = true } = {}) {
    let timeout = null;
    let lastArgs = null;
    let lastThis = null;
    let result;

    const invoke = () => {
      timeout = null;
      if (trailing && lastArgs) {
        result = func.apply(lastThis, lastArgs);
        lastArgs = lastThis = null;
      }
    };

    function debounced(...args) {
      lastArgs = args;
      lastThis = this;

      if (timeout) clearTimeout(timeout);

      const callNow = leading && !timeout;
      timeout = setTimeout(invoke, delay);

      if (callNow) {
        result = func.apply(lastThis, lastArgs);
        lastArgs = lastThis = null;
      }

      return result;
    }

    debounced.cancel = () => {
      if (timeout) clearTimeout(timeout);
      timeout = null;
      lastArgs = lastThis = null;
    };

    debounced.flush = () => {
      if (timeout) {
        clearTimeout(timeout);
        invoke();
      }
      return result;
    };

    return debounced;
  }

  _splitNeedSplitSyllable(s) {
    const text = s && s.text;
    if (!text || !LyricsPlusRenderer._isNeedSplitOnly(text)) return null;
    if (!Number.isFinite(s.time) || !Number.isFinite(s.duration)) return null;

    let parts = LyricsPlusRenderer._segmentNeedSplit(text);
    if (s.isBackground) {
      const merged = [];
      let pendingOpen = "";
      for (const part of parts) {
        if (/^\(\s*$/.test(part)) { pendingOpen += part; continue; }
        if (/^\)\s*$/.test(part) && merged.length) { merged[merged.length - 1] += part; continue; }
        merged.push(pendingOpen + part);
        pendingOpen = "";
      }
      if (pendingOpen) merged.length ? (merged[merged.length - 1] += pendingOpen) : merged.push(pendingOpen);
      parts = merged;
    }
    const n = parts.length;
    if (n < 2) return null;

    const font = "400 16px sans-serif";
    let widths = parts.map((t) => Math.max(0, this._getTextWidth(t.replace(/[()]/g, "").trim(), font)));
    let total = widths.reduce((a, b) => a + b, 0);
    if (!(total > 0)) { widths = parts.map(() => 1); total = n; }

    const end = s.time + s.duration;
    const pieces = [];
    let cum = 0;
    for (let i = 0; i < n; i++) {
      const start = i === 0 ? s.time : Math.round(s.time + (s.duration * cum) / total);
      cum += widths[i];
      const stop = i === n - 1 ? end : Math.round(s.time + (s.duration * cum) / total);
      const piece = Object.assign({}, s, {
        text: parts[i],
        time: start,
        duration: Math.max(0, stop - start),
        romanizedText: undefined,
        _origSyl: s,
      });
      if ("isLineEnding" in s) piece.isLineEnding = i === n - 1 ? s.isLineEnding : false;
      pieces.push(piece);
    }
    return pieces;
  }

  _isNeedSplitOnly(text) {
    return LyricsPlusRenderer._isNeedSplitOnly(text);
  }

  _segmentNeedSplit(text) {
    return LyricsPlusRenderer._segmentNeedSplit(text);
  }

  _splitNeedSplitSyllables(syllabus) {
    if (!syllabus || !syllabus.length) return syllabus;
    let changed = false;
    const out = [];
    for (const s of syllabus) {
      const pieces = this._splitNeedSplitSyllable(s);
      if (pieces) {
        changed = true;
        for (const piece of pieces) out.push(piece);
      } else {
        out.push(s);
      }
    }
    return changed ? out : syllabus;
  }

  _isReplacementActive(line, displayMode = this.currentDisplayMode) {
    return false;
  }

  _getActiveSyllabus(line, displayMode = this.currentDisplayMode) {
    if (!line) return [];
    return line.syllabus || [];
  }

  _getDataText(normal, isOriginal = true) {
    if (!normal) return "";

    const baseText = normal.text || "";
    const isRomanizationMode = this.largerTextMode === "romanization";

    if (isOriginal) {
      return isRomanizationMode
        ? normal.romanizedText || baseText
        : baseText;
    } else {
      return isRomanizationMode
        ? baseText
        : normal.romanizedText || baseText;
    }
  }

  /**
   * Handles the actual logic for container resize, debounced by _debouncedResizeHandler.
   * @param {HTMLElement} container - The lyrics container element.
   * @private
   */
  _handleContainerResize(container) {
    if (!container) return;

    this._scrollPaddingTopCache = undefined;
    this._containerDisplayCache = undefined;
    this._springConfigCache = null;
    this._elevationConfigCache = null;
    this._containerFontCache = null;
    this._cachedGapHeight = 0;
    this._trackStyleCache.clear();

    const newW = container.clientWidth || 0;
    const newFont = this._getContainerFont();
    const widthChanged = newW > 0 && Math.abs((this._lastContainerWidth || 0) - newW) > 1;
    const fontChanged = !!(this._lastContainerFont && this._lastContainerFont !== newFont);
    if (newW > 0 && (this._rtlNeedsInitialLayout || widthChanged || fontChanged)) {
      this._lastContainerWidth = newW;
      this._lastContainerFont = newFont;
      if (this._rtlVocalContainers && this._rtlVocalContainers.length > 0) {
        this._layoutAllRtlVisualRowRomanizations();
      }
      this._invalidateMaskAnimators(true);
      this._resyncActiveMasks();
    }

    if (!this.isUserControllingScroll && this.currentPrimaryActiveLine) {
      this._scrollToActiveLine(this.currentPrimaryActiveLine, false, true);
    }
  }

  /**
   * A helper method to determine if a text string contains Right-to-Left characters.
   * @param {string} text - The text to check.
   * @returns {boolean} - True if the text contains RTL characters.
   */
  _isRTL(text) {
    return LyricsPlusRenderer._RTL_RE.test(text);
  }

  /**
   * A helper method to determine if a text string contains characters from scripts without spaces.
   * @param {string} text - The text to check.
   * @returns {boolean} - True if the text contains non-spaced script characters.
   */
  _isNeedSplit(text) {
    return LyricsPlusRenderer._NEED_SPLIT_RE.test(text);
  }

  /**
   * A helper method to determine if a text string contains CJK characters.
   * @param {string} text - The text to check.
   * @returns {boolean} - True if the text contains CJK characters.
   */
  _isCJK(text) {
    return LyricsPlusRenderer._CJK_RE.test(text);
  }

  /**
   * Helper function to determine if a string is purely Latin script (no non-Latin characters).
   * This is used to prevent rendering romanization for lines already in Latin script.
   * @param {string} text - The text to check.
   * @returns {boolean} - True if the text contains only Latin letters, numbers, punctuation, symbols, or whitespace.
   */
  _isPurelyLatinScript(text) {
    return LyricsPlusRenderer._LATIN_RE.test(text);
  }

  /**
   * Gets a reference to the lyrics container, creating it if it doesn't exist.
   * This method ensures the container and its scroll listeners are always ready.
   * @returns {HTMLElement | null} - The lyrics container element.
   */
  _getContainer() {
    if (!this.lyricsContainer) {
      this.lyricsContainer = document.getElementById("lyrics-plus-container");
      if (!this.lyricsContainer) {
        this._createLyricsContainer();
      }
    }
    if (this.lyricsContainer) {
      if (LyricsPlusRenderer._isFirefox && !this.lyricsContainer.classList.contains("is-firefox")) {
        this.lyricsContainer.classList.add("is-firefox");
      }
      this._attachClickDelegate();
      this._attachScrollListeners();
      this._setupContainerObserver();
    }
    return this.lyricsContainer;
  }

  /**
   * Creates the main container for the lyrics and appends it to the DOM.
   * @returns {HTMLElement | null} - The newly created container element.
   */
  _createLyricsContainer() {
    const originalLyricsSection = document.querySelector(
      this.uiConfig.patchParent
    );
    if (!originalLyricsSection) {
      console.log("Unable to find " + this.uiConfig.patchParent);
      this.lyricsContainer = null;
      return null;
    }
    return this._renderContainer(originalLyricsSection);
  }

  _renderContainer(originalLyricsSection) {
    const container = document.createElement("div");
    container.id = "lyrics-plus-container";
    container.className = "lyrics-plus-integrated blur-inactive-enabled";
    if (LyricsPlusRenderer._isFirefox) {
      container.classList.add("is-firefox");
    }
    originalLyricsSection.appendChild(container);
    this.lyricsContainer = container;
    this._invalidateSpringConfig();
    this._invalidateElevationConfig();
    return container;
  }

  _attachScrollListeners() {
    const scrollContainer = this.lyricsContainer?.parentElement;
    if (!scrollContainer) return;
    if (this.scrollEventHandlerAttached) return;

    scrollContainer.addEventListener('wheel', this._boundUserInteractionHandler, { passive: true });
    scrollContainer.addEventListener('keydown', this._boundUserInteractionHandler, { passive: true });

    scrollContainer.addEventListener('touchstart', this._boundTouchStartHandler, { passive: true });
    scrollContainer.addEventListener('touchmove', this._boundTouchMoveHandler, { passive: true });

    this.scrollEventHandlerAttached = true;
  }

  /**
   * Fired on wheel, touch, or keydown.
   * Immediately flags user control.
   */
  _onUserInteraction() {
    this._setUserScrolled(true);
  }

  /**
   * Records the starting position of a touch.
   */
  _onTouchStart(e) {
    if (e.touches.length > 0) {
      this._touchStartX = e.touches[0].clientX;
      this._touchStartY = e.touches[0].clientY;
    }
  }

  /**
   * Checks if the user moved their finger enough to be considered a scroll.
   */
  _onTouchMove(e) {
    if (e.touches.length > 0) {
      const currentX = e.touches[0].clientX;
      const currentY = e.touches[0].clientY;

      const diffX = Math.abs(currentX - this._touchStartX);
      const diffY = Math.abs(currentY - this._touchStartY);

      if (diffY > 10 || diffX > 10) {
        this._setUserScrolled(true);
      }
    }
  }

  /**
   * Updates state and manages the "revert to auto-scroll" timer
   */
  _setUserScrolled(isUserScrolling) {
    if (isUserScrolling) {
      if (!this.isUserControllingScroll) {
        this.isUserControllingScroll = true;
        this.lyricsContainer?.classList.add("user-scrolling", "not-focused");
      }

      clearTimeout(this.userScrollIdleTimer);
      this.userScrollIdleTimer = setTimeout(() => {
        this.isUserControllingScroll = false;
        this.lyricsContainer?.classList.remove("user-scrolling", "not-focused");

        this._closeHiddenGaps(false);
        if (this.currentPrimaryActiveLine) {
          this._scrollToActiveLine(this.currentPrimaryActiveLine, true);
        }
      }, 5000);
    }
  }

  /**
   * One delegated listener on the container replaces a listener per line.
   */
  _attachClickDelegate() {
    const c = this.lyricsContainer;
    if (!c || c._lyplusClickBound) return;
    c.addEventListener("click", this._boundContainerClickHandler);
    c._lyplusClickBound = true;
  }

  _onContainerClick(e) {
    const line = e.target && e.target.closest ? e.target.closest(".lyrics-line") : null;
    if (line && this.lyricsContainer && this.lyricsContainer.contains(line)) {
      this._onLyricClick(line);
    }
  }

  /**
   * Seeks the player to the clicked line's start time.
   * @param {HTMLElement} lineEl - The clicked .lyrics-line element.
   */
  _onLyricClick(lineEl) {
    const time = parseFloat(lineEl.dataset.startTime);
    const offsetSec = (this.userOffsetMs || 0) / 1000;
    this._clickSeekUntil = performance.now() + 500;
    this._seekPlayerTo(time + offsetSec - 0.05);
    this._scrollToActiveLine(lineEl, true);
  }

  /**
   * Reads and caches the base computed font of the connected lyricsContainer once,
   * avoiding getComputedStyle calls on detached DocumentFragment children during render.
   */
  static _parseSweepGradientWidth(raw, fontSize) {
    if (raw) {
      const val = parseFloat(raw);
      if (Number.isFinite(val) && val > 0) {
        return raw.endsWith("px") ? val : val * fontSize;
      }
    }
    return fontSize * 0.88;
  }

  _getContainerFont() {
    if (this._containerFontCache) return this._containerFontCache;
    if (this.lyricsContainer && this.lyricsContainer.isConnected) {
      const style = getComputedStyle(this.lyricsContainer);
      const weight = style.fontWeight || "400";
      const size = style.fontSize || "16px";
      const family = style.fontFamily || "sans-serif";
      const font = `${weight} ${size} ${family}`.trim();
      this._sweepGradientRawCache = style.getPropertyValue("--lyplus-sweep-gradient-width").trim();
      if (font && font !== "  ") {
        this._containerFontCache = font;
        return font;
      }
    }
    return "400 16px sans-serif";
  }

  /**
   * Internal helper to render word-by-word lyrics.
   * @private
   */
  _renderWordByWordLyrics(
    lyrics,
    displayMode,
    singerClassMap,
    fragment,
    lineSideAssignments = null
  ) {
    const referenceFont = this._getContainerFont();
    const referenceFontSizePx = LyricsPlusRenderer._getFontSizePx(referenceFont);
    const gradientDistancePx = LyricsPlusRenderer._parseSweepGradientWidth(this._sweepGradientRawCache, referenceFontSizePx);

    const calculatePhysicsPreHighlightDelay = (syllable, currentDuration) => {
      const textWidthPx = this._getTextWidth(syllable._rawText ?? syllable.textContent, referenceFont);
      if (textWidthPx <= 0.1 || currentDuration <= 0) return { delay: 0, duration: 0 };

      const velocityPxPerMs = textWidthPx / currentDuration;
      const gradientDurationMs = gradientDistancePx / velocityPxPerMs;

      return {
        delay: currentDuration - gradientDurationMs,
        duration: gradientDurationMs
      };
    };

    lyrics.data.forEach((line, lineIdx) => {
      const activeSyllabus = this._getActiveSyllabus(line, displayMode);
      const activeLineText = this._getDataText(line, true);
      if (activeSyllabus) {
        for (let si = 0; si < activeSyllabus.length; si++) {
          activeSyllabus[si]._rawSylIdx = si;
        }
      }
      const currentLine = document.createElement("div");
      currentLine.className = "lyrics-line";
      currentLine.dataset.startTime = line.startTime;
      currentLine.dataset.endTime = line.endTime;
      currentLine._startTimeMs = parseFloat(line.startTime) * 1000;
      currentLine._endTimeMs = parseFloat(line.endTime) * 1000;

      const currentLineContainer = document.createElement("div");
      currentLineContainer.className = "lyrics-line-container";
      currentLine.appendChild(currentLineContainer);
      currentLine._lineContainer = currentLineContainer;
      currentLine._rawLineData = line;
      currentLine._rawSyllabus = activeSyllabus || null;

      const assignedSide = lineSideAssignments && lineSideAssignments[lineIdx];
      const singerClass = assignedSide || (
        line.element?.singer
          ? singerClassMap[line.element.singer] || "singer-left"
          : "singer-left"
      );
      currentLine.classList.add(singerClass);

      const mainContainer = document.createElement("p");
      mainContainer.classList.add("main-vocal-container");
      currentLineContainer.appendChild(mainContainer);
      currentLine._mainVocalContainer = mainContainer;

      const lineSyllables = [];
      const lineWraps = [];
      const mainWords = [];
      const bgWords = [];
      currentLine._cachedSyllableElements = lineSyllables;
      currentLineContainer._wraps = lineWraps;
      mainContainer._words = mainWords;

      let backgroundContainer = null;
      let backgroundInnerWrap = null;
      let firstMainStartTime = Infinity;
      let isFirstSyllableInMain = true;
      let isFirstSyllableInBg = true;
      let pendingSyllable = null;

      const renderSyllabus = this._splitNeedSplitSyllables(
        this._mergeJoiningSyllables(activeSyllabus, (s) => this._getDataText(s, true))
      );

      const isLineBiDi = activeLineText &&
        this._isRTL(activeLineText) &&
        LyricsPlusRenderer._BIDI_CHECK_RE.test(activeLineText);

      const linkSyllables = (prevSyllable, nextSyllable) => {
        const physicsData = calculatePhysicsPreHighlightDelay(
          prevSyllable,
          prevSyllable._durationMs
        );
        prevSyllable._nextSyllableInWord = nextSyllable;
        prevSyllable._preHighlightDurationMs = physicsData.duration;
        prevSyllable._preHighlightDelayMs = physicsData.delay;
      };

      const createSyllableElement = (s, totalDuration, idx, isBg) => {
        const sylSpan = document.createElement("span");
        sylSpan.className = "lyrics-syllable";

        sylSpan._startTimeMs = s.time;
        sylSpan._durationMs = s.duration;
        sylSpan._endTimeMs = s.time + s.duration;
        sylSpan._wordDurationMs = totalDuration;
        sylSpan._isBackground = isBg;
        sylSpan._syllableIdx = idx;
        sylSpan._isGap = false;
        sylSpan._isGrowable = false;
        sylSpan._state = 0;

        if (isBg) {
          if (isFirstSyllableInBg) {
            sylSpan._isFirstInContainer = true;
            isFirstSyllableInBg = false;
          }
        } else {
          if (s.time < firstMainStartTime) {
            firstMainStartTime = s.time;
          }
          if (isFirstSyllableInMain) {
            sylSpan._isFirstInContainer = true;
            isFirstSyllableInMain = false;
          }
        }

        const origText = this._getDataText(s, true);
        if (this._isRTL(origText)) {
          sylSpan.classList.add("rtl-text");
        }

        if (s._parts) sylSpan._segments = this._buildSegments(s, true, !!isBg);

        return sylSpan;
      };

      const renderCharWipes = (s, sylSpan, characterData) => {
        const syllableText = this._getDataText(s);
        sylSpan._rawText = syllableText;
        const chars = LyricsPlusRenderer._segmentGraphemes(syllableText);
        const charsLen = chars.length;
        const charWidths = new Array(charsLen);
        let totalSyllableWidth = 0;

        for (let i = 0; i < charsLen; i++) {
          const w = this._getTextWidth(chars[i], referenceFont);
          charWidths[i] = w;
          totalSyllableWidth += w;
        }

        const velocityPxPerMs = totalSyllableWidth / s.duration;
        const gradientDurationMs = gradientDistancePx / velocityPxPerMs;

        let cumulativeCharWidth = 0;
        const charSpans = [];

        for (let i = 0; i < charsLen; i++) {
          const char = chars[i];
          const charWidth = charWidths[i];
          if (char === " ") {
            sylSpan.appendChild(document.createTextNode(" "));
          } else {
            const charSpan = document.createElement("span");
            charSpan.textContent = char;
            charSpan._rawText = char;
            charSpan.className = "char";

            if (totalSyllableWidth > 0) {
              const startPercent = cumulativeCharWidth / totalSyllableWidth;
              const durationPercent = charWidth / totalSyllableWidth;

              charSpan._wipeStart = startPercent;
              charSpan._wipeDuration = durationPercent;
              charSpan._preWipeArrival = s.duration * startPercent;
              charSpan._preWipeDuration = gradientDurationMs;
            }

            charSpan._charWidthEm = referenceFontSizePx > 0 ? (charWidth / referenceFontSizePx) : 0.6;
            charSpan._syllableCharIndex = characterData.length;
            characterData.push({ charSpan, syllableSpan: sylSpan, isBackground: s.isBackground });
            charSpans.push(charSpan);
            sylSpan.appendChild(charSpan);
          }
          cumulativeCharWidth += charWidth;
        }

        if (charSpans.length > 0) {
          sylSpan._cachedCharSpans = charSpans;
          sylSpan.classList.add("has-chars");
        }
      };

      const shouldAllowBreak = (text) =>
        text.trim().length >= 16 || this._isCJK(text.trim());

      const renderWordSpan = (wordBuffer, shouldEmphasize, isLastInContiner = false) => {
        if (!wordBuffer.length) return;

        const currentWordStartTime = wordBuffer[0].time;
        const lastSyllable = wordBuffer[wordBuffer.length - 1];
        const currentWordEndTime = lastSyllable.time + lastSyllable.duration;
        const totalDuration = currentWordEndTime - currentWordStartTime;
        const combinedText = wordBuffer.map((s) => this._getDataText(s)).join("");
        const wordCharLen = LyricsPlusRenderer._countGraphemes(combinedText.trim());
        const isBgWord = wordBuffer[0].isBackground || false;

        const wordSpan = document.createElement("span");
        wordSpan.className = "lyrics-word";
        wordSpan._wordSyllabus = wordBuffer;

        if (shouldAllowBreak(combinedText)) {
          wordSpan.classList.add("allow-break");
        }

        if (shouldEmphasize) {
          wordSpan.classList.add("growable");
          wordSpan._wordStartMs = currentWordStartTime;
          wordSpan._wordDurationMs = totalDuration;
        }

        const characterData = [];
        const syllableElements = [];

        let prevOrig = null;
        let wrap = null;
        let sylParent = null;
        wordBuffer.forEach((s, idx) => {
          if (!(s._origSyl && s._origSyl === prevOrig)) {
            wrap = document.createElement("span");
            wrap.className = "lyrics-syllable-wrap";
            wrap._isBg = isBgWord;
            wordSpan.appendChild(wrap);
            lineWraps.push(wrap);
            sylParent = wrap;
            if (s._origSyl) {
              sylParent = document.createElement("span");
              sylParent.className = "lyrics-syllable-letters";
              wrap.appendChild(sylParent);
            }
          }
          prevOrig = s._origSyl || null;

          const sylSpan = createSyllableElement(s, totalDuration, idx, s.isBackground || false);

          let txtContent = "";
          if (s.isBackground) {
            txtContent = this._getDataText(s).replace(/[()]/g, "");
            sylSpan.textContent = txtContent;
            sylSpan._rawText = txtContent;
          } else if (shouldEmphasize) {
            renderCharWipes(s, sylSpan, characterData);
          } else {
            txtContent = this._getDataText(s);
            sylSpan.textContent = txtContent;
            sylSpan._rawText = txtContent;
          }

          if (!s.isBackground && !shouldEmphasize) {
            const trimmed = txtContent.trim();
            if (trimmed.length > 0 && trimmed.length !== txtContent.length) {
              const textWidth = this._getTextWidth(trimmed, referenceFont);
              const spaceWidth = this._getTextWidth(txtContent, referenceFont);
              sylSpan._wipeRatio = textWidth > 0 ? textWidth / spaceWidth : 1;
            } else {
              sylSpan._wipeRatio = 1;
            }
          } else {
            sylSpan._wipeRatio = 1;
          }

          const trimmedSylText = (sylSpan._rawText ?? sylSpan.textContent ?? "").trim();
          sylSpan._wordCharLen = wordCharLen;
          sylSpan._sylCharLen = LyricsPlusRenderer._countGraphemes(trimmedSylText);
          sylSpan._isSubSyllable = idx < wordBuffer.length - 1;
          sylSpan._isStandaloneSyl = !s._origSyl && wordBuffer.length === 1;
          sylSpan._isSplitScript = LyricsPlusRenderer._NEED_SPLIT_CHAR_RE.test(trimmedSylText);

          sylParent.appendChild(sylSpan);
          syllableElements.push(sylSpan);
          lineSyllables.push(sylSpan);
        });
        for (let _si = 0; _si < syllableElements.length; _si++) {
          syllableElements[_si]._isGrowable = shouldEmphasize;
        }

        if (shouldEmphasize) {
          wordSpan._cachedChars = characterData.map((cd) => cd.charSpan);
          this._prepareEmphasis(wordSpan, totalDuration);
        }

        const hasText = (el) => {
          const raw = el ? (el._rawText ?? el.textContent) : "";
          return raw.trim().length > 0;
        };

        if (pendingSyllable && syllableElements.length > 0 && pendingSyllable._isBackground === isBgWord) {
          const firstVisibleSyllable = syllableElements.find(hasText);
          if (firstVisibleSyllable) {
            linkSyllables(pendingSyllable, firstVisibleSyllable);
          }
        }

        syllableElements.forEach((syllable, index) => {
          if (index < syllableElements.length - 1) {
            let nextIndex = index + 1;
            let nextSyllable = syllableElements[nextIndex];

            while (nextSyllable && !hasText(nextSyllable) && nextIndex < syllableElements.length - 1) {
              nextIndex++;
              nextSyllable = syllableElements[nextIndex];
            }

            if (nextSyllable && hasText(nextSyllable)) {
              linkSyllables(syllable, nextSyllable);
            }
          }
        });

        const MoveEarlier = currentSettings.bkgOverlap;
        const targetContainer = isBgWord
          ? backgroundInnerWrap ||
          (() => {
            backgroundContainer = document.createElement("p");
            backgroundContainer.className = "background-vocal-container";
            currentLine.classList.add("has-bg-vocal");

            backgroundInnerWrap = document.createElement("span");
            backgroundInnerWrap.className = "background-vocal-wrap";
            backgroundInnerWrap._words = bgWords;
            backgroundContainer.appendChild(backgroundInnerWrap);
            currentLine._bgWrap = backgroundInnerWrap;
            this._observeBgWrap(backgroundInnerWrap);

            if (MoveEarlier) {
              if (currentWordStartTime < firstMainStartTime) {
                backgroundContainer.classList.add("onTop");
                currentLineContainer.prepend(backgroundContainer);
              } else {
                currentLineContainer.appendChild(backgroundContainer);
              }
            } else {
              currentLineContainer.appendChild(backgroundContainer);
            }

            return backgroundInnerWrap;
          })()
          : mainContainer;

        const vocalRootContainer = isBgWord ? backgroundContainer : mainContainer;
        for (let _si = 0; _si < syllableElements.length; _si++) {
          syllableElements[_si]._vocalContainer = vocalRootContainer;
        }

        if (isBgWord) {
          bgWords.push(wordSpan);
        } else {
          mainWords.push(wordSpan);
        }

        let actualTarget = targetContainer;

        if (isLineBiDi) {
          const isWordRTL = this._isRTL(combinedText);
          const wrapperClass = isWordRTL ? "bidi-rtl" : "bidi-ltr";
          const wrapperDir = isWordRTL ? "rtl" : "ltr";

          const lastChild = targetContainer.lastElementChild;

          if (lastChild && lastChild.classList.contains(wrapperClass)) {
            actualTarget = lastChild;
          } else {
            actualTarget = document.createElement("span");
            actualTarget.className = wrapperClass;
            actualTarget.setAttribute("dir", wrapperDir);
            targetContainer.appendChild(actualTarget);
          }
        }

        actualTarget.appendChild(wordSpan);

        const trailText = combinedText.match(/\s+$/);
        if (trailText && !isLastInContiner) {
          actualTarget.appendChild(document.createTextNode(trailText[0]));
        }

        pendingSyllable = syllableElements.length > 0 ? syllableElements[syllableElements.length - 1] : null;
      };

      if (activeSyllabus && activeSyllabus.length > 0) {
        const logicalWordGroups = [];
        let currentGroupBuffer = [];

        renderSyllabus.forEach((s, idx) => {
          currentGroupBuffer.push(s);
          const syllableText = this._getDataText(s);
          const nextSyllable = renderSyllabus[idx + 1];

          const endsWithDelimiter =
            s.isLineEnding ||
            /\s$/.test(syllableText) ||
            (nextSyllable && s.isBackground !== nextSyllable.isBackground);

          if (endsWithDelimiter) {
            logicalWordGroups.push(currentGroupBuffer);
            currentGroupBuffer = [];
          }
        });
        if (currentGroupBuffer.length > 0) {
          logicalWordGroups.push(currentGroupBuffer);
        }

        let lastMainGroupIdx = -1;
        let lastBgGroupIdx = -1;

        for (let i = 0; i < logicalWordGroups.length; i++) {
          const g = logicalWordGroups[i];
          if (g.length > 0) {
            if (g[0].isBackground) {
              lastBgGroupIdx = i;
            } else {
              lastMainGroupIdx = i;
            }
          }
        }

        logicalWordGroups.forEach((group, groupIdx) => {
          const isBg = group.length > 0 && group[0].isBackground;

          const groupText = group.map((s) => this._getDataText(s)).join("");
          const groupDuration = group.reduce((acc, s) => acc + s.duration, 0);

          const isLastGroupInContainer = isBg
            ? groupIdx === lastBgGroupIdx
            : groupIdx === lastMainGroupIdx;

          const trimmedGroupText = groupText.trim();
          const isGroupGrowable =
            !isBg &&
            !currentSettings.lightweight &&
            !this._isRTL(groupText) &&
            !LyricsPlusRenderer._isNeedSplitOnly(groupText) &&
            trimmedGroupText.length > 0 &&
            LyricsPlusRenderer._countGraphemes(trimmedGroupText) <= 7 &&
            groupDuration >= 1000;

          if (isGroupGrowable) {
            const origGroup = [];
            for (const p of group) {
              const o = p._origSyl || p;
              if (origGroup[origGroup.length - 1] !== o) origGroup.push(o);
            }
            renderWordSpan(origGroup, true, isLastGroupInContainer);
          } else {
            let visualWordBuffer = [];
            group.forEach((s, idxInGroup) => {
              visualWordBuffer.push(s);
              const syllableText = this._getDataText(s);
              const isLastInGroup = idxInGroup === group.length - 1;

              if (groupText.trim().length >= 12 && syllableText.endsWith("-") || isLastInGroup) {
                renderWordSpan(visualWordBuffer, false, isLastGroupInContainer);
                visualWordBuffer = [];
              }
            });
          }
        });
      } else {
        mainContainer.textContent = activeLineText;
      }

      if (!backgroundInnerWrap) {
        currentLine._bgWrap = null;
      }

      const mainText = activeLineText || mainContainer.textContent;
      let applyRtlToLine = this._isRTL(mainText);

      if (applyRtlToLine && isLineBiDi) {
        let firstSyllableText = "";

        if (activeSyllabus && activeSyllabus.length > 0) {
          const firstValid = activeSyllabus.find(s => LyricsPlusRenderer._LETTER_OR_NUM_RE.test(this._getDataText(s)));
          if (firstValid) {
            firstSyllableText = this._getDataText(firstValid);
          }
        }

        if (!firstSyllableText) {
          const fallbackMatch = mainText.match(LyricsPlusRenderer._LETTER_OR_NUM_RE);
          firstSyllableText = fallbackMatch ? fallbackMatch[0] : "";
        }

        if (firstSyllableText && !this._isRTL(firstSyllableText)) {
          applyRtlToLine = false;
        }
      }

      if (applyRtlToLine) {
        mainContainer.classList.add("rtl-text");
        currentLine.classList.add("rtl-text");
      }

      fragment.appendChild(currentLine);

      this._renderTranslationContainer(currentLineContainer, line, displayMode);

      if (backgroundContainer && !backgroundContainer.classList.contains("onTop")) {
        currentLineContainer.appendChild(backgroundContainer);
      }
    });
  }

  /**
   * Internal helper to render line-by-line lyrics.
   * @private
   */
  _renderLineByLineLyrics(
    lyrics,
    displayMode,
    singerClassMap,
    fragment,
    lineSideAssignments = null
  ) {
    lyrics.data.forEach((line, lineIdx) => {
      const lineEl = document.createElement("div");
      lineEl.className = "lyrics-line";
      lineEl._bgWrap = null;
      lineEl._cachedSyllableElements = [];
      const lineContainer = document.createElement("div");
      lineContainer.className = "lyrics-line-container";
      lineEl.append(lineContainer);
      lineEl.dataset.startTime = line.startTime;
      lineEl.dataset.endTime = line.endTime;
      lineEl._startTimeMs = parseFloat(line.startTime) * 1000;
      lineEl._endTimeMs = parseFloat(line.endTime) * 1000;

      const assignedSide = lineSideAssignments && lineSideAssignments[lineIdx];
      const singerClass = assignedSide || (
        line.element?.singer
          ? singerClassMap[line.element.singer] || "singer-left"
          : "singer-left"
      );
      lineEl.classList.add(singerClass);

      const _lineText = this._getDataText(line, true);
      let _lineIsRTL = this._isRTL(_lineText);

      if (_lineIsRTL) {
        const firstCharMatch = _lineText.match(LyricsPlusRenderer._LETTER_OR_NUM_RE);
        if (firstCharMatch) {
          const firstChar = firstCharMatch[0];
          if (!this._isRTL(firstChar)) {
            _lineIsRTL = false;
          }
        }
      }

      if (_lineIsRTL) {
        lineEl.classList.add("rtl-text");
      }

      const mainContainer = document.createElement("div");
      mainContainer.className = "main-vocal-container";
      mainContainer.textContent = this._getDataText(line);

      if (_lineIsRTL) {
        mainContainer.classList.add("rtl-text");
      }

      lineEl._lineContainer = lineContainer;
      lineEl._mainVocalContainer = mainContainer;
      lineEl._rawLineData = line;
      lineEl._rawSyllabus = null;
      lineContainer.appendChild(mainContainer);
      this._renderTranslationContainer(lineContainer, line, displayMode);
      fragment.appendChild(lineEl);
    });
  }

  /**
   * Internal helper to render plain text lyrics as a single text block.
   * @private
   */
  _renderPlainLyrics(lyrics, fragment) {
    const container = document.createElement("div");
    container.className = "lyrics-plain-text-container";

    const contentWrapper = document.createElement("div");
    contentWrapper.className = "lyrics-plain-text-content";

    let fullText = "";
    let currentSongPartIndex = 0;

    lyrics.data.forEach((line) => {
      const lineText = this._getDataText(line, true);
      const partIdx = line.element?.songPartIndex;

      if (partIdx !== currentSongPartIndex && fullText !== "") {
        fullText += "\n";
      }

      if (!line.text || !line.text.trim()) {
        fullText += "\n";
      } else {
        fullText += lineText + "\n";
      }

      currentSongPartIndex = partIdx || currentSongPartIndex;
    });

    contentWrapper.textContent = fullText;

    container.appendChild(contentWrapper);
    fragment.appendChild(container);
  }

  /**
   * Applies the appropriate CSS classes to the container based on the display mode.
   * @param {HTMLElement} container - The lyrics container element.
   * @param {string} displayMode - The current display mode ('none', 'translate', 'romanize').
   * @private
   */
  _applyDisplayModeClasses(container, displayMode) {
    container.classList.toggle("lyrics-translated", displayMode === "translate");
    container.classList.toggle("lyrics-romanized", displayMode === "romanize");
    container.classList.toggle("lyrics-both-modes", displayMode === "both");
  }

  _populateRtlSubrow(subrow, words, startW, endW) {
    subrow.textContent = "";
    let hasSpans = false;
    for (let w = startW; w < endW; w++) {
      const spans = words[w]._romanSpans;
      if (!spans) continue;
      const sLen = spans.length;
      for (let sIdx = 0; sIdx < sLen; sIdx++) {
        const sp = spans[sIdx];
        sp.textContent = sp._baseText;
        sp._rawText = sp._baseText;
        sp._vocalContainer = subrow;
        subrow.appendChild(sp);
        hasSpans = true;
      }
      if (sLen > 0) {
        const lastSpan = spans[sLen - 1];
        const finalTxt = (w < endW - 1)
          ? lastSpan._trimmedText + " "
          : lastSpan._trimmedText;
        lastSpan.textContent = finalTxt;
        lastSpan._rawText = finalTxt;
      }
    }
    subrow._hasSpans = hasSpans;
    return hasSpans;
  }

  _layoutAllRtlVisualRowRomanizations() {
    const containers = this._rtlVocalContainers;
    if (!containers || containers.length === 0 || !this.lyricsContainer) return;

    const len = containers.length;
    const isMeasured = (this.lyricsContainer.clientWidth || 0) > 0;
    this._rtlNeedsInitialLayout = !isMeasured;

    let pendingCount = 0;

    for (let i = 0; i < len; i++) {
      const vc = containers[i];
      const words = vc._rtlWords;
      const wLen = words ? words.length : 0;
      if (wLen === 0) continue;
      if (wLen === 1 && vc._rtlInitialized) continue;

      const subrows = vc._rtlSubrows || (vc._rtlSubrows = []);
      for (let j = 0, sLen = subrows.length; j < sLen; j++) {
        subrows[j].remove();
      }
      subrows.length = 0;

      const pool = vc._rtlSubrowPool || (vc._rtlSubrowPool = []);
      let subrow0 = pool[0];
      if (!subrow0) {
        subrow0 = document.createElement("span");
        subrow0.className = vc._translitIsRtl
          ? "lyrics-romanization-container lyrics-romanization-subrow rtl-text"
          : "lyrics-romanization-container lyrics-romanization-subrow";
        pool[0] = subrow0;
      }

      if (this._populateRtlSubrow(subrow0, words, 0, wLen)) {
        const anchor = words[wLen - 1]._insertAnchor;
        anchor.parentNode.insertBefore(subrow0, anchor.nextSibling);
        subrows.push(subrow0);
      }

      vc._rtlInitialized = true;
      vc._rowStart = 0;
      vc._rowIdx = 0;
      vc._nextBreak = -1;
      vc._done = !isMeasured || wLen <= 1;
      if (!vc._done) pendingCount++;
      if (vc._parentLine) vc._parentLine._cachedSyllableElements = null;
    }

    while (pendingCount > 0) {
      let splitCount = 0;

      for (let i = 0; i < len; i++) {
        const vc = containers[i];
        if (!vc || vc._done) continue;

        const words = vc._rtlWords;
        const wLen = words.length;
        const rowStart = vc._rowStart;
        const baseWordTop = words[rowStart].offsetTop;

        let baseRomanTop = null;
        for (let w = rowStart; w < wLen; w++) {
          const spans = words[w]._romanSpans;
          if (spans && spans.length > 0) {
            baseRomanTop = spans[0].offsetTop;
            break;
          }
        }

        let breakW = -1;
        for (let w = rowStart + 1; w < wLen; w++) {
          if (Math.abs(words[w].offsetTop - baseWordTop) > 2) {
            breakW = w;
            break;
          }
          if (baseRomanTop !== null) {
            const spans = words[w]._romanSpans;
            if (spans && spans.length > 0) {
              const lastSp = spans[spans.length - 1];
              if (Math.abs(lastSp.offsetTop - baseRomanTop) > 2) {
                breakW = w;
                break;
              }
            }
          }
        }

        if (breakW !== -1) {
          vc._nextBreak = breakW;
          splitCount++;
        } else {
          vc._done = true;
          pendingCount--;
        }
      }

      if (splitCount === 0) break;

      for (let i = 0; i < len; i++) {
        const vc = containers[i];
        if (!vc || vc._nextBreak === -1) continue;

        const words = vc._rtlWords;
        const wLen = words.length;
        const rowStart = vc._rowStart;
        const breakW = vc._nextBreak;
        const r = vc._rowIdx;
        const pool = vc._rtlSubrowPool;
        const subrows = vc._rtlSubrows;

        const curSubrow = pool[r];
        curSubrow.remove();
        if (this._populateRtlSubrow(curSubrow, words, rowStart, breakW)) {
          const prevAnchor = words[breakW - 1]._insertAnchor;
          prevAnchor.parentNode.insertBefore(curSubrow, prevAnchor.nextSibling);
        }

        let nextSubrow = pool[r + 1];
        if (!nextSubrow) {
          nextSubrow = document.createElement("span");
          nextSubrow.className = vc._translitIsRtl
            ? "lyrics-romanization-container lyrics-romanization-subrow rtl-text"
            : "lyrics-romanization-container lyrics-romanization-subrow";
          pool[r + 1] = nextSubrow;
        }

        if (this._populateRtlSubrow(nextSubrow, words, breakW, wLen)) {
          const lastAnchor = words[wLen - 1]._insertAnchor;
          lastAnchor.parentNode.insertBefore(nextSubrow, lastAnchor.nextSibling);
          subrows.push(nextSubrow);
        }

        vc._rowStart = breakW;
        vc._rowIdx = r + 1;
        vc._nextBreak = -1;
        if (wLen - breakW <= 1) {
          vc._done = true;
          pendingCount--;
        }
      }
    }
  }

  /**
   * Syncs newly arrived romanizedText onto the initial raw syllabus objects
   * so existing word buffers on the DOM line have up-to-date romanization.
   * @private
   */
  _syncLineRomanizationData(parentLine, lineData) {
    if (!parentLine || !lineData) return;
    parentLine._rawLineData = lineData;
    const rawSyls = parentLine._rawSyllabus;
    const newSyls = this._getActiveSyllabus(lineData);
    if (rawSyls && Array.isArray(newSyls)) {
      const len = Math.min(rawSyls.length, newSyls.length);
      for (let i = 0; i < len; i++) {
        if (newSyls[i] && newSyls[i].romanizedText !== undefined) {
          rawSyls[i].romanizedText = newSyls[i].romanizedText;
        }
      }
      const lineContainer = parentLine._lineContainer;
      if (lineContainer) {
        const vcList = lineContainer.querySelectorAll(".main-vocal-container, .background-vocal-wrap");
        for (let v = 0; v < vcList.length; v++) {
          const words = vcList[v]._words;
          if (!words) continue;
          for (let w = 0; w < words.length; w++) {
            const buf = words[w]._wordSyllabus;
            if (!buf) continue;
            for (let k = 0; k < buf.length; k++) {
              const item = buf[k];
              const orig = item._origSyl || item;
              if (orig._parts) {
                const hasRom = orig._parts.some((p) => p.romanizedText);
                if (hasRom) {
                  orig.romanizedText = orig._parts.map((p) => p.romanizedText || p.text || "").join("");
                }
              } else if (orig._rawSylIdx !== undefined && newSyls[orig._rawSylIdx]) {
                orig.romanizedText = newSyls[orig._rawSylIdx].romanizedText;
              }
            }
          }
        }
      }
    }
  }

  /**
   * Removes previously built romanization DOM elements from a line container
   * when romanization settings/data change for the same song.
   * @private
   */
  _cleanupLineRomanization(lineElement) {
    if (!lineElement) return;
    const parentLine = lineElement.parentElement;
    if (lineElement._romanContainer) {
      lineElement._romanContainer.remove();
      lineElement._romanContainer = null;
    }
    const wraps = lineElement._wraps || lineElement.querySelectorAll(".lyrics-syllable-wrap");
    for (let i = 0; i < wraps.length; i++) {
      const wrap = wraps[i];
      wrap.classList.remove("has-translit", "has-translit-rtl");
      if (wrap.parentElement && wrap.parentElement.classList.contains("lyrics-word")) {
        wrap.parentElement.classList.remove("has-translit");
      }
      const trs = wrap.querySelectorAll(".lyrics-syllable.transliteration");
      for (let j = 0; j < trs.length; j++) {
        trs[j].remove();
      }
    }
    const subrows = lineElement.querySelectorAll(".lyrics-romanization-subrow");
    for (let i = 0; i < subrows.length; i++) {
      subrows[i].remove();
    }
    const vcList = lineElement.querySelectorAll(".main-vocal-container, .background-vocal-wrap");
    for (let i = 0; i < vcList.length; i++) {
      const vc = vcList[i];
      vc._rtlInitialized = false;
      if (vc._rtlSubrows) vc._rtlSubrows.length = 0;
      const idx = this._rtlVocalContainers ? this._rtlVocalContainers.indexOf(vc) : -1;
      if (idx !== -1) this._rtlVocalContainers.splice(idx, 1);
    }
    if (parentLine) {
      parentLine.classList.remove("has-rtl-row-roman");
      parentLine._cachedSyllableElements = Array.from(parentLine.querySelectorAll(".lyrics-syllable"));
      parentLine._maskPreMeasured = false;
      if (parentLine._maskAnimator) parentLine._maskAnimator.dispose();
    }
    lineElement._romanBuiltSig = null;
  }

  /**
   * Renders or updates the translation/romanization containers for a given lyric line in-place.
   * @param {HTMLElement} lineElement - The .lyrics-line-container element for the lyric line.
   * @param {object} lineData - The data object for the lyric line (from lyrics.data).
   * @param {string} displayMode - The current display mode ('none', 'translate', 'romanize', 'both').
   * @returns {{ builtRoman: boolean, builtTrans: boolean }}
   * @private
   */
  _renderTranslationContainer(lineElement, lineData, displayMode) {
    let builtRoman = false;
    let builtTrans = false;
    const parentLine = lineElement.parentElement;
    const activeSyllabus = this._getActiveSyllabus(lineData, displayMode);
    const activeLineText = this._getDataText(lineData, true);
    const isRTL = this._isRTL(activeLineText);
    const hasSyl = Array.isArray(activeSyllabus) && activeSyllabus.length > 0;

    if (displayMode === "romanize" || displayMode === "both") {
      const targetScript = (typeof currentSettings !== 'undefined' && currentSettings.transliterationTargetScript) || 'latin';
      const hasExplicitRomanText = !!(lineData.romanizedText && lineData.text && lineData.text.trim() !== lineData.romanizedText.trim());
      const hasPerSyllableTransliteration =
        hasSyl &&
        activeSyllabus.some(s => {
          const orig = (this._getDataText(s, true) || "").trim();
          const trans = (this._getDataText(s, false) || "").trim();
          return trans && orig && trans !== orig;
        });

      if (hasExplicitRomanText || hasPerSyllableTransliteration || targetScript !== 'latin' || !this._isPurelyLatinScript(activeLineText)) {
        const cachedWraps = lineElement._wraps;
        const isWordSynced = cachedWraps
          ? cachedWraps.length > 0
          : lineElement.querySelector(".lyrics-syllable-wrap") !== null;

        let romanSig = "";
        if (hasPerSyllableTransliteration && isWordSynced) {
          romanSig = "W:" + activeSyllabus.map(s => this._getDataText(s, false) || "").join("|");
        } else if (lineData.romanizedText && lineData.text.trim() !== lineData.romanizedText.trim()) {
          romanSig = "L:" + this._getDataText(lineData, false);
        }

        if (romanSig && lineElement._romanBuiltSig !== romanSig) {
          if (lineElement._romanBuiltSig) {
            this._cleanupLineRomanization(lineElement);
          }
          this._syncLineRomanizationData(parentLine, lineData);

          if (hasPerSyllableTransliteration && isWordSynced) {
            const translitIsRtl = activeSyllabus.some(s => {
              const trans = this._getDataText(s, false);
              return trans && this._isRTL(trans) && trans.trim() !== this._getDataText(s, true).trim();
            });

            if (isRTL || translitIsRtl) {
              const vocalContainers = lineElement.querySelectorAll(".main-vocal-container, .background-vocal-wrap");
              for (let vcIdx = 0; vcIdx < vocalContainers.length; vcIdx++) {
                const vc = vocalContainers[vcIdx];
                const words = vc._words || vc.querySelectorAll(".lyrics-word");
                const wLen = words.length;
                if (!wLen) continue;

                const isBg = vc.classList.contains("background-vocal-wrap");
                let hasAnyTranslit = false;
                let vcTranslitIsRtl = false;

                for (let wIdx = 0; wIdx < wLen; wIdx++) {
                  const wordEl = words[wIdx];
                  const rawBuf = wordEl._wordSyllabus;
                  if (!rawBuf || !rawBuf.length) continue;

                  const pEl = wordEl.parentElement;
                  let anchor = wordEl;
                  if (pEl && pEl !== vc && (pEl.classList.contains("bidi-rtl") || pEl.classList.contains("bidi-ltr"))) {
                    if (wordEl === pEl.lastElementChild) anchor = pEl;
                  }
                  if (anchor.nextSibling && anchor.nextSibling.nodeType === 3) {
                    anchor = anchor.nextSibling;
                  }
                  wordEl._insertAnchor = anchor;

                  const origSyls = [];
                  for (let k = 0; k < rawBuf.length; k++) {
                    const o = rawBuf[k]._origSyl || rawBuf[k];
                    if (origSyls[origSyls.length - 1] !== o) origSyls.push(o);
                  }

                  const mergedRoman = this._mergeJoiningSyllables(
                    origSyls,
                    (s) => this._getDataText(s, false)
                  );

                  const wordRomanSpans = [];
                  for (let mIdx = 0; mIdx < mergedRoman.length; mIdx++) {
                    const s = mergedRoman[mIdx];
                    let txt = this._getDataText(s, false);
                    if (!txt) continue;
                    if (isBg) txt = txt.replace(/[()]/g, "");
                    const origTxt = this._getDataText(s, true) || "";
                    if (currentSettings.hidePhoneticDup && txt.trim() === origTxt.trim()) continue;

                    const span = document.createElement("span");
                    span.className = "lyrics-syllable";
                    span.textContent = txt;
                    span._rawText = txt;
                    span._baseText = txt;
                    span._trimmedText = txt.replace(/\s+$/, "");
                    if (this._isRTL(txt)) {
                      span.classList.add("rtl-text");
                      vcTranslitIsRtl = true;
                    }

                    span._startTimeMs = s.time;
                    span._durationMs = s.duration;
                    span._endTimeMs = s.time + s.duration;
                    span._isFirstInContainer = true;
                    span._state = 0;
                    if (s._parts) span._segments = this._buildSegments(s, false, isBg);

                    wordRomanSpans.push(span);
                  }

                  if (wordRomanSpans.length > 0) {
                    wordEl._romanSpans = wordRomanSpans;
                    hasAnyTranslit = true;
                  }
                }

                if (hasAnyTranslit) {
                  vc.style.whiteSpace = "normal";
                  vc._rtlWords = words;
                  vc._translitIsRtl = vcTranslitIsRtl;
                  vc._parentLine = parentLine;
                  vc._rtlInitialized = false;
                  if (parentLine) {
                    parentLine.classList.add("has-rtl-row-roman");
                    parentLine.style.contentVisibility = "visible";
                  }
                  if (!this._rtlVocalContainers.includes(vc)) {
                    this._rtlVocalContainers.push(vc);
                  }
                  builtRoman = true;
                }
              }

            } else {
              const wraps = cachedWraps || Array.from(lineElement.querySelectorAll(".lyrics-syllable-wrap"));
              const lineSyllables = parentLine ? parentLine._cachedSyllableElements : null;

              for (let i = 0; i < activeSyllabus.length && i < wraps.length; i++) {
                const s = activeSyllabus[i];
                const wrap = wraps[i];
                const wrapContainer = wrap.parentElement?.parentElement;
                const isBackground = !!(wrapContainer && (
                  wrapContainer.classList.contains("background-vocal-container") ||
                  wrapContainer.classList.contains("background-vocal-wrap")
                ));

                const transTxt = ((isBackground ? this._getDataText(s, false).replace(/[()]/g, "") : (this._getDataText(s, false))) || "");
                if (!transTxt) continue;

                const tr = document.createElement("span");
                tr.className = "lyrics-syllable transliteration";
                if (this._isRTL(transTxt)) tr.classList.add("rtl-text");
                wrap.appendChild(tr);
                wrap.classList.add("has-translit");
                if (tr.classList.contains("rtl-text")) wrap.classList.add("has-translit-rtl");
                const wordEl = wrap.parentElement;
                if (wordEl && wordEl.classList.contains("lyrics-word")) wordEl.classList.add("has-translit");

                if (currentSettings.hidePhoneticDup && this._getDataText(s, false).trim() === this._getDataText(s, true).trim()) {
                  tr.classList.add("hidden");
                }

                tr.textContent = transTxt;
                tr._rawText = transTxt;
                tr.dataset.startTime = s.time;
                tr.dataset.duration = s.duration;
                tr.dataset.endTime = s.time + s.duration;
                tr._startTimeMs = s.time;
                tr._durationMs = s.duration;
                tr._endTimeMs = s.time + s.duration;
                tr._isFirstInContainer = true;
                tr._state = 0;
                tr._vocalContainer = wrap.closest(".background-vocal-container, .main-vocal-container") || (
                  isBackground
                    ? (wrapContainer.classList.contains("background-vocal-container") ? wrapContainer : wrapContainer.parentElement)
                    : wrapContainer
                );
                if (lineSyllables) lineSyllables.push(tr);
                builtRoman = true;
              }
            }

          } else if (lineData.romanizedText && lineData.text.trim() !== lineData.romanizedText.trim()) {
            const cont = document.createElement("div");
            cont.classList.add("lyrics-romanization-container");
            const romanText = this._getDataText(lineData, false);
            cont.textContent = romanText;
            cont._rawText = romanText;

            if (this._isRTL(romanText)) {
              cont.classList.add("rtl-text");
            }

            const transEl = lineElement._translationContainer;
            const bottomBg = parentLine?._bgWrap?.parentElement;
            if (transEl && transEl.parentElement === lineElement) {
              lineElement.insertBefore(cont, transEl);
            } else if (bottomBg && !bottomBg.classList.contains("onTop") && bottomBg.parentElement === lineElement) {
              lineElement.insertBefore(cont, bottomBg);
            } else {
              lineElement.appendChild(cont);
            }
            lineElement._romanContainer = cont;
            builtRoman = true;
          }

          lineElement._romanBuiltSig = romanSig;
          if (parentLine && builtRoman) {
            parentLine._maskPreMeasured = false;
            if (parentLine._maskAnimator) parentLine._maskAnimator.dispose();
          }
        }
      }
    }

    if (displayMode === "translate" || displayMode === "both") {
      if (this._isReplacementActive(lineData, displayMode)) {
        if (lineElement._translationContainer) {
          lineElement._translationContainer.remove();
          lineElement._translationContainer = null;
        }
      } else {
        if (lineData.translatedText) {
          if (!lineData._normText) lineData._normText = lineData.text.toLowerCase().replaceAll(' ', '').trim();
          if (!lineData._normTranslated) lineData._normTranslated = lineData.translatedText.toLowerCase().replaceAll(' ', '').trim();
        }
        if (lineData.translatedText && lineData._normText !== lineData._normTranslated) {
          let cont = lineElement._translationContainer;
          if (!cont) {
            cont = document.createElement("div");
            cont.classList.add("lyrics-translation-container");
            cont.textContent = lineData.translatedText;
            cont._rawText = lineData.translatedText;
            if (this._isRTL(lineData.translatedText)) {
              cont.classList.add("rtl-text");
            }
            const bottomBg = parentLine?._bgWrap?.parentElement;
            if (bottomBg && !bottomBg.classList.contains("onTop") && bottomBg.parentElement === lineElement) {
              lineElement.insertBefore(cont, bottomBg);
            } else {
              lineElement.appendChild(cont);
            }
            lineElement._translationContainer = cont;
            builtTrans = true;
          } else if (cont._rawText !== lineData.translatedText) {
            cont.textContent = lineData.translatedText;
            cont._rawText = lineData.translatedText;
            cont.classList.toggle("rtl-text", this._isRTL(lineData.translatedText));
            builtTrans = true;
          }
        }
      }
    }

    return { builtRoman, builtTrans };
  }

  /**
   * Builds the writers/source metadata block shared by all render paths.
   * Uses textContent/DOM nodes only (no innerHTML interpolation).
   * @param {object} lyrics
   * @param {boolean} timed - attach start/end times so it takes part in sync.
   */
  _createMetadataContainer(lyrics, timed) {
    const metadataContainer = document.createElement("div");
    metadataContainer.className = "lyrics-plus-metadata";
    metadataContainer._bgWrap = null;
    metadataContainer._cachedSyllableElements = [];

    if (timed) {
      const lastEnd = lyrics.data[lyrics.data.length - 1]?.endTime;
      if (lastEnd != 0) {
        const startSec = (lastEnd || 0) + 0.8;
        const endSec = (lastEnd || 0) + 99999999999999;
        metadataContainer.dataset.startTime = startSec;
        metadataContainer.dataset.endTime = endSec;
        metadataContainer._startTimeMs = startSec * 1000;
        metadataContainer._endTimeMs = endSec * 1000;
      } else {
        metadataContainer._startTimeMs = NaN;
        metadataContainer._endTimeMs = NaN;
      }
    }

    const writers = lyrics.metadata?.songWriters;
    if (writers && writers.length > 0) {
      const songWritersDiv = document.createElement("span");
      songWritersDiv.className = "lyrics-song-writters";
      const label = document.createElement("b");
      label.textContent = t("writtenBy");
      songWritersDiv.append(label, document.createTextNode(" " + writers.join(", ")));
      metadataContainer.appendChild(songWritersDiv);
    }
    if (lyrics.metadata?.source && (lyrics.metadata?.sourceUrl || isValidLyricsSource(lyrics.metadata?.source, this.currentSettings, lyrics))) {
      const sourceDiv = document.createElement("span");
      sourceDiv.className = "lyrics-source-provider";

      const sourceLabel = t("source") || "Lyrics provided by: ";
      sourceDiv.appendChild(document.createTextNode(sourceLabel));

      const sourceName = lyrics.metadata.source;
      const sourceUrl = lyrics.metadata?.sourceUrl || lyrics.metadata?.url;

      if (sourceUrl) {
        const sourceLink = document.createElement("a");
        sourceLink.href = sourceUrl;
        sourceLink.target = "_blank";
        sourceLink.rel = "noopener noreferrer";
        sourceLink.textContent = sourceName;
        sourceLink.style.color = "inherit";
        sourceLink.style.textDecoration = "none";
        sourceLink.style.cursor = "pointer";
        sourceLink.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          window.open(sourceUrl, "_blank", "noopener,noreferrer");
        });
        sourceDiv.appendChild(sourceLink);
      } else {
        sourceDiv.appendChild(document.createTextNode(sourceName));
      }

      const curator = lyrics.metadata?.curator || lyrics.metadata?.submitter;
      const curatorName = typeof curator === "string"
        ? curator
        : (typeof curator === "object" && curator ? (curator.displayName || curator.name) : null);

      if (curatorName) {
        const syncedPrefix = t("syncedBy") || "Synced by ";
        sourceDiv.appendChild(document.createTextNode(` (${syncedPrefix}`));

        const curatorUrl = lyrics.metadata?.curatorUrl || (typeof curator === "object" ? curator?.url : null);
        if (curatorUrl) {
          const curatorLink = document.createElement("a");
          curatorLink.href = curatorUrl;
          curatorLink.target = "_blank";
          curatorLink.rel = "noopener noreferrer";
          curatorLink.textContent = curatorName;
          curatorLink.style.color = "inherit";
          curatorLink.style.textDecoration = "none";
          curatorLink.style.cursor = "pointer";
          curatorLink.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            window.open(curatorUrl, "_blank", "noopener,noreferrer");
          });
          sourceDiv.appendChild(curatorLink);
        } else {
          sourceDiv.appendChild(document.createTextNode(curatorName));
        }

        sourceDiv.appendChild(document.createTextNode(")"));
      }

      metadataContainer.appendChild(sourceDiv);
    }
    return metadataContainer;
  }

  _createTrailingSpacers() {
    const emptyDiv = document.createElement("div");
    emptyDiv.className = "lyrics-plus-empty";
    const emptyFixedDiv = document.createElement("div");
    emptyFixedDiv.className = "lyrics-plus-empty-fixed";
    return [emptyDiv, emptyFixedDiv];
  }

  /**
   * Applies palette-related CSS classes and custom properties to the container
   * based on the current settings. Called from both displayLyrics and updateDisplayMode.
   * @param {HTMLElement} container - The lyrics container element.
   * @param {object} currentSettings - The current user settings.
   * @private
   */
  _applyPaletteSettings(container, currentSettings) {
    const prevBgWipe = container.classList.contains("use-background-wipe");

    if (currentSettings.overridePaletteColor) {
      container.classList.add("override-palette-color");
      container.style.setProperty(
        "--lyplus-override-pallete",
        currentSettings.overridePaletteColor
      );
      container.classList.remove(
        "use-song-palette-fullscreen",
        "use-song-palette-all-modes"
      );
    } else {
      container.classList.remove("override-palette-color");
      container.classList.toggle(
        "use-song-palette-fullscreen",
        !!currentSettings.useSongPaletteFullscreen
      );
      container.classList.toggle(
        "use-song-palette-all-modes",
        !!currentSettings.useSongPaletteAllModes
      );
      if (
        currentSettings.useSongPaletteFullscreen ||
        currentSettings.useSongPaletteAllModes
      ) {
        if (typeof LYPLUS_getSongPalette === "function") {
          const songPalette = LYPLUS_getSongPalette();
          if (songPalette) {
            const { r, g, b } = songPalette;
            container.style.setProperty(
              "--lyplus-song-pallete",
              `rgb(${r}, ${g}, ${b})`
            );
          }
        }
      }
    }
    const patchParent = container.parentElement;
    if (patchParent && patchParent.id === "lyplus-patch-container") {
      patchParent.classList.toggle("override-palette-color", container.classList.contains("override-palette-color"));
      patchParent.classList.toggle("use-song-palette-fullscreen", container.classList.contains("use-song-palette-fullscreen"));
      patchParent.classList.toggle("use-song-palette-all-modes", container.classList.contains("use-song-palette-all-modes"));
    }

    const isBgWipe = this._isBackgroundWipeEnabled(container);
    container.classList.toggle("use-background-wipe", isBgWipe);

    if (prevBgWipe !== isBgWipe) {
      this._invalidateMaskAnimators();
    }
  }

  _isBackgroundWipeEnabled(container) {
    if (!container) return false;
    return (
      container.classList.contains("override-palette-color") ||
      container.classList.contains("use-song-palette-all-modes") ||
      container.classList.contains("use-song-palette-fullscreen") ||
      container.classList.contains("use-background-wipe")
    );
  }

  _getSongRenderKey(songInfo) {
    if (!songInfo) return "";
    return `${songInfo.videoId || ""}|${songInfo.title || ""}|${songInfo.artist || ""}|${songInfo.album || ""}`;
  }

  _hasAnyRomanizationData(lyrics) {
    if (!lyrics || !Array.isArray(lyrics.data)) return false;
    for (let i = 0; i < lyrics.data.length; i++) {
      const line = lyrics.data[i];
      if (line.romanizedText) return true;
      if (Array.isArray(line.syllabus)) {
        for (let j = 0; j < line.syllabus.length; j++) {
          if (line.syllabus[j].romanizedText) return true;
        }
      }
    }
    return false;
  }

  _hasAnyReplacementData(lyrics) {
    return false;
  }

  _canUpdateInPlace(lyrics, currentSettings, displayMode = this.currentDisplayMode) {
    const state = this._renderedState;
    const lines = this._renderedLyricLines;
    if (!state || !lines || !lyrics || !Array.isArray(lyrics.data)) return false;
    if (lines.length === 0 || lines.length !== lyrics.data.length) return false;
    if (!this.lyricsContainer || !lines[0].isConnected || !this.lyricsContainer.contains(lines[0])) return false;
    if (this.lyricsContainer.classList.contains("lyrics-plus-message") || this.lyricsContainer.classList.contains("plain-text-mode")) return false;

    const isWordByWordMode = lyrics.type === "Word" && !!currentSettings.wordByWord;
    const provider = lyrics.provider || lyrics.metadata?.provider || lyrics.metadata?.source || "";
    const targetScript = (currentSettings && currentSettings.transliterationTargetScript) || "latin";
    const mainUsedRoman = this.largerTextMode === "romanization" && this._hasAnyRomanizationData(lyrics);
    const mainUsedReplacement = (displayMode === "translate" || displayMode === "both") && this._hasAnyReplacementData(lyrics);

    if (
      state.songKey !== this._getSongRenderKey(this.lastKnownSongInfo) ||
      state.provider !== provider ||
      state.isWordByWordMode !== isWordByWordMode ||
      state.largerTextMode !== this.largerTextMode ||
      state.lightweight !== !!currentSettings.lightweight ||
      state.bkgOverlap !== !!currentSettings.bkgOverlap ||
      state.hidePhoneticDup !== !!currentSettings.hidePhoneticDup ||
      state.targetScript !== targetScript ||
      state.mainUsedRoman !== mainUsedRoman ||
      state.mainUsedReplacement !== mainUsedReplacement
    ) {
      return false;
    }

    for (let i = 0; i < lines.length; i++) {
      const domLine = lines[i];
      const lineData = lyrics.data[i];
      const startMs = parseFloat(lineData.startTime) * 1000;
      const endMs = parseFloat(lineData.endTime) * 1000;
      if (
        !Number.isFinite(domLine._startTimeMs) ||
        !Number.isFinite(domLine._endTimeMs) ||
        !Number.isFinite(startMs) ||
        !Number.isFinite(endMs) ||
        Math.abs(domLine._startTimeMs - startMs) > 1 ||
        Math.abs(domLine._endTimeMs - endMs) > 1
      ) {
        return false;
      }
    }

    return true;
  }

  /**
   * Updates translation and romanization in-place without recreating the container or lyric lines.
   * Translation/romanization layout appears/disappears directly (no transition on the subtext),
   * while the lyric lines smoothly slide (FLIP) into their new positions.
   * @private
   */
  _updateDisplayModeInPlace(lyrics, displayMode, currentSettings) {
    const container = this._getContainer();
    if (!container) return;

    const prevMode = this.currentDisplayMode || "none";
    this.currentDisplayMode = displayMode;

    const prevShowTrans = prevMode === "translate" || prevMode === "both";
    const prevShowRoman = prevMode === "romanize" || prevMode === "both";
    const nextShowTrans = displayMode === "translate" || displayMode === "both";
    const nextShowRoman = displayMode === "romanize" || displayMode === "both";

    const renderedLines = this._renderedLyricLines;
    const allTimedLines = this.cachedLyricsLines || [];
    const scroller = container.parentElement;
    const canAnimate =
      typeof Element.prototype.animate === "function" &&
      container.offsetWidth > 0 &&
      container.offsetHeight > 0;

    // 1. Capture visible line positions & anchor line before DOM/class changes
    let visMin = Infinity;
    let visMax = -1;
    if (this.visibleLineIds && this.visibleLineIds.size > 0 && this._lineById) {
      for (const id of this.visibleLineIds) {
        const idx = this._lineById.get(id)?._idx;
        if (idx !== undefined) {
          if (idx < visMin) visMin = idx;
          if (idx > visMax) visMax = idx;
        }
      }
    }
    if (visMax < 0 && allTimedLines.length > 0) {
      const center = Math.max(0, this._lastActiveIndex || 0);
      visMin = Math.max(0, center - 4);
      visMax = Math.min(allTimedLines.length - 1, center + 6);
    }
    const lo = visMax >= 0 ? Math.max(0, visMin - 2) : 0;
    const hi = visMax >= 0 ? Math.min(allTimedLines.length - 1, visMax + 4) : -1;

    let anchorLine = null;
    if (!this.isUserControllingScroll && this.currentPrimaryActiveLine) {
      anchorLine = this.currentPrimaryActiveLine;
    } else if (visMin < allTimedLines.length) {
      anchorLine = allTimedLines[visMin] || this.currentPrimaryActiveLine || allTimedLines[0];
    }

    const scrollTopBefore = scroller ? scroller.scrollTop : 0;
    const anchorTopBefore = canAnimate && anchorLine ? anchorLine.offsetTop : null;

    const shouldSnapshotWords = prevShowRoman !== nextShowRoman || nextShowRoman;
    const snapshotLines = [];
    if (canAnimate && hi >= lo) {
      for (let i = lo; i <= hi; i++) {
        const line = allTimedLines[i];
        if (!line) continue;
        const lc = line._lineContainer;
        const hoverHBefore = line.matches(":hover") ? line.offsetHeight : 0;
        let wordSnapshots = null;
        if (shouldSnapshotWords && lc && lc.offsetWidth > 0) {
          const lcRect = lc.getBoundingClientRect();
          const scale = lcRect.width > 0 ? (lcRect.width / lc.offsetWidth) : 1;
          const isLineActive = line.classList.contains("active");
          const wraps = lc._wraps;
          if (wraps && wraps.length > 0) {
            wordSnapshots = [];
            for (let w = 0; w < wraps.length; w++) {
              const wrap = wraps[w];
              if (wrap._isBg && !isLineActive) continue;
              const r = wrap.getBoundingClientRect();
              if (r.width > 0 || r.height > 0) {
                wordSnapshots.push({
                  el: wrap,
                  x: (r.left - lcRect.left) / scale,
                  y: (r.top - lcRect.top) / scale,
                  dx: 0,
                  dy: 0
                });
              }
            }
          }
          if (prevShowTrans && nextShowTrans && lc._translationContainer) {
            const trEl = lc._translationContainer;
            const r = trEl.getBoundingClientRect();
            if (r.width > 0 || r.height > 0) {
              if (!wordSnapshots) wordSnapshots = [];
              wordSnapshots.push({
                el: trEl,
                x: (r.left - lcRect.left) / scale,
                y: (r.top - lcRect.top) / scale,
                dx: 0,
                dy: 0
              });
            }
          }
        }
        snapshotLines.push({
          line,
          lc,
          topBefore: line.offsetTop,
          dy: 0,
          hoverHBefore,
          hoverHAfter: 0,
          wordSnapshots
        });
      }

      // Cancel any in-flight word FLIP animations after capturing live positions
      // so post-mutation measurements reflect the true final resting layout.
      for (let i = 0; i < snapshotLines.length; i++) {
        const wsList = snapshotLines[i].wordSnapshots;
        if (!wsList) continue;
        for (let w = 0; w < wsList.length; w++) {
          const el = wsList[w].el;
          if (el._flipAnim) {
            el._flipAnim.cancel();
            el._flipAnim = null;
          }
        }
      }
    }

    // 2. Patch new translation/romanization data into existing line DOM elements
    let anyBuiltRoman = false;
    let anyBuiltTrans = false;
    for (let i = 0; i < renderedLines.length; i++) {
      const lineEl = renderedLines[i];
      const lineData = lyrics.data[i];
      if (!lineEl || !lineData || !lineEl._lineContainer) continue;
      lineEl._rawLineData = lineData;
      const { builtRoman, builtTrans } = this._renderTranslationContainer(
        lineEl._lineContainer,
        lineData,
        displayMode
      );
      if (builtRoman) anyBuiltRoman = true;
      if (builtTrans) anyBuiltTrans = true;
    }

    // 3. Apply display mode classes (translation/romanization layout shows/hides directly)
    this._applyDisplayModeClasses(container, displayMode);
    this._applyPaletteSettings(container, currentSettings);
    container.classList.toggle("blur-inactive-enabled", !!currentSettings.blurInactive);

    if (nextShowRoman && this._rtlVocalContainers && this._rtlVocalContainers.length > 0) {
      this._layoutAllRtlVisualRowRomanizations();
    }

    // 4. Refresh syllable cache and mask animators when romanization state changes
    if (anyBuiltRoman || prevShowRoman !== nextShowRoman) {
      const allSyllables = [];
      for (let i = 0; i < allTimedLines.length; i++) {
        const l = allTimedLines[i];
        let syls = l._cachedSyllableElements;
        if (!syls) {
          syls = Array.from(l.querySelectorAll(".lyrics-syllable"));
          l._cachedSyllableElements = syls;
        }
        for (let j = 0; j < syls.length; j++) {
          allSyllables.push(syls[j]);
        }
      }
      this.cachedSyllables = allSyllables;
      this._invalidateMaskAnimators(true);
      this._resyncActiveMasks();
    }

    // 5. Compensate scrollTop so anchor line stays pinned, and slide lines (FLIP) into their new positions
    const layoutChanged =
      prevShowTrans !== nextShowTrans ||
      prevShowRoman !== nextShowRoman ||
      (nextShowTrans && anyBuiltTrans) ||
      (nextShowRoman && anyBuiltRoman);

    if (canAnimate && layoutChanged) {
      const anchorTopAfter = anchorLine ? anchorLine.offsetTop : null;
      if (scroller && anchorTopBefore !== null && anchorTopAfter !== null) {
        const anchorDelta = anchorTopAfter - anchorTopBefore;
        if (Math.abs(anchorDelta) >= 0.5) {
          const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          const nextScrollTop = Math.min(maxScroll, Math.max(0, scrollTopBefore + anchorDelta));
          scroller.scrollTo({ top: nextScrollTop, behavior: "instant" });
          const applied = nextScrollTop - scrollTopBefore;
          this.currentScrollOffset = -nextScrollTop;
          const st = this._scrollAnimationState;
          if (st && st.pendingUpdate !== null) st.pendingUpdate -= applied;
        }
      }

      const scrollTopAfter = scroller ? scroller.scrollTop : 0;
      const ms = this._lastScrollDurationMs || 400;
      const easing = this._appliedScrollEasing || "cubic-bezier(.41, 0, .12, .99)";
      const userScrolling = container.classList.contains("user-scrolling");
      const elapsed = performance.now() - (this._scrollAnimT0 || -1e9);

      // Batch all post-mutation layout reads before launching WAAPI animations
      for (let i = 0; i < snapshotLines.length; i++) {
        const item = snapshotLines[i];
        item.dy = (item.topBefore - scrollTopBefore) - (item.line.offsetTop - scrollTopAfter);
        if (item.hoverHBefore > 0) {
          item.hoverHAfter = item.line.offsetHeight;
        }
        const wsList = item.wordSnapshots;
        const lc = item.lc;
        if (wsList && wsList.length > 0 && lc && lc.offsetWidth > 0) {
          const lcRectAfter = lc.getBoundingClientRect();
          const scaleAfter = lcRectAfter.width > 0 ? (lcRectAfter.width / lc.offsetWidth) : 1;
          for (let w = 0; w < wsList.length; w++) {
            const ws = wsList[w];
            const rAfter = ws.el.getBoundingClientRect();
            ws.dx = ws.x - (rAfter.left - lcRectAfter.left) / scaleAfter;
            ws.dy = ws.y - (rAfter.top - lcRectAfter.top) / scaleAfter;
          }
        }
      }

      for (let i = 0; i < snapshotLines.length; i++) {
        const item = snapshotLines[i];
        const line = item.line;
        const delay = (!userScrolling && line._scrollAnim)
          ? Math.max(0, (line._scrollDelay || 0) - elapsed)
          : 0;
        LyricsPlusRenderer._flipTranslateY(line, item.dy, ms, easing, delay);
        if (item.hoverHBefore > 0 && item.hoverHAfter > 0) {
          LyricsPlusRenderer._flipHoverPlate(line, item.hoverHBefore, item.hoverHAfter, ms, easing, delay);
        }
        const wsList = item.wordSnapshots;
        if (wsList && wsList.length > 0) {
          for (let w = 0; w < wsList.length; w++) {
            const ws = wsList[w];
            LyricsPlusRenderer._flipTranslate(ws.el, ws.dx, ws.dy, ms, easing, delay);
          }
        }
      }
    }

    // 6. Re-sync active syllable mask animations at current playback time
    const currentTime = (this._getCurrentPlayerTime() - this.offsetLatency) * 1000 - (this.userOffsetMs || 0);
    if (this._tempActiveLines && this._tempActiveLines.length > 0) {
      this._updateSyllables(currentTime, this._tempActiveLines);
    }

    if (this.dropdownMenu && !this.dropdownMenu.classList.contains("hidden")) {
      this._createDropdownMenu(this.buttonsWrapper);
    }
  }

  /**
   * Updates the display of lyrics based on a new display mode (translation/romanization).
   * Updates in-place when the base lyrics for the current song are already rendered.
   * @param {object} lyrics - The lyrics data object.
   * @param {string} displayMode - The new display mode ('none', 'translate', 'romanize', 'both').
   * @param {object} currentSettings - The current user settings.
   */
  updateDisplayMode(lyrics, displayMode, currentSettings) {
    if (this._canUpdateInPlace(lyrics, currentSettings, displayMode)) {
      this._updateDisplayModeInPlace(lyrics, displayMode, currentSettings);
      return;
    }

    this.currentDisplayMode = displayMode;
    const container = this._getContainer();
    if (!container) return;

    // Pre-warm style/layout caches BEFORE mutating any classes on container
    this._getContainerFont();
    this._getScrollPaddingTop();
    if (!this._springConfigCache) this._springConfigCache = this._resolveSpringConfig();
    this._getElevationConfig();
    if (this._containerDisplayCache === undefined) {
      this._containerDisplayCache = getComputedStyle(container).display;
    }

    this._rtlVocalContainers = [];
    this._trackStyleCache.clear();
    this._cachedGapHeight = 0;

    // 1. Batch all container class/style updates before building or mounting children
    this._applyDisplayModeClasses(container, displayMode);
    this._applyPaletteSettings(container, currentSettings);

    container.classList.toggle(
      "fullscreen",
      document.body.hasAttribute("player-fullscreened_")
    );

    const isWordByWordMode = lyrics.type === "Word" && currentSettings.wordByWord;
    container.classList.toggle("word-by-word-mode", isWordByWordMode);
    container.classList.toggle("line-by-line-mode", !isWordByWordMode);
    container.classList.toggle(
      "blur-inactive-enabled",
      !!currentSettings.blurInactive
    );

    // Re-determine text direction & singer side assignments before DOM creation
    let hasRTL = false,
      hasLTR = false;
    if (lyrics && lyrics.data && lyrics.data.length > 0) {
      for (const line of lyrics.data) {
        if (this._isRTL(line.text)) hasRTL = true;
        else hasLTR = true;
        if (hasRTL && hasLTR) break;
      }
    }
    container.classList.toggle("mixed-direction-lyrics", !!(hasRTL && hasLTR));

    const lineSideAssignments = new Array(lyrics.data.length).fill("");
    const singerClassMap = {};
    let isDualSide = false;

    if (lyrics && lyrics.data && lyrics.data.length > 0) {
      const agents = lyrics.metadata?.agents || {};

      let currentSideIsLeft = true;
      let lastPersonSingerId = null;

      let rightCount = 0;
      let totalCount = 0;

      lyrics.data.forEach((line, index) => {
        const singerId = line.element?.singer;
        let sideClass = "";

        if (singerId) {
          const agentData = agents[singerId];
          const type = agentData
            ? agentData.type
            : (singerId === "v1000" ? "group" : (singerId === "v2000" ? "other" : "person"));

          if (type === "group") {
            sideClass = "singer-left";
          } else {
            if (lastPersonSingerId === null) {
              currentSideIsLeft = type !== "other";
            } else if (singerId !== lastPersonSingerId) {
              currentSideIsLeft = !currentSideIsLeft;
            }

            sideClass = currentSideIsLeft ? "singer-left" : "singer-right";
            lastPersonSingerId = singerId;
          }
        }

        if (sideClass) {
          totalCount++;
          if (sideClass === "singer-right") rightCount++;
        }

        lineSideAssignments[index] = sideClass;
        if (singerId) singerClassMap[singerId] = sideClass;
      });

      if (totalCount > 0 && Math.round((rightCount / totalCount) * 100) >= 85) {
        const flip = (s) => s === "singer-left" ? "singer-right" : (s === "singer-right" ? "singer-left" : s);

        for (let i = 0; i < lineSideAssignments.length; i++) {
          lineSideAssignments[i] = flip(lineSideAssignments[i]);
        }

        for (const id in singerClassMap) {
          singerClassMap[id] = flip(singerClassMap[id]);
        }
      }

      let leftCount = 0, rightSideCount = 0;
      for (let i = 0; i < lineSideAssignments.length; i++) {
        const side = lineSideAssignments[i];
        if (side === "singer-left") leftCount++;
        else if (side === "singer-right") rightSideCount++;
      }
      const totalSideLines = leftCount + rightSideCount;
      const leftRatio = totalSideLines > 0 ? (leftCount / totalSideLines) * 100 : 0;

      isDualSide = leftCount > 0 && rightSideCount > 0 && leftRatio <= 90;
    }

    container.classList.toggle("dual-side-lyrics", isDualSide);

    const gapEndLead = 0.5;

    const createGapLine = (gapStart, gapEnd, classesToInherit = null) => {
      const gapDuration = gapEnd - gapStart;
      const gapLine = document.createElement("div");
      gapLine.className = "lyrics-line lyrics-gap";
      gapLine._isGap = true;
      gapLine._bgWrap = null;
      gapLine.dataset.startTime = gapStart;
      gapLine.dataset.endTime = gapEnd;
      gapLine._startTimeMs = gapStart * 1000;
      gapLine._endTimeMs = gapEnd * 1000;
      if (classesToInherit) {
        if (classesToInherit.includes("rtl-text"))
          gapLine.classList.add("rtl-text");
        if (classesToInherit.includes("singer-left"))
          gapLine.classList.add("singer-left");
        if (classesToInherit.includes("singer-right"))
          gapLine.classList.add("singer-right");
      }
      const mainContainer = document.createElement("div");
      mainContainer.className = "main-vocal-container";
      const lyricsWord = document.createElement("div");
      lyricsWord.className = "lyrics-word";
      const gapSyllables = [];
      for (let i = 0; i < 3; i++) {
        const syllableSpan = document.createElement("span");
        syllableSpan.className = "lyrics-syllable";

        const segmentDurationMs = (gapDuration / 3) * 1000;
        const syllableDuration = segmentDurationMs * 0.7;
        const gapPadding = segmentDurationMs * 0.3;
        const syllableStart = (gapStart * 1000) + (i * segmentDurationMs) + gapPadding;

        syllableSpan.dataset.startTime = syllableStart;
        syllableSpan.dataset.duration = syllableDuration;
        syllableSpan.dataset.endTime = syllableStart + syllableDuration;
        syllableSpan._startTimeMs = syllableStart;
        syllableSpan._durationMs = syllableDuration;
        syllableSpan._endTimeMs = syllableStart + syllableDuration;
        syllableSpan._isGap = true;
        syllableSpan._isGrowable = false;
        syllableSpan._syllableIdx = i;
        syllableSpan._state = 0;

        syllableSpan.textContent = "•";
        syllableSpan._rawText = "•";
        syllableSpan.style.setProperty("--lyplus-gap-duration", `${syllableDuration || 1000}ms`);
        lyricsWord.appendChild(syllableSpan);
        gapSyllables.push(syllableSpan);
      }
      gapLine._cachedSyllableElements = gapSyllables;
      mainContainer.appendChild(lyricsWord);
      gapLine.appendChild(mainContainer);
      return gapLine;
    };

    // 2. Build all lines inside a detached DocumentFragment with final singer classes already applied
    const linesFragment = document.createDocumentFragment();

    if (isWordByWordMode) {
      this._renderWordByWordLyrics(
        lyrics,
        displayMode,
        singerClassMap,
        linesFragment,
        lineSideAssignments
      );
    } else {
      this._renderLineByLineLyrics(
        lyrics,
        displayMode,
        singerClassMap,
        linesFragment,
        lineSideAssignments
      );
    }

    // 3. Assemble final fragment with gap lines, metadata, and trailing spacers in memory before mounting
    const originalLines = Array.from(linesFragment.childNodes);
    this._renderedLyricLines = originalLines;
    this._renderedState = {
      songKey: this._getSongRenderKey(this.lastKnownSongInfo),
      provider: lyrics.provider || lyrics.metadata?.provider || lyrics.metadata?.source || "",
      isWordByWordMode,
      largerTextMode: this.largerTextMode,
      lightweight: !!currentSettings.lightweight,
      bkgOverlap: !!currentSettings.bkgOverlap,
      hidePhoneticDup: !!currentSettings.hidePhoneticDup,
      targetScript: (currentSettings && currentSettings.transliterationTargetScript) || "latin",
      mainUsedRoman: this.largerTextMode === "romanization" && this._hasAnyRomanizationData(lyrics),
      mainUsedReplacement: (displayMode === "translate" || displayMode === "both") && this._hasAnyReplacementData(lyrics)
    };
    const finalFragment = document.createDocumentFragment();
    const allTimedLines = [];

    const getInheritedGapClasses = (el) => {
      const out = [];
      if (el.classList.contains("rtl-text")) out.push("rtl-text");
      if (el.classList.contains("singer-left")) out.push("singer-left");
      if (el.classList.contains("singer-right")) out.push("singer-right");
      return out;
    };

    if (originalLines.length > 0) {
      const firstLine = originalLines[0];
      const firstStartTime = firstLine._startTimeMs / 1000;
      if (firstStartTime >= 7.0) {
        const gapLine = createGapLine(0, firstStartTime - gapEndLead, getInheritedGapClasses(firstLine));
        finalFragment.appendChild(gapLine);
        allTimedLines.push(gapLine);
      }
    }

    for (let index = 0; index < originalLines.length; index++) {
      const line = originalLines[index];
      finalFragment.appendChild(line);
      allTimedLines.push(line);

      if (index < originalLines.length - 1) {
        const nextLine = originalLines[index + 1];
        const curEndSec = line._endTimeMs / 1000;
        const nextStartSec = nextLine._startTimeMs / 1000;
        if (nextStartSec - curEndSec >= 7.0) {
          const gapLine = createGapLine(
            curEndSec + 0.31,
            nextStartSec - gapEndLead,
            getInheritedGapClasses(nextLine)
          );
          finalFragment.appendChild(gapLine);
          allTimedLines.push(gapLine);
        }
      }
    }

    const metadataEl = this._createMetadataContainer(lyrics, true);
    finalFragment.appendChild(metadataEl);
    allTimedLines.push(metadataEl);
    finalFragment.append(...this._createTrailingSpacers());

    // Stamp IDs & indices while still in memory
    this.cachedLyricsLines = allTimedLines;
    this._lineById = new Map();
    for (let i = 0; i < allTimedLines.length; i++) {
      const l = allTimedLines[i];
      if (!l.id) l.id = `line-${i}`;
      l._idx = i;
      this._lineById.set(l.id, l);
    }

    this._initMaskResizeObserver();
    this.activeLineIds.clear();
    this.visibleLineIds.clear();
    this.currentPrimaryActiveLine = null;
    this._suggestedLineOffsetMs = -500;
    this._scrollBaseDurationMs = 750;
    this._scrollGapT = null;
    this._cachedPreLeadMs = 0;
    this._pendingPreLead = null;
    this._preLeadTargetLine = null;
    this._preLeadTargetIdx = -1;
    this._preLeadExpiresAtMs = -Infinity;
    this._lastHighlightTime = undefined;
    this._lastPredictiveTime = undefined;
    this._lastTickMediaMs = undefined;
    this._lastTickWallMs = undefined;
    if (this._activeLineIndices) this._activeLineIndices.length = 0;
    if (this._prevActiveLineIndices) this._prevActiveLineIndices.length = 0;
    this._lastActiveGroupEndIndex = 0;
    this._positionClassedLines.length = 0;
    this._nextPositionClassedLines.length = 0;
    this._lastPastLineIndex = -1;
    this._resetGapState();

    // Pre-apply initial gap-open class in detached fragment before mounting to avoid post-mount reflow
    let initialActiveIndex = 0;
    let currentTime = 0;
    if (allTimedLines.length > 0) {
      currentTime = (this._getCurrentPlayerTime() - this.offsetLatency) * 1000 - (this.userOffsetMs || 0);
      const predictiveTime = currentTime - this._suggestedLineOffsetMs;
      initialActiveIndex = this._getLineIndexAtTime(predictiveTime);
      if (initialActiveIndex === -1) initialActiveIndex = 0;
      const initialActiveLine = allTimedLines[initialActiveIndex];
      if (initialActiveLine && initialActiveLine._isGap) {
        initialActiveLine.classList.add("gap-open");
        this._openGaps.add(initialActiveLine);
      }
    }

    // Single atomic DOM replacement
    container.replaceChildren(finalFragment);

    this._lastContainerWidth = container.clientWidth || 0;
    this._lastContainerFont = this._getContainerFont();
    if (this._rtlVocalContainers.length > 0) {
      this._layoutAllRtlVisualRowRomanizations();
    }

    // Collect cachedSyllables and cache initial gap height while layout is already clean
    const allSyllables = [];
    for (let i = 0; i < allTimedLines.length; i++) {
      const l = allTimedLines[i];
      if (l._isGap && this._cachedGapHeight === 0 && l.classList.contains("gap-open")) {
        const h = l.offsetHeight;
        if (h > 0) this._cachedGapHeight = h;
      }
      let syls = l._cachedSyllableElements;
      if (!syls) {
        syls = Array.from(l.querySelectorAll(".lyrics-syllable"));
        l._cachedSyllableElements = syls;
      }
      for (let j = 0; j < syls.length; j++) {
        allSyllables.push(syls[j]);
      }
    }
    this.cachedSyllables = allSyllables;

    if (this.cachedLyricsLines.length > 0) {
      const activeLine = this.cachedLyricsLines[initialActiveIndex];
      this.currentPrimaryActiveLine = activeLine;
      this.lastPrimaryActiveLine = activeLine;
      this._lastActiveIndex = initialActiveIndex;
      this._lastActiveGroupEndIndex = initialActiveIndex;
      this._updateLyricsHighlight(currentTime, true, currentSettings);
    }

    this._startLyricsSync(currentSettings);
  }

  /**
   * Sets the user offset in milliseconds.
   * @param {number} offsetMs
   */
  setUserOffset(offsetMs) {
    if (typeof offsetMs === "number") {
      const nextOffset = Math.round(offsetMs / 10) * 10;
      const changed = this.userOffsetMs !== nextOffset;
      this.userOffsetMs = nextOffset;
      this._updateOffsetDisplay();
      if (changed && this.cachedLyricsLines && this.cachedLyricsLines.length > 0) {
        this._runScheduledSync(false);
      }
    }
  }

  /**
   * Main entry point to display lyrics.
   * Renders the UI and starts synchronization.
   *
   * @param {object} lyrics - The lyrics data object (type, data, metadata).
   * @param {object} songInfo - Information about the currently playing song.
   * @param {string} displayMode - The current display mode ('none', 'translate', 'romanize').
   * @param {object} currentSettings - The current user settings.
   * @param {Function} fetchAndDisplayLyricsFn - The function to fetch and display lyrics.
   * @param {Function} setCurrentDisplayModeAndRefetchFn - The function to set display mode and refetch.
   * @param {string} largerTextMode - Which text to enlarge.
   * @param {number} offsetLatency - Audio context output latency.
   * @param {Function} switchLyricsProviderFn - Function to switch lyrics provider.
   * @param {Function} saveLyricsOffsetFn - Function to persist lyrics offset.
   * @param {Function} getProviderContextFn - Function to resolve provider options context.
   * @param {number} userOffsetMs - Initial user offset in milliseconds.
   */
  displayLyrics(
    lyrics,
    songInfo,
    displayMode = "none",
    currentSettings = {},
    fetchAndDisplayLyricsFn,
    setCurrentDisplayModeAndRefetchFn,
    largerTextMode = "lyrics",
    offsetLatency = 0,
    switchLyricsProviderFn = null,
    saveLyricsOffsetFn = null,
    getProviderContextFn = null,
    userOffsetMs = 0
  ) {
    if (this.lastKnownSongInfo && songInfo && (this.lastKnownSongInfo.title !== songInfo.title || this.lastKnownSongInfo.artist !== songInfo.artist || this.lastKnownSongInfo.album !== songInfo.album)) {
      this._userSelectedProvider = null;
      if (this.availableProviders) this.availableProviders.clear();
      if (this._notFoundProviders) this._notFoundProviders.clear();
    }
    if (!this.availableProviders) this.availableProviders = new Set();
    if (!this._notFoundProviders) this._notFoundProviders = new Set();
    this.currentLyrics = lyrics;
    this.currentLyricsType = lyrics?.type;
    if (lyrics?.provider) {
      this._userSelectedProvider = lyrics.provider;
      this.availableProviders.add(lyrics.provider.toLowerCase());
    }
    this.lastKnownSongInfo = songInfo;
    this.currentSettings = currentSettings;
    this.fetchAndDisplayLyricsFn = fetchAndDisplayLyricsFn;
    this.setCurrentDisplayModeAndRefetchFn = setCurrentDisplayModeAndRefetchFn;
    this.largerTextMode = largerTextMode;
    this.offsetLatency = offsetLatency;
    if (switchLyricsProviderFn) {
      this.switchLyricsProviderFn = switchLyricsProviderFn;
    }
    this.saveLyricsOffsetFn = saveLyricsOffsetFn;
    this.getProviderContextFn = getProviderContextFn;
    if (typeof userOffsetMs === "number") {
      this.userOffsetMs = userOffsetMs;
      this._updateOffsetDisplay();
    }

    this.setTranslationLoading(false);

    const container = this._getContainer();
    if (!container) return;

    // Pre-warm style/layout caches BEFORE mutating any classes on container
    this._getContainerFont();
    this._getScrollPaddingTop();
    if (!this._springConfigCache) this._springConfigCache = this._resolveSpringConfig();
    this._getElevationConfig();
    if (this._containerDisplayCache === undefined) {
      this._containerDisplayCache = getComputedStyle(container).display;
    }

    const isPlainLyrics = lyrics.type === "None";
    const isWordByWordMode = !isPlainLyrics && (lyrics.type === "Word") && currentSettings.wordByWord;
    const isLineByLineMode = !isPlainLyrics && !isWordByWordMode;

    // Batch all container class updates upfront
    container.classList.remove("lyrics-plus-message");
    container.classList.toggle("lightweight-mode", !!currentSettings.lightweight);
    container.classList.toggle("fullscreen", document.body.hasAttribute("player-fullscreened_"));
    container.classList.toggle("plain-text-mode", isPlainLyrics);
    container.classList.toggle("word-by-word-mode", isWordByWordMode);
    container.classList.toggle("line-by-line-mode", isLineByLineMode);
    container.classList.toggle("romanized-big-mode", largerTextMode != "lyrics");
    container.classList.toggle("blur-inactive-enabled", !!currentSettings.blurInactive);
    container.classList.toggle("hide-offscreen", !!currentSettings.hideOffscreen);
    container.classList.toggle("relax-scroll", !!currentSettings.relaxScroll);

    this._applyPaletteSettings(container, currentSettings);

    if (!isPlainLyrics) {
      this.updateDisplayMode(lyrics, displayMode, currentSettings);
    } else {
      const fragment = document.createDocumentFragment();
      fragment.appendChild(this._createMetadataContainer(lyrics, false));
      this._renderPlainLyrics(lyrics, fragment);
      const [emptyDiv, emptyFixedDiv] = this._createTrailingSpacers();
      fragment.append(emptyDiv, emptyFixedDiv);
      container.replaceChildren(fragment);

      this._renderedState = null;
      this._renderedLyricLines = null;
      this.cachedLyricsLines = [];
      this.cachedSyllables = [];
      this.activeLineIds.clear();
      if (this._activeLineIndices) this._activeLineIndices.length = 0;
      if (this._prevActiveLineIndices) this._prevActiveLineIndices.length = 0;
      this.visibleLineIds.clear();
      this._lineById = new Map();
    }

    this._createControlButtons();
    this._updateWakeLock();
  }

  /**
   * Sets the loading state of the translation button.
   * @param {boolean} active - Whether the loading state is active.
   */
  setTranslationLoading(active) {
    if (!this.translationButton) return;

    if (active) {
      this.translationButton.classList.add("loading");
      this.translationButton.innerHTML = '<div class="loading-loop-m3 small"></div>';
      this.translationButton.disabled = true;
    } else {
      this.translationButton.classList.remove("loading");
      this.translationButton.disabled = false;
      this._updateTranslationButtonText();
    }
  }

  /**
   * Renders a plain status message (e.g. "not found", error) inside the container.
   * @param {string} i18nKey - The translation key for the message text.
   * @private
   */
  _displayMessage(i18nKey) {
    const container = this._getContainer();
    if (container) {
      container.classList.add("lyrics-plus-message");
      container.innerHTML = `<span class="text-not-found">${t(i18nKey)}</span>`;
    }
  }

  /**
   * Displays a "not found" message in the lyrics container.
   */
  displaySongNotFound(songInfo = null) {
    if (songInfo) {
      this.lastKnownSongInfo = songInfo;
    }
    this._displayMessage("notFound");
  }

  /**
   * Displays an error message in the lyrics container.
   */
  displaySongError(songInfo = null) {
    if (songInfo) {
      this.lastKnownSongInfo = songInfo;
    }
    this._displayMessage("notFoundError");
  }

  /**
   * Gets a reference to the player element, caching it for performance.
   * @returns {HTMLVideoElement | null} - The player element.
   * @private
   */
  _getPlayerElement() {
    if (this.uiConfig?.player) {
      if (!this._playerElement || !this._playerElement.isConnected || !this._playerElement.matches?.(this.uiConfig.player)) {
        this._playerElement = document.querySelector(this.uiConfig.player) || null;
      }
      if (this._playerElement) return this._playerElement;
    }
    if (!this._playerElement || !this._playerElement.isConnected || this._playerElement.closest?.('amp-ambient-video')) {
      this._playerElement =
        document.querySelector('audio') ||
        document.querySelector('video:not(amp-ambient-video video):not([data-loop])') ||
        null;
    }
    return this._playerElement;
  }

  /**
   * Gets the current playback time, using a custom function from uiConfig if provided, otherwise falling back to the player element.
   * @returns {number} - The current time in seconds.
   * @private
   */
  _getCurrentPlayerTime() {
    if (typeof this.uiConfig.getCurrentTime === "function") {
      return this.uiConfig.getCurrentTime();
    }
    const player = this._getPlayerElement();
    return player ? player.currentTime : 0;
  }

  /**
   * Seeks the player to a specific time, using a custom function from uiConfig if provided.
   * @param {number} time - The time to seek to in seconds.
   * @private
   */
  _seekPlayerTo(time) {
    this._cancelScheduledSync();
    this._pendingSeekUntil = performance.now() + 500;
    if (typeof this.uiConfig.seekTo === "function") {
      this.uiConfig.seekTo(time);
      return;
    }
    const player = this._getPlayerElement();
    if (player) {
      player.currentTime = time;
    }
  }

  _getTextWidth(text, font) {
    if (!text) return 0;
    let byFont = this._textWidthCache.get(font);
    if (byFont !== undefined) {
      const hit = byFont.get(text);
      if (hit !== undefined) return hit;
    }

    if (!this.textWidthCanvas) {
      this.textWidthCanvas = document.createElement("canvas");
      this.textWidthCtx = this.textWidthCanvas.getContext("2d", { willReadFrequently: true });
      this._lastCtxFont = null;
    }
    if (this._lastCtxFont !== font) {
      this.textWidthCtx.font = font;
      this._lastCtxFont = font;
    }
    const width = this.textWidthCtx.measureText(text).width;

    if (this._textWidthCount >= 6000) {
      this._clearTextWidthCache();
      byFont = undefined;
    }
    if (byFont === undefined) {
      byFont = new Map();
      this._textWidthCache.set(font, byFont);
    }
    byFont.set(text, width);
    this._textWidthCount++;
    return width;
  }

  _clearTextWidthCache() {
    this._textWidthCache.clear();
    this._textWidthCount = 0;
  }

  _ensureElementIds() {
    if (!this.cachedLyricsLines) return;
    const lines = this.cachedLyricsLines;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      if (!line.id) line.id = `line-${i}`;
      line._idx = i;
    }
  }

  _getEffectivePlaybackRate() {
    const player = this._getPlayerElement();
    if (player && typeof player.playbackRate === "number" && player.playbackRate > 0) {
      return player.playbackRate;
    }
    return (typeof this._clockPlaybackRate === "number" && this._clockPlaybackRate > 0)
      ? this._clockPlaybackRate
      : 1;
  }

  _getEffectivePlayerTimeSec() {
    if (!this.uiConfig?.disableNativeTick) {
      const t = this._getCurrentPlayerTime();
      if (typeof t === "number" && Number.isFinite(t)) return t;
    }
    if (typeof this.uiConfig?.getCurrentTime === "function") {
      try {
        const customT = this.uiConfig.getCurrentTime();
        if (typeof customT === "number" && Number.isFinite(customT) && customT > 0) {
          return customT;
        }
      } catch (e) {}
    }
    if (this._clockAnchorPerfMs !== null) {
      if (this._isSongPlaying()) {
        const elapsedSec = Math.max(0, (performance.now() - this._clockAnchorPerfMs) / 1000) * this._getEffectivePlaybackRate();
        return this._clockAnchorMediaSec + elapsedSec;
      }
      return this._clockAnchorMediaSec;
    }
    return this._getCurrentPlayerTime() || 0;
  }

  _getEffectiveLyricTimeMs() {
    return (this._getEffectivePlayerTimeSec() - (this.offsetLatency || 0)) * 1000 - (this.userOffsetMs || 0);
  }

  _cancelScheduledSync() {
    if (this._syncTimerId) {
      clearTimeout(this._syncTimerId);
      this._syncTimerId = null;
    }
    if (this.lyricsAnimationFrameId) {
      cancelAnimationFrame(this.lyricsAnimationFrameId);
      this.lyricsAnimationFrameId = null;
    }
  }

  _computeNextBoundaryMs(currentTimeMs) {
    const lines = this.cachedLyricsLines;
    if (!lines || lines.length === 0) return Infinity;

    const linesLen = lines.length;
    const isWordByWord = !!(this.lyricsContainer && this.lyricsContainer.classList.contains("word-by-word-mode"));
    const scrollLookAheadMs = -this._suggestedLineOffsetMs;
    const preLeadMs = (this.currentSettings && this.currentSettings.lightweight) ? 0 : (this._cachedPreLeadMs || 0);
    const activationStartDelayMs = isWordByWord ? 150 : 250;
    const overlapLookAheadMs = Math.max(250, scrollLookAheadMs - activationStartDelayMs);
    const lastLineEndLookAheadMs = 200;

    let minNextMs = Infinity;
    const consider = (t) => {
      if (t > currentTimeMs && t < minNextMs) {
        minNextMs = t;
      }
    };

    const startScan = Math.max(0, (this._lastActiveIndex || 0) - 2);
    let futureLinesChecked = 0;

    for (let i = startScan; i < linesLen; i++) {
      const line = lines[i];
      if (!line || line._startTimeMs === undefined) continue;

      const sMs = line._startTimeMs;
      const eMs = line._endTimeMs;

      consider(sMs - scrollLookAheadMs);
      if (preLeadMs > 0) consider(sMs - scrollLookAheadMs - preLeadMs);
      consider(sMs - overlapLookAheadMs);
      if (preLeadMs > 0) consider(sMs - overlapLookAheadMs - preLeadMs);
      consider(sMs);

      if (eMs !== undefined) {
        consider(eMs - scrollLookAheadMs);
        consider(eMs - overlapLookAheadMs);
        if (preLeadMs > 0) consider(eMs - overlapLookAheadMs - preLeadMs);
        consider(eMs - lastLineEndLookAheadMs);
        consider(eMs);
        consider(eMs + 1000);
      }

      if (sMs - scrollLookAheadMs > currentTimeMs) {
        futureLinesChecked++;
        if (futureLinesChecked === 1 && line._cachedSyllableElements) {
          const wOff = isWordByWord ? LyricsPlusRenderer._WORD_OFFSET_MS : 0;
          const nextSyls = line._cachedSyllableElements;
          for (let j = 0; j < nextSyls.length; j++) {
            const syl = nextSyls[j];
            if (syl._startTimeMs !== undefined) consider(syl._startTimeMs + wOff);
            if (syl._endTimeMs !== undefined) consider(syl._endTimeMs + wOff + 1);
          }
        }
        if (futureLinesChecked >= 3) break;
      }
    }

    const wordOffsetMs = isWordByWord ? LyricsPlusRenderer._WORD_OFFSET_MS : 0;
    const activeLines = this._tempActiveLines;
    if (activeLines) {
      for (let i = 0; i < activeLines.length; i++) {
        const parentLine = activeLines[i];
        if (!parentLine) continue;

        const lineStartTime = parentLine._startTimeMs !== undefined
          ? parentLine._startTimeMs
          : parseFloat(parentLine.dataset.startTime) * 1000;
        const fadeDur = parentLine._maskTotalFadeDuration || (parentLine._endTimeMs - lineStartTime);
        if (Number.isFinite(lineStartTime)) {
          consider(lineStartTime + wordOffsetMs);
          if (Number.isFinite(fadeDur) && fadeDur > 0) {
            consider(lineStartTime + fadeDur + wordOffsetMs);
          }
        }

        const syllables = parentLine._cachedSyllableElements;
        if (!syllables) continue;
        for (let j = 0; j < syllables.length; j++) {
          const syl = syllables[j];
          if (syl._startTimeMs !== undefined) {
            consider(syl._startTimeMs + wordOffsetMs);
          }
          if (syl._endTimeMs !== undefined) {
            consider(syl._endTimeMs + wordOffsetMs + 1);
          }
        }
      }
    }

    return minNextMs;
  }

  _scheduleNextSync() {
    this._cancelScheduledSync();

    if (
      this.currentLyricsType === "None" ||
      !this.cachedLyricsLines ||
      this.cachedLyricsLines.length === 0 ||
      document.hidden ||
      !this._isSongPlaying()
    ) {
      return;
    }

    const currentTimeMs = this._getEffectiveLyricTimeMs();
    const nextBoundaryMs = this._computeNextBoundaryMs(currentTimeMs);
    const rate = this._getEffectivePlaybackRate();

    const rawDeltaMs = Number.isFinite(nextBoundaryMs)
      ? (nextBoundaryMs - currentTimeMs) / rate
      : 1000;
    const delayMs = Math.min(1000, Math.max(0, rawDeltaMs));

    if (delayMs <= 16) {
      this.lyricsAnimationFrameId = requestAnimationFrame(() => {
        this.lyricsAnimationFrameId = null;
        this._runScheduledSync(false);
      });
    } else {
      this._syncTimerId = setTimeout(() => {
        this._syncTimerId = null;
        this._runScheduledSync(false);
      }, Math.max(4, Math.floor(delayMs)));
    }
  }

  _runScheduledSync(forceScroll = false) {
    this._cancelScheduledSync();
    if (this.currentLyricsType === "None" || !this.cachedLyricsLines || this.cachedLyricsLines.length === 0) {
      return;
    }

    const rawSec = this._getEffectivePlayerTimeSec();
    const rawMs = rawSec * 1000;
    const pendingSeek = !!(this._pendingSeekUntil && performance.now() < this._pendingSeekUntil);
    if (pendingSeek) this._pendingSeekUntil = 0;
    const isForceScroll = !!forceScroll || pendingSeek;
    const currentTimeMs = (rawSec - (this.offsetLatency || 0)) * 1000 - (this.userOffsetMs || 0);

    this._updateLyricsHighlight(currentTimeMs, isForceScroll, this.currentSettings);
    this.lastTime = rawMs;

    this._scheduleNextSync();
  }

  _syncActiveAnimationsPlaybackState(isPlaying, playbackRate = 1) {
    const activeLines = this._tempActiveLines;
    if (!activeLines || activeLines.length === 0) return;

    const isWordByWord = !!(this.lyricsContainer && this.lyricsContainer.classList.contains("word-by-word-mode"));
    const currentTimeMs = this._getEffectiveLyricTimeMs() - (isWordByWord ? LyricsPlusRenderer._WORD_OFFSET_MS : 0);
    for (let i = 0; i < activeLines.length; i++) {
      const line = activeLines[i];
      if (!line) continue;
      if (line._maskAnimator) {
        const lineStartTime = line._startTimeMs !== undefined
          ? line._startTimeMs
          : parseFloat(line.dataset.startTime) * 1000;
        const relativeTime = currentTimeMs - lineStartTime;
        if (isPlaying) {
          line._maskAnimator.sync(relativeTime, true, playbackRate);
        } else {
          line._maskAnimator.pause(relativeTime);
        }
      }
      const syllables = line._cachedSyllableElements;
      if (syllables) {
        for (let j = 0; j < syllables.length; j++) {
          const syl = syllables[j];
          if (syl && syl._isGrowable && syl._syllableIdx === 0) {
            const wordEl = syl.parentElement?.parentElement;
            if (wordEl?._cachedChars?.[0]?._emphasis) {
              this._syncEmphasis(wordEl, currentTimeMs);
            }
          }
        }
      }
    }
  }

  _startLyricsSync(currentSettings = {}) {
    if (this.currentLyricsType === "None") return () => { };

    const canGetTime =
      typeof this.uiConfig.getCurrentTime === "function" ||
      this._getPlayerElement();
    if (!canGetTime) {
      console.warn(
        "LyricsPlusRenderer: Cannot start sync. No player element found and no custom getCurrentTime function provided in uiConfig."
      );
      return () => { };
    }

    this._ensureElementIds();
    if (this.visibilityObserver) this.visibilityObserver.disconnect();
    this.visibilityObserver = this._setupVisibilityTracking();

    this._cancelScheduledSync();

    const initialSec = this._getEffectivePlayerTimeSec();
    this._clockAnchorMediaSec = initialSec;
    this._clockAnchorPerfMs = performance.now();
    this.lastTime = initialSec * 1000;
    this._lastPlayerPaused = !this._isSongPlaying();

    this._setupResizeObserver();
    this._runScheduledSync(false);

    return () => {
      if (this.visibilityObserver) this.visibilityObserver.disconnect();
      if (this.resizeObserver) this.resizeObserver.disconnect();
      this._cancelScheduledSync();
    };
  }

  updateCurrentTick(currentTime, syncMeta = null) {
    const now = performance.now();
    const prevRate = this._getEffectivePlaybackRate();
    const wasPlaying = this._isSongPlaying();

    this._clockAnchorMediaSec = currentTime;
    this._clockAnchorPerfMs = (syncMeta && typeof syncMeta.timestamp === "number")
      ? syncMeta.timestamp
      : now;

    if (syncMeta && typeof syncMeta.playbackRate === "number" && syncMeta.playbackRate > 0) {
      this._clockPlaybackRate = syncMeta.playbackRate;
    }
    if (syncMeta && typeof syncMeta.isPlaying === "boolean") {
      this._clockIsPlaying = syncMeta.isPlaying;
      this._explicitPlaybackState = syncMeta.isPlaying;
    } else if (this._explicitPlaybackState === null) {
      this._clockIsPlaying = true;
      this._explicitPlaybackState = true;
    }

    const rawMs = currentTime * 1000;
    const pendingSeek = !!(this._pendingSeekUntil && now < this._pendingSeekUntil);
    if (pendingSeek) this._pendingSeekUntil = 0;
    const expectedMs = (this._lastTickWallMs !== undefined && wasPlaying)
      ? this._lastTickMediaMs + Math.max(0, now - this._lastTickWallMs) * prevRate
      : this.lastTime;
    const isForceScroll = pendingSeek || (this.lastTime !== undefined && expectedMs !== undefined && Math.abs(rawMs - expectedMs) > 1000);
    this._lastTickMediaMs = rawMs;
    this._lastTickWallMs = now;
    const effectiveLyricTimeMs = (currentTime - (this.offsetLatency || 0)) * 1000 - (this.userOffsetMs || 0);

    this._cancelScheduledSync();
    this._updateLyricsHighlight(effectiveLyricTimeMs, isForceScroll, this.currentSettings);
    this.lastTime = rawMs;
    this._lastTickTime = Date.now();

    this._syncActiveAnimationsPlaybackState(this._isSongPlaying(), this._getEffectivePlaybackRate());
    this._scheduleNextSync();
    this._updateWakeLock();
  }

  /**
   * Checks if a line has active main vocal syllables at currentTime.
   */
  _hasActiveMainVocals(line, currentTime) {
    if (!line) return false;
    let syllables = line._cachedSyllableElements;
    if (!syllables) {
      syllables = Array.from(line.querySelectorAll(".lyrics-syllable"));
      line._cachedSyllableElements = syllables;
    }
    for (let i = 0; i < syllables.length; i++) {
      const syl = syllables[i];
      if (!syl._isBackground && !syl._isGap && syl._startTimeMs !== undefined) {
        if (currentTime >= syl._startTimeMs && currentTime < syl._endTimeMs) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Pre-reads scroll container and target line geometry before DOM class/style writes
   * to prevent forced synchronous layout (reflow).
   * @param {HTMLElement} activeLine - Target line to scroll to.
   * @param {number} offsetAboveDelta - Known vertical layout shift occurring above activeLine in this tick.
   * @param {number} totalHeightDelta - Known total height change occurring in the container in this tick.
   */
  /**
   * Apple Music Android 6.5.3 (Ua/B.java) tapering triangular stagger delay:
   * base = 25ms, capped at 4 steps -> 0, 25, 44, 56, 63ms.
   */
  _computeAmStaggerDelay(step, isRelaxMode = false) {
    if (step <= 0) return 0;
    const baseMs = isRelaxMode ? 32 : 25;
    const k = Math.min(step, 4);
    return Math.round((baseMs * 0.25) * (5 * k - (k * (k + 1)) / 2));
  }

  _getRealViewportStartIndex(scrollTop, startHint, maxIdx, shiftFn = null) {
    const lines = this.cachedLyricsLines;
    if (!lines || lines.length === 0) return 0;
    const len = lines.length;
    const limit = Math.min(len - 1, Math.max(0, maxIdx));
    let i = Math.max(0, Math.min(startHint, limit));
    const bottomOf = (idx) => lines[idx].offsetTop + (shiftFn ? shiftFn(idx) : 0) + lines[idx].offsetHeight;
    while (i > 0 && bottomOf(i - 1) > scrollTop) {
      i--;
    }
    while (i < limit && bottomOf(i) <= scrollTop) {
      i++;
    }
    return i;
  }

  _resolvePreLeadWindow(realVisStart, targetIdx, maxSteps = 4) {
    const lines = this.cachedLyricsLines;
    if (!lines || targetIdx <= realVisStart) return { startIdx: realVisStart, steps: 0 };
    const endIdx = Math.min(lines.length, targetIdx);
    let steps = 0;
    let startIdx = endIdx;
    for (let i = endIdx - 1; i >= realVisStart; i--) {
      if (lines[i] && !lines[i]._isGap) {
        if (steps >= maxSteps) break;
        steps++;
      }
      startIdx = i;
    }
    return { startIdx: steps > 0 ? startIdx : realVisStart, steps };
  }

  /**
   * Pure JS evaluation of rawActiveIndices at a given timestamp, mirroring _updateLyricsHighlight.
   */
  _evalRawActiveAt(
    probeTime,
    scrollLookAheadMs,
    overlapLookAheadMs,
    lastLineEndLookAheadMs,
    simActiveIndices,
    simActiveIdSet,
    outRaw
  ) {
    const lines = this.cachedLyricsLines;
    const linesLen = lines ? lines.length : 0;
    outRaw.length = 0;
    if (linesLen === 0) return;

    let predictiveTime = probeTime + scrollLookAheadMs;
    if (this._lastPredictiveTime !== undefined && predictiveTime < this._lastPredictiveTime) {
      predictiveTime = this._lastPredictiveTime;
    }
    const overlapTime = probeTime + overlapLookAheadMs;
    const lastLinePredictiveTime = probeTime + lastLineEndLookAheadMs;

    const searchIdx = this._getLineIndexAtTime(predictiveTime, this._lastActiveIndex);
    let scanStart = Math.max(0, (searchIdx !== -1 ? searchIdx : this._lastActiveIndex) - 2);
    while (scanStart > 0 && lines[scanStart - 1]._endTimeMs > overlapTime) {
      scanStart--;
    }

    let maxActiveEndMs = -Infinity;
    for (let i = scanStart; i < linesLen; i++) {
      const line = lines[i];
      if (line._startTimeMs > predictiveTime) break;
      const isOverlappingNext = outRaw.length > 0 && line._startTimeMs < maxActiveEndMs;
      const startCheckTime = (isOverlappingNext && !simActiveIdSet.has(line.id))
        ? overlapTime
        : predictiveTime;
      const nextLine = i + 1 < linesLen ? lines[i + 1] : null;
      const overlapsNextLine = !!(
        nextLine &&
        !nextLine._isGap &&
        !line._isGap &&
        nextLine._startTimeMs < line._endTimeMs
      );
      const isLastLyricLine = !nextLine || !nextLine.classList.contains("lyrics-line");
      const endCheckTime = overlapsNextLine
        ? overlapTime
        : (isLastLyricLine ? lastLinePredictiveTime : predictiveTime);
      if (startCheckTime >= line._startTimeMs && endCheckTime < line._endTimeMs) {
        outRaw.push(i);
        if (line._endTimeMs > maxActiveEndMs) {
          maxActiveEndMs = line._endTimeMs;
        }
      }
    }

    if (outRaw.length === 0 && simActiveIndices.length > 0) {
      for (let k = 0; k < simActiveIndices.length; k++) {
        const prevIdx = simActiveIndices[k];
        const prevLine = lines[prevIdx];
        const nextAfterPrev = (prevIdx >= 0 && prevIdx + 1 < linesLen) ? lines[prevIdx + 1] : null;
        const prevIsLastLyricLine = !nextAfterPrev || !nextAfterPrev.classList.contains("lyrics-line");
        const prevEndCheckTime = prevIsLastLyricLine ? lastLinePredictiveTime : predictiveTime;
        if (
          prevLine &&
          prevEndCheckTime < prevLine._endTimeMs &&
          probeTime + LyricsPlusRenderer._SCROLL_LEAD_MAX >= prevLine._startTimeMs
        ) {
          outRaw.push(prevIdx);
        }
      }
    }

    if (outRaw.length > 0 && simActiveIndices.length > 0) {
      const minCurrentActive = simActiveIndices[0];
      let writeIdx = 0;
      for (let i = 0; i < outRaw.length; i++) {
        const idx = outRaw[i];
        if (!(idx > 0 && idx < minCurrentActive)) {
          outRaw[writeIdx++] = idx;
        }
      }
      outRaw.length = writeIdx;
      if (outRaw.length === 0) {
        for (let i = 0; i < simActiveIndices.length; i++) {
          outRaw.push(simActiveIndices[i]);
        }
      }
    }

    if (outRaw.length >= 2) {
      let anyHasBg = false;
      for (let i = 0; i < outRaw.length; i++) {
        if (this._getBgVocalWrap(lines[outRaw[i]])) {
          anyHasBg = true;
          break;
        }
      }
      if (anyHasBg) {
        const lastIdx = outRaw[outRaw.length - 1];
        const prevIdx = outRaw[outRaw.length - 2];
        const isConsecutive = (lastIdx - prevIdx === 1);
        const prevLine = lines[prevIdx];
        const lastLine = lines[lastIdx];
        const prevHasNoActiveMainWords = !this._hasActiveMainVocals(prevLine, probeTime);
        const prevHasBg = !!this._getBgVocalWrap(prevLine);
        const lastHasBg = !!this._getBgVocalWrap(lastLine);

        outRaw.length = 0;
        if (isConsecutive && (prevHasNoActiveMainWords || !prevHasBg || !lastHasBg)) {
          outRaw.push(prevIdx);
        }
        outRaw.push(lastIdx);
      }
    }
  }

  /**
   * Steps chronologically through every exact line boundary in (currentTime, currentTime + maxProbeMs]
   * so short overlaps (even 1ms) are visited in order and never skipped over.
   * Returns { targetIdx, transitionTimeMs } for the FIRST real primary scroll, or null if none occurs.
   */
  _findNextPreLeadTransition(
    currentTime,
    maxProbeMs,
    scrollLookAheadMs,
    overlapLookAheadMs,
    lastLineEndLookAheadMs,
    currentActiveIndices,
    curPrimaryIdx
  ) {
    const lines = this.cachedLyricsLines;
    const linesLen = lines ? lines.length : 0;
    if (linesLen === 0 || maxProbeMs <= 0) return null;

    const hiTime = currentTime + maxProbeMs;
    const events = this._preLeadEvents || (this._preLeadEvents = []);
    events.length = 0;
    const addEvt = (t) => {
      if (Number.isFinite(t) && t > currentTime && t <= hiTime) {
        events.push(t);
      }
    };

    const scanLo = Math.max(0, curPrimaryIdx);
    const scanHi = Math.min(linesLen - 1, curPrimaryIdx + 5);
    for (let i = scanLo; i <= scanHi; i++) {
      const l = lines[i];
      if (!l) continue;
      if (Number.isFinite(l._startTimeMs)) {
        addEvt(l._startTimeMs - scrollLookAheadMs);
        addEvt(l._startTimeMs - overlapLookAheadMs);
      }
      if (Number.isFinite(l._endTimeMs)) {
        addEvt(l._endTimeMs - scrollLookAheadMs);
        addEvt(l._endTimeMs - overlapLookAheadMs);
        addEvt(l._endTimeMs - lastLineEndLookAheadMs);
      }
    }
    if (events.length === 0) return null;
    events.sort((a, b) => a - b);

    const simActive = currentActiveIndices.slice();
    const simIdSet = new Set(this.activeLineIds);
    const probeRaw = this._preLeadProbeActive || (this._preLeadProbeActive = []);

    let lastEvalT = -Infinity;
    let firstTransition = null;
    for (let e = 0; e < events.length; e++) {
      const evtT = events[e];
      if (evtT - lastEvalT < 0.05) continue;
      lastEvalT = evtT;
      // Evaluate right after the boundary (+0.1ms) to cleanly cross >= / < comparisons
      const evalT = Math.min(hiTime, evtT + 0.1);

      this._evalRawActiveAt(
        evalT,
        scrollLookAheadMs,
        overlapLookAheadMs,
        lastLineEndLookAheadMs,
        simActive,
        simIdSet,
        probeRaw
      );
      if (probeRaw.length === 0) continue;

      let isNonEmptySubset = false;
      if (probeRaw.length <= simActive.length) {
        isNonEmptySubset = true;
        for (let i = 0; i < probeRaw.length; i++) {
          if (!simActive.includes(probeRaw[i])) {
            isNonEmptySubset = false;
            break;
          }
        }
        if (isNonEmptySubset) {
          const maxRawIdx = probeRaw[probeRaw.length - 1];
          for (let i = 0; i < simActive.length; i++) {
            const cIdx = simActive[i];
            if (!probeRaw.includes(cIdx) && maxRawIdx >= cIdx + 2) {
              isNonEmptySubset = false;
              break;
            }
          }
        }
      }

      if (isNonEmptySubset) continue;

      let isContiguous = true;
      for (let i = 1; i < probeRaw.length; i++) {
        if (probeRaw[i] - probeRaw[i - 1] !== 1) {
          isContiguous = false;
          break;
        }
      }
      let hasIntersection = false;
      for (let i = 0; i < probeRaw.length; i++) {
        if (simActive.includes(probeRaw[i])) {
          hasIntersection = true;
          break;
        }
      }
      const rFirst = probeRaw[0];
      const rLast = probeRaw[probeRaw.length - 1];
      const sLast = simActive.length > 0 ? simActive[simActive.length - 1] : -1;

      let nextPrimary;
      if (hasIntersection && rLast > sLast && !isContiguous) {
        nextPrimary = rLast;
      } else if (probeRaw.length > 3) {
        nextPrimary = Math.max(rFirst, rLast - 2);
      } else {
        nextPrimary = rFirst;
      }

      if (nextPrimary > curPrimaryIdx && nextPrimary < linesLen) {
        // If another boundary occurs within the same animation frame (< 16ms),
        // let the loop advance past sub-frame transients (e.g. 1ms overlaps).
        if (e + 1 < events.length && (events[e + 1] - evtT) < 16) {
          // Record as fallback in case the next boundary is a subset that keeps this primary
          if (!firstTransition) firstTransition = { targetIdx: nextPrimary, activeGroupEnd: rLast, transitionTimeMs: evtT };
        } else {
          return { targetIdx: nextPrimary, activeGroupEnd: rLast, transitionTimeMs: evtT };
        }
      }

      // Update simulated active set and continue stepping through later boundaries
      simActive.length = 0;
      simIdSet.clear();
      for (let i = 0; i < probeRaw.length; i++) {
        simActive.push(probeRaw[i]);
        if (lines[probeRaw[i]]) simIdSet.add(lines[probeRaw[i]].id);
      }
    }

    return firstTransition;
  }

  _captureScrollSnapshot(activeLine, offsetAboveDelta = 0, totalHeightDelta = 0, layoutShifts = null) {
    if (!activeLine || !this.lyricsContainer) return null;
    if (this._containerDisplayCache === undefined) {
      this._containerDisplayCache = getComputedStyle(this.lyricsContainer).display;
    }
    if (this._containerDisplayCache !== "block") return { hidden: true };

    const scrollContainer = this.lyricsContainer.parentElement;
    if (!scrollContainer) return { hidden: true };

    if (layoutShifts && layoutShifts.length > 0) {
      const targetIdx = this._lineIndex(activeLine);
      offsetAboveDelta = 0;
      totalHeightDelta = 0;
      for (let i = 0; i < layoutShifts.length; i++) {
        const s = layoutShifts[i];
        totalHeightDelta += s.shift;
        if (s.idx < targetIdx) offsetAboveDelta += s.shift;
      }
    }

    const paddingTop = this._getScrollPaddingTop();
    const scrollHeight = scrollContainer.scrollHeight + totalHeightDelta;
    const clientHeight = scrollContainer.clientHeight;
    const scrollTop = scrollContainer.scrollTop;
    const activeOffsetTop = activeLine.offsetTop + offsetAboveDelta;
    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    const targetTop = Math.min(maxScroll, Math.max(0, activeOffsetTop - paddingTop));
    const delta = (-scrollTop) - (-targetTop);

    // Pre-compute tail end index while layout is clean
    const linesArr = this.cachedLyricsLines;
    const len = linesArr ? linesArr.length : 0;
    const referenceLine =
      this.currentPrimaryActiveLine ||
      this.lastPrimaryActiveLine ||
      (len > 0 ? linesArr[0] : null);
    const referenceIndex = referenceLine ? this._lineIndex(referenceLine) : 0;

    let visMin = referenceIndex >= 0 ? referenceIndex : 0;
    let visMax = visMin;
    if (this.visibleLineIds.size > 0 && this._lineById) {
      for (const id of this.visibleLineIds) {
        const vi = this._lineById.get(id)?._idx;
        if (vi !== undefined) {
          if (vi < visMin) visMin = vi;
          if (vi > visMax) visMax = vi;
        }
      }
    }

    const shiftAboveLine = (lineIdx) => {
      if (!layoutShifts || layoutShifts.length === 0) return offsetAboveDelta;
      let sum = 0;
      for (let i = 0; i < layoutShifts.length; i++) {
        if (layoutShifts[i].idx < lineIdx) sum += layoutShifts[i].shift;
      }
      return sum;
    };

    const SCROLL_TAIL_MARGIN_PX = 200;
    const SCROLL_TAIL_MIN_LINES = 3;
    const reachBottom = targetTop + clientHeight + Math.abs(delta) + SCROLL_TAIL_MARGIN_PX;
    let end = Math.min(len, Math.max(visMax, Math.max(0, referenceIndex)) + 1);
    while (end < len && (linesArr[end].offsetTop + shiftAboveLine(end)) < reachBottom) end++;
    end = Math.min(len, end + SCROLL_TAIL_MIN_LINES);

    const start = Math.min(visMin, Math.max(0, referenceIndex));
    const targetIdx = this._lineIndex(activeLine);
    const realVisStart = this._getRealViewportStartIndex(scrollTop, start, Math.max(0, referenceIndex));
    const nextRealVisStart = targetIdx >= 0
      ? this._getRealViewportStartIndex(targetTop, start, targetIdx, shiftAboveLine)
      : realVisStart;

    return {
      hidden: false,
      scrollContainer,
      paddingTop,
      scrollHeight,
      clientHeight,
      scrollTop,
      activeOffsetTop,
      targetTop,
      delta,
      referenceIndex,
      visMin,
      visMax,
      start,
      realVisStart,
      nextRealVisStart,
      end
    };
  }

  /**
   * Computes planned gap layout shifts during the Clean Read Phase (before DOM class mutations)
   * if gap heights are already known, so we never have to read layout after mutating classes.
   */
  _planGapChanges(newPrimary, force, activeLines, activeCount) {
    if (!this.cachedLyricsLines) return null;
    if (!this._openGaps) this._resetGapState();

    const toOpen = [];
    const toClose = [];
    const scheduleClose = [];

    const checkOpen = (l) => {
      this._cancelGapClose(l);
      if (!l.classList.contains("gap-open")) {
        toOpen.push(l);
      }
    };

    if (newPrimary && newPrimary._isGap) checkOpen(newPrimary);
    for (let i = 0; i < activeCount; i++) {
      const l = activeLines[i];
      if (l && l._isGap && l !== newPrimary) checkOpen(l);
    }

    if (this._openGaps.size > 0) {
      const nextActiveSet = this.activeLineIds;
      for (const g of Array.from(this._openGaps)) {
        if (g === newPrimary || nextActiveSet.has(g.id)) continue;
        if (!g.isConnected) {
          this._openGaps.delete(g);
          continue;
        }
        if (force || (this._gapCloseTimers && this._gapCloseTimers.has(g))) {
          scheduleClose.push(g);
        } else if (g.classList.contains("gap-open")) {
          // Pre-read closing gap height while DOM is still 100% clean!
          if (!(this._cachedGapHeight > 0)) {
            const h = g.offsetHeight;
            if (h > 0) this._cachedGapHeight = h;
          }
          toClose.push(g);
        }
      }
    }

    return { toOpen, toClose, scheduleClose };
  }

  /**
   * Updates the highlighted lyrics and syllables based on the current time.
   * Structured with strict Read Phase -> Write Phase separation so zero forced reflows occur during playback.
   * @param {number} currentTime - The current video time in milliseconds.
   * @param {boolean} isForceScroll - Whether to force a scroll update.
   */
  _updateLyricsHighlight(
    currentTime,
    isForceScroll = false
  ) {
    const lines = this.cachedLyricsLines;
    if (!lines || lines.length === 0) {
      return;
    }

    const linesLen = lines.length;
    const isBackwardSeek = this._lastHighlightTime !== undefined && (this._lastHighlightTime - currentTime) > 80;
    if (!isForceScroll && !isBackwardSeek && this._lastHighlightTime !== undefined && currentTime < this._lastHighlightTime) {
      currentTime = this._lastHighlightTime;
    }
    this._lastHighlightTime = currentTime;
    const isSeek = isForceScroll || isBackwardSeek;
    if (isSeek || this._suggestedLineOffsetMs === undefined) {
      this._suggestedLineOffsetMs = -500;
      this._scrollBaseDurationMs = 750;
    }

    const isWordByWord = !!(this.lyricsContainer && this.lyricsContainer.classList.contains("word-by-word-mode"));
    const scrollLookAheadMs = -this._suggestedLineOffsetMs;
    let predictiveTime = currentTime + scrollLookAheadMs;
    if (!isSeek && this._lastPredictiveTime !== undefined && predictiveTime < this._lastPredictiveTime) {
      predictiveTime = this._lastPredictiveTime;
    }
    this._lastPredictiveTime = predictiveTime;
    const activationStartDelayMs = isWordByWord ? 150 : 250;
    const overlapLookAheadMs = Math.max(250, scrollLookAheadMs - activationStartDelayMs);
    const overlapTime = currentTime + overlapLookAheadMs;
    const lastLineEndLookAheadMs = 200;
    const lastLinePredictiveTime = currentTime + lastLineEndLookAheadMs;

    // 1. Pure JS: Collect raw active lines at predictiveTime
    const hint = isSeek ? 0 : this._lastActiveIndex;
    const searchIdx = this._getLineIndexAtTime(predictiveTime, hint);

    const rawActiveIndices = this._activeIndices;
    rawActiveIndices.length = 0;

    let scanStart = Math.max(0, (searchIdx !== -1 ? searchIdx : this._lastActiveIndex) - 2);
    while (scanStart > 0 && lines[scanStart - 1]._endTimeMs > overlapTime) {
      scanStart--;
    }
    let maxActiveEndMs = -Infinity;
    for (let i = scanStart; i < linesLen; i++) {
      const line = lines[i];
      if (line._startTimeMs > predictiveTime) break;
      const isOverlappingNext = rawActiveIndices.length > 0 && line._startTimeMs < maxActiveEndMs;
      const startCheckTime = (isOverlappingNext && !this.activeLineIds.has(line.id))
        ? overlapTime
        : predictiveTime;
      const nextLine = i + 1 < linesLen ? lines[i + 1] : null;
      const overlapsNextLine = !!(
        nextLine &&
        !nextLine._isGap &&
        !line._isGap &&
        nextLine._startTimeMs < line._endTimeMs
      );
      const isLastLyricLine = !nextLine || !nextLine.classList.contains("lyrics-line");
      const endCheckTime = overlapsNextLine
        ? overlapTime
        : (isLastLyricLine ? lastLinePredictiveTime : predictiveTime);
      if (startCheckTime >= line._startTimeMs && endCheckTime < line._endTimeMs) {
        rawActiveIndices.push(i);
        if (line._endTimeMs > maxActiveEndMs) {
          maxActiveEndMs = line._endTimeMs;
        }
      }
    }

    const currentActiveIndices = this._activeLineIndices || (this._activeLineIndices = []);
    const prevActiveIndices = this._prevActiveLineIndices || (this._prevActiveLineIndices = []);

    if (!isSeek && rawActiveIndices.length === 0 && currentActiveIndices.length > 0) {
      for (let k = 0; k < currentActiveIndices.length; k++) {
        const prevIdx = currentActiveIndices[k];
        const prevLine = lines[prevIdx];
        const nextAfterPrev = (prevIdx >= 0 && prevIdx + 1 < linesLen) ? lines[prevIdx + 1] : null;
        const prevIsLastLyricLine = !nextAfterPrev || !nextAfterPrev.classList.contains("lyrics-line");
        const prevEndCheckTime = prevIsLastLyricLine ? lastLinePredictiveTime : predictiveTime;
        if (
          prevLine &&
          prevEndCheckTime < prevLine._endTimeMs &&
          currentTime + LyricsPlusRenderer._SCROLL_LEAD_MAX >= prevLine._startTimeMs
        ) {
          rawActiveIndices.push(prevIdx);
        }
      }
    }

    if (!isSeek && rawActiveIndices.length > 0 && currentActiveIndices.length > 0) {
      const minCurrentActive = currentActiveIndices[0];
      let writeIdx = 0;
      for (let i = 0; i < rawActiveIndices.length; i++) {
        const idx = rawActiveIndices[i];
        if (!(idx > 0 && idx < minCurrentActive)) {
          rawActiveIndices[writeIdx++] = idx;
        }
      }
      rawActiveIndices.length = writeIdx;
      if (rawActiveIndices.length === 0) {
        for (let i = 0; i < currentActiveIndices.length; i++) {
          rawActiveIndices.push(currentActiveIndices[i]);
        }
      }
    }

    if (rawActiveIndices.length >= 2) {
      let anyHasBg = false;
      for (let i = 0; i < rawActiveIndices.length; i++) {
        if (this._getBgVocalWrap(lines[rawActiveIndices[i]])) {
          anyHasBg = true;
          break;
        }
      }
      if (anyHasBg) {
        const lastIdx = rawActiveIndices[rawActiveIndices.length - 1];
        const prevIdx = rawActiveIndices[rawActiveIndices.length - 2];
        const isConsecutive = (lastIdx - prevIdx === 1);
        const prevLine = lines[prevIdx];
        const lastLine = lines[lastIdx];
        const prevHasNoActiveMainWords = !this._hasActiveMainVocals(prevLine, currentTime);
        const prevHasBg = !!this._getBgVocalWrap(prevLine);
        const lastHasBg = !!this._getBgVocalWrap(lastLine);

        rawActiveIndices.length = 0;
        if (isConsecutive && (prevHasNoActiveMainWords || !prevHasBg || !lastHasBg)) {
          rawActiveIndices.push(prevIdx);
        }
        rawActiveIndices.push(lastIdx);
      }
    }

    if (rawActiveIndices.length === 0) {
      const firstLineStartTime = lines[0]._startTimeMs;
      if (predictiveTime >= firstLineStartTime && !isSeek && currentActiveIndices.length > 0) {
        const lastPrevIdx = currentActiveIndices[currentActiveIndices.length - 1];
        const lastPrevLine = lastPrevIdx >= 0 ? lines[lastPrevIdx] : null;
        const nextAfterPrev = (lastPrevIdx >= 0 && lastPrevIdx + 1 < linesLen) ? lines[lastPrevIdx + 1] : null;
        const hasNextLyricLine = !!(nextAfterPrev && nextAfterPrev.classList.contains("lyrics-line"));
        const exitedGapLine = !!(lastPrevLine && lastPrevLine._isGap && predictiveTime >= lastPrevLine._endTimeMs);
        const exitedLastLyricLine = !!(lastPrevLine && !hasNextLyricLine && lastLinePredictiveTime >= lastPrevLine._endTimeMs);
        let maxPrevEndMs = lastPrevLine ? lastPrevLine._endTimeMs : -Infinity;
        for (let k = 0; k < currentActiveIndices.length; k++) {
          const l = lines[currentActiveIndices[k]];
          if (l && l._endTimeMs > maxPrevEndMs) maxPrevEndMs = l._endTimeMs;
        }
        const inactiveAfter = (predictiveTime - maxPrevEndMs) >= 1000 + (this._suggestedLineOffsetMs * -1);

        if (!exitedGapLine && !exitedLastLyricLine && !inactiveAfter) {
          for (let k = 0; k < currentActiveIndices.length; k++) {
            const idx = currentActiveIndices[k];
            const l = lines[idx];
            if (l && !l._isGap) {
              rawActiveIndices.push(idx);
            }
          }
        }
      }
    }

    if (rawActiveIndices.length > 0) {
      const R = LyricsPlusRenderer;
      const lastActiveIdx = rawActiveIndices[rawActiveIndices.length - 1];
      const lastActiveLine = lines[lastActiveIdx];
      const isRealLine = (l) => !!(l && !l._isGap && l.classList.contains("lyrics-line"));

      let rawEnd = lastActiveLine._endTimeMs;
      for (let k = 0; k < rawActiveIndices.length; k++) {
        const endMs = lines[rawActiveIndices[k]]._endTimeMs;
        if (endMs > rawEnd) rawEnd = endMs;
      }
      let nextRealLine = null;
      for (let k = lastActiveIdx + 1; k < linesLen; k++) {
        if (isRealLine(lines[k])) { nextRealLine = lines[k]; break; }
      }
      const timeGap = nextRealLine ? (nextRealLine._startTimeMs - rawEnd) : -1;
      const gapRange = R._SPRING_GAP_MAX_MS - R._SPRING_GAP_MIN_MS;
      this._scrollGapT = nextRealLine
        ? Math.min(1, Math.max(0, (timeGap - R._SPRING_GAP_MIN_MS) / gapRange))
        : 1;

      if (isWordByWord && isRealLine(lastActiveLine)) {
        const nextLine = lastActiveIdx + 1 < linesLen ? lines[lastActiveIdx + 1] : null;
        const leadGap = isRealLine(nextLine) ? (nextLine._startTimeMs - rawEnd) : -1;
        const clampedGap = Math.min(R._SCROLL_LEAD_GAP_MAX, Math.max(R._SCROLL_LEAD_GAP_MIN, leadGap));
        const t = (clampedGap - R._SCROLL_LEAD_GAP_MIN) / (R._SCROLL_LEAD_GAP_MAX - R._SCROLL_LEAD_GAP_MIN);
        const iRound = Math.round(R._SCROLL_LEAD_MIN + t * (R._SCROLL_LEAD_MAX - R._SCROLL_LEAD_MIN));
        this._suggestedLineOffsetMs = -iRound;
        this._scrollBaseDurationMs = iRound;
      } else {
        this._suggestedLineOffsetMs = -500;
        this._scrollBaseDurationMs = 750;
      }
    }

    const scrollDurationMs = Math.min(500, Math.max(350, Math.round((this._scrollBaseDurationMs || 500) * 0.65)));

    let isNonEmptySubsetOfCurrent = false;
    if (
      !isSeek &&
      rawActiveIndices.length > 0 &&
      rawActiveIndices.length <= currentActiveIndices.length
    ) {
      isNonEmptySubsetOfCurrent = true;
      for (let i = 0; i < rawActiveIndices.length; i++) {
        if (!currentActiveIndices.includes(rawActiveIndices[i])) {
          isNonEmptySubsetOfCurrent = false;
          break;
        }
      }
      if (isNonEmptySubsetOfCurrent) {
        const maxRawIdx = rawActiveIndices[rawActiveIndices.length - 1];
        for (let i = 0; i < currentActiveIndices.length; i++) {
          const curIdx = currentActiveIndices[i];
          if (!rawActiveIndices.includes(curIdx) && maxRawIdx >= curIdx + 2) {
            isNonEmptySubsetOfCurrent = false;
            break;
          }
        }
      }
    }

    if (!isNonEmptySubsetOfCurrent) {
      prevActiveIndices.length = 0;
      for (let i = 0; i < currentActiveIndices.length; i++) {
        prevActiveIndices.push(currentActiveIndices[i]);
      }
      currentActiveIndices.length = 0;
      for (let i = 0; i < rawActiveIndices.length; i++) {
        currentActiveIndices.push(rawActiveIndices[i]);
      }
    }

    let lineToScroll = null;
    if (currentActiveIndices.length > 0) {
      let isContiguous = true;
      for (let i = 1; i < currentActiveIndices.length; i++) {
        if (currentActiveIndices[i] - currentActiveIndices[i - 1] !== 1) {
          isContiguous = false;
          break;
        }
      }
      let hasIntersection = false;
      for (let i = 0; i < currentActiveIndices.length; i++) {
        if (prevActiveIndices.includes(currentActiveIndices[i])) {
          hasIntersection = true;
          break;
        }
      }
      const rFirst = currentActiveIndices[0];
      const rLast = currentActiveIndices[currentActiveIndices.length - 1];
      const sLast = prevActiveIndices.length > 0 ? prevActiveIndices[prevActiveIndices.length - 1] : -1;

      let primaryIndex;
      if (hasIntersection && rLast > sLast && !isContiguous) {
        primaryIndex = rLast;
      } else if (currentActiveIndices.length > 3) {
        primaryIndex = Math.max(rFirst, rLast - 2);
      } else {
        primaryIndex = rFirst;
      }

      this._lastActiveIndex = primaryIndex;
      this._lastActiveGroupEndIndex = rLast;
      lineToScroll = lines[primaryIndex];
    } else {
      if (predictiveTime < lines[0]._startTimeMs) {
        this._lastActiveIndex = 0;
        this._lastActiveGroupEndIndex = 0;
        lineToScroll = lines[0];
      } else if (isSeek && searchIdx >= 0 && searchIdx < linesLen) {
        this._lastActiveIndex = searchIdx;
        this._lastActiveGroupEndIndex = searchIdx;
        lineToScroll = lines[searchIdx];
      } else {
        lineToScroll = this.currentPrimaryActiveLine || lines[this._lastActiveIndex] || lines[0];
      }
    }

    let tempActiveCount = 0;
    for (let k = 0; k < currentActiveIndices.length; k++) {
      const line = lines[currentActiveIndices[k]];
      if (line) {
        this._tempActiveLines[tempActiveCount++] = line;
      }
    }
    if (this._tempActiveLines.length > tempActiveCount) {
      this._tempActiveLines.length = tempActiveCount;
    }

    let hasChanged = this.activeLineIds.size !== tempActiveCount;
    if (!hasChanged && tempActiveCount > 0) {
      for (let i = 0; i < tempActiveCount; i++) {
        if (!this.activeLineIds.has(this._tempActiveLines[i].id)) {
          hasChanged = true;
          break;
        }
      }
    }

    if (isSeek || this.isUserControllingScroll) {
      this._preLeadTargetLine = null;
      this._preLeadTargetIdx = -1;
      this._preLeadExpiresAtMs = -Infinity;
    }

    let suppressPreLeadRollback = false;
    if (this._preLeadTargetLine && !isForceScroll && !isSeek) {
      const ltsIdx = lineToScroll ? this._lineIndex(lineToScroll) : -1;
      if (
        lineToScroll === this._preLeadTargetLine ||
        ltsIdx >= this._preLeadTargetIdx ||
        currentTime > this._preLeadExpiresAtMs
      ) {
        this._preLeadTargetLine = null;
        this._preLeadTargetIdx = -1;
        this._preLeadExpiresAtMs = -Infinity;
      } else if (
        this.currentPrimaryActiveLine === this._preLeadTargetLine &&
        ltsIdx >= 0 &&
        ltsIdx < this._preLeadTargetIdx
      ) {
        suppressPreLeadRollback = true;
      }
    }

    let shouldScroll = !!(
      !suppressPreLeadRollback &&
      lineToScroll &&
      (lineToScroll !== this.currentPrimaryActiveLine || isForceScroll) &&
      (!this.isUserControllingScroll || isForceScroll)
    );

    const bgToggled = this._bgToggled || (this._bgToggled = []);
    bgToggled.length = 0;
    const bgShifts = this._bgShifts || (this._bgShifts = []);
    bgShifts.length = 0;
    const deactivating = this._deactivatingLines;
    const activating = this._activatingLines;
    deactivating.length = 0;
    activating.length = 0;

    // =========================================================================
    // PHASE 1: CLEAN DOM READS (100% of layout/style reads happen here!)
    // =========================================================================
    if (hasChanged) {
      const anchorBefore = this.currentPrimaryActiveLine;
      this._bgAnchorTop = anchorBefore ? 0 : null;
      this._bgAnchorLine = anchorBefore;

      for (const oldId of this.activeLineIds) {
        let stillActive = false;
        for (let j = 0; j < tempActiveCount; j++) {
          if (this._tempActiveLines[j].id === oldId) {
            stillActive = true;
            break;
          }
        }
        if (!stillActive) {
          const line = (this._lineById && this._lineById.get(oldId)) || document.getElementById(oldId);
          if (line) {
            deactivating.push(line);
            const wrap = this._getBgVocalWrap(line);
            if (wrap) {
              const h = this._measureBgHeight(wrap);
              line._hoverHBefore = line.matches(":hover") ? line.offsetHeight : 0;
              bgToggled.push(line, false);
              if (h >= 0.5) {
                const idx = this._lineIndex(line);
                if (idx >= 0) bgShifts.push({ idx, shift: -h });
              }
            }
          }
          this.activeLineIds.delete(oldId);
        }
      }

      for (let i = 0; i < tempActiveCount; i++) {
        const line = this._tempActiveLines[i];
        if (!this.activeLineIds.has(line.id)) {
          activating.push(line);
          this.activeLineIds.add(line.id);
          const wrap = this._getBgVocalWrap(line);
          if (wrap) {
            const h = this._measureBgHeight(wrap);
            line._hoverHBefore = line.matches(":hover") ? line.offsetHeight : 0;
            bgToggled.push(line, true);
            if (h >= 0.5) {
              const idx = this._lineIndex(line);
              if (idx >= 0) bgShifts.push({ idx, shift: h });
            }
          }
        }
      }
    }

    // Pre-lead real-viewport stagger: start scroll leadSteps * delayIncrement earlier
    // so lines above active stagger from the real viewport top while the active line
    // still begins moving at its exact original timing (0ms net delay).
    let pendingPreLead = null;
    if (this.currentSettings && this.currentSettings.lightweight) {
      this._cachedPreLeadMs = 0;
    } else if (
      !shouldScroll &&
      !suppressPreLeadRollback &&
      !isSeek &&
      !this.isUserControllingScroll &&
      !(this._scrollAnimationState && this._scrollAnimationState.isAnimating) &&
      this.currentPrimaryActiveLine &&
      this.lyricsContainer
    ) {
      if (this._containerDisplayCache === undefined) {
        this._containerDisplayCache = getComputedStyle(this.lyricsContainer).display;
      }
      const scroller = this._containerDisplayCache === "block" ? this.lyricsContainer.parentElement : null;
      const curPrimaryIdx = this._lineIndex(this.currentPrimaryActiveLine);
      if (scroller && curPrimaryIdx >= 0 && curPrimaryIdx + 1 < linesLen) {
        let visMinHint = curPrimaryIdx;
        if (this.visibleLineIds.size > 0 && this._lineById) {
          for (const id of this.visibleLineIds) {
            const vi = this._lineById.get(id)?._idx;
            if (vi !== undefined && vi < visMinHint) visMinHint = vi;
          }
        }
        const isRelaxMode = !!(this.currentSettings && this.currentSettings.relaxScroll);
        const rawVisStart = this._getRealViewportStartIndex(scroller.scrollTop, visMinHint, curPrimaryIdx);
        const maxProbeSteps = this._resolvePreLeadWindow(rawVisStart, Math.min(linesLen - 1, curPrimaryIdx + 2)).steps;
        const maxProbeMs = this._computeAmStaggerDelay(maxProbeSteps, isRelaxMode);
        const nextStepEst = this._resolvePreLeadWindow(rawVisStart, curPrimaryIdx + 1).steps;
        this._cachedPreLeadMs = this._computeAmStaggerDelay(nextStepEst, isRelaxMode);

        if (maxProbeMs > 0) {
          const transition = this._findNextPreLeadTransition(
            currentTime,
            maxProbeMs,
            scrollLookAheadMs,
            overlapLookAheadMs,
            lastLineEndLookAheadMs,
            currentActiveIndices,
            curPrimaryIdx
          );

          if (transition) {
            const { targetIdx, activeGroupEnd, transitionTimeMs } = transition;
            const { startIdx: finalVisStart, steps: finalSteps } = this._resolvePreLeadWindow(rawVisStart, targetIdx);
            const finalPreLeadMs = this._computeAmStaggerDelay(finalSteps, isRelaxMode);
            this._cachedPreLeadMs = finalPreLeadMs;
            const msUntilScroll = transitionTimeMs - currentTime;

            if (finalSteps > 0 && msUntilScroll > 0 && msUntilScroll <= finalPreLeadMs) {
              lineToScroll = lines[targetIdx];
              shouldScroll = true;
              pendingPreLead = {
                realVisStart: finalVisStart,
                targetIdx,
                activeGroupEnd: Math.max(targetIdx, activeGroupEnd || targetIdx),
                steps: finalSteps,
                preLeadMs: finalPreLeadMs,
                lateMs: Math.max(0, finalPreLeadMs - msUntilScroll),
                transitionTimeMs
              };
            }
          }
        }
      }
    }

    if (shouldScroll && !this._springConfigCache) {
      this._springConfigCache = this._resolveSpringConfig();
    }

    // Pre-measure syllable geometry for any active lines that will need a mask animator
    for (let i = 0; i < tempActiveCount; i++) {
      const activeLine = this._tempActiveLines[i];
      if (activeLine && !activeLine._maskAnimator && !activeLine._isGap && !activeLine._maskFinished) {
        this._preMeasureLineMask(activeLine);
      }
    }

    let gapPlan = null;
    let gapShifts = null;
    let unmeasuredGapOpen = false;
    if (shouldScroll) {
      gapPlan = this._planGapChanges(lineToScroll, isSeek, this._tempActiveLines, tempActiveCount);
      if (gapPlan) {
        if (gapPlan.toOpen.length > 0 && !(this._cachedGapHeight > 0)) {
          unmeasuredGapOpen = true;
        } else {
          const gapH = this._cachedGapHeight;
          if (gapH > 0) {
            for (let i = 0; i < gapPlan.toOpen.length; i++) {
              const idx = this._lineIndex(gapPlan.toOpen[i]);
              if (idx >= 0) (gapShifts || (gapShifts = [])).push({ idx, shift: gapH });
            }
            for (let i = 0; i < gapPlan.toClose.length; i++) {
              const idx = this._lineIndex(gapPlan.toClose[i]);
              if (idx >= 0) (gapShifts || (gapShifts = [])).push({ idx, shift: -gapH });
            }
          }
        }
      }
    }

    // Read scroll snapshot on the clean DOM (adjusting for both gapShifts and bgShifts)
    let scrollSnapshot = null;
    if (shouldScroll && !unmeasuredGapOpen) {
      let combinedShifts = null;
      if (gapShifts && bgShifts.length > 0) {
        combinedShifts = gapShifts.concat(bgShifts);
      } else if (gapShifts) {
        combinedShifts = gapShifts;
      } else if (bgShifts.length > 0) {
        combinedShifts = bgShifts;
      }
      scrollSnapshot = this._captureScrollSnapshot(lineToScroll, 0, 0, combinedShifts);
    }

    // Pre-read scroller state for _animateBgVocalReflow if needed
    let bgScrollerSnapshot = null;
    if (bgToggled.length > 0 && this.lyricsContainer?.parentElement) {
      let totalBgAndGapDelta = 0;
      for (let i = 0; i < bgShifts.length; i++) totalBgAndGapDelta += bgShifts[i].shift;
      if (gapShifts) {
        for (let i = 0; i < gapShifts.length; i++) totalBgAndGapDelta += gapShifts[i].shift;
      }
      const scroller = this.lyricsContainer.parentElement;
      bgScrollerSnapshot = scrollSnapshot && !scrollSnapshot.hidden ? {
        scrollTop: scrollSnapshot.scrollTop,
        scrollHeight: scrollSnapshot.scrollHeight,
        clientHeight: scrollSnapshot.clientHeight
      } : {
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight + totalBgAndGapDelta,
        clientHeight: scroller.clientHeight
      };
    }

    // =========================================================================
    // PHASE 2 & 3: PURE DOM WRITES & WAAPI UPDATES (Zero layout reads!)
    // =========================================================================
    let scrollAnimated = false;
    if (shouldScroll) {
      if (unmeasuredGapOpen) {
        gapShifts = this._syncGapLayout(lineToScroll, isForceScroll, this._tempActiveLines, tempActiveCount);
        scrollSnapshot = this._captureScrollSnapshot(lineToScroll, 0, 0, bgShifts.length > 0 ? bgShifts : null);
      } else if (gapPlan) {
        for (let i = 0; i < gapPlan.toOpen.length; i++) {
          const g = gapPlan.toOpen[i];
          g.classList.add("gap-open");
          this._openGaps.add(g);
        }
        for (let i = 0; i < gapPlan.toClose.length; i++) {
          const g = gapPlan.toClose[i];
          g.classList.remove("gap-open");
          this._openGaps.delete(g);
        }
        for (let i = 0; i < gapPlan.scheduleClose.length; i++) {
          this._scheduleGapClose(gapPlan.scheduleClose[i]);
        }
      }
      if (scrollSnapshot && !scrollSnapshot.hidden && !(this.currentSettings && this.currentSettings.lightweight)) {
        const scrolledIdx = this._lineIndex(lineToScroll);
        if (scrolledIdx >= 0 && scrolledIdx + 1 < linesLen) {
          const nextSteps = this._resolvePreLeadWindow(scrollSnapshot.nextRealVisStart, scrolledIdx + 1).steps;
          const isRelaxMode = !!(this.currentSettings && this.currentSettings.relaxScroll);
          this._cachedPreLeadMs = this._computeAmStaggerDelay(nextSteps, isRelaxMode);
        } else {
          this._cachedPreLeadMs = 0;
        }
      }
      this._pendingGapShifts = isForceScroll ? null : gapShifts;
      this._pendingPreLead = isForceScroll ? null : pendingPreLead;
      const scrollT0Before = this._scrollAnimT0;
      // Scroll BEFORE mutating .active / .fullscreen-focused so scrollTo executes on a clean layout tree
      this._updatePositionClassesAndScroll(lineToScroll, isForceScroll, scrollDurationMs, scrollSnapshot);
      scrollAnimated = isForceScroll || this._scrollAnimT0 !== scrollT0Before;
      this._pendingGapShifts = null;
      this._pendingPreLead = null;
      if (!isForceScroll && pendingPreLead) {
        this._preLeadTargetLine = lineToScroll;
        this._preLeadTargetIdx = pendingPreLead.targetIdx;
        this._preLeadExpiresAtMs = pendingPreLead.transitionTimeMs + 150;
      } else {
        this._preLeadTargetLine = null;
        this._preLeadTargetIdx = -1;
        this._preLeadExpiresAtMs = -Infinity;
      }
      this.lastPrimaryActiveLine = this.currentPrimaryActiveLine;
      this.currentPrimaryActiveLine = lineToScroll;
    } else if (hasChanged) {
      this._openActiveGapsNow(this._tempActiveLines, tempActiveCount);
      this._scheduleHiddenGapCloses();
      if (this.currentPrimaryActiveLine) {
        const curIdx = this._lineIndex(this.currentPrimaryActiveLine);
        if (curIdx !== -1) {
          this._updatePositionClasses(this.currentPrimaryActiveLine, curIdx, false);
        }
      }
    }

    for (let i = 0; i < deactivating.length; i++) {
      deactivating[i].classList.remove("active");
    }
    for (let i = 0; i < activating.length; i++) {
      const line = activating[i];
      line.classList.add("active");
      line._maskFinished = false;
      if (line._maskAnimator && line._maskAnimator._filling) {
        line._maskAnimator.cancelFill();
      }
    }

    for (let i = 0; i < deactivating.length; i++) {
      this._resetSyllables(deactivating[i], isForceScroll);
    }

    if (bgToggled.length > 0) {
      this._animateBgVocalReflow(
        bgToggled,
        !scrollAnimated && !this.isUserControllingScroll,
        bgScrollerSnapshot
      );
    }

    const mostRecentActiveLine =
      tempActiveCount > 0 ? this._tempActiveLines[tempActiveCount - 1] : null;

    if (this.currentFullscreenFocusedLine !== mostRecentActiveLine) {
      if (this.currentFullscreenFocusedLine) {
        this.currentFullscreenFocusedLine.classList.remove("fullscreen-focused");
      }
      if (mostRecentActiveLine) {
        mostRecentActiveLine.classList.add("fullscreen-focused");
      }
      this.currentFullscreenFocusedLine = mostRecentActiveLine;
    }

    this._updateSyllables(currentTime, this._tempActiveLines);
  }

  /** Cached `.background-vocal-wrap` of a line (null when the line has none). */
  _getBgVocalWrap(line) {
    let wrap = line._bgWrap;
    if (wrap === undefined || (wrap !== null && !wrap.isConnected)) {
      wrap = line.querySelector(".background-vocal-wrap");
      line._bgWrap = wrap;
      if (wrap) line.classList.add("has-bg-vocal");
    }
    return wrap;
  }

  _observeBgWrap(wrap) {
    if (typeof ResizeObserver === "undefined") return;
    if (!this._bgResizeObserver) {
      this._bgResizeObserver = new ResizeObserver((entries) => {
        for (const e of entries) {
          const h = e.borderBoxSize?.[0]?.blockSize ?? e.contentRect.height;
          if (h > 0.5) e.target._bgH = h;
        }
      });
    }
    this._bgResizeObserver.observe(wrap);
  }

  _measureBgHeight(wrap) {
    if (wrap._bgH > 0.5) return wrap._bgH;
    const h = wrap.offsetHeight;
    if (h > 0.5) wrap._bgH = h;
    return h;
  }

  /**
   * FLIP for background vocals.
   * Uses pre-measured heights and scroller state so zero layout reads occur after DOM writes.
   *
   * @param {Array} toggled Flat list [line, expanding, line, expanding, ...]
   * @param {boolean} reanchor Keep the primary line pinned (no scroll call this tick)
   * @param {object|null} scrollerSnap Pre-captured scroller metrics
   */
  _animateBgVocalReflow(toggled, reanchor = false, scrollerSnap = null) {
    const lines = this.cachedLyricsLines;
    const anchorTopBefore = this._bgAnchorTop;
    const anchorLineBefore = this._bgAnchorLine;
    this._bgAnchorTop = null;
    this._bgAnchorLine = null;
    if (!lines || lines.length === 0 || typeof Element.prototype.animate !== "function") {
      toggled.length = 0;
      return;
    }

    const indexOf = (line) => (line._idx !== undefined && lines[line._idx] === line)
      ? line._idx
      : lines.indexOf(line);

    const events = [];
    for (let i = 0; i < toggled.length; i += 2) {
      const line = toggled[i];
      const wrap = this._getBgVocalWrap(line);
      if (!wrap) continue;
      const h = this._measureBgHeight(wrap);
      if (h < 0.5) continue;
      const idx = indexOf(line);
      if (idx < 0) continue;
      const expanding = toggled[i + 1];
      events.push({ line, wrap, idx, expanding, delta: expanding ? h : -h });
    }
    toggled.length = 0;
    if (events.length === 0) return;
    events.sort((a, b) => a.idx - b.idx);

    const containerEl = this.lyricsContainer;
    const scroller = containerEl ? containerEl.parentElement : null;
    const anchor = reanchor ? (anchorLineBefore || this.currentPrimaryActiveLine) : null;
    let applied = 0;
    let anchorIdx = -1;
    if (anchor && scroller && anchorTopBefore !== null) {
      anchorIdx = indexOf(anchor);
      let moved = 0;
      for (let e = 0; e < events.length && events[e].idx < anchorIdx; e++) moved += events[e].delta;
      if (anchorIdx >= 0 && Math.abs(moved) >= 0.5) {
        const before = scrollerSnap ? scrollerSnap.scrollTop : -this.currentScrollOffset;
        const maxScroll = scrollerSnap
          ? Math.max(0, scrollerSnap.scrollHeight - scrollerSnap.clientHeight)
          : Infinity;
        const nextTop = Math.min(maxScroll, Math.max(0, before + moved));
        scroller.scrollTo({ top: nextTop, behavior: "instant" });
        applied = nextTop - before;
        this.currentScrollOffset = -nextTop;
        const st = this._scrollAnimationState;
        if (st && st.pendingUpdate !== null) st.pendingUpdate -= applied;
      }
    }

    const ms = this._lastScrollDurationMs || 400;
    const easing = this._appliedScrollEasing || "cubic-bezier(0.4, 0.1, 0, 1)";
    const userScrolling = !!(containerEl && containerEl.classList.contains("user-scrolling"));
    const elapsed = performance.now() - (this._scrollAnimT0 || -1e9);
    const lineDelay = (line) => {
      if (userScrolling || !line._scrollAnim) return 0;
      return Math.max(0, (line._scrollDelay || 0) - elapsed);
    };

    let visMin = Infinity;
    let visMax = -1;
    const ids = this.visibleLineIds;
    const byId = this._lineById;
    if (ids && ids.size > 0 && byId) {
      for (const id of ids) {
        const v = byId.get(id)?._idx;
        if (v === undefined) continue;
        if (v < visMin) visMin = v;
        if (v > visMax) visMax = v;
      }
    }
    const lastEvent = events[events.length - 1].idx;
    const last = Math.min(lines.length, Math.max(visMax, lastEvent, anchorIdx) + 2);
    const first = visMin === Infinity ? 0 : Math.max(0, visMin - 1);

    let ei = 0;
    let above = 0;
    for (let i = first; i < last; i++) {
      while (ei < events.length && events[ei].idx < i) above += events[ei++].delta;
      const line = lines[i];
      LyricsPlusRenderer._flipTranslateY(line, applied - above, ms, easing, lineDelay(line));
    }

    const durStr = `${ms}ms`;
    for (let e = 0; e < events.length; e++) {
      const ev = events[e];
      const ownDelay = lineDelay(ev.line);
      const delayStr = `${Math.round(ownDelay)}ms`;
      const bgContainer = ev.wrap.parentElement;
      if (bgContainer) {
        if (bgContainer._scrollDur !== durStr) {
          bgContainer.style.setProperty("--scroll-duration", durStr);
          bgContainer._scrollDur = durStr;
        }
        if (bgContainer._scrollEase !== easing) {
          bgContainer.style.setProperty("--scroll-easing", easing);
          bgContainer._scrollEase = easing;
        }
        if (bgContainer._scrollDelay !== delayStr) {
          bgContainer.style.setProperty("--scroll-delay", delayStr);
          bgContainer._scrollDelay = delayStr;
        }
      }
      const hoverHBefore = ev.line._hoverHBefore;
      ev.line._hoverHBefore = 0;
      if (hoverHBefore > 0.5) {
        LyricsPlusRenderer._flipHoverPlate(
          ev.line,
          hoverHBefore,
          hoverHBefore + ev.delta,
          ms,
          easing,
          ownDelay
        );
      }
      for (let el = bgContainer && bgContainer.nextElementSibling; el; el = el.nextElementSibling) {
        LyricsPlusRenderer._flipTranslateY(el, -ev.delta, ms, easing, ownDelay);
      }
    }
  }

  static _flipTranslateY(el, px, ms, easing, delay = 0) {
    if (!el || Math.abs(px) < 0.5) return;
    const anim = el.animate(
      [{ transform: `translateY(${px.toFixed(2)}px)` }, { transform: "translateY(0px)" }],
      { duration: ms, delay, easing, fill: "backwards", composite: "add" }
    );
    anim.onfinish = () => anim.cancel();
  }

  static _flipTranslate(el, dx, dy, ms, easing, delay = 0) {
    if (!el || (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5)) return;
    if (el._flipAnim) {
      el._flipAnim.cancel();
      el._flipAnim = null;
    }
    const anim = el.animate(
      [
        { transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)` },
        { transform: "translate3d(0px, 0px, 0)" }
      ],
      { duration: ms, delay, easing, fill: "backwards", composite: "add" }
    );
    el._flipAnim = anim;
    anim.onfinish = () => {
      if (el._flipAnim === anim) el._flipAnim = null;
      anim.cancel();
    };
  }

  static _flipHoverPlate(line, hBefore, hAfter, ms, easing, delay = 0) {
    if (!line || !(hBefore > 0.5) || !(hAfter > 0.5)) return;
    if (line._hoverFlipAnim) {
      const p = line._hoverFlipAnim.effect?.getComputedTiming?.().progress;
      if (typeof p === "number" && Number.isFinite(p) && line._hoverHStart > 0 && line._hoverHEnd > 0) {
        hBefore = line._hoverHStart + (line._hoverHEnd - line._hoverHStart) * p;
      }
      line._hoverFlipAnim.cancel();
      line._hoverFlipAnim = null;
    }
    if (Math.abs(hAfter - hBefore) < 0.5) return;
    const scaleY = hBefore / hAfter;
    if (!Number.isFinite(scaleY) || Math.abs(scaleY - 1) < 0.002) return;
    try {
      const anim = line.animate(
        [
          { transform: `scaleY(${scaleY.toFixed(4)})` },
          { transform: "scaleY(1)" }
        ],
        { duration: ms, delay, easing, fill: "backwards", pseudoElement: "::before" }
      );
      line._hoverFlipAnim = anim;
      line._hoverHStart = hBefore;
      line._hoverHEnd = hAfter;
      anim.onfinish = () => {
        if (line._hoverFlipAnim === anim) {
          line._hoverFlipAnim = null;
          line._hoverHStart = 0;
          line._hoverHEnd = 0;
        }
        anim.cancel();
      };
    } catch (_) {
      // Ignore on environments without WAAPI pseudoElement support
    }
  }

  _getLineIndexAtTime(timeMs, startHintIndex = 0) {
    const lines = this.cachedLyricsLines;
    const len = lines.length;
    if (len === 0) return -1;

    // Sequential Check
    if (startHintIndex >= 0 && startHintIndex < len) {
      const hintLine = lines[startHintIndex];
      if (timeMs >= hintLine._startTimeMs && timeMs < hintLine._endTimeMs) {
        return startHintIndex;
      }
      if (startHintIndex + 1 < len) {
        const nextLine = lines[startHintIndex + 1];
        if (timeMs >= nextLine._startTimeMs && timeMs < nextLine._endTimeMs) {
          return startHintIndex + 1;
        }
      }
      if (startHintIndex - 1 >= 0) {
        const prevLine = lines[startHintIndex - 1];
        if (timeMs >= prevLine._startTimeMs && timeMs < prevLine._endTimeMs) {
          return startHintIndex - 1;
        }
      }
    }

    // Binary Search
    let low = 0;
    let high = len - 1;
    let result = -1;

    while (low <= high) {
      const mid = (low + high) >>> 1;
      const line = lines[mid];

      if (timeMs >= line._startTimeMs && timeMs < line._endTimeMs) {
        return mid;
      } else if (timeMs < line._startTimeMs) {
        high = mid - 1;
      } else {
        low = mid + 1;
        result = mid;
      }
    }

    return result;
  }

  /**
   * Batch update viewport visibility
   */
  _batchUpdateViewportVisibility() {
    const changes = this._visibilityChanges;
    if (!changes || changes.length === 0) return;

    for (let i = 0; i < changes.length; i++) {
      const target = changes[i];
      target.classList.toggle("viewport-hidden", !this.visibleLineIds.has(target.id));
    }

    changes.length = 0;
  }

  /**
   * Decides the wipe direction from what is actually displayed in a syllable,
   * not from the line. An LTR transliteration under an RTL line must wipe LTR.
   */
  static _resolveWipeRtl(text, computedDirection) {
    if (LyricsPlusRenderer._RTL_RE.test(text)) return true;
    if (LyricsPlusRenderer._BIDI_CHECK_RE.test(text)) return false;
    return computedDirection === "rtl"; // neutral text (digits, punctuation)
  }

  static _generateFadeGradient(widthRatio, dir = "to right", isBackground = false) {
    const totalAspect = 2 + widthRatio;
    const halfFadePercent = (widthRatio / totalAspect) * 50;
    const leftPercent = 50 - halfFadePercent;
    const rightPercent = 50 + halfFadePercent;

    if (isBackground) {
      const bright = "var(--lyplus-text-primary, #fff)";
      const dark = "var(--lyplus-text-secondary, rgba(255, 255, 255, 0.35))";
      return [
        `linear-gradient(${dir}, ${bright} ${leftPercent.toFixed(3)}%, ${dark} ${rightPercent.toFixed(3)}%)`,
        totalAspect,
      ];
    }

    const bright = "rgb(0 0 0 / 1)";
    const dark = "rgb(0 0 0 / var(--lyplus-mask-dim-alpha, 0.35))";

    return [
      `linear-gradient(${dir}, ${bright} ${leftPercent.toFixed(3)}%, ${dark} ${rightPercent.toFixed(3)}%)`,
      totalAspect,
    ];
  }

  /**
   * Normalised time range [lo, hi] in which a word's mask actually moves.
   * Before lo / after hi the keyframes hold one constant value.
   * Returns [-1, 2] (never skip) when it cannot be determined.
   */
  static _maskStaticWindow(frames) {
    const n = frames ? frames.length : 0;
    if (n < 2) return [-1, 2];
    const key = (f) => (f.maskPosition !== undefined ? f.maskPosition : f.backgroundPosition);
    const first = key(frames[0]);
    const last = key(frames[n - 1]);
    if (first === undefined || last === undefined) return [-1, 2];
    let lo = 0;
    while (lo + 1 < n && key(frames[lo + 1]) === first) lo++;
    let hi = n - 1;
    while (hi - 1 >= 0 && key(frames[hi - 1]) === last) hi--;
    return [frames[lo].offset, frames[hi].offset];
  }

  static _flattenSegments(words) {
    let any = false;
    for (let i = 0; i < words.length; i++) {
      words[i]._wordIdx = i;
      if (words[i].segments) any = true;
    }
    if (!any) return words;

    const pieces = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const segs = w.segments;
      if (!segs) {
        pieces.push(w);
        continue;
      }
      const baseRowX = w.rowX !== undefined ? w.rowX : 0;
      const totalSpan = w.spanWidth !== undefined ? w.spanWidth : (w.width + (w.gapAfter || 0));
      let cumW = 0;
      for (let k = 0; k < segs.length; k++) {
        const isLastSeg = k === segs.length - 1;
        const segW = w.width * segs[k].frac;
        const segSpan = isLastSeg ? Math.max(segW, totalSpan - cumW) : segW;
        pieces.push({
          _wordIdx: i,
          word: segs[k].text || w.word,
          startTime: segs[k].startTime,
          endTime: segs[k].endTime,
          width: segW,
          spanWidth: segSpan,
          rowX: baseRowX + cumW,
          padding: w.padding,
          gapAfter: isLastSeg ? (w.gapAfter || 0) : 0,
          isSubSyllable: isLastSeg ? w.isSubSyllable : true,
          isInternalSegment: !isLastSeg,
          isStandaloneSyl: isLastSeg ? w.isStandaloneSyl : false,
          wordCharLen: w.wordCharLen,
          sylCharLen: w.sylCharLen,
          isSplitScript: w.isSplitScript,
          hasWiderWrap: w.hasWiderWrap,
          isPronunciation: w.isPronunciation,
        });
        cumW += segW;
      }
    }
    return pieces;
  }

  static _computeSweepLead(fadeWidth, piece, isRowEnd) {
    if (piece.isInternalSegment) return 0;

    const isSplitScript = piece.isSplitScript !== undefined
      ? piece.isSplitScript
      : LyricsPlusRenderer._NEED_SPLIT_CHAR_RE.test((piece.word || "").trim());
    if (isSplitScript && !piece.hasWiderWrap) return 0;

    if (isRowEnd) {
      return fadeWidth;
    }

    const isSubSyllable = piece.isSubSyllable !== undefined ? piece.isSubSyllable : !piece.gapAfter;

    const sylLen = piece.sylCharLen !== undefined
      ? piece.sylCharLen
      : LyricsPlusRenderer._countGraphemes((piece.word || "").trim());
    if (isSubSyllable) {
      return fadeWidth * (sylLen <= 2 ? 0.25 : 0.12);
    }

    const wordLen = piece.wordCharLen !== undefined ? piece.wordCharLen : sylLen;
    return fadeWidth * (wordLen <= 2 ? 0.5 : 0.25);
  }

  /**
   * Precomputes the shared 1D sweep trajectory (times[], positions[]) once per visual row in O(N).
   */
  static _buildRowSweepTimeline(words, fadeWidth, lineStartTime, totalFadeDuration, rowContainerWidth = 0, nextRowSnapMs = Infinity) {
    const pieces = LyricsPlusRenderer._flattenSegments(words);
    const times = [0];
    const positions = [0];
    let lastTime = 0;
    let lastTimeMs = lineStartTime;
    let currentLineP = 0;

    const pushPoint = (t, p) => {
      const time = Math.min(1, Math.max(lastTime, t));
      const len = times.length;
      if (len >= 2 && Math.abs(positions[len - 1] - p) < 0.01 && Math.abs(positions[len - 2] - p) < 0.01) {
        times[len - 1] = time;
        positions[len - 1] = p;
      } else if (len >= 1 && Math.abs(times[len - 1] - time) < 1e-6 && Math.abs(positions[len - 1] - p) < 0.01) {
        positions[len - 1] = p;
      } else {
        times.push(time);
        positions.push(p);
      }
      lastTime = time;
    };

    let fallbackX = 0;
    for (let j = 0; j < pieces.length; j++) {
      const piece = pieces[j];
      const pieceX = piece.rowX !== undefined ? piece.rowX : fallbackX;
      const wordWidth = piece.width + (piece.gapAfter || 0);
      const spanWidth = piece.spanWidth !== undefined ? piece.spanWidth : wordWidth;

      const effectiveStart = Math.max(lastTimeMs, piece.startTime);
      const effectiveEnd = Math.max(effectiveStart, piece.endTime);
      const startOffset = Math.min(1, Math.max(lastTime, (effectiveStart - lineStartTime) / totalFadeDuration));
      const startLineP = Math.max(currentLineP, pieceX);

      if (startOffset > lastTime) {
        pushPoint(startOffset, currentLineP);
        if (Math.abs(startLineP - currentLineP) > 0.01) {
          pushPoint(startOffset, startLineP);
        }
      } else if (Math.abs(startLineP - currentLineP) > 0.01) {
        if (j === 0 && times.length === 1 && startOffset === 0) {
          positions[0] = startLineP;
        } else {
          pushPoint(startOffset, startLineP);
        }
      }
      currentLineP = startLineP;

      const nextPiece = pieces[j + 1];
      const isRowEnd = j === pieces.length - 1;
      const nextStartTime = nextPiece !== undefined
        ? nextPiece.startTime
        : (isRowEnd && Number.isFinite(nextRowSnapMs) ? nextRowSnapMs : Infinity);
      const leadPx = LyricsPlusRenderer._computeSweepLead(fadeWidth, piece, isRowEnd);
      const isSplitScript = piece.isSplitScript !== undefined
        ? piece.isSplitScript
        : LyricsPlusRenderer._NEED_SPLIT_CHAR_RE.test((piece.word || "").trim());
      const allowSplitRush = isRowEnd && !piece.isInternalSegment && isSplitScript && !piece.isPronunciation;
      const includeEndPad = isRowEnd && !piece.isInternalSegment && (!isSplitScript || piece.hasWiderWrap);
      const rowEdgeFullP = Math.max(rowContainerWidth, pieceX + wordWidth) + fadeWidth;
      const padSnapP = pieceX + wordWidth + fadeWidth + (piece.padding || 0);
      const targetEndLineP = Math.max(
        currentLineP,
        pieceX + wordWidth + leadPx + (includeEndPad ? (piece.padding || 0) : 0)
      );
      const movePx = targetEndLineP - currentLineP;
      const dur = effectiveEnd - effectiveStart;

      if (dur > 0 && nextStartTime < effectiveEnd) {
        const cutTime = Math.max(effectiveStart, nextStartTime);
        const fraction = (cutTime - effectiveStart) / dur;
        const cutOffset = Math.min(1, Math.max(startOffset, (cutTime - lineStartTime) / totalFadeDuration));

        if (fraction > 0 && cutOffset > startOffset) {
          currentLineP += movePx * fraction;
          pushPoint(cutOffset, currentLineP);
        }
        currentLineP = isRowEnd ? Math.max(targetEndLineP, padSnapP) : targetEndLineP;
        pushPoint(cutOffset, currentLineP);
        lastTimeMs = cutTime;
      } else {
        const endOffset = dur > 0
          ? Math.min(1, Math.max(startOffset, (effectiveEnd - lineStartTime) / totalFadeDuration))
          : startOffset;

        currentLineP = targetEndLineP;
        pushPoint(endOffset, currentLineP);
        lastTimeMs = effectiveEnd;

        if (allowSplitRush) {
          const tailEndMs = Math.min(lineStartTime + totalFadeDuration, effectiveEnd + 500);
          const tailOffset = Math.min(1, Math.max(endOffset, (tailEndMs - lineStartTime) / totalFadeDuration));
          const tailTargetP = Math.max(currentLineP, rowEdgeFullP, padSnapP);
          if (tailOffset > lastTime) {
            currentLineP = tailTargetP;
            pushPoint(tailOffset, currentLineP);
            lastTimeMs = tailEndMs;
          }
        }
      }

      fallbackX = pieceX + spanWidth;
    }

    if (lastTime < 1) {
      pushPoint(1, currentLineP);
    }
    times[times.length - 1] = 1;

    return { times, positions };
  }

  /**
   * Filters a piecewise-linear 1D row sweep trajectory through a 2nd-order spring-damper
   * so the gradient sweep has smooth momentum across syllable boundaries.
   */
  static _applySpringToRowTimeline(timeline, totalFadeDurationMs, zeta = 1, responseSec = 0.18) {
    const srcTimes = timeline.times;
    const srcPos = timeline.positions;
    if (!srcTimes || srcTimes.length < 2 || totalFadeDurationMs <= 0 || responseSec <= 0) {
      return timeline;
    }

    const totalSec = totalFadeDurationMs / 1000;
    const omega = (2 * Math.PI) / Math.max(0.02, responseSec);
    const omegaSq = omega * omega;
    const damp = 2 * zeta * omega;

    const sampleDtMs = Math.max(12, totalFadeDurationMs / 480);
    const numSamples = Math.max(2, Math.ceil(totalFadeDurationMs / sampleDtMs));
    const dtOutSec = totalSec / numSamples;
    const subSteps = Math.max(1, Math.ceil(dtOutSec / 0.004));
    const dt = dtOutSec / subSteps;

    let seg = 0;
    const sampleTarget = (tNorm) => {
      while (seg < srcTimes.length - 2 && tNorm > srcTimes[seg + 1]) {
        seg++;
      }
      const t0 = srcTimes[seg];
      const t1 = srcTimes[seg + 1];
      if (t1 <= t0) return srcPos[seg + 1];
      const alpha = Math.min(1, Math.max(0, (tNorm - t0) / (t1 - t0)));
      return srcPos[seg] + (srcPos[seg + 1] - srcPos[seg]) * alpha;
    };

    let x = srcPos[0];
    let v = 0;
    const outTimes = [0];
    const outPos = [x];
    let lastEmittedX = x;
    let wasIdle = false;
    let lastIdleTime = 0;
    let lastIdleX = x;

    for (let i = 1; i <= numSamples; i++) {
      const tStartSec = (i - 1) * dtOutSec;
      for (let s = 0; s < subSteps; s++) {
        const tSubNorm = Math.min(1, (tStartSec + (s + 1) * dt) / totalSec);
        const target = sampleTarget(tSubNorm);
        const acc = omegaSq * (target - x) - damp * v;
        v += acc * dt;
        x += v * dt;
      }

      const tNorm = i === numSamples ? 1 : i / numSamples;
      const targetNow = sampleTarget(tNorm);
      const isIdle = Math.abs(x - lastEmittedX) < 0.05 && Math.abs(v) < 0.5 && Math.abs(targetNow - x) < 0.05;

      if (isIdle && i < numSamples) {
        wasIdle = true;
        lastIdleTime = tNorm;
        lastIdleX = x;
        continue;
      }

      if (wasIdle) {
        outTimes.push(lastIdleTime);
        outPos.push(lastIdleX);
        wasIdle = false;
      }

      const finalX = i === numSamples ? srcPos[srcPos.length - 1] : x;
      outTimes.push(tNorm);
      outPos.push(finalX);
      lastEmittedX = finalX;
    }

    return { times: outTimes, positions: outPos };
  }

  /**
   * Projects a precomputed row sweep timeline onto an individual syllable/char element,
   * collapsing collinear constant-hold keyframes so each WAAPI animation stays minimal.
   */
  static _buildTargetMaskFrames(timeline, targetWidth, targetPadding, widthBefore, fadeWidth, rtl = false, isBackground = false, gradientImage = null, sizeStr = null) {
    const minOffset = -(targetWidth + targetPadding * 2 + fadeWidth);
    const baseShift = minOffset + targetPadding - widthBefore;
    const { times, positions } = timeline;
    const frames = [];
    const posTags = [];

    const makeFrame = (offset, pos) => {
      if (isBackground) {
        return gradientImage
          ? {
              offset,
              backgroundImage: gradientImage,
              backgroundSize: sizeStr,
              backgroundRepeat: "no-repeat",
              webkitBackgroundClip: "text",
              backgroundClip: "text",
              color: "transparent",
              backgroundPosition: pos,
            }
          : { offset, backgroundPosition: pos };
      }
      return gradientImage
        ? {
            offset,
            maskImage: gradientImage,
            webkitMaskImage: gradientImage,
            maskSize: sizeStr,
            webkitMaskSize: sizeStr,
            maskPosition: pos,
            webkitMaskPosition: pos,
          }
        : { offset, maskPosition: pos, webkitMaskPosition: pos };
    };

    const emitClamped = (time, clampedVal) => {
      const xPos = (rtl ? minOffset - clampedVal : clampedVal).toFixed(2);
      const pos = `${xPos}px 0`;
      const fLen = frames.length;
      if (fLen >= 2 && posTags[fLen - 1] === xPos && posTags[fLen - 2] === xPos) {
        frames[fLen - 1].offset = time;
        return;
      }
      if (fLen >= 1 && Math.abs(frames[fLen - 1].offset - time) < 1e-6 && posTags[fLen - 1] === xPos) {
        return;
      }
      frames.push(makeFrame(time, pos));
      posTags.push(xPos);
    };

    let lastPos = baseShift + positions[0];
    let lastTime = times[0];
    emitClamped(lastTime, positions[0] <= 0 ? minOffset : Math.min(Math.max(lastPos, minOffset), 0));

    for (let k = 1; k < times.length; k++) {
      const time = Math.min(1, Math.max(lastTime, times[k]));
      const prevP = positions[k - 1];
      const curP = positions[k];
      if (prevP <= 0 && curP > 0 && baseShift > minOffset) {
        emitClamped(lastTime, Math.min(Math.max(baseShift, minOffset), 0));
      }
      const curPos = baseShift + curP;
      const moveOffset = curPos - lastPos;
      const duration = time - lastTime;

      if (duration > 0 && moveOffset !== 0) {
        const msPerPixel = Math.abs(duration / moveOffset);

        if (curPos > minOffset && lastPos < minOffset) {
          const staticTime = Math.min(duration, Math.max(0, Math.abs(lastPos - minOffset) * msPerPixel));
          emitClamped(Math.min(1, Math.max(lastTime, lastTime + staticTime)), minOffset);
        }

        if (curPos > 0 && lastPos < 0) {
          const staticTime = Math.min(duration, Math.max(0, Math.abs(lastPos) * msPerPixel));
          emitClamped(Math.min(1, Math.max(lastTime, lastTime + staticTime)), 0);
        }
      }

      emitClamped(time, curP <= 0 ? minOffset : Math.min(Math.max(curPos, minOffset), 0));
      lastPos = curPos;
      lastTime = time;
    }

    if (frames.length === 1) {
      emitClamped(1, Math.min(Math.max(lastPos, minOffset), 0));
    } else if (frames.length > 0) {
      frames[frames.length - 1].offset = 1;
    }

    return frames;
  }

  static _buildMaskFrames(words, targetIndex, fadeWidth, lineStartTime, totalFadeDuration, rtl = false, widthBefore, isBackground = false, gradientImage = null, sizeStr = null, targetOverride = null) {
    const targetWord = targetOverride || words[targetIndex];
    if (widthBefore === undefined) {
      if (targetWord && targetWord.rowX !== undefined) {
        widthBefore = targetWord.rowX;
      } else {
        widthBefore = 0;
        for (let k = 0; k < targetIndex; k++) {
          const wk = words[k];
          widthBefore += wk.spanWidth !== undefined ? wk.spanWidth : (wk.width + (wk.gapAfter || 0));
        }
      }
    }
    const timeline = LyricsPlusRenderer._buildRowSweepTimeline(words, fadeWidth, lineStartTime, totalFadeDuration);
    return LyricsPlusRenderer._buildTargetMaskFrames(
      timeline,
      targetWord.width,
      targetWord.padding,
      widthBefore,
      fadeWidth,
      rtl,
      isBackground,
      gradientImage,
      sizeStr
    );
  }

  /**
   * Pre-observes lines and syllables across nearby lines using ResizeObserver.
   */
  _initMaskResizeObserver() {
    if (typeof ResizeObserver === "undefined") return;
    if (this._maskResizeObserver) {
      this._maskResizeObserver.disconnect();
      this._maskResizeObserver = null;
    }

    this._maskResizeObserver = new ResizeObserver((entries) => {
      const invalidatedLines = new Set();
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const el = entry.target;
        const newWidth = entry.contentRect ? entry.contentRect.width : 0;
        const newHeight = entry.contentRect ? entry.contentRect.height : 0;
        if (el._isMaskLine) {
          if (newWidth > 0 && newHeight > 0) {
            const oldW = el._roLineW;
            const oldH = el._roLineH;
            el._roLineW = newWidth;
            el._roLineH = newHeight;
            if (oldW !== undefined && (Math.abs(oldW - newWidth) > 0.5 || Math.abs(oldH - newHeight) > 0.5)) {
              el._maskPreMeasured = false;
              if (el._maskAnimator && !el._maskAnimator._filling) invalidatedLines.add(el);
            }
          }
          continue;
        }
        if (newWidth > 0) {
          const oldWidth = el._roContentWidth;
          el._roContentWidth = newWidth;
          el._roContentHeight = newHeight;
          if (oldWidth !== undefined && Math.abs(oldWidth - newWidth) > 0.5) {
            const owner = el._maskOwnerLine;
            if (owner) {
              owner._maskPreMeasured = false;
              if (owner._maskAnimator && !owner._maskAnimator._filling) {
                invalidatedLines.add(owner);
              }
            }
          }
        }
      }
      for (const line of invalidatedLines) {
        if (line._maskAnimator && !line._maskAnimator._filling) {
          line._maskAnimator.dispose();
        }
      }
      if (invalidatedLines.size > 0) {
        this._resyncActiveMasks(invalidatedLines);
      }
    });

    this._maskObservedLines = new Set();
  }

  _observeMaskLine(line) {
    const ro = this._maskResizeObserver;
    if (!ro || !line || line._isGap || line.classList.contains("lyrics-gap")) return;
    const set = this._maskObservedLines;
    if (set.has(line)) return;
    set.add(line);
    line._isMaskLine = true;
    ro.observe(line);
    let syllables = line._cachedSyllableElements;
    if (!syllables) {
      syllables = Array.from(line.querySelectorAll(".lyrics-syllable"));
      line._cachedSyllableElements = syllables;
    }
    for (let j = 0; j < syllables.length; j++) {
      const syl = syllables[j];
      syl._maskOwnerLine = line;
      ro.observe(syl);
      const chars = syl._cachedCharSpans;
      if (chars) {
        for (let c = 0; c < chars.length; c++) {
          chars[c]._maskOwnerLine = line;
          ro.observe(chars[c]);
        }
      }
    }
  }

  _unobserveMaskLine(line) {
    const ro = this._maskResizeObserver;
    this._maskObservedLines.delete(line);
    if (ro && line) ro.unobserve(line);
    const syllables = line._cachedSyllableElements;
    if (!ro || !syllables) return;
    for (let j = 0; j < syllables.length; j++) {
      const syl = syllables[j];
      ro.unobserve(syl);
      syl._maskOwnerLine = null;
      const chars = syl._cachedCharSpans;
      if (chars) {
        for (let c = 0; c < chars.length; c++) {
          const ch = chars[c];
          ro.unobserve(ch);
          ch._maskOwnerLine = null;
        }
      }
    }
  }

  _syncMaskObservation(centerIdx) {
    const lines = this.cachedLyricsLines;
    if (!this._maskResizeObserver || !lines || lines.length === 0) return;
    const lo = Math.max(0, centerIdx - 2);
    const hi = Math.min(lines.length - 1, centerIdx + 6);
    for (const line of this._maskObservedLines) {
      const i = line._idx;
      if (i === undefined || i < lo || i > hi) this._unobserveMaskLine(line);
    }
    for (let i = lo; i <= hi; i++) this._observeMaskLine(lines[i]);
  }

  _hasTrailingInterWordSpace(syl) {
    if (syl._hasInterWordSpace !== undefined) return syl._hasInterWordSpace;
    let wrap = syl.parentElement;
    if (wrap && wrap.classList.contains("lyrics-syllable-letters")) {
      if (syl.nextElementSibling) {
        syl._hasInterWordSpace = false;
        return false;
      }
      wrap = wrap.parentElement;
    }
    if (!wrap || !wrap.classList.contains("lyrics-syllable-wrap") || wrap.nextSibling) {
      syl._hasInterWordSpace = false;
      return false;
    }
    const wordEl = wrap.parentElement;
    const next = wordEl && wordEl.nextSibling;
    const hasSpace = !!(next && next.nodeType === 3 && LyricsPlusRenderer._WHITESPACE_ONLY_RE.test(next.data));
    syl._hasInterWordSpace = hasSpace;
    return hasSpace;
  }

  _getInterWordSpaceWidth(syl, cs) {
    if (!this._hasTrailingInterWordSpace(syl)) return 0;
    const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    let w = this._getTextWidth(" ", font);
    const letterSpacing = parseFloat(cs.letterSpacing) || 0;
    if (letterSpacing) w += letterSpacing;
    return w;
  }

  /**
   * Resolves and caches computed style metrics per track type (only 1 getComputedStyle call per track),
   * avoiding per-syllable and per-character getComputedStyle overhead.
   */
  _getTrackStyleMetrics(sampleEl, trackCacheKey) {
    let metrics = this._trackStyleCache.get(trackCacheKey);
    if (metrics) return metrics;

    const cs = window.getComputedStyle(sampleEl);
    const isHidden = cs.display === "none";
    const padLeft = parseFloat(cs.paddingLeft) || 0;
    const padRight = parseFloat(cs.paddingRight) || 0;
    const padTop = parseFloat(cs.paddingTop) || 0;
    const padBottom = parseFloat(cs.paddingBottom) || 0;
    const fontSize = parseFloat(cs.fontSize) || 24;
    const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const letterSpacing = parseFloat(cs.letterSpacing) || 0;
    const spaceWidth = this._getTextWidth(" ", font) + letterSpacing;
    const direction = cs.direction;
    const sweepGradientWidth = LyricsPlusRenderer._parseSweepGradientWidth(
      cs.getPropertyValue("--lyplus-sweep-gradient-width").trim(),
      fontSize
    );

    metrics = {
      isHidden,
      padLeft,
      padRight,
      padH: padLeft + padRight,
      padTop,
      padBottom,
      padV: padTop + padBottom,
      fontSize,
      font,
      letterSpacing,
      spaceWidth,
      direction,
      sweepGradientWidth,
    };
    this._trackStyleCache.set(trackCacheKey, metrics);
    return metrics;
  }

  /**
   * Pre-measures syllable and character layout geometry during the Clean Read Phase
   * before any DOM class or style mutations occur in the frame.
   */
  _preMeasureLineMask(lineElement) {
    if (!lineElement || lineElement._maskPreMeasured || lineElement._isGap || lineElement.classList.contains("lyrics-gap")) return;
    let syllables = lineElement._cachedSyllableElements;
    if (!syllables) {
      syllables = Array.from(lineElement.querySelectorAll(".lyrics-syllable"));
      lineElement._cachedSyllableElements = syllables;
    }
    if (!syllables || syllables.length === 0) return;

    const container = this._getContainer();
    const useBackgroundWipe = this._isBackgroundWipeEnabled(container);
    const isRomanMode = !!(container && (container.classList.contains("lyrics-romanized") || container.classList.contains("lyrics-both-modes")));
    const lineIsRtl = lineElement.classList.contains("rtl-text") ? "rtl" : "ltr";
    let measuredAny = false;

    for (let i = 0; i < syllables.length; i++) {
      const syl = syllables[i];
      if (syl.classList.contains("hidden")) continue;

      const containerEl = syl._vocalContainer || (
        syl._vocalContainer = syl.closest(".background-vocal-container, .lyrics-romanization-container, .main-vocal-container") || lineElement
      );
      const isBg = containerEl.classList.contains("background-vocal-container");
      const isRoman = containerEl.classList.contains("lyrics-romanization-container");
      const isTranslit = syl.classList.contains("transliteration");
      if (!isRomanMode && (isTranslit || isRoman)) continue;
      const trackTypeKey = `${isBg ? "bg" : (isRoman ? "rom" : "main")}:${isTranslit ? "t" : "m"}:${lineIsRtl}`;

      const tm = this._getTrackStyleMetrics(syl, trackTypeKey);
      if (tm.isHidden) continue;

      if (containerEl._roContainerWidth === undefined) {
        const contW = containerEl.clientWidth;
        if (contW > 0) containerEl._roContainerWidth = contW;
      }

      const cw = syl.clientWidth;
      const ch = syl.clientHeight;
      if (cw > 0) {
        measuredAny = true;
        const domWidth = cw - tm.padH;
        if (domWidth > 0) syl._roContentWidth = domWidth;
        const domHeight = ch - tm.padV;
        if (domHeight > 0) syl._roContentHeight = domHeight;
        syl._roOffsetTop = syl.offsetTop;
        syl._roOffsetLeft = syl.offsetLeft;
        const parentEl = syl.parentElement;
        if (parentEl && parentEl.classList.contains("lyrics-syllable-wrap")) {
          syl._roWrapWidth = Math.max(0, parentEl.clientWidth);
          syl._roGroupWidth = syl._roContentWidth;
        } else if (
          parentEl &&
          parentEl.classList.contains("lyrics-syllable-letters") &&
          parentEl.parentElement &&
          parentEl.parentElement.classList.contains("lyrics-syllable-wrap")
        ) {
          if (!syl.nextElementSibling) {
            syl._roWrapWidth = Math.max(0, parentEl.parentElement.clientWidth);
            syl._roGroupWidth = Math.max(0, parentEl.clientWidth);
          } else {
            syl._roWrapWidth = syl._roContentWidth;
            syl._roGroupWidth = syl._roContentWidth;
          }
        } else {
          syl._roWrapWidth = syl._roContentWidth;
          syl._roGroupWidth = syl._roContentWidth;
        }
      }

      if (useBackgroundWipe && syl._cachedCharSpans && syl._cachedCharSpans.length > 0) {
        const chars = syl._cachedCharSpans;
        const charTrackKey = `${trackTypeKey}:char`;
        const charTm = this._getTrackStyleMetrics(chars[0], charTrackKey);
        for (let c = 0; c < chars.length; c++) {
          const charSpan = chars[c];
          const ccw = charSpan.clientWidth;
          const cch = charSpan.clientHeight;
          if (ccw > 0) {
            const charDomW = ccw - charTm.padH;
            if (charDomW > 0) charSpan._roContentWidth = charDomW;
            const charDomH = cch - charTm.padV;
            if (charDomH > 0) charSpan._roContentHeight = charDomH;
          }
        }
      }
    }
    lineElement._maskPreMeasured = measuredAny;
  }

  /** Drops cached mask animators so they are re-measured on the next frame. */
  _resyncActiveMasks(filterSet = null) {
    const activeLines = this._tempActiveLines;
    if (!activeLines || activeLines.length === 0) return;

    const isWordByWord = !!(this.lyricsContainer && this.lyricsContainer.classList.contains("word-by-word-mode"));
    const currentTimeMs = this._getEffectiveLyricTimeMs() - (isWordByWord ? LyricsPlusRenderer._WORD_OFFSET_MS : 0);
    const isPlaying = this._isSongPlaying();
    const rate = this._getEffectivePlaybackRate();

    for (let i = 0; i < activeLines.length; i++) {
      const line = activeLines[i];
      if (!line || line._isGap || line.classList.contains("lyrics-gap") || line._maskFinished) continue;
      if (filterSet && !filterSet.has(line)) continue;

      const animator = this._getOrCreateLineMaskAnimator(line);
      if (!animator) continue;

      const lineStartTime = line._startTimeMs !== undefined
        ? line._startTimeMs
        : parseFloat(line.dataset.startTime) * 1000;
      const relativeTime = currentTimeMs - lineStartTime;
      if (relativeTime >= animator.totalFadeDuration) {
        animator.dispose();
        line._maskFinished = true;
      } else if (isPlaying) {
        animator.sync(relativeTime, true, rate);
      } else {
        animator.pause(relativeTime);
      }
    }
  }

  _invalidateMaskAnimators(clearDimensions = false) {
    this._trackStyleCache.clear();
    const lines = this.cachedLyricsLines;
    if (!lines) return;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (!l) continue;
      l._maskPreMeasured = false;
      if (l._maskAnimator) {
        const onFillDone = l._maskAnimator._filling ? l._maskAnimator._onFillDone : null;
        l._maskAnimator.dispose();
        if (onFillDone) onFillDone();
      }
      if (clearDimensions) {
        l._roLineW = undefined;
        l._roLineH = undefined;
        if (l._bgWrap) l._bgWrap._bgH = undefined;
        if (l._cachedSyllableElements) {
          const syls = l._cachedSyllableElements;
          for (let j = 0; j < syls.length; j++) {
            const s = syls[j];
            s._roContentWidth = undefined;
            s._roContentHeight = undefined;
            s._roOffsetTop = undefined;
            s._roOffsetLeft = undefined;
            s._roWrapWidth = undefined;
            s._roGroupWidth = undefined;
            if (s._vocalContainer) s._vocalContainer._roContainerWidth = undefined;
            if (s._cachedCharSpans) {
              for (let c = 0; c < s._cachedCharSpans.length; c++) {
                s._cachedCharSpans[c]._roContentWidth = undefined;
                s._cachedCharSpans[c]._roContentHeight = undefined;
              }
            }
          }
        }
      }
    }
    this._clearTextWidthCache();
  }

  /**
   * Builds and attaches WAAPI mask/background wipe animations for a line,
   * isolating wrapped visual rows using native browser layout coordinates.
   */
  _getOrCreateLineMaskAnimator(lineElement) {
    if (lineElement._maskAnimator) return lineElement._maskAnimator;
    if (lineElement._isGap || lineElement.classList.contains("lyrics-gap")) return null;

    let syllables = lineElement._cachedSyllableElements;
    if (!syllables) {
      syllables = Array.from(lineElement.querySelectorAll(".lyrics-syllable"));
      lineElement._cachedSyllableElements = syllables;
    }
    if (!syllables || syllables.length === 0) return null;

    if (!lineElement._maskPreMeasured) {
      this._preMeasureLineMask(lineElement);
    }

    const container = this._getContainer();
    const useBackgroundWipe = this._isBackgroundWipeEnabled(container);
    const isRomanMode = !!(container && (container.classList.contains("lyrics-romanized") || container.classList.contains("lyrics-both-modes")));
    const lineIsRtl = lineElement.classList.contains("rtl-text") ? "rtl" : "ltr";

    const lineStartTime = lineElement._startTimeMs !== undefined
      ? lineElement._startTimeMs
      : parseFloat(lineElement.dataset.startTime) * 1000;
    let lineEndTime = lineElement._endTimeMs !== undefined
      ? lineElement._endTimeMs
      : parseFloat(lineElement.dataset.endTime) * 1000;

    let mainSweepWidth = 0;
    const containers = [];
    const baseTracks = new Map();

    for (let i = 0; i < syllables.length; i++) {
      const syl = syllables[i];
      if (syl.classList.contains("hidden")) continue;

      const containerEl = syl._vocalContainer || (
        syl._vocalContainer = syl.closest(".background-vocal-container, .lyrics-romanization-container, .main-vocal-container") || lineElement
      );
      const isBg = containerEl.classList.contains("background-vocal-container");
      const isRoman = containerEl.classList.contains("lyrics-romanization-container");
      const isTranslit = syl.classList.contains("transliteration");
      if (!isRomanMode && (isTranslit || isRoman)) continue;

      let ci = containers.indexOf(containerEl);
      if (ci < 0) ci = containers.push(containerEl) - 1;
      const baseKey = (isTranslit ? "t" : "m") + ci;
      const trackTypeKey = `${isBg ? "bg" : (isRoman ? "rom" : "main")}:${isTranslit ? "t" : "m"}:${lineIsRtl}`;
      const tm = this._getTrackStyleMetrics(syl, trackTypeKey);
      if (tm.isHidden) continue;

      if (!isBg && !isRoman && !isTranslit && tm.sweepGradientWidth > mainSweepWidth) {
        mainSweepWidth = tm.sweepGradientWidth;
      }

      const text = syl._rawText ?? syl.textContent ?? "";
      const start = syl._startTimeMs !== undefined ? syl._startTimeMs : (parseFloat(syl.dataset.startTime) || 0);
      const dur = syl._durationMs !== undefined ? syl._durationMs : (parseFloat(syl.dataset.duration) || 0);
      const end = start + dur;
      if (end > lineEndTime) lineEndTime = end;

      let width = syl._roContentWidth;
      if (!width || width <= 0) {
        width = text ? this._getTextWidth(text, tm.font) : 1;
      }
      width = Math.max(1, width);
      const gapAfter = this._hasTrailingInterWordSpace(syl) ? tm.spaceWidth : 0;

      let height = syl._roContentHeight;
      if (!height || height <= 0) {
        height = tm.fontSize;
      }

      let baseList = baseTracks.get(baseKey);
      if (!baseList) {
        baseList = [];
        baseTracks.set(baseKey, baseList);
      }

      const sylDir = syl.classList.contains("rtl-text") ? "rtl" : tm.direction;
      const rowTop = syl._roOffsetTop !== undefined ? syl._roOffsetTop : syl.offsetTop;
      const rowLeft = syl._roOffsetLeft !== undefined ? syl._roOffsetLeft : syl.offsetLeft;
      const wrapWidth = syl._roWrapWidth !== undefined ? syl._roWrapWidth : width;
      const groupWidth = syl._roGroupWidth !== undefined ? syl._roGroupWidth : width;
      const isPronunciation = isTranslit || isRoman;
      const containerWidth = containerEl._roContainerWidth || 0;

      let sylCharLen = syl._sylCharLen;
      let isSplitScript = syl._isSplitScript;
      if (sylCharLen === undefined || isSplitScript === undefined) {
        const trimmed = text.trim();
        if (sylCharLen === undefined) {
          sylCharLen = LyricsPlusRenderer._countGraphemes(trimmed);
          syl._sylCharLen = sylCharLen;
        }
        if (isSplitScript === undefined) {
          isSplitScript = LyricsPlusRenderer._NEED_SPLIT_CHAR_RE.test(trimmed);
          syl._isSplitScript = isSplitScript;
        }
      }
      const wordCharLen = syl._wordCharLen !== undefined ? syl._wordCharLen : sylCharLen;
      const isSubSyllable = syl._isSubSyllable !== undefined
        ? syl._isSubSyllable
        : (!gapAfter && !isTranslit && !isRoman);
      const isStandaloneSyl = syl._isStandaloneSyl !== undefined
        ? syl._isStandaloneSyl
        : !isSubSyllable;
      const hasWiderWrap = isRomanMode && wrapWidth > groupWidth + 2;

      let charTargets = null;
      if (useBackgroundWipe && syl._cachedCharSpans && syl._cachedCharSpans.length > 0) {
        const chars = syl._cachedCharSpans;
        const charTrackKey = `${trackTypeKey}:char`;
        const charTm = this._getTrackStyleMetrics(chars[0], charTrackKey);
        charTargets = [];
        let charOffset = 0;
        for (let c = 0; c < chars.length; c++) {
          const charSpan = chars[c];
          const cText = charSpan._rawText ?? charSpan.textContent ?? "";
          let charWidth = charSpan._roContentWidth;
          if (!charWidth || charWidth <= 0) {
            charWidth = cText ? this._getTextWidth(cText, charTm.font) : 1;
          }
          charWidth = Math.max(1, charWidth);
          let charHeight = charSpan._roContentHeight;
          if (!charHeight || charHeight <= 0) {
            charHeight = charTm.fontSize || height;
          }
          charTargets.push({
            mainElement: charSpan,
            width: charWidth,
            height: charHeight,
            padding: charTm.padLeft,
            localOffset: charOffset,
            rtl: LyricsPlusRenderer._resolveWipeRtl(cText, sylDir),
          });
          charOffset += charWidth;
        }
      }

      let segments = null;
      const segSrc = syl._segments;
      if (segSrc && segSrc.length > 1) {
        const trimmed = text.trim();
        const full = this._getTextWidth(trimmed, tm.font);
        if (full > 0) {
          segments = [];
          let acc = "";
          let prevW = 0;
          for (let k = 0; k < segSrc.length; k++) {
            acc += segSrc[k].text;
            const w = k === segSrc.length - 1 ? full : Math.min(full, this._getTextWidth(acc.trim(), tm.font));
            segments.push({
              text: segSrc[k].text,
              startTime: segSrc[k].time,
              endTime: segSrc[k].time + segSrc[k].duration,
              frac: Math.max(0, w - prevW) / full,
            });
            prevW = Math.max(prevW, w);
          }
        }
      }

      baseList.push({
        word: text,
        startTime: start,
        endTime: end,
        mainElement: syl,
        width,
        wrapWidth,
        height,
        sweepWidth: tm.sweepGradientWidth,
        padding: tm.padLeft,
        gapAfter,
        segments,
        charTargets,
        rowTop,
        rowLeft,
        isSubSyllable,
        isStandaloneSyl,
        wordCharLen,
        sylCharLen,
        isSplitScript,
        hasWiderWrap,
        isPronunciation,
        containerWidth,
        rtl: LyricsPlusRenderer._resolveWipeRtl(text, sylDir),
      });
    }

    // Split each vocal container into wrapped visual rows using native browser offsetTop / offsetLeft
    const rowTracks = [];
    const rowTrackKeys = [];
    baseTracks.forEach((items, baseKey) => {
      const n = items.length;
      if (!n) return;
      let curRow = [items[0]];
      let curTop = items[0].rowTop;
      for (let i = 1; i < n; i++) {
        const prev = curRow[curRow.length - 1];
        const item = items[i];
        const minStep = Math.max(6, Math.min(prev.height, item.height) * 0.6);
        const verticalWrap = curTop !== undefined && item.rowTop !== undefined && Math.abs(item.rowTop - curTop) > minStep;
        const dirWrap = item.rtl !== prev.rtl;
        const horizontalWrap = !dirWrap && item.rowLeft !== undefined && prev.rowLeft !== undefined && (
          !item.rtl
            ? item.rowLeft < prev.rowLeft - 2
            : item.rowLeft > prev.rowLeft + 2
        );

        if (verticalWrap || dirWrap || horizontalWrap) {
          rowTracks.push(curRow);
          rowTrackKeys.push(baseKey);
          curRow = [item];
          curTop = item.rowTop;
        } else {
          curRow.push(item);
          if (curTop === undefined && item.rowTop !== undefined) {
            curTop = item.rowTop;
          }
        }
      }
      if (curRow.length) {
        rowTracks.push(curRow);
        rowTrackKeys.push(baseKey);
      }
    });

    // Compute native horizontal row positions (rowX) and span widths per wrapped row
    for (let r = 0; r < rowTracks.length; r++) {
      const row = rowTracks[r];
      const m = row.length;
      if (!m) continue;

      const row0 = row[0];
      const rowRtl = row0.rtl;
      const hasNativeCoords = row0.rowLeft !== undefined;
      const originEdge = hasNativeCoords
        ? (rowRtl ? row0.rowLeft + row0.padding + row0.width : row0.rowLeft + row0.padding)
        : 0;

      let fallbackX = 0;
      for (let i = 0; i < m; i++) {
        const w = row[i];
        let rx = fallbackX;
        if (hasNativeCoords && w.rowLeft !== undefined && w.rtl === rowRtl) {
          const edge = rowRtl
            ? w.rowLeft + w.padding + w.width
            : w.rowLeft + w.padding;
          const nativeX = rowRtl ? originEdge - edge : edge - originEdge;
          if (i === 0 || nativeX >= fallbackX - 2) {
            rx = Math.max(0, nativeX);
          }
        }
        w.rowX = rx;
        const baseAdvance = (w.hasWiderWrap && !w.isSubSyllable ? Math.max(w.width, w.wrapWidth) : w.width) + (w.gapAfter || 0);
        fallbackX = rx + baseAdvance;
      }

      for (let i = 0; i < m; i++) {
        const w = row[i];
        if (i < m - 1) {
          const nextW = row[i + 1];
          const nativeSpan = nextW.rowX - w.rowX;
          w.spanWidth = Math.max(w.width, nativeSpan);
        } else {
          w.spanWidth = w.width;
        }
      }

      const lastWord = row[m - 1];
      if (lastWord && lastWord.isSplitScript && !lastWord.isPronunciation) {
        const tailEnd = lastWord.endTime + 500;
        if (tailEnd > lineEndTime) lineEndTime = tailEnd;
      }
    }

    const totalFadeDuration = Math.max(1, lineEndTime - lineStartTime);
    lineElement._maskTotalFadeDuration = totalFadeDuration;

    const animations = [];
    const boundsMs = []; // [loMs, hiMs] per animation in milliseconds

    const springCfg = this._springConfigCache || (this._springConfigCache = this._resolveSpringConfig());
    for (let r = 0; r < rowTracks.length; r++) {
      const words = rowTracks[r];
      if (!words.length) continue;
      const fadeWidth = mainSweepWidth > 0 ? mainSweepWidth : (words[0].sweepWidth || words[0].height * 0.88);
      const rowContainerWidth = words[0].containerWidth || 0;
      let nextRowSnapMs = Infinity;
      if (r + 1 < rowTracks.length && rowTrackKeys[r + 1] === rowTrackKeys[r]) {
        const nextRowFirst = rowTracks[r + 1][0];
        if (nextRowFirst && (nextRowFirst.isPronunciation || !nextRowFirst.isSplitScript)) {
          nextRowSnapMs = nextRowFirst.startTime;
        }
      }
      let rowTimeline = LyricsPlusRenderer._buildRowSweepTimeline(
        words,
        fadeWidth,
        lineStartTime,
        totalFadeDuration,
        rowContainerWidth,
        nextRowSnapMs
      );
      if (springCfg.sweepEnabled) {
        rowTimeline = LyricsPlusRenderer._applySpringToRowTimeline(
          rowTimeline,
          totalFadeDuration,
          springCfg.sweepZeta,
          springCfg.sweepResponse
        );
      }

      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const widthBefore = w.rowX;

        if (w.charTargets && w.charTargets.length > 0) {
          for (let c = 0; c < w.charTargets.length; c++) {
            const ct = w.charTargets[c];
            const el = ct.mainElement;
            const totalCharWidth = ct.width + ct.padding * 2;
            const [gradientImage, totalAspect] = LyricsPlusRenderer._generateFadeGradient(
              fadeWidth / totalCharWidth,
              ct.rtl ? "to left" : "to right",
              useBackgroundWipe
            );
            const sizeStr = `${(totalAspect * 100).toFixed(3)}% 100%`;
            const frames = LyricsPlusRenderer._buildTargetMaskFrames(
              rowTimeline,
              ct.width,
              ct.padding,
              widthBefore + ct.localOffset,
              fadeWidth,
              ct.rtl,
              useBackgroundWipe,
              gradientImage,
              sizeStr
            );

            try {
              const anim = el.animate(frames, { duration: totalFadeDuration, fill: "both" });
              anim.pause();
              animations.push(anim);
              const win = LyricsPlusRenderer._maskStaticWindow(frames);
              boundsMs.push(win[0] * totalFadeDuration, win[1] * totalFadeDuration);
            } catch (err) {
              console.warn("LYPLUS: WAAPI animation creation error:", err);
            }
          }
        } else {
          const el = w.mainElement;
          const totalWordWidth = w.width + w.padding * 2;
          const [gradientImage, totalAspect] = LyricsPlusRenderer._generateFadeGradient(
            fadeWidth / totalWordWidth,
            w.rtl ? "to left" : "to right",
            useBackgroundWipe
          );
          const sizeStr = `${(totalAspect * 100).toFixed(3)}% 100%`;
          const frames = LyricsPlusRenderer._buildTargetMaskFrames(
            rowTimeline,
            w.width,
            w.padding,
            widthBefore,
            fadeWidth,
            w.rtl,
            useBackgroundWipe,
            gradientImage,
            sizeStr
          );

          try {
            const anim = el.animate(frames, { duration: totalFadeDuration, fill: "both" });
            anim.pause();
            animations.push(anim);
            const win = LyricsPlusRenderer._maskStaticWindow(frames);
            boundsMs.push(win[0] * totalFadeDuration, win[1] * totalFadeDuration);
          } catch (err) {
            console.warn("LYPLUS: WAAPI animation creation error:", err);
          }
        }
      }
    }

    if (this._maskResizeObserver && !this._maskObservedLines.has(lineElement)) {
      this._observeMaskLine(lineElement);
    }

    const animator = {
      animations,
      totalFadeDuration,
      _lastT: -1,
      _playing: false,
      _rate: 1,
      _fillTimer: null,
      _filling: false,
      getCurrentTime() {
        if (this._playing && animations.length > 0) {
          for (let idx = 0; idx < animations.length; idx++) {
            const anim = animations[idx];
            if (anim.playState === "running") {
              const ct = Number(anim.currentTime);
              if (Number.isFinite(ct)) {
                this._lastT = Math.min(totalFadeDuration, Math.max(0, ct));
                break;
              }
            }
          }
        }
        return this._lastT;
      },
      sync(relativeTime, isPlaying = true, playbackRate = 1) {
        if (this._filling) this.cancelFill();
        const rate = playbackRate > 0 ? playbackRate : 1;
        if (!isPlaying || relativeTime < 0) {
          const clamped = Math.min(totalFadeDuration, Math.max(0, relativeTime));
          if (this._playing) {
            this._playing = false;
            const len = animations.length;
            for (let idx = 0; idx < len; idx++) {
              animations[idx].pause();
              animations[idx].currentTime = clamped;
            }
            this._lastT = clamped;
            return;
          }
          this.setCurrentTime(clamped);
          return;
        }
        const t = Math.min(totalFadeDuration, Math.max(0, relativeTime));
        const len = animations.length;
        const rateChanged = this._rate !== rate;
        this._rate = rate;
        if (!this._playing) {
          this._playing = true;
          this._lastT = t;
          for (let idx = 0; idx < len; idx++) {
            const anim = animations[idx];
            if (anim.playbackRate !== rate) anim.playbackRate = rate;
            const hiMs = boundsMs[idx * 2 + 1];
            if (t >= hiMs) {
              anim.pause();
              anim.currentTime = totalFadeDuration;
            } else {
              anim.currentTime = t;
              anim.play();
            }
          }
          return;
        }
        this._lastT = t;
        for (let idx = 0; idx < len; idx++) {
          const anim = animations[idx];
          if (rateChanged && anim.playbackRate !== rate) {
            anim.playbackRate = rate;
          }
          const hiMs = boundsMs[idx * 2 + 1];
          if (t >= hiMs) {
            if (anim.playState === "running") {
              anim.pause();
              anim.currentTime = totalFadeDuration;
            }
            continue;
          }
          const cur = Number(anim.currentTime);
          if (anim.playState !== "running") {
            anim.currentTime = t;
            anim.play();
          } else if (!Number.isFinite(cur) || Math.abs(cur - t) > 16) {
            anim.currentTime = t;
          }
        }
      },
      pause(relativeTime) {
        if (this._filling) return;
        const clamped = relativeTime !== undefined
          ? Math.min(totalFadeDuration, Math.max(0, relativeTime))
          : this.getCurrentTime();
        this._playing = false;
        this._lastT = Math.max(0, clamped);
        for (let idx = 0; idx < animations.length; idx++) {
          animations[idx].pause();
          if (clamped >= 0) animations[idx].currentTime = clamped;
        }
      },
      setCurrentTime(relativeTime) {
        if (this._filling) this.cancelFill();
        if (this._playing) {
          this._playing = false;
          for (let idx = 0; idx < animations.length; idx++) {
            animations[idx].pause();
          }
        }
        const t = Math.min(totalFadeDuration, Math.max(0, relativeTime));
        if (t === this._lastT) return;
        const prev = this._lastT;
        this._lastT = t;
        const len = animations.length;
        if (prev < 0) {
          for (let idx = 0; idx < len; idx++) animations[idx].currentTime = t;
          return;
        }
        for (let idx = 0; idx < len; idx++) {
          const loMs = boundsMs[idx * 2];
          const hiMs = boundsMs[idx * 2 + 1];
          if (t < loMs && prev < loMs) continue;
          if (t > hiMs && prev > hiMs) continue;
          animations[idx].currentTime = t;
        }
      },
      cancelFill() {
        if (this._fillTimer) {
          clearTimeout(this._fillTimer);
          this._fillTimer = null;
        }
        this._onFillDone = null;
        if (this._filling || this._playing) {
          this._filling = false;
          this._playing = false;
          for (let idx = 0; idx < animations.length; idx++) {
            const anim = animations[idx];
            anim.pause();
            anim.playbackRate = 1;
          }
          this._lastT = -1;
        }
      },
      fillToEnd(durationMs = 250, onDone) {
        if (this._fillTimer) {
          clearTimeout(this._fillTimer);
          this._fillTimer = null;
        }
        const liveT = this.getCurrentTime();
        this._playing = false;
        const startT = Math.max(0, Math.min(totalFadeDuration, liveT));
        const remaining = totalFadeDuration - startT;
        if (!(remaining > 1) || !(durationMs > 0) || animations.length === 0) {
          this.dispose();
          if (onDone) onDone();
          return;
        }
        this._filling = true;
        this._onFillDone = onDone || null;
        const rate = remaining / durationMs;
        for (let idx = 0; idx < animations.length; idx++) {
          const anim = animations[idx];
          const hiMs = boundsMs[idx * 2 + 1];
          if (startT >= hiMs) {
            anim.pause();
            anim.currentTime = totalFadeDuration;
          } else {
            anim.currentTime = startT;
            anim.playbackRate = rate;
            anim.play();
          }
        }
        this._fillTimer = setTimeout(() => {
          this._fillTimer = null;
          this._filling = false;
          this._onFillDone = null;
          this.dispose();
          if (onDone) onDone();
        }, durationMs);
      },
      dispose() {
        if (this._fillTimer) {
          clearTimeout(this._fillTimer);
          this._fillTimer = null;
        }
        this._filling = false;
        this._onFillDone = null;
        for (let idx = 0; idx < animations.length; idx++) {
          animations[idx].cancel();
        }
        animations.length = 0;
        lineElement._maskAnimator = null;
      },
    };

    lineElement._maskAnimator = animator;
    return animator;
  }

  /**
   * Apple Music Android 6.5.3 (A.j0) syllable lift spring:
   * dampingRatio = 0.93, stiffness = 25 (omega0 = 5 rad/s, omegaD = 5 * sqrt(1 - 0.93^2)).
   */
  static _springProgress(time) {
    if (time <= 0) return 0;
    const zeta = 0.93;
    const omega0 = 5.0; // sqrt(stiffness = 25)
    const omegaD = omega0 * Math.sqrt(1 - zeta * zeta);
    const decay = Math.exp(-zeta * omega0 * time);
    const p = 1 - decay * (Math.cos(omegaD * time) + (zeta * omega0 / omegaD) * Math.sin(omegaD * time));
    return Math.min(1, Math.max(0, p));
  }

  /**
   * Exact cubic-bezier(0.25, 0.1, 0.25, 1.0) evaluator matching Apple Music Android A.f38940i0.
   */
  static _amEmphasisEase(x) {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    // Bezier X(u) for x1=0.25, x2=0.25 -> 3*(1-u)^2*u*0.25 + 3*(1-u)*u^2*0.25 + u^3
    let u = x;
    for (let i = 0; i < 5; i++) {
      const inv = 1 - u;
      const bx = 0.75 * inv * inv * u + 0.75 * inv * u * u + u * u * u;
      const dx = 0.75 * inv * inv + 1.5 * inv * u * (0.25 - 0.25) + 3 * u * u - 1.5 * u * u + 0.75 * (1 - 2 * u) * u;
      // Exact derivative of bx = 0.75*u - 0.75*u^2 + u^3 -> 0.75 - 1.5*u + 3*u^2
      const d = 0.75 - 1.5 * u + 3 * u * u;
      if (Math.abs(d) < 1e-6) break;
      u = Math.min(1, Math.max(0, u - (bx - x) / d));
    }
    // Bezier Y(u) for y1=0.1, y2=1.0 -> 0.3*(1-u)^2*u + 3*(1-u)*u^2 + u^3
    const inv = 1 - u;
    return 0.3 * inv * inv * u + 3 * inv * u * u + u * u * u;
  }

  /**
   * Apple Music Android 6.5.3 (A.a0) emphasis parameters:
   * - phaseDur = min(3.0s, duration)
   * - delay    = min(0.4 * duration / count, 0.4s)   (starts at 0 for char 0!)
   * - hold     = (2 * duration) / count
   * - maxScale = lerp(1.0, 1.14, clamp(duration, 1.0, 2.0) - 1.0)
   * - glow     = (127.5 / 255) * peakEnvelope        (~0.50 max white shadow alpha)
   */
  static _getEmphasisParams(duration, count) {
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    const rawDur = Math.max(0.001, duration);
    const phaseDur = Math.min(3.0, rawDur);
    const delay = Math.min((0.4 * rawDur) / count, 0.4);
    const hold = (2 * rawDur) / count;
    const scaleT = clamp(rawDur, 1.0, 2.0) - 1.0;
    const maxScale = 1.0 + 0.14 * scaleT;
    const peakEnvelope = LyricsPlusRenderer._amEmphasisEase(Math.min(1, hold / phaseDur));
    const glow = 0.5 * peakEnvelope;
    const spanDuration = hold + phaseDur;
    const wordSpanDuration = (count - 1) * delay + spanDuration;
    return { delay, hold, phaseDur, response: phaseDur, maxScale, peakEnvelope, glow, spanDuration, wordSpanDuration };
  }

  /**
   * Pre-bakes synchronized per-character keyframes across the full word timeline,
   * reproducing Apple Music Android's A.a0 rise/cancel-into-fall curve, C3439h scale,
   * and TimeAnimator outward horizontal width compensation (translateX) with zero runtime RAF cost.
   */
  static _buildEmphasisWordFrames(duration, charWidthsEm, elevationNum = -0.059, elevationUnit = "em") {
    const count = charWidthsEm.length;
    const isFirefox = LyricsPlusRenderer._isFirefox;
    const extraRotate = isFirefox ? " rotate(0.0001deg)" : "";
    const { delay, hold, phaseDur, maxScale, peakEnvelope, spanDuration, wordSpanDuration } =
      LyricsPlusRenderer._getEmphasisParams(duration, count);

    const N = 60;
    const transformFrames = Array.from({ length: count }, () => new Array(N + 1));
    const glowFrames = Array.from({ length: count }, () => new Array(N + 1));
    const mid = count % 2 === 0 ? (count / 2) - 0.5 : Math.floor(count / 2);
    const ceilIdx = Math.ceil(mid) === mid ? mid + 1 : Math.ceil(mid);
    const floorIdx = Math.floor(mid) === mid ? mid - 1 : Math.floor(mid);
    const envs = new Array(count);
    const halfExpand = new Array(count);
    const scales = new Array(count);
    const tx = new Array(count);

    for (let step = 0; step <= N; step++) {
      const offset = step / N;
      const wordT = wordSpanDuration * offset;

      for (let j = 0; j < count; j++) {
        const localT = wordT - j * delay;
        let env = 0;
        if (localT > 0 && localT < spanDuration && step < N) {
          if (localT <= hold) {
            env = LyricsPlusRenderer._amEmphasisEase(localT / phaseDur);
          } else {
            env = peakEnvelope * (1 - LyricsPlusRenderer._amEmphasisEase((localT - hold) / phaseDur));
          }
        }
        envs[j] = env;
        const sc = 1 + (maxScale - 1) * env;
        scales[j] = sc;
        // C3439h.java line 42: ((scale - 1) * charWidth) / 2
        halfExpand[j] = ((sc - 1) * charWidthsEm[j]) * 0.5;
        tx[j] = 0;
      }

      if (count > 1) {
        // A.java lines 2312-2351: accumulate outward to the left of center
        for (let j = floorIdx; j >= 0; j--) {
          let shift = halfExpand[j];
          const next = j + 1;
          if (next <= mid) shift += halfExpand[next];
          if (next < mid) shift += Math.abs(tx[next]);
          tx[j] = -shift * 0.5;
        }
        // A.java lines 2353-2383: accumulate outward to the right of center
        for (let j = ceilIdx; j < count; j++) {
          let shift = halfExpand[j];
          const prev = j - 1;
          if (prev >= mid) shift += halfExpand[prev];
          if (prev > mid) shift += Math.abs(tx[prev]);
          tx[j] = shift * 0.5;
        }
      }

      for (let j = 0; j < count; j++) {
        const localT = wordT - j * delay;
        const rise = step === N ? 1 : LyricsPlusRenderer._springProgress(localT);
        const y = elevationNum * rise;
        transformFrames[j][step] = {
          offset,
          transform: `translate3d(${tx[j].toFixed(4)}em, ${y.toFixed(4)}${elevationUnit}, 1px) scale(${scales[j].toFixed(4)})${extraRotate}`,
        };
        // C3439h.java line 39: glow alpha tracks the exact same rise/cancel-into-fall envelope as scale
        glowFrames[j][step] = {
          offset,
          opacity: Number(envs[j].toFixed(4)),
        };
      }
    }

    return { transformFrames, glowFrames };
  }

  _prepareEmphasis(wordSpan, durationMs) {
    const chars = wordSpan._cachedChars;
    if (!chars || chars.length === 0) return;
    const duration = Math.max(0.001, durationMs / 1000);
    const count = chars.length;
    const { delay, phaseDur, glow, wordSpanDuration } =
      LyricsPlusRenderer._getEmphasisParams(duration, count);
    const { num: elevationNum, unit: elevationUnit } = this._getElevationConfig();
    const charWidthsEm = chars.map((s) => (s._charWidthEm > 0 ? s._charWidthEm : 0.6));
    const { transformFrames, glowFrames } =
      LyricsPlusRenderer._buildEmphasisWordFrames(duration, charWidthsEm, elevationNum, elevationUnit);

    for (let i = 0; i < count; i++) {
      const span = chars[i];
      const charDelayMs = i * delay * 1000;
      span._emphasisFrames = transformFrames[i];
      span._emphasisGlowFrames = glow > 0 ? glowFrames[i] : null;
      span._emphasisTiming = {
        duration: wordSpanDuration * 1000,
        delay: 0,
        fill: "both",
        easing: "linear",
      };
      span._emphasisEnd = wordSpanDuration * 1000;
      span._emphasisStartDelay = charDelayMs;
      span._emphasisElevationNum = elevationNum;
      span._emphasisElevationUnit = elevationUnit;
      span._emphasisGlow = glow > 0;
      span._emphasisResponse = phaseDur;
      span._isEmphasisActive = false;
      if (glow > 0) {
        span.setAttribute("data-glyph", span._rawText ?? span.textContent ?? "");
        span.setAttribute("data-glow", "");
      }
    }
  }

  _clearEmphasis(chars) {
    if (!chars) return;
    for (let i = 0; i < chars.length; i++) {
      const span = chars[i];
      if (span._emphasis) {
        span._emphasis.animation.cancel();
        if (span._emphasis.glowAnimation) span._emphasis.glowAnimation.cancel();
        span._emphasis = null;
      }
      if (span._emphasisFall) {
        span._emphasisFall.cancel();
        span._emphasisFall = null;
      }
      if (span._isEmphasisActive) {
        span.classList.remove("emphasis-active");
        span._isEmphasisActive = false;
      }
    }
  }

  _triggerGrowable(syllable, currentTime) {
    const wordElement = syllable.parentElement?.parentElement;
    const chars = wordElement?._cachedChars;
    const isGrowable = (syllable._isGrowable !== undefined)
      ? syllable._isGrowable
      : (wordElement ? wordElement.classList.contains("growable") : false);
    const isFirstSyllable = syllable._syllableIdx !== undefined
      ? syllable._syllableIdx === 0
      : syllable.dataset.syllableIndex === "0";
    if (!isGrowable || !isFirstSyllable || !chars || chars.length === 0) return;

    const startMs = wordElement._wordStartMs ?? syllable._startTimeMs;
    const elapsed = currentTime - startMs;
    if (elapsed < 0) return;

    syllable._emphasisCleanupToken = null;

    for (let i = 0; i < chars.length; i++) {
      const span = chars[i];
      if (!span._emphasisFrames) continue;
      if (span._emphasis) {
        span._emphasis.animation.cancel();
        if (span._emphasis.glowAnimation) span._emphasis.glowAnimation.cancel();
      }
      if (span._emphasisFall) { span._emphasisFall.cancel(); span._emphasisFall = null; }

      if (!span._isEmphasisActive) {
        span.classList.add("emphasis-active");
        span._isEmphasisActive = true;
      }

      const animation = span.animate(span._emphasisFrames, span._emphasisTiming);
      const isPlaying = this._isSongPlaying();
      const rate = this._getEffectivePlaybackRate();
      const clampedT = Math.min(elapsed, span._emphasisEnd);
      if (rate !== 1) animation.playbackRate = rate;
      animation.currentTime = clampedT;
      if (!isPlaying) animation.pause();

      let glowAnimation = null;
      if (span._emphasisGlowFrames) {
        try {
          glowAnimation = span.animate(span._emphasisGlowFrames, {
            ...span._emphasisTiming,
            pseudoElement: "::after",
          });
          if (rate !== 1) glowAnimation.playbackRate = rate;
          glowAnimation.currentTime = clampedT;
          if (!isPlaying) glowAnimation.pause();
        } catch (_) {
          glowAnimation = null;
        }
      }
      span._emphasis = { animation, glowAnimation, end: span._emphasisEnd, startMs };
    }
  }

  _isEmphasisRunning(chars) {
    if (!chars) return false;
    for (let i = 0; i < chars.length; i++) {
      const e = chars[i]._emphasis;
      if (!e) continue;
      const t = Number(e.animation.currentTime);
      if (e.animation.playState !== "finished" && t < e.end) return true;
    }
    return false;
  }

  static _getSpringFallFrames(elevationNum = -0.059, elevationUnit = "em") {
    const key = `${elevationNum}|${elevationUnit}|${LyricsPlusRenderer._isFirefox ? 1 : 0}`;
    if (!LyricsPlusRenderer._springFallFramesCache) {
      LyricsPlusRenderer._springFallFramesCache = new Map();
    }
    const cached = LyricsPlusRenderer._springFallFramesCache.get(key);
    if (cached) return cached;

    const extraRotate = LyricsPlusRenderer._isFirefox ? " rotate(0.0001deg)" : "";
    const N = 40;
    const durSec = 1.4; // Matches --lyplus-spring-elevation-duration (1400ms)
    const frames = new Array(N + 1);
    for (let i = 0; i <= N; i++) {
      const f = i / N;
      const progress = i === N ? 1 : LyricsPlusRenderer._springProgress(f * durSec);
      const y = elevationNum * (1 - progress);
      frames[i] = {
        offset: f,
        transform: `translate3d(0, ${y.toFixed(4)}${elevationUnit}, 1px)${extraRotate}`,
      };
    }
    LyricsPlusRenderer._springFallFramesCache.set(key, frames);
    return frames;
  }

  _startFinishedEmphasisFall(chars) {
    if (!chars) return;
    for (let i = 0; i < chars.length; i++) {
      const span = chars[i];
      const hadEmphasis = !!span._emphasis;
      if (span._emphasis) {
        span._emphasis.animation.cancel();
        if (span._emphasis.glowAnimation) span._emphasis.glowAnimation.cancel();
        span._emphasis = null;
      }
      if (span._emphasisFall) {
        span._emphasisFall.cancel();
        span._emphasisFall = null;
      }
      if (span._isEmphasisActive) {
        span.classList.remove("emphasis-active");
        span._isEmphasisActive = false;
      }
      if (!hadEmphasis) continue;

      const elevationNum = span._emphasisElevationNum ?? -0.059;
      const elevationUnit = span._emphasisElevationUnit || "em";
      const frames = LyricsPlusRenderer._getSpringFallFrames(elevationNum, elevationUnit);
      const fallAnim = span.animate(frames, {
        duration: 1400,
        easing: "linear",
        fill: "none",
      });
      fallAnim.onfinish = () => {
        if (span._emphasisFall === fallAnim) span._emphasisFall = null;
      };
      span._emphasisFall = fallAnim;
    }
  }

  _deferEmphasisCleanup(syllable, chars) {
    const token = {};
    syllable._emphasisCleanupToken = token;
    const pending = [];
    for (let i = 0; i < chars.length; i++) {
      const span = chars[i];
      const e = span._emphasis;
      if (!e) continue;
      if (e.animation.playState !== "finished") {
        pending.push(e.animation.finished);
      }
      const fallAnim = this._startEmphasisFall(span);
      if (fallAnim) pending.push(fallAnim.finished);
    }
    if (pending.length === 0) {
      syllable._emphasisCleanupToken = null;
      this._clearEmphasis(chars);
      return;
    }
    Promise.allSettled(pending).then(() => {
      if (syllable._emphasisCleanupToken !== token) return;
      syllable._emphasisCleanupToken = null;
      this._finishDeferredEmphasis(syllable, chars);
    });
  }

  _startEmphasisFall(span) {
    const e = span._emphasis;
    if (!e) return null;
    if (span._emphasisFall) {
      span._emphasisFall.cancel();
      span._emphasisFall = null;
    }
    const cur = Number(e.animation.currentTime);
    const rate = e.animation.playbackRate || 1;
    const remaining = Math.max(0, e.end - (Number.isFinite(cur) ? cur : e.end));
    const remainingWall = rate > 0 ? remaining / rate : remaining;
    const fallMs = 1400; // Exact match to normal word --lyplus-spring-elevation-duration
    const totalWallDur = Math.max(fallMs, remainingWall);

    const delay = span._emphasisStartDelay || 0;
    const elevationNum = span._emphasisElevationNum ?? -0.059;
    const elevationUnit = span._emphasisElevationUnit || "em";
    const fallAmount = -elevationNum;
    const N = 40;
    const frames = new Array(N + 1);
    for (let i = 0; i <= N; i++) {
      const f = i / N;
      const ms = totalWallDur * f;
      const animT = Math.min(e.end, (Number.isFinite(cur) ? cur : e.end) + ms * rate);
      const rise = animT >= e.end ? 1 : LyricsPlusRenderer._springProgress((animT - delay) / 1000);
      const fallProgress = ms >= fallMs ? 1 : LyricsPlusRenderer._springProgress(ms / 1000);
      frames[i] = {
        offset: f,
        translate: `0 ${(fallAmount * rise * fallProgress).toFixed(4)}${elevationUnit}`,
      };
    }
    const fallAnim = span.animate(frames, {
      duration: totalWallDur,
      easing: "linear",
      fill: "forwards",
    });
    span._emphasisFall = fallAnim;
    return fallAnim;
  }

  _finishDeferredEmphasis(syllable, chars) {
    this._clearEmphasis(chars);
  }

  _scheduleSyllableCleanup(syllable) {
    if (!this._cleanupSet) this._cleanupSet = new Set();
    syllable._cleanupPending = true;
    this._cleanupSet.add(syllable);
    if (!this._cleanupTimer) {
      this._cleanupTimer = setTimeout(() => {
        this._cleanupTimer = null;
        const set = this._cleanupSet;
        if (!set) return;
        for (const syl of set) {
          syl._cleanupPending = false;
          syl.classList.remove("highlight", "finished", "pre-highlight", "cleanup");
          syl._state = 0;
        }
        set.clear();
      }, 16);
    }
  }

  _syncEmphasis(wordElement, currentTime) {
    const chars = wordElement?._cachedChars;
    const first = chars?.[0];
    const entry = first?._emphasis;
    if (!entry) return;
    const elapsed = currentTime - entry.startMs;
    if (elapsed < 0) return;
    const isPlaying = this._isSongPlaying();
    const rate = this._getEffectivePlaybackRate();
    const targetT = Math.min(elapsed, entry.end);
    const curT = Number(entry.animation.currentTime);
    const shouldBeRunning = isPlaying && elapsed < entry.end;
    const isRunning = entry.animation.playState === "running";
    if (
      shouldBeRunning === isRunning &&
      entry.animation.playbackRate === rate &&
      Number.isFinite(curT) &&
      Math.abs(curT - targetT) <= 50
    ) {
      return;
    }

    for (let i = 0; i < chars.length; i++) {
      const span = chars[i];
      const e = span._emphasis;
      if (!e) continue;
      if (e.animation.playbackRate !== rate) e.animation.playbackRate = rate;
      e.animation.currentTime = targetT;
      if (shouldBeRunning) {
        if (e.animation.playState !== "running") e.animation.play();
      } else if (e.animation.playState === "running") {
        e.animation.pause();
      }
      if (e.glowAnimation) {
        if (e.glowAnimation.playbackRate !== rate) e.glowAnimation.playbackRate = rate;
        e.glowAnimation.currentTime = targetT;
        if (shouldBeRunning) {
          if (e.glowAnimation.playState !== "running") e.glowAnimation.play();
        } else if (e.glowAnimation.playState === "running") {
          e.glowAnimation.pause();
        }
      }
    }
  }

  _updateSyllables(currentTime, activeLines) {
    if (!activeLines || activeLines.length === 0) return;

    const isWordByWord = !!(this.lyricsContainer && this.lyricsContainer.classList.contains("word-by-word-mode"));
    if (isWordByWord) {
      currentTime -= LyricsPlusRenderer._WORD_OFFSET_MS;
    }

    const activeLinesLength = activeLines.length;

    // Pre-ensure all active lines have their mask animators created before mutating syllable classes
    for (let i = 0; i < activeLinesLength; i++) {
      const parentLine = activeLines[i];
      if (!parentLine) continue;
      const isGapLine = parentLine._isGap || parentLine.classList.contains("lyrics-gap");
      const lineStartTime = parentLine._startTimeMs !== undefined
        ? parentLine._startTimeMs
        : parseFloat(parentLine.dataset.startTime) * 1000;
      const relativeTime = currentTime - lineStartTime;
      const fadeDur = parentLine._maskTotalFadeDuration || (parentLine._endTimeMs - lineStartTime);
      if (parentLine._maskFinished && relativeTime < fadeDur) {
        parentLine._maskFinished = false;
      }
      if (!isGapLine && !parentLine._maskFinished && !parentLine._maskAnimator) {
        this._getOrCreateLineMaskAnimator(parentLine);
      }
    }

    for (let i = 0; i < activeLinesLength; i++) {
      const parentLine = activeLines[i];
      if (!parentLine) continue;

      let syllables = parentLine._cachedSyllableElements;
      if (!syllables) {
        syllables = Array.from(parentLine.querySelectorAll(".lyrics-syllable"));
        parentLine._cachedSyllableElements = syllables;
      }
      const syllablesLength = syllables.length;

      // 1. Advance the continuous WAAPI mask gradient
      const lineStartTime = parentLine._startTimeMs !== undefined
        ? parentLine._startTimeMs
        : parseFloat(parentLine.dataset.startTime) * 1000;
      const relativeTime = currentTime - lineStartTime;
      const animator = parentLine._maskAnimator;
      if (animator) {
        if (relativeTime >= animator.totalFadeDuration) {
          animator.dispose();
          parentLine._maskFinished = true;
          for (let j = 0; j < syllablesLength; j++) {
            const syl = syllables[j];
            if (syl._state !== 3) {
              syl.classList.remove("pre-highlight");
              syl.classList.add("highlight", "finished");
              syl._state = 3;
            }
          }
        } else {
          animator.sync(relativeTime, this._isSongPlaying(), this._getEffectivePlaybackRate());
        }
      }

      // 2. Drive syllable state and growable bounce animations
      for (let j = 0; j < syllablesLength; j++) {
        const syllable = syllables[j];
        const startTime = syllable._startTimeMs;
        if (startTime === undefined) continue;

        const _st = syllable._state || 0;
        const hasHighlight = (_st & 1) !== 0;
        const hasFinished = (_st & 2) !== 0;
        const endTime = syllable._endTimeMs;

        if (currentTime >= startTime && currentTime <= endTime) {
          if (!hasHighlight) {
            syllable.classList.add("highlight");
            syllable._state = (_st & ~4) | 1;
            if (!syllable._isGap) this._triggerGrowable(syllable, currentTime);
          }
          if (hasFinished) {
            syllable.classList.remove("finished");
            syllable._state &= ~2;
          }
          if (hasHighlight && syllable._isGrowable && syllable._syllableIdx === 0) {
            const wordEl = syllable.parentElement?.parentElement;
            if (wordEl?._cachedChars?.[0]?._emphasis) {
              this._syncEmphasis(wordEl, currentTime);
            } else {
              this._triggerGrowable(syllable, currentTime);
            }
          }
        } else if (currentTime > endTime) {
          if (!hasFinished) {
            if (!hasHighlight) {
              syllable.classList.add("highlight");
              syllable._state = (_st & ~4) | 1;
              if (!syllable._isGap) {
                this._triggerGrowable(syllable, currentTime);
              }
            }
            syllable.classList.add("finished");
            syllable._state |= 2;
          }
        } else if (hasHighlight || hasFinished) {
          this._resetSyllable(syllable, true);
        }
      }
    }
  }

  _resetSyllable(syllable, noFade = false, deferEmphasis = false) {
    if (!syllable) return;
    if (syllable._cleanupPending) {
      syllable._cleanupPending = false;
      this._cleanupSet?.delete(syllable);
    }

    const wasActive = (syllable._state & 3) !== 0;
    const hasChars = !!(syllable._cachedCharSpans && syllable._cachedCharSpans.length > 0);

    if (syllable._isGrowable) {
      if (syllable._syllableIdx === 0) {
        const chars = syllable.parentElement?.parentElement?._cachedChars;
        if (deferEmphasis && !noFade) {
          if (this._isEmphasisRunning(chars)) {
            this._deferEmphasisCleanup(syllable, chars);
          } else {
            syllable._emphasisCleanupToken = null;
            this._startFinishedEmphasisFall(chars);
          }
        } else {
          syllable._emphasisCleanupToken = null;
          this._clearEmphasis(chars);
        }
      }
    }

    // Growable elevation fall is driven directly from t=0 via WAAPI spring;
    // reset syllable classes immediately so color and elevation stay in sync with normal words.
    if (wasActive || syllable._state !== 0) {
      syllable.classList.remove("highlight", "finished", "pre-highlight", "cleanup");
      syllable._state = 0;
    }
  }

  _resetSyllables(line, noFade = false) {
    if (!line) return;
    const wasMaskFinished = !!line._maskFinished;
    line._maskFinished = false;
    let syllables = line._cachedSyllableElements;
    if (!syllables) {
      syllables = Array.from(line.getElementsByClassName("lyrics-syllable"));
      line._cachedSyllableElements = syllables;
    }
    const syllablesLength = syllables.length;

    const animator = line._maskAnimator;
    const curMaskT = animator ? animator.getCurrentTime() : -1;
    if (
      !noFade &&
      !wasMaskFinished &&
      animator &&
      curMaskT > 0 &&
      curMaskT < animator.totalFadeDuration
    ) {
      for (let i = 0; i < syllablesLength; i++) {
        const syl = syllables[i];
        if (!syl) continue;
        if (syl._cleanupPending) {
          syl._cleanupPending = false;
          this._cleanupSet?.delete(syl);
        }
        if (syl._state !== 3) {
          syl.classList.remove("pre-highlight", "cleanup");
          syl.classList.add("highlight", "finished");
          syl._state = 3;
        }
        if (syl._isGrowable && syl._syllableIdx === 0) {
          const chars = syl.parentElement?.parentElement?._cachedChars;
          if (this._isEmphasisRunning(chars)) {
            this._deferEmphasisCleanup(syl, chars);
          } else {
            syl._emphasisCleanupToken = null;
            this._startFinishedEmphasisFall(chars);
          }
        }
      }
      animator.fillToEnd(250, () => {
        if (line.classList.contains("active")) return;
        for (let i = 0; i < syllablesLength; i++) {
          const syl = syllables[i];
          if (!syl) continue;
          if (syl._state !== 0) {
            syl.classList.remove("highlight", "finished", "pre-highlight", "cleanup");
            syl._state = 0;
          }
        }
      });
      return;
    }

    if (animator) {
      animator.dispose();
    }

    for (let i = 0; i < syllablesLength; i++) {
      this._resetSyllable(syllables[i], noFade, true);
    }
  }

  _clampScrollTop(scroller, top) {
    const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    return Math.min(max, Math.max(0, top));
  }

  _getScrollPaddingTop() {
    if (this._scrollPaddingTopCache !== undefined) return this._scrollPaddingTopCache;

    const selectors = this.uiConfig.selectors;
    for (const selector of selectors) {
      const element = document.querySelector(selector);
      if (element) {
        const style = window.getComputedStyle(element);
        const paddingTopValue =
          style.getPropertyValue("--lyrics-scroll-padding-top") || "25%";
        const result = paddingTopValue.includes("%")
          ? (element.clientHeight || 0) *
          (parseFloat(paddingTopValue) / 100)
          : parseFloat(paddingTopValue) || 0;
        this._scrollPaddingTopCache = result;
        return result;
      }
    }
    const container = this.lyricsContainer?.parentElement;
    const result = container
      ? parseFloat(
        window
          .getComputedStyle(container)
          .getPropertyValue("scroll-padding-top")
      ) || 0
      : 0;
    this._scrollPaddingTopCache = result;
    return result;
  }

  _resolveSpringConfig() {
    const style = getComputedStyle(this.lyricsContainer);
    const readNum = (prop, fallback) => {
      const v = parseFloat(style.getPropertyValue(prop));
      return Number.isFinite(v) ? v : fallback;
    };
    return {
      enabled: style.getPropertyValue('--lyplus-spring-scroll').trim() !== 'false',
      zeta: readNum('--lyplus-spring-zeta', 0.78),
      settleRatio: readNum('--lyplus-spring-settle-ratio', 1.5),
      zetaRelax: readNum('--lyplus-spring-zeta-relax', 0.8),
      dynamicZeta: style.getPropertyValue('--lyplus-spring-dynamic').trim() !== 'false',
      zetaTight: readNum('--lyplus-spring-zeta-tight-gap', LyricsPlusRenderer._SPRING_ZETA_TIGHT_GAP),
      zetaWide: readNum('--lyplus-spring-zeta-wide-gap', LyricsPlusRenderer._SPRING_ZETA_WIDE_GAP),
      settleRatioRelax: readNum('--lyplus-spring-settle-ratio-relax', 1.5),
      sweepEnabled: style.getPropertyValue('--lyplus-spring-sweep').trim() === 'true',
      sweepZeta: readNum('--lyplus-spring-sweep-zeta', 1),
      sweepResponse: readNum('--lyplus-spring-sweep-response', 0.18)
    };
  }

  _invalidateSpringConfig() {
    this._springConfigCache = null;
  }

  _resolveElevationConfig() {
    const style = this.lyricsContainer ? getComputedStyle(this.lyricsContainer) : null;
    const raw = style ? style.getPropertyValue('--lyplus-lyrics-elevation').trim() : '';
    const fallbackVal = -0.059;
    const fallbackUnit = 'em';
    if (!raw) {
      return { num: fallbackVal, unit: fallbackUnit };
    }
    const num = parseFloat(raw);
    const unitMatch = raw.match(/[a-z%]+$/i);
    return {
      num: Number.isFinite(num) ? num : fallbackVal,
      unit: unitMatch ? unitMatch[0] : fallbackUnit,
    };
  }

  _getElevationConfig() {
    return this._elevationConfigCache || (this._elevationConfigCache = this._resolveElevationConfig());
  }

  _invalidateElevationConfig() {
    this._elevationConfigCache = null;
  }

  /**
   * Applies the new scroll position with a robust buffer logic.
   * Keeps scroll duration and easing in JS without mutating #lyrics-plus-container's inline style
   * attribute (which would force a 1,000+ element inherited custom property recalculation on every scroll).
   *
   * @param {number} newTranslateY - The target Y-axis translation value in pixels.
   * @param {boolean} forceScroll - If true, all animation delays are ignored for instant movement.
   * @param {number} duration - The duration of the scroll animation in milliseconds.
   * @param {object|null} snapshot - Pre-captured scroll geometry snapshot.
   */
  _animateScroll(newTranslateY, forceScroll = false, duration = 300, snapshot = null) {
    if (!this.lyricsContainer) return;
    const parent = snapshot?.scrollContainer || this.lyricsContainer.parentElement;
    if (!parent) return;

    if (!this._scrollAnimationState) {
      this._scrollAnimationState = {
        isAnimating: false,
        pendingUpdate: null
      };
      this._animatingLines = [];
    }

    const state = this._scrollAnimationState;

    const hasGapShifts = !!(this._pendingGapShifts && this._pendingGapShifts.length);
    if (state.isAnimating && !forceScroll && !hasGapShifts) {
      state.pendingUpdate = newTranslateY;
      return;
    }

    if (this._scrollUnlockTimeout) {
      clearTimeout(this._scrollUnlockTimeout);
      this._scrollUnlockTimeout = null;
    }

    if (this._scrollAnimationTimeout) {
      clearTimeout(this._scrollAnimationTimeout);
      this._scrollAnimationTimeout = null;
    }

    if (this.currentSettings && this.currentSettings.lightweight) {
      state.isAnimating = false;
      state.pendingUpdate = null;
      const animatingLines = this._animatingLines;
      for (let i = 0; i < animatingLines.length; i++) {
        const line = animatingLines[i];
        const a = line._scrollAnim;
        if (a) { a.cancel(); line._scrollAnim = null; }
        line._scrollDelay = 0;
      }
      animatingLines.length = 0;
      const targetTop = (snapshot && !snapshot.hidden)
        ? snapshot.targetTop
        : this._clampScrollTop(parent, -newTranslateY);
      this.currentScrollOffset = -targetTop;
      parent.scrollTo({ top: targetTop, behavior: 'smooth' });
      return;
    }

    const isRelaxMode = this.currentSettings && this.currentSettings.relaxScroll;
    duration = Math.min(450, duration > 0 ? duration : 300);
    duration = isRelaxMode ? duration * 1.5 : duration;

    const cfg = this._springConfigCache || (this._springConfigCache = this._resolveSpringConfig());
    const springEnabled = cfg.enabled;
    let zeta = isRelaxMode ? cfg.zetaRelax : cfg.zeta;
    const gapT = this._scrollGapT;
    if (cfg.dynamicZeta && gapT !== null && gapT !== undefined && !forceScroll) {
      zeta = cfg.zetaTight + (cfg.zetaWide - cfg.zetaTight) * gapT;
      if (isRelaxMode) zeta = Math.min(0.95, zeta + 0.05);
    }
    zeta = Math.round(Math.min(0.97, Math.max(0.3, zeta)) * 50) / 50;
    const settleTail = duration * (isRelaxMode ? cfg.settleRatioRelax : cfg.settleRatio);

    let easing, scrollDuration;
    if (springEnabled) {
      ({ easing, duration: scrollDuration } = LyricsPlusRenderer._getSpringEasing(duration, zeta, settleTail));
    } else {
      easing = null;
      scrollDuration = duration + settleTail;
    }
    const delayIncrement = duration * (isRelaxMode ? 0.05 : 0.1);

    // 1. Read all layout values FIRST (from snapshot if available, or clean DOM)
    let targetTop, prevOffset, clientHeight, referenceIndex, start, end;
    const len = this.cachedLyricsLines.length;

    if (snapshot && !snapshot.hidden) {
      targetTop = snapshot.targetTop;
      prevOffset = -snapshot.scrollTop;
      clientHeight = snapshot.clientHeight;
      referenceIndex = snapshot.referenceIndex;
      start = snapshot.start;
      end = snapshot.end;
    } else {
      targetTop = this._clampScrollTop(parent, -newTranslateY);
      prevOffset = -parent.scrollTop;
      clientHeight = parent.clientHeight;

      const referenceLine =
        this.currentPrimaryActiveLine ||
        this.lastPrimaryActiveLine ||
        this.cachedLyricsLines[0];
      referenceIndex = referenceLine ? this._lineIndex(referenceLine) : -1;

      if (referenceIndex !== -1) {
        let visMin = referenceIndex;
        let visMax = referenceIndex;
        if (this.visibleLineIds.size > 0 && this._lineById) {
          for (const id of this.visibleLineIds) {
            const vi = this._lineById.get(id)?._idx;
            if (vi !== undefined) {
              if (vi < visMin) visMin = vi;
              if (vi > visMax) visMax = vi;
            }
          }
        }
        start = Math.min(visMin, referenceIndex);
        const SCROLL_TAIL_MARGIN_PX = 200;
        const SCROLL_TAIL_MIN_LINES = 3;
        const linesArr = this.cachedLyricsLines;
        const deltaTmp = prevOffset - (-targetTop);
        const reachBottom = targetTop + clientHeight + Math.abs(deltaTmp) + SCROLL_TAIL_MARGIN_PX;
        end = Math.min(len, Math.max(visMax, referenceIndex) + 1);
        while (end < len && linesArr[end].offsetTop < reachBottom) end++;
        end = Math.min(len, end + SCROLL_TAIL_MIN_LINES);
      }
    }

    newTranslateY = -targetTop;
    const delta = prevOffset - newTranslateY;
    this.currentScrollOffset = newTranslateY;

    // 2. Store scroll timing in JS (avoids mutating #lyrics-plus-container's inline style attribute)
    this._lastScrollDurationMs = scrollDuration;
    this._appliedScrollEasing = easing;

    const animatingLines = this._animatingLines;
    const cancelPrev = () => {
      for (let i = 0; i < animatingLines.length; i++) {
        const line = animatingLines[i];
        const a = line._scrollAnim;
        if (a) { a.cancel(); line._scrollAnim = null; }
        line._scrollDelay = 0;
      }
      animatingLines.length = 0;
    };

    const gapShifts = this._pendingGapShifts;
    const gapShiftAt = (i) => {
      if (!gapShifts) return 0;
      let sh = 0;
      for (let g = 0; g < gapShifts.length; g++) if (i > gapShifts[g].idx) sh += gapShifts[g].shift;
      return sh;
    };

    const canAnimate = typeof Element.prototype.animate === 'function';
    const waapiEasing = easing || 'cubic-bezier(0.4, 0.1, 0, 1)';
    const FINAL_TRANSFORM = 'translateY(0px) translateZ(1px)';

    const applyLine = (line, delay, i, dur = scrollDuration, ease = waapiEasing) => {
      if (!canAnimate) return;
      const d = delta - gapShiftAt(i);
      if (!(Math.abs(d) >= 0.5)) return;
      const anim = line.animate(
        [{ transform: `translateY(${d.toFixed(2)}px) translateZ(1px)` }, { transform: FINAL_TRANSFORM }],
        { duration: dur, delay, easing: ease, fill: 'backwards', composite: 'add' }
      );
      line._scrollAnim = anim;
      line._scrollDelay = delay;
      anim.onfinish = () => {
        if (line._scrollAnim === anim) { line._scrollAnim = null; line._scrollDelay = 0; }
        anim.cancel();
      };
      animatingLines.push(line);
    };

    const isFarJump = Math.abs(delta) > clientHeight * LyricsPlusRenderer._NATIVE_SCROLL_DISTANCE_RATIO;

    if (forceScroll || isFarJump) {
      state.isAnimating = false;
      state.pendingUpdate = null;
      const clickSeek = !!this._clickSeekUntil && performance.now() < this._clickSeekUntil;
      if (!clickSeek || !canAnimate) {
        cancelPrev();
        parent.scrollTo({ top: targetTop, behavior: 'smooth' });
        return;
      }
      if (Math.abs(delta) < 0.5) return;

      const prevTop = -prevOffset;
      const margin = 200;
      const oldLo = prevTop - margin;
      const oldHi = prevTop + clientHeight + margin;
      const newLo = targetTop - margin;
      const newHi = targetTop + clientHeight + margin;
      const flipLines = [];
      const flipIdx = [];
      for (let i = 0; i < len; i++) {
        const line = this.cachedLyricsLines[i];
        const top = line.offsetTop;
        const bottom = top + line.offsetHeight;
        if ((bottom > oldLo && top < oldHi) || (bottom > newLo && top < newHi)) {
          flipLines.push(line);
          flipIdx.push(i);
        }
      }

      const flatEasing = 'cubic-bezier(0.4, 0.1, 0, 1)';
      const anchorTop = snapshot && !snapshot.hidden
        ? snapshot.activeOffsetTop
        : targetTop + this._getScrollPaddingTop();
      let anchorIdx = 0;
      for (let i = 0; i < len; i++) {
        if (this.cachedLyricsLines[i].offsetTop <= anchorTop + 1) anchorIdx = i;
        else break;
      }

      parent.scrollTo({ top: targetTop, behavior: 'instant' });
      const flipDuration = 380;
      this._lastScrollDurationMs = flipDuration;
      this._appliedScrollEasing = flatEasing;
      this._scrollAnimT0 = performance.now();

      const down = delta > 0;
      let counter = 0;
      if (down) {
        for (let k = 0; k < flipLines.length; k++) {
          const i = flipIdx[k];
          const line = flipLines[k];
          if (i > anchorIdx && !line._isGap) counter++;
          const delay = i > anchorIdx ? this._computeAmStaggerDelay(counter, isRelaxMode) : 0;
          applyLine(line, delay, i, flipDuration, flatEasing);
        }
      } else {
        for (let k = flipLines.length - 1; k >= 0; k--) {
          const i = flipIdx[k];
          const line = flipLines[k];
          if (i < anchorIdx && !line._isGap) counter++;
          let delay = i < anchorIdx ? this._computeAmStaggerDelay(counter, isRelaxMode) : 0;
          if (isRelaxMode) delay = Math.round(delay * 0.5);
          applyLine(line, delay, i, flipDuration, flatEasing);
        }
      }
      return;
    }

    if (referenceIndex === -1 || referenceIndex === undefined) {
      cancelPrev();
      return;
    }

    let totalShift = 0;
    if (gapShifts) for (let g = 0; g < gapShifts.length; g++) totalShift += gapShifts[g].shift;
    const preLead = this._pendingPreLead;
    const newIndex = preLead ? preLead.targetIdx : this._lastActiveIndex;
    let scrollingDown;
    if (newIndex > referenceIndex) scrollingDown = true;
    else if (newIndex < referenceIndex) scrollingDown = false;
    else scrollingDown = (delta - totalShift) >= 0;


    state.isAnimating = true;
    const BASE_DURATION = 400;

    this._scrollUnlockTimeout = setTimeout(() => {
      state.isAnimating = false;

      if (state.pendingUpdate !== null) {
        let pendingValue = state.pendingUpdate;
        state.pendingUpdate = null;
        const primary = this.currentPrimaryActiveLine;
        if (primary && primary.isConnected && !this.isUserControllingScroll) {
          pendingValue = this._getScrollPaddingTop() - primary.offsetTop;
        }
        this._animateScroll(pendingValue, false);
      }
    }, BASE_DURATION);

    parent.scrollTo({ top: targetTop, behavior: 'instant' });
    cancelPrev();
    this._scrollAnimT0 = performance.now();

    if (scrollingDown) {
      if (preLead && preLead.steps > 0) {
        const preVisStart = preLead.realVisStart;
        const targetIdx = preLead.targetIdx;
        const groupEndIdx = Math.max(targetIdx, preLead.activeGroupEnd || targetIdx);
        const preLeadMs = preLead.preLeadMs;
        const lateMs = preLead.lateMs || 0;
        const loopStart = Math.min(start, preVisStart);
        let aboveCounter = 0;
        let belowCounter = 0;
        for (let i = loopStart; i < end; i++) {
          const line = this.cachedLyricsLines[i];
          let delay = 0;
          if (i < preVisStart) {
            // Above real viewport (top expander): move immediately with 0 delay
            delay = 0;
          } else if (i < targetIdx) {
            // Real-viewport lines above active: Apple Music tapering wave leading into targetIdx
            delay = Math.max(0, this._computeAmStaggerDelay(aboveCounter, isRelaxMode) - lateMs);
            if (!line._isGap) aboveCounter++;
          } else if (i <= groupEndIdx) {
            // Active line(s) (including overlapping group): start together at exact original t_old (0ms net delay)
            delay = Math.max(0, preLeadMs - lateMs);
          } else {
            // Lines below active group: exact Apple Music Android Ua.B.java stagger (+25, +44, +56, +63ms)
            if (!line._isGap) belowCounter++;
            delay = Math.max(0, preLeadMs + this._computeAmStaggerDelay(belowCounter, isRelaxMode) - lateMs);
          }
          applyLine(line, delay, i);
        }
      } else {
        const staggerAfterIndex = Math.max(
          referenceIndex,
          this._lastActiveIndex || 0,
          this._lastActiveGroupEndIndex || 0
        );
        let delayCounter = 0;
        for (let i = start; i < end; i++) {
          const line = this.cachedLyricsLines[i];
          if (i > staggerAfterIndex && !line._isGap) delayCounter++;
          const delay = i > staggerAfterIndex ? this._computeAmStaggerDelay(delayCounter, isRelaxMode) : 0;
          applyLine(line, delay, i);
        }
      }
    } else {
      let delayCounter = 0;
      for (let i = end - 1; i >= start; i--) {
        const line = this.cachedLyricsLines[i];
        let delay = i <= referenceIndex ? this._computeAmStaggerDelay(delayCounter, isRelaxMode) : 0;
        if (i <= referenceIndex && !line._isGap) delayCounter++;
        if (isRelaxMode) delay = Math.round(delay * 0.5);
        applyLine(line, delay, i);
      }
    }
  }


  _resetGapState() {
    if (this._gapCloseTimers) for (const t of this._gapCloseTimers.values()) clearTimeout(t);
    this._gapCloseTimers = new Map();
    this._openGaps = new Set();
    this._pendingGapShifts = null;
  }

  /**
   * Opens/closes the layout box of a gap line (instantly, class 'gap-open').
   * Caches the measured gap height to avoid repeated forced reflows when opening/closing gaps.
   * @returns {number} signed change of its height (+h opened, -h closed, 0 when nothing changed)
   */
  _setGapOpen(line, open) {
    if (!line || !line._isGap || line.classList.contains("gap-open") === open) return 0;
    if (!this._openGaps) this._resetGapState();

    if (open) {
      line.classList.add("gap-open");
      this._openGaps.add(line);
      if (this._cachedGapHeight > 0) return this._cachedGapHeight;
      const inFlow = line.offsetParent !== null && getComputedStyle(line).position !== "absolute";
      const h = inFlow ? line.offsetHeight : 0;
      if (h > 0) this._cachedGapHeight = h;
      return h;
    }

    let h = this._cachedGapHeight;
    if (!(h > 0)) {
      const inFlow = line.offsetParent !== null && getComputedStyle(line).position !== "absolute";
      h = inFlow ? line.offsetHeight : 0;
      if (h > 0) this._cachedGapHeight = h;
    }
    line.classList.remove("gap-open");
    this._openGaps.delete(line);
    return -h;
  }

  _lineIndex(line) {
    const lines = this.cachedLyricsLines;
    if (!lines) return -1;
    return (line._idx !== undefined && lines[line._idx] === line) ? line._idx : lines.indexOf(line);
  }

  _syncGapLayout(newPrimary, force, activeLines, activeCount) {
    if (!this.cachedLyricsLines) return null;
    if (!this._openGaps) this._resetGapState();
    let out = null;
    const add = (line, shift) => {
      if (!shift) return;
      const idx = this._lineIndex(line);
      if (idx < 0) return;
      (out || (out = [])).push({ idx, shift });
    };

    const needOpen = (l) => {
      this._cancelGapClose(l);
      add(l, this._setGapOpen(l, true));
    };
    if (newPrimary && newPrimary._isGap) needOpen(newPrimary);
    for (let i = 0; i < activeCount; i++) {
      const l = activeLines[i];
      if (l && l._isGap && l !== newPrimary) needOpen(l);
    }

    if (this._openGaps.size > 0) {
      for (const g of Array.from(this._openGaps)) {
        if (g === newPrimary || g.classList.contains("active")) continue;
        if (!g.isConnected) { this._openGaps.delete(g); continue; }
        if (force) this._scheduleGapClose(g);
        else add(g, this._setGapOpen(g, false));
      }
    }
    return out;
  }

  /** Active gap but no scroll tick this frame (user is scrolling): open it without a scroll. */
  _openActiveGapsNow(activeLines, activeCount) {
    for (let i = 0; i < activeCount; i++) {
      const l = activeLines[i];
      if (!l || !l._isGap) continue;
      this._cancelGapClose(l);
      if (!l.classList.contains("gap-open")) this._openGapUnanimated(l);
    }
  }

  _scheduleHiddenGapCloses() {
    if (!this._openGaps) return;
    for (const g of this._openGaps) {
      if (g.classList.contains("active")) continue;
      this._scheduleGapClose(g);
    }
  }

  _openGapUnanimated(line) {
    const scroller = this.lyricsContainer && this.lyricsContainer.parentElement;
    const lineTopBefore = scroller ? line.offsetTop : 0;
    const scrollTopBefore = scroller ? scroller.scrollTop : 0;
    const maxScrollBefore = scroller ? Math.max(0, scroller.scrollHeight - scroller.clientHeight) : 0;
    const h = this._setGapOpen(line, true);
    if (h < 0.5) return;
    const idx = this._lineIndex(line);
    if (idx < 0) return;
    let rest = h;
    if (scroller && lineTopBefore <= scrollTopBefore) {
      const nextTop = Math.min(maxScrollBefore + h, Math.max(0, scrollTopBefore + h));
      scroller.scrollTo({ top: nextTop, behavior: "instant" });
      const applied = nextTop - scrollTopBefore;
      this.currentScrollOffset = -nextTop;
      const st = this._scrollAnimationState;
      if (st && st.pendingUpdate !== null) st.pendingUpdate -= applied;
      rest = h - applied;
    }
    if (Math.abs(rest) >= 0.5) this._flipGapShifts([{ idx, shift: rest }]);
  }

  _cancelGapClose(line) {
    const t = this._gapCloseTimers && this._gapCloseTimers.get(line);
    if (t) {
      clearTimeout(t);
      this._gapCloseTimers.delete(line);
    }
  }

  /** Let the gap dots play their hide animation, then update the layout. */
  _scheduleGapClose(line) {
    if (!this._gapCloseTimers) this._resetGapState();
    if (this._gapCloseTimers.has(line)) return;
    const HIDE_MS = 850;
    this._gapCloseTimers.set(line, setTimeout(() => {
      this._gapCloseTimers.delete(line);
      this._closeGapAfterHide(line);
    }, HIDE_MS));
  }

  _closeGapAfterHide(line) {
    if (!line.isConnected || !line.classList.contains("gap-open")) return;
    if (line.classList.contains("active")) return;
    if (this.isUserControllingScroll) {
      this._closeGapUnanimated(line);
      return;
    }
    if (line === this.currentPrimaryActiveLine) return;
    const idx = this._lineIndex(line);
    if (idx < 0) return;
    const primary = this.currentPrimaryActiveLine;
    if (!primary) return;

    // Read snapshot BEFORE mutating gap-open class
    let h = this._cachedGapHeight;
    if (!(h > 0)) {
      const inFlow = line.offsetParent !== null && getComputedStyle(line).position !== "absolute";
      h = inFlow ? line.offsetHeight : 0;
      if (h > 0) this._cachedGapHeight = h;
    }
    if (!h) return;
    const shift = -h;
    const primaryIdx = this._lineIndex(primary);
    const aboveDelta = idx < primaryIdx ? shift : 0;
    const snapshot = this._captureScrollSnapshot(primary, aboveDelta, shift);

    line.classList.remove("gap-open");
    this._openGaps.delete(line);

    this._pendingGapShifts = [{ idx, shift }];
    this._scrollToActiveLine(primary, false, false, 300, snapshot);
    this._pendingGapShifts = null;
  }

  _flipGapShifts(shifts) {
    const lines = this.cachedLyricsLines;
    if (!shifts || !lines || typeof Element.prototype.animate !== "function") return;
    let visMin = Infinity;
    let visMax = -1;
    if (this.visibleLineIds.size > 0 && this._lineById) {
      for (const id of this.visibleLineIds) {
        const v = this._lineById.get(id)?._idx;
        if (v === undefined) continue;
        if (v < visMin) visMin = v;
        if (v > visMax) visMax = v;
      }
    }
    if (visMax < 0) return;
    const last = Math.min(lines.length, visMax + 2);
    for (const g of shifts) {
      const stagger = this.isUserControllingScroll || g.shift > 0 ? 0 : 40;
      let n = 0;
      for (let i = Math.max(g.idx + 1, visMin - 1); i < last; i++) {
        const line = lines[i];
        LyricsPlusRenderer._flipTranslateY(line, -g.shift, 350, "cubic-bezier(.41, 0, .12, .99)", n * stagger);
        if (!line._isGap) n++;
      }
    }
  }

  _closeGapUnanimated(line) {
    const idx = this._lineIndex(line);
    const scroller = this.lyricsContainer && this.lyricsContainer.parentElement;
    const topBefore = line.offsetTop;
    const scrollTopBefore = scroller ? scroller.scrollTop : 0;
    const maxScrollBefore = scroller ? Math.max(0, scroller.scrollHeight - scroller.clientHeight) : 0;
    const above = scroller ? topBefore <= scrollTopBefore : false;
    const shift = this._setGapOpen(line, false);
    if (!shift || idx < 0) return;
    let rest = shift;
    if (scroller && above) {
      const nextTop = Math.min(Math.max(0, maxScrollBefore + shift), Math.max(0, scrollTopBefore + shift));
      scroller.scrollTo({ top: nextTop, behavior: "instant" });
      const applied = nextTop - scrollTopBefore;
      this.currentScrollOffset = -nextTop;
      const st = this._scrollAnimationState;
      if (st && st.pendingUpdate !== null) st.pendingUpdate -= applied;
      rest = shift - applied;
    }
    if (Math.abs(rest) >= 0.5) this._flipGapShifts([{ idx, shift: rest }]);
  }

  _closeHiddenGaps(skipPrimary = true) {
    if (!this._openGaps || this._openGaps.size === 0) return;
    for (const g of Array.from(this._openGaps)) {
      if (!g.isConnected) { this._openGaps.delete(g); continue; }
      if (g.classList.contains("active")) continue;
      if (skipPrimary && g === this.currentPrimaryActiveLine) continue;
      this._cancelGapClose(g);
      this._closeGapUnanimated(g);
    }
  }

  _updatePositionClassesAndScroll(lineToScroll, forceScroll = false, durationScroll = 300, snapshot = null) {
    if (
      !this.lyricsContainer ||
      !this.cachedLyricsLines ||
      this.cachedLyricsLines.length === 0
    )
      return;
    const scrollLineIndex = (lineToScroll._idx !== undefined && this.cachedLyricsLines[lineToScroll._idx] === lineToScroll)
      ? lineToScroll._idx
      : this.cachedLyricsLines.indexOf(lineToScroll);
    if (scrollLineIndex === -1) return;

    // 1. Capture layout snapshot and execute scroll FIRST (before mutating position classes)
    if (!snapshot) {
      snapshot = this._captureScrollSnapshot(lineToScroll);
    }
    this._scrollToActiveLine(lineToScroll, forceScroll, false, durationScroll, snapshot);

    // 2. Apply position classes after scrollTo so scrollTo never triggers a synchronous style recalc
    this._updatePositionClasses(lineToScroll, scrollLineIndex, forceScroll);
    this._syncMaskObservation(scrollLineIndex);
  }

  _updatePositionClasses(lineToScroll, scrollLineIndex, forceScroll = false) {
    const prevClassed = this._positionClassedLines;
    const nextClassed = this._nextPositionClassedLines;
    nextClassed.length = 0;

    if (forceScroll && prevClassed.length > 0) {
      for (let i = 0; i < prevClassed.length; i++) {
        const el = prevClassed[i];
        if (el._posCls) {
          el.classList.remove(el._posCls);
          el._posCls = null;
        }
      }
      prevClassed.length = 0;
    }

    const gen = (this._posGen = (this._posGen || 0) + 1);
    const assign = (el, cls) => {
      el._posGen = gen;
      if (el._posCls !== cls) {
        if (el._posCls) el.classList.remove(el._posCls);
        el.classList.add(cls);
        el._posCls = cls;
      }
      nextClassed.push(el);
    };
    assign(lineToScroll, "lyrics-activest");
    const elements = this.cachedLyricsLines;
    const targetPastEnd = scrollLineIndex - 1;

    if (forceScroll || this._lastPastLineIndex === -1 || Math.abs((this._lastPastLineIndex ?? -1) - targetPastEnd) > 5) {
      for (let i = 0; i <= targetPastEnd && i < elements.length; i++) {
        elements[i].classList.add("past-line");
      }
      for (let i = Math.max(0, targetPastEnd + 1); i < elements.length; i++) {
        elements[i].classList.remove("past-line");
      }
    } else if (this._lastPastLineIndex < targetPastEnd) {
      for (let i = this._lastPastLineIndex + 1; i <= targetPastEnd && i < elements.length; i++) {
        elements[i].classList.add("past-line");
      }
    } else if (this._lastPastLineIndex > targetPastEnd) {
      for (let i = targetPastEnd + 1; i <= this._lastPastLineIndex && i < elements.length; i++) {
        elements[i].classList.remove("past-line");
      }
    }
    this._lastPastLineIndex = targetPastEnd;

    let rangeStart = scrollLineIndex;
    let rangeEnd = scrollLineIndex;
    const activeIndices = this._activeLineIndices;
    if (activeIndices && activeIndices.length > 0) {
      const firstActive = activeIndices[0];
      const lastActive = activeIndices[activeIndices.length - 1];
      if (firstActive < rangeStart) rangeStart = firstActive;
      if (lastActive > rangeEnd) rangeEnd = lastActive;
    }

    const isGapEl = (el) => !!(el._isGap || el.classList.contains("lyrics-gap"));

    let prevRank = 0;
    for (let i = rangeStart - 1; i >= 0 && prevRank < 4; i--) {
      const element = elements[i];
      if (isGapEl(element)) {
        if (prevRank === 0) assign(element, "post-active-line");
        continue;
      }
      prevRank++;
      assign(element, prevRank === 1 ? "post-active-line" : `prev-${prevRank}`);
    }

    let nextRank = 0;
    for (let i = rangeEnd + 1; i < elements.length && nextRank < 4; i++) {
      const element = elements[i];
      if (isGapEl(element)) {
        if (nextRank === 0) assign(element, "next-active-line");
        continue;
      }
      nextRank++;
      assign(element, nextRank === 1 ? "next-active-line" : `next-${nextRank}`);
    }
    for (let _pi = 0; _pi < prevClassed.length; _pi++) {
      const el = prevClassed[_pi];
      if (el._posGen !== gen && el._posCls) {
        el.classList.remove(el._posCls);
        el._posCls = null;
      }
    }
    this._positionClassedLines = nextClassed;
    this._nextPositionClassedLines = prevClassed;
  }

  _scrollToActiveLine(activeLine, forceScroll = false, isResize = false, durationScroll = 300, snapshot = null) {
    if (!activeLine || !this.lyricsContainer) return;

    if (!snapshot) {
      snapshot = this._captureScrollSnapshot(activeLine);
    }
    if (!snapshot || snapshot.hidden) return;

    const scrollContainer = snapshot.scrollContainer;
    const targetScrollTop = snapshot.targetTop;
    const targetTranslateY = -targetScrollTop;

    if (
      !forceScroll &&
      !(this._pendingGapShifts && this._pendingGapShifts.length) &&
      Math.abs(snapshot.scrollTop - targetScrollTop) < 1
    ) {
      return;
    }

    if (this.isUserControllingScroll || this.lyricsContainer.classList.contains("user-scrolling")) {
      this.lyricsContainer.classList.remove("not-focused", "user-scrolling");
      this.isUserControllingScroll = false;
    }
    clearTimeout(this.userScrollIdleTimer);

    if (isResize) {
      this.currentScrollOffset = targetTranslateY;
      scrollContainer.scrollTo({ top: -targetTranslateY, behavior: 'instant' });
    } else {
      this._animateScroll(targetTranslateY, forceScroll, durationScroll, snapshot);
    }
  }

  _setupVisibilityTracking() {
    const container = this._getContainer();
    if (!container || !container.parentElement) return null;
    if (this.visibilityObserver) this.visibilityObserver.disconnect();

    if (!this._visibilityChanges) this._visibilityChanges = [];
    else this._visibilityChanges.length = 0;

    this.visibilityObserver = new IntersectionObserver(
      (entries) => {
        const hideOffscreen = !!(this.lyricsContainer && this.lyricsContainer.classList.contains("hide-offscreen"));
        for (let ei = 0; ei < entries.length; ei++) {
          const entry = entries[ei];
          const target = entry.target;
          const id = target.id;

          if (entry.isIntersecting) {
            if (!this.visibleLineIds.has(id)) {
              this.visibleLineIds.add(id);
              if (hideOffscreen) this._visibilityChanges.push(target);
            }
          } else {
            if (this.visibleLineIds.has(id)) {
              this.visibleLineIds.delete(id);
              if (hideOffscreen) this._visibilityChanges.push(target);
            }
          }
        }
        if (hideOffscreen && this._visibilityChanges.length > 0) {
          this._batchUpdateViewportVisibility();
        }
      },
      { root: container.parentElement, rootMargin: "200px 0px", threshold: 0.1 }
    );

    if (this.cachedLyricsLines) {
      for (let i = 0; i < this.cachedLyricsLines.length; i++) {
        const line = this.cachedLyricsLines[i];
        if (line) this.visibilityObserver.observe(line);
      }
    }
    return this.visibilityObserver;
  }

  _setupResizeObserver() {
    const container = this._getContainer();
    if (!container) return null;
    if (this.resizeObserver) this.resizeObserver.disconnect();

    this.resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target !== container) continue;
        if (this._rtlNeedsInitialLayout && container.clientWidth > 0) {
          this._lastContainerWidth = container.clientWidth;
          this._layoutAllRtlVisualRowRomanizations();
          this._invalidateMaskAnimators(true);
          this._resyncActiveMasks();
        }
        this._debouncedResizeHandler(container);
      }
    });

    this.resizeObserver.observe(container);
    return this.resizeObserver;
  }

  restore() {
    if (!this.lyricsContainer) return;

    this._playerElement = undefined;

    this.scrollEventHandlerAttached = false;
    this._attachScrollListeners();
    this._setupContainerObserver();

    if (this.visibilityObserver) this.visibilityObserver.disconnect();
    this.visibilityObserver = this._setupVisibilityTracking();

    if (this.resizeObserver) this.resizeObserver.disconnect();
    this._setupResizeObserver();

    this._startLyricsSync(this.currentSettings);
    this._createControlButtons();
    this._updateWakeLock();
  }

  _createControlButtons() {
    this.buttonsWrapper = document.getElementById("lyrics-plus-buttons-wrapper");
    const originalLyricsSection = document.querySelector(
      this.uiConfig.buttonParent || this.uiConfig.patchParent
    );

    if (!this.buttonsWrapper) {
      this.buttonsWrapper = document.createElement("div");
      this.buttonsWrapper.id = "lyrics-plus-buttons-wrapper";
    }
    if (originalLyricsSection && this.buttonsWrapper.parentElement !== originalLyricsSection) {
      originalLyricsSection.appendChild(this.buttonsWrapper);
    }

    if (!this._boundDocumentClickHandler) {
      this._boundDocumentClickHandler = (event) => {
        if (
          this.dropdownMenu &&
          !this.dropdownMenu.classList.contains("hidden") &&
          !this.dropdownMenu.contains(event.target) &&
          event.target !== this.translationButton &&
          !this.translationButton?.contains(event.target)
        ) {
          this.dropdownMenu.classList.add("hidden");
        }
        if (
          this.optionsDropdown &&
          !this.optionsDropdown.classList.contains("hidden") &&
          !this.optionsDropdown.contains(event.target) &&
          event.target !== this.reloadButton &&
          !this.reloadButton?.contains(event.target)
        ) {
          this.optionsDropdown.classList.add("hidden");
        }
      };
      document.addEventListener("click", this._boundDocumentClickHandler);
    }

    if (this.setCurrentDisplayModeAndRefetchFn && this.currentLyricsType !== "None") {
      if (!this.translationButton) {
        this.translationButton = document.createElement("button");
        this.translationButton.id = "lyrics-plus-translate-button";
        this.buttonsWrapper.appendChild(this.translationButton);
        this._updateTranslationButtonText();

        this.translationButton.addEventListener("click", (event) => {
          event.stopPropagation();
          if (this.optionsDropdown) this.optionsDropdown.classList.add("hidden");
          this._createDropdownMenu(this.buttonsWrapper);
          if (this.dropdownMenu) this.dropdownMenu.classList.toggle("hidden");
        });
      } else if (!this.buttonsWrapper.contains(this.translationButton)) {
        this.buttonsWrapper.appendChild(this.translationButton);
      }
    }

    if (!this.reloadButton) {
      this.reloadButton = document.createElement("button");
      this.reloadButton.id = "lyrics-plus-reload-button";
      this.reloadButton.innerHTML =
        '<svg xmlns="http://www.w3.org/2000/svg" height="20px" viewBox="0 -960 960 960" width="20px"><path d="M480-192q-120 0-204-84t-84-204q0-120 84-204t204-84q65 0 120.5 27t95.5 72v-99h72v240H528v-72h131q-29-44-76-70t-103-26q-90 0-153 63t-63 153q0 90 63 153t153 63q84 0 144-55.5T693-456h74q-9 112-91 188t-196 76Z"/></svg>';
      this.reloadButton.title = t("lyricsOptions") || t("refreshLyrics") || "Lyrics Options";
      this.buttonsWrapper.appendChild(this.reloadButton);

      this.reloadButton.addEventListener("click", (event) => {
        event.stopPropagation();
        if (this.dropdownMenu) this.dropdownMenu.classList.add("hidden");
        this._createOptionsMenu(this.buttonsWrapper);
        if (this.optionsDropdown) this.optionsDropdown.classList.toggle("hidden");
      });
    } else if (!this.buttonsWrapper.contains(this.reloadButton)) {
      this.buttonsWrapper.appendChild(this.reloadButton);
    }
  }

  /**
   * Creates a single clickable dropdown option element.
   * @param {string} labelKey - The i18n key for the option label.
   * @param {Function} onClick - Click handler; the menu is hidden automatically before it fires.
   * @returns {HTMLDivElement}
   * @private
   */
  _createDropdownOption(labelKey, onClick) {
    const optionDiv = document.createElement("div");
    optionDiv.className = "dropdown-option";
    optionDiv.textContent = t(labelKey);
    optionDiv.addEventListener("click", () => {
      this.dropdownMenu.classList.add("hidden");
      onClick();
    });
    return optionDiv;
  }

  _createDropdownMenu(parentWrapper) {
    if (this.dropdownMenu) {
      this.dropdownMenu.innerHTML = "";
    } else {
      this.dropdownMenu = document.createElement("div");
      this.dropdownMenu.id = "lyrics-plus-translation-dropdown";
      this.dropdownMenu.classList.add("hidden");
    }
    if (parentWrapper && !parentWrapper.contains(this.dropdownMenu)) {
      parentWrapper.appendChild(this.dropdownMenu);
    }

    if (typeof this.currentDisplayMode === "undefined") return;

    const hasTranslation =
      this.currentDisplayMode === "translate" ||
      this.currentDisplayMode === "both";
    const hasRomanization =
      this.currentDisplayMode === "romanize" ||
      this.currentDisplayMode === "both";

    const dispatchModeChange = (newMode) => {
      if (this.setCurrentDisplayModeAndRefetchFn && this.lastKnownSongInfo) {
        this.setCurrentDisplayModeAndRefetchFn(newMode, this.lastKnownSongInfo);
      }
    };

    if (!hasTranslation) {
      this.dropdownMenu.appendChild(
        this._createDropdownOption("showTranslation", () => {
          dispatchModeChange(this.currentDisplayMode === "romanize" ? "both" : "translate");
        })
      );
    }

    if (!hasRomanization) {
      const romanizeLabel = this.largerTextMode == "romanization" ? "showOriginal" : "showPronunciation";
      this.dropdownMenu.appendChild(
        this._createDropdownOption(romanizeLabel, () => {
          dispatchModeChange(this.currentDisplayMode === "translate" ? "both" : "romanize");
        })
      );
    }

    const hasShowOptions = !hasTranslation || !hasRomanization;
    const hasHideOptions = hasTranslation || hasRomanization;

    if (hasShowOptions && hasHideOptions) {
      this.dropdownMenu.appendChild(document.createElement("div")).className =
        "dropdown-separator";
    }

    if (hasTranslation) {
      this.dropdownMenu.appendChild(
        this._createDropdownOption("hideTranslation", () => {
          dispatchModeChange(this.currentDisplayMode === "both" ? "romanize" : "none");
        })
      );
    }

    if (hasRomanization) {
      const hideLabel = this.largerTextMode == "romanization" ? "hideOriginal" : "hidePronunciation";
      this.dropdownMenu.appendChild(
        this._createDropdownOption(hideLabel, () => {
          dispatchModeChange(this.currentDisplayMode === "both" ? "translate" : "none");
        })
      );
    }
  }

  _updateTranslationButtonText() {
    if (!this.translationButton) return;
    this.translationButton.innerHTML =
      '<svg xmlns="http://www.w3.org/2000/svg" height="20px" viewBox="0 -960 960 960" width="20px"><path d="m488-96 171-456h82L912-96h-79l-41-117H608L567-96h-79ZM169-216l-50-51 192-190q-36-38-67-79t-54-89h82q18 32 36 54.5t52 60.5q38-42 70-87.5t52-98.5H48v-72h276v-96h72v96h276v72H558q-21 69-61 127.5T409-457l91 90-28 74-112-112-191 189Zm463-63h136l-66-189-70 189Z"/></svg>';
    this.translationButton.title = t("showTranslationOptions") || "Translation";
  }

  _createOptionsMenu(parentWrapper) {
    if (this.optionsDropdown) {
      this.optionsDropdown.innerHTML = "";
    } else {
      this.optionsDropdown = document.createElement("div");
      this.optionsDropdown.id = "lyrics-plus-options-dropdown";
      this.optionsDropdown.className = "lyrics-plus-menu-dropdown hidden";
    }
    if (parentWrapper && !parentWrapper.contains(this.optionsDropdown)) {
      parentWrapper.appendChild(this.optionsDropdown);
    }
    this._renderOptionsMenuMain();
  }

  _renderOptionsMenuMain() {
    if (!this.optionsDropdown) return;
    this.optionsDropdown.innerHTML = "";

    const chevronSvg = '<svg class="dropdown-chevron-svg" width="16" height="16" viewBox="0 0 24 24"><path d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6-1.41-1.41z"/></svg>';
    const reloadSvg = '<svg class="dropdown-item-icon-svg" width="16" height="16" viewBox="0 0 24 24"><path d="M17.65 6.35A7.958 7.958 0 0012 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0112 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>';

    const offsetOpt = document.createElement("div");
    offsetOpt.className = "dropdown-option";
    const offsetDisplay = this.userOffsetMs ? `${this.userOffsetMs > 0 ? '+' : ''}${this.userOffsetMs}ms` : '0ms';
    offsetOpt.innerHTML = `
      <span class="dropdown-item-label">${t("offsetLyrics") || "Lyrics Offset"}</span>
      <div class="dropdown-item-right">
        <span class="lyrics-option-value-preview">${offsetDisplay}</span>
        ${chevronSvg}
      </div>
    `;
    offsetOpt.addEventListener("click", (e) => {
      e.stopPropagation();
      this._renderOptionsMenuOffset();
    });
    this.optionsDropdown.appendChild(offsetOpt);

    const { providerKeys, activeProvider, providerDisplayNames } = (this.getProviderContextFn || getLyricsProviderContext)(
      this.lastKnownSongInfo,
      this.currentLyrics,
      this.currentSettings,
      this._userSelectedProvider
    );

    let availableList;
    if (this.availableProviders && this.availableProviders.size > 0) {
      availableList = Array.from(this.availableProviders).filter(p => !this._notFoundProviders?.has(p.toLowerCase()));
    } else {
      availableList = (providerKeys || []).filter(p => !this._notFoundProviders?.has(p.toLowerCase()));
    }

    if (availableList.length > 1) {
      const sourceOpt = document.createElement("div");
      sourceOpt.className = "dropdown-option";
      const activeProviderName = providerDisplayNames[activeProvider] || (activeProvider ? activeProvider.charAt(0).toUpperCase() + activeProvider.slice(1) : "");
      sourceOpt.innerHTML = `
        <span class="dropdown-item-label">${t("changeLyricsSource") || "Change Lyrics Source"}</span>
        <div class="dropdown-item-right">
          <span class="lyrics-option-value-preview">${activeProviderName}</span>
          ${chevronSvg}
        </div>
      `;
      sourceOpt.addEventListener("click", (e) => {
        e.stopPropagation();
        this._renderOptionsMenuSources();
      });
      this.optionsDropdown.appendChild(sourceOpt);
    }

    const sep = document.createElement("div");
    sep.className = "dropdown-separator";
    this.optionsDropdown.appendChild(sep);

    const reloadOpt = document.createElement("div");
    reloadOpt.className = "dropdown-option";
    reloadOpt.innerHTML = `
      <span class="dropdown-item-label">${t("reloadLyrics") || t("refreshLyrics") || "Reload Lyrics"}</span>
      ${reloadSvg}
    `;
    reloadOpt.addEventListener("click", () => {
      this.optionsDropdown.classList.add("hidden");
      if (this.lastKnownSongInfo && this.fetchAndDisplayLyricsFn) {
        this.fetchAndDisplayLyricsFn(this.lastKnownSongInfo, true, true);
      }
    });
    this.optionsDropdown.appendChild(reloadOpt);
  }

  _renderOptionsMenuOffset() {
    if (!this.optionsDropdown) return;
    this.optionsDropdown.innerHTML = "";

    const backSvg = '<svg class="dropdown-back-svg" width="18" height="18" viewBox="0 0 24 24"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>';

    const backOpt = document.createElement("div");
    backOpt.className = "dropdown-header-back";
    backOpt.innerHTML = `${backSvg} <span>${t("offsetLyrics") || "Lyrics Offset"}</span>`;
    backOpt.addEventListener("click", (e) => {
      e.stopPropagation();
      this._renderOptionsMenuMain();
    });
    this.optionsDropdown.appendChild(backOpt);

    const sep = document.createElement("div");
    sep.className = "dropdown-separator";
    this.optionsDropdown.appendChild(sep);

    const panel = document.createElement("div");
    panel.className = "dropdown-offset-panel";

    const ms = this.userOffsetMs || 0;
    const formatted = `${ms > 0 ? '+' : ''}${ms} ms`;

    panel.innerHTML = `
      <div class="offset-display-row">
        <div class="offset-current-value">${formatted}</div>
      </div>
      <div class="offset-stepper-row">
        <button class="offset-step-pill" data-step="-100" type="button">-100ms</button>
        <button class="offset-step-pill" data-step="-10" type="button">-10ms</button>
        <button class="offset-step-pill" data-step="10" type="button">+10ms</button>
        <button class="offset-step-pill" data-step="100" type="button">+100ms</button>
      </div>
      <div class="offset-reset-row" style="${ms === 0 ? 'display: none;' : ''}">
        <button class="offset-reset-link" type="button">${t("reset") || "Reset to 0ms"}</button>
      </div>
    `;

    panel.querySelectorAll(".offset-step-pill").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const step = parseInt(btn.dataset.step, 10) || 0;
        this._adjustOffset((this.userOffsetMs || 0) + step);
      });
    });

    panel.querySelector(".offset-reset-link").addEventListener("click", (e) => {
      e.stopPropagation();
      this._adjustOffset(0);
    });

    this.optionsDropdown.appendChild(panel);
  }

  setAvailableProviders(providers) {
    if (!this.availableProviders) this.availableProviders = new Set();
    if (Array.isArray(providers)) {
      providers.forEach(p => {
        if (p && !this._notFoundProviders?.has(p.toLowerCase())) {
          this.availableProviders.add(p.toLowerCase());
        }
      });
    }
    const activeProvider = (
      this._userSelectedProvider ||
      this.currentLyrics?.provider ||
      this.currentLyrics?.metadata?.provider ||
      detectLyricsProviderFromSource(this.currentLyrics?.metadata?.source)
    );
    if (activeProvider) {
      this.availableProviders.add(activeProvider.toLowerCase());
    }

    if (this.optionsDropdown && !this.optionsDropdown.classList.contains("hidden")) {
      const isSubmenu = this.optionsDropdown.querySelector(".dropdown-header-back");
      if (isSubmenu) {
        this._renderOptionsMenuSources();
      } else {
        this._renderOptionsMenuMain();
      }
    }
  }

  _renderOptionsMenuSources() {
    if (!this.optionsDropdown) return;
    this.optionsDropdown.innerHTML = "";

    const backSvg = '<svg class="dropdown-back-svg" width="18" height="18" viewBox="0 0 24 24"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>';
    const checkSvg = '<svg class="dropdown-check-svg" width="16" height="16" viewBox="0 0 24 24"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';

    const backOpt = document.createElement("div");
    backOpt.className = "dropdown-header-back";
    backOpt.innerHTML = `${backSvg} <span>${t("changeLyricsSource") || "Change Lyrics Source"}</span>`;
    backOpt.addEventListener("click", (e) => {
      e.stopPropagation();
      this._renderOptionsMenuMain();
    });
    this.optionsDropdown.appendChild(backOpt);

    const sep = document.createElement("div");
    sep.className = "dropdown-separator";
    this.optionsDropdown.appendChild(sep);

    const { providerKeys, activeProvider, providerDisplayNames } = (this.getProviderContextFn || getLyricsProviderContext)(
      this.lastKnownSongInfo,
      this.currentLyrics,
      this.currentSettings,
      this._userSelectedProvider
    );

    const visibleProviders = (providerKeys || []).filter((providerId) => {
      const pLower = providerId.toLowerCase();
      if (this._notFoundProviders?.has(pLower)) return false;
      if (this.availableProviders && this.availableProviders.size > 0) {
        return this.availableProviders.has(pLower) || pLower === activeProvider;
      }
      return true;
    });

    if (visibleProviders.length <= 1) {
      this._renderOptionsMenuMain();
      return;
    }

    visibleProviders.forEach((providerId) => {
      const name = providerDisplayNames[providerId] || (providerId.charAt(0).toUpperCase() + providerId.slice(1));
      const opt = document.createElement("div");
      opt.className = "dropdown-option lyrics-source-option";
      const isSelected = activeProvider === providerId.toLowerCase();

      if (isSelected) opt.classList.add("selected");

      opt.innerHTML = `
        <span class="source-name">${name}</span>
        ${isSelected ? checkSvg : ''}
      `;

      opt.addEventListener("click", async () => {
        if (this.switchLyricsProviderFn) {
          const success = await this.switchLyricsProviderFn(providerId);
          if (success) {
            this._userSelectedProvider = providerId;
            if (!this.availableProviders) this.availableProviders = new Set();
            this.availableProviders.add(providerId.toLowerCase());
            this.optionsDropdown.classList.add("hidden");
          } else {
            if (!this._notFoundProviders) this._notFoundProviders = new Set();
            this._notFoundProviders.add(providerId.toLowerCase());
            if (this.availableProviders) {
              this.availableProviders.delete(providerId.toLowerCase());
            }
            opt.remove();
            const remaining = this.optionsDropdown.querySelectorAll(".lyrics-source-option");
            if (remaining.length <= 1) {
              this._renderOptionsMenuMain();
            }
          }
        }
      });

      this.optionsDropdown.appendChild(opt);
    });
  }

  _adjustOffset(newOffsetMs) {
    this.userOffsetMs = Math.round(newOffsetMs / 10) * 10;
    this._updateOffsetDisplay();
    if (this.lastKnownSongInfo) {
      (this.saveLyricsOffsetFn || saveLyricsOffset)(this.lastKnownSongInfo, this.userOffsetMs);
    }
    const currentTime = (this._getCurrentPlayerTime() - this.offsetLatency) * 1000 - this.userOffsetMs;
    this._updateLyricsHighlight(currentTime, false);
  }

  _updateOffsetDisplay() {
    const valueEl = this.optionsDropdown?.querySelector(".offset-current-value");
    if (valueEl) {
      const ms = this.userOffsetMs || 0;
      valueEl.textContent = `${ms > 0 ? '+' : ''}${ms} ms`;
    }
    const resetRow = this.optionsDropdown?.querySelector(".offset-reset-row");
    if (resetRow) {
      resetRow.style.display = (this.userOffsetMs || 0) === 0 ? "none" : "";
    }
    const previewEl = this.optionsDropdown?.querySelector(".lyrics-option-value-preview");
    if (previewEl) {
      const ms = this.userOffsetMs || 0;
      previewEl.textContent = `${ms > 0 ? '+' : ''}${ms}ms`;
    }
  }

  showToast(message, duration = 3000) {
    if (this._toastElement) {
      this._toastElement.remove();
      clearTimeout(this._toastTimeout);
    }
    this._toastElement = document.createElement("div");
    this._toastElement.className = "lyrics-plus-toast";
    this._toastElement.textContent = message;

    const parent = document.querySelector(
      this.uiConfig.buttonParent || this.uiConfig.patchParent
    ) || this.buttonsWrapper?.parentElement || document.body;
    parent.appendChild(this._toastElement);

    this._toastTimeout = setTimeout(() => {
      if (this._toastElement) {
        this._toastElement.classList.add("fade-out");
        setTimeout(() => {
          this._toastElement?.remove();
          this._toastElement = null;
        }, 300);
      }
    }, duration);
  }

  /**
   * Removes a button element from the DOM by cloning it (to strip all event
   * listeners) and then removing it. Nulls the provided ref after removal.
   * @param {'translationButton'|'reloadButton'} buttonProp - The instance property name.
   * @private
   */
  _removeButton(buttonProp) {
    const btn = this[buttonProp];
    if (!btn) return;
    const clone = btn.cloneNode(true);
    if (btn.parentNode) btn.parentNode.replaceChild(clone, btn);
    clone.remove();
    this[buttonProp] = null;
  }

  /**
   * Cleans up the lyrics container and resets the state for the next song.
   */
  cleanupLyrics() {
    const scrollContainer = this.lyricsContainer?.parentElement;
    if (scrollContainer) {
      scrollContainer.removeEventListener('wheel', this._boundUserInteractionHandler);
      scrollContainer.removeEventListener('keydown', this._boundUserInteractionHandler);

      scrollContainer.removeEventListener('touchstart', this._boundTouchStartHandler);
      scrollContainer.removeEventListener('touchmove', this._boundTouchMoveHandler);
    }
    this.scrollEventHandlerAttached = false;
    clearTimeout(this.userScrollIdleTimer);

    this._cancelScheduledSync();

    if (this.containerObserver) {
      this.containerObserver.disconnect();
      this.containerObserver = null;
    }
    this._isContainerIntersecting = false;
    clearTimeout(this._tickWatchdogTimer);
    this._tickWatchdogTimer = null;
    this._releaseWakeLock();

    if (this._debouncedResizeHandler && this._debouncedResizeHandler.cancel) {
      this._debouncedResizeHandler.cancel();
    }

    if (this._cleanupTimer) clearTimeout(this._cleanupTimer);
    this._cleanupTimer = null;
    if (this._cleanupSet) this._cleanupSet.clear();
    if (this.userScrollIdleTimer) clearTimeout(this.userScrollIdleTimer);
    if (this._scrollUnlockTimeout) clearTimeout(this._scrollUnlockTimeout);
    if (this._scrollAnimationTimeout) clearTimeout(this._scrollAnimationTimeout);

    this.userScrollIdleTimer = null;
    this._scrollUnlockTimeout = null;
    this._scrollAnimationTimeout = null;

    if (this._maskResizeObserver) {
      this._maskResizeObserver.disconnect();
      this._maskResizeObserver = null;
    }
    if (this._maskObservedLines) this._maskObservedLines.clear();
    if (this._bgResizeObserver) {
      this._bgResizeObserver.disconnect();
      this._bgResizeObserver = null;
    }
    if (this.visibilityObserver) {
      this.visibilityObserver.disconnect();
      this.visibilityObserver = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }

    if (this._boundDocumentClickHandler) {
      document.removeEventListener("click", this._boundDocumentClickHandler);
      this._boundDocumentClickHandler = null;
    }
    this._removeButton("translationButton");
    this._removeButton("reloadButton");
    if (this.dropdownMenu) {
      this.dropdownMenu.remove();
      this.dropdownMenu = null;
    }
    if (this.optionsDropdown) {
      this.optionsDropdown.remove();
      this.optionsDropdown = null;
    }
    if (this._toastElement) {
      this._toastElement.remove();
      this._toastElement = null;
    }
    if (this._toastTimeout) clearTimeout(this._toastTimeout);
    this._toastTimeout = null;
    this._invalidateSpringConfig();
    this._invalidateElevationConfig();
    this._containerFontCache = null;
    this._trackStyleCache.clear();
    this._appliedScrollDurStr = null;
    this._appliedScrollEasing = null;
    this._cachedGapHeight = 0;
    this._renderedState = null;
    this._renderedLyricLines = null;
    this.userOffsetMs = 0;
    this.currentLyrics = null;
    this.currentLyricsType = null;
    this._userSelectedProvider = null;
    this.switchLyricsProviderFn = null;
    this.saveLyricsOffsetFn = null;
    this.getProviderContextFn = null;
    if (this.availableProviders) this.availableProviders.clear();
    if (this._notFoundProviders) this._notFoundProviders.clear();

    const container = this._getContainer();

    if (this._animatingLines) {
      for (const l of this._animatingLines) {
        if (l._scrollAnim) l._scrollAnim.cancel();
        l._scrollAnim = null;
      }
      this._animatingLines.length = 0;
    }

    if (this.cachedLyricsLines) {
      for (let i = 0; i < this.cachedLyricsLines.length; i++) {
        const line = this.cachedLyricsLines[i];
        if (line) {
          if (line._maskAnimator) line._maskAnimator.dispose();
          line._cachedSyllableElements = null;
          line._cachedCharSpans = null;
        }
      }
    }

    if (this.cachedSyllables) {
      for (let i = 0; i < this.cachedSyllables.length; i++) {
        const syl = this.cachedSyllables[i];
        if (syl) {
          syl._cleanupPending = false;
          syl._cachedCharSpans = null;
          syl._nextSyllableInWord = null;
        }
      }
    }

    if (container) {
      container.className = LyricsPlusRenderer._isFirefox
        ? "lyrics-plus-integrated lyrics-plus-message blur-inactive-enabled is-firefox"
        : "lyrics-plus-integrated lyrics-plus-message blur-inactive-enabled";
      container.innerHTML = `<div class="loading-container"><span class="text-loading">${t("loading")}</span><div class="loading-loop-m3"></div></div>`;
      container.style.removeProperty("--lyplus-override-pallete");
      container.style.removeProperty("--lyplus-song-pallete");
    }

    if (this.textWidthCanvas) {
      this.textWidthCanvas.width = 0;
      this.textWidthCanvas.height = 0;
      this.textWidthCanvas = null;
      this.textWidthCtx = null;
      this._lastCtxFont = null;
    }

    this.currentPrimaryActiveLine = null;
    this._resetGapState();
    this.lastPrimaryActiveLine = null;
    this.currentFullscreenFocusedLine = null;
    this.lastTime = 0;

    this.activeLineIds.clear();
    this._suggestedLineOffsetMs = -500;
    this._scrollBaseDurationMs = 750;
    this._scrollGapT = null;
    this._cachedPreLeadMs = 0;
    this._pendingPreLead = null;
    this._preLeadTargetLine = null;
    this._preLeadTargetIdx = -1;
    this._preLeadExpiresAtMs = -Infinity;
    this._lastHighlightTime = undefined;
    this._lastPredictiveTime = undefined;
    this._lastTickMediaMs = undefined;
    this._lastTickWallMs = undefined;
    if (this._activeLineIndices) this._activeLineIndices.length = 0;
    if (this._prevActiveLineIndices) this._prevActiveLineIndices.length = 0;
    this._lastActiveGroupEndIndex = 0;
    this.visibleLineIds.clear();
    this.cachedLyricsLines = [];
    this.cachedSyllables = [];
    this.fontCache = Object.create(null);
    this._clearTextWidthCache();
    this._lineById = null;
    this._positionClassedLines = [];
    this._nextPositionClassedLines = [];
    this._lastPastLineIndex = -1;
    this._scrollPaddingTopCache = undefined;
    this._containerDisplayCache = undefined;

    this.currentScrollOffset = 0;
    this.isUserControllingScroll = false;

    this.currentDisplayMode = undefined;
    this.largerTextMode = "lyrics";

    this.lastKnownSongInfo = null;
    this.fetchAndDisplayLyricsFn = null;
    this.setCurrentDisplayModeAndRefetchFn = null;

    this._playerElement = undefined;
    this._explicitPlaybackState = null;

    this._lastActiveIndex = 0;
    this._tempActiveLines = [];
    this._deactivatingLines = [];
    this._activatingLines = [];
    this._activeIndices = [];
  }
}