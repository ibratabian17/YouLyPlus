// src/modules/tidal/index.js

let lyricsRendererInstance = null;
let pendingDisplayState = null;
let LYPLUS_currentSong = null;

let lastKnownTime = 0;
let lastSyncPerfTime = null;
let lastSyncPlaying = false;
let lastSyncRate = 1;

let cachedMediaEl = null;
let lastActiveRoot = null;
let fsExitedUntil = 0;
let wasNowPlayingVisible = false;
let wasFullscreenActive = false;

function isRootFullscreen(el) {
    if (!el) return false;
    return !!(
        el.closest('[class*="_fullscreen_"]') ||
        (document.fullscreenElement && document.fullscreenElement.contains(el)) ||
        (document.webkitFullscreenElement && document.webkitFullscreenElement.contains(el))
    );
}

function isRootHidden(el) {
    if (!el || !el.isConnected) return true;
    if (
        el.hasAttribute('hidden') ||
        el.getAttribute('aria-hidden') === 'true' ||
        Array.from(el.classList).some(c => c.includes('_nowPlayingHidden_')) ||
        !!el.closest('[class*="_nowPlayingHidden_"], [hidden], [aria-hidden="true"]')
    ) {
        return true;
    }
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
        return true;
    }
    const rect = el.getBoundingClientRect();
    return rect.width < 2 || rect.height < 2;
}

function hasActiveNowPlayingContent(el) {
    return !!el?.querySelector(':scope > header, :scope > [class*="_content_"]');
}

function isTidalFullscreenActive() {
    if (document.fullscreenElement || document.webkitFullscreenElement) return true;
    const roots = Array.from(document.querySelectorAll('[data-test="new-now-playing"]'));
    if (performance.now() < fsExitedUntil) {
        const hasVisibleNormal = roots.some(el => !isRootFullscreen(el) && !isRootHidden(el) && hasActiveNowPlayingContent(el));
        if (hasVisibleNormal) return false;
    }
    for (const el of roots) {
        if (isRootFullscreen(el) && !isRootHidden(el) && hasActiveNowPlayingContent(el)) {
            return true;
        }
    }
    return false;
}

function getActiveNowPlayingRoot() {
    const roots = Array.from(document.querySelectorAll('[data-test="new-now-playing"]'));
    if (roots.length === 0) return null;

    const fullscreenActive = isTidalFullscreenActive();

    if (fullscreenActive) {
        const fsActive = roots.find(el => isRootFullscreen(el) && !isRootHidden(el) && hasActiveNowPlayingContent(el));
        if (fsActive) return fsActive;
        const fsAny = roots.find(el => isRootFullscreen(el) && !isRootHidden(el)) || roots.find(el => isRootFullscreen(el));
        if (fsAny) return fsAny;
    }

    const normalVisibleContent = roots.find(el => !isRootFullscreen(el) && !isRootHidden(el) && hasActiveNowPlayingContent(el));
    if (normalVisibleContent) return normalVisibleContent;

    const anyVisibleContent = roots.find(el => !isRootHidden(el) && hasActiveNowPlayingContent(el));
    if (anyVisibleContent) return anyVisibleContent;

    const anyContent = roots.find(el => hasActiveNowPlayingContent(el));
    if (anyContent) return anyContent;

    return roots.find(el => !isRootFullscreen(el)) || roots[0];
}

if (typeof LYPLUS_setBgConfig === 'function') {
    LYPLUS_setBgConfig({
        dynamicPlayerSelectors: ['#wimp'],
        blurContainerParentSelector: '#wimp [data-test="new-now-playing"]',
        getBlurContainerParent: () => getActiveNowPlayingRoot(),
        mutationObserverRootSelector: '#wimp',
        artworkSelector: 'img[data-test="now-playing-artwork"], [data-test="now-playing-artwork"] img, img[data-test="current-media-imagery"], [data-test="current-media-imagery"] img'
    });
}

function isExcludedTidalLoopMedia(el, videoOne) {
    if (!el || el === videoOne) return false;
    if (el.closest?.('amp-ambient-video, [data-test*="artwork"], [data-test*="imagery"]')) return true;
    if (el.tagName === 'VIDEO' && (el.loop || el.hasAttribute('loop') || el.hasAttribute('data-loop') || el.muted)) {
        return true;
    }
    return false;
}

function getTidalMediaElement() {
    if (cachedMediaEl && cachedMediaEl.isConnected && !cachedMediaEl.paused && !cachedMediaEl.ended && cachedMediaEl.readyState >= 1) {
        return cachedMediaEl;
    }
    const candidates = [];
    const videoOne = document.getElementById('video-one');
    if (videoOne) candidates.push(videoOne);
    document.querySelectorAll('audio, video:not([data-loop])').forEach(el => {
        if (!isExcludedTidalLoopMedia(el, videoOne)) {
            candidates.push(el);
        }
    });

    for (const el of candidates) {
        if (el.isConnected && !el.paused && !el.ended && el.readyState >= 1) {
            cachedMediaEl = el;
            return el;
        }
    }
    if (cachedMediaEl && cachedMediaEl.isConnected && (cachedMediaEl.currentTime > 0 || cachedMediaEl.currentSrc || cachedMediaEl.src || cachedMediaEl.readyState > 0)) {
        return cachedMediaEl;
    }
    for (const el of candidates) {
        if (el.isConnected && el.currentTime > 0) {
            cachedMediaEl = el;
            return el;
        }
    }
    for (const el of candidates) {
        if (el.isConnected && (el.currentSrc || el.src || el.readyState > 0)) {
            cachedMediaEl = el;
            return el;
        }
    }
    cachedMediaEl = (videoOne && videoOne.isConnected) ? videoOne : (candidates[0] || null);
    return cachedMediaEl;
}

function isTidalPlaying() {
    const el = getTidalMediaElement();
    if (el && typeof el.paused === 'boolean') {
        return !el.paused && !el.ended;
    }
    return lastSyncPlaying;
}

function getInterpolatedTime() {
    const el = getTidalMediaElement();
    if (el && typeof el.currentTime === 'number' && Number.isFinite(el.currentTime) && (el.currentTime > 0 || lastKnownTime === 0)) {
        return el.currentTime;
    }
    if (isTidalPlaying() && lastSyncPerfTime !== null) {
        const rate = (el && typeof el.playbackRate === 'number' && el.playbackRate > 0)
            ? el.playbackRate
            : lastSyncRate;
        return lastKnownTime + Math.max(0, (performance.now() - lastSyncPerfTime) / 1000) * rate;
    }
    return lastKnownTime;
}

const uiConfig = {
    patchParent: '#lyplus-patch-container',
    selectors: ['#lyplus-patch-container', '#lyrics-plus-panel'],
    buttonParent: '[data-lyplus-btn-parent="true"]',
    disableNativeTick: true,
    getCurrentTime: () => getInterpolatedTime(),
    isPlaying: () => isTidalPlaying(),
    seekTo: (time) => {
        lastKnownTime = time;
        lastSyncPerfTime = performance.now();
        window.postMessage({ type: 'LYPLUS_SEEK_TO', time }, '*');
    }
};

function isSameSong(a, b) {
    if (!a || !b || !a.title || !b.title) return false;
    return a.title === b.title && a.artist === b.artist && (a.album || '') === (b.album || '');
}

function renderPendingDisplayState() {
    if (!pendingDisplayState) return;
    if (pendingDisplayState.type === 'lyrics') {
        LyricsPlusAPI.displayLyrics(...pendingDisplayState.args);
    } else if (pendingDisplayState.type === 'notFound') {
        LyricsPlusAPI.displaySongNotFound(...pendingDisplayState.args);
    } else if (pendingDisplayState.type === 'error') {
        LyricsPlusAPI.displaySongError(...pendingDisplayState.args);
    }
}

function syncButtonsWrapperPlacement(root, lyricsPanel) {
    const activeRoot = root || getActiveNowPlayingRoot();
    const targetPanel = lyricsPanel
        || activeRoot?.querySelector('[data-test="now-playing-lyrics"]')
        || (!activeRoot ? document.getElementById('lyrics-plus-panel') : null);
    const hasActiveLyrics = !!(
        targetPanel &&
        !targetPanel.closest?.('[class*="_panelWrapperHidden_"], [hidden], [aria-hidden="true"]') &&
        (!activeRoot || activeRoot.classList.contains('lyplus-active') || activeRoot.querySelector('[data-lyplus-patch]'))
    );
    const isFs = isTidalFullscreenActive();
    const btnParent = (hasActiveLyrics && isFs && activeRoot && !isRootHidden(activeRoot))
        ? activeRoot
        : (hasActiveLyrics ? targetPanel : null);

    document.querySelectorAll('[data-lyplus-btn-parent]').forEach(el => {
        if (el !== btnParent) el.removeAttribute('data-lyplus-btn-parent');
    });
    if (!btnParent) return;

    if (btnParent.getAttribute('data-lyplus-btn-parent') !== 'true') {
        btnParent.setAttribute('data-lyplus-btn-parent', 'true');
    }

    const buttonsWrapper = document.getElementById('lyrics-plus-buttons-wrapper');
    if (buttonsWrapper && buttonsWrapper.parentElement !== btnParent) {
        btnParent.appendChild(buttonsWrapper);
    }
}

function syncFullscreenContainerClass() {
    const isFs = isTidalFullscreenActive();
    document.getElementById('lyrics-plus-container')?.classList.toggle('fullscreen', isFs);
    document.getElementById('wimp')?.classList.toggle('lyplus-fullscreen', isFs);
    syncButtonsWrapperPlacement();
}

const LyricsPlusAPI = {
    displayLyrics: (lyrics, songInfo, displayMode, settings, ...rest) => {
        pendingDisplayState = {
            type: 'lyrics',
            songInfo,
            args: [lyrics, songInfo, displayMode, settings, ...rest]
        };
        if (!lyricsRendererInstance) return;
        const res = lyricsRendererInstance.displayLyrics(lyrics, songInfo, displayMode, settings, ...rest);
        syncFullscreenContainerClass();
        refreshScrollBindingAndPosition();
        return res;
    },
    displaySongNotFound: (...args) => {
        pendingDisplayState = {
            type: 'notFound',
            songInfo: args[0] || LYPLUS_currentSong,
            args
        };
        return lyricsRendererInstance?.displaySongNotFound(...args);
    },
    displaySongError: (...args) => {
        pendingDisplayState = {
            type: 'error',
            songInfo: args[0] || LYPLUS_currentSong,
            args
        };
        return lyricsRendererInstance?.displaySongError(...args);
    },
    cleanupLyrics: () => {
        pendingDisplayState = null;
        return lyricsRendererInstance?.cleanupLyrics();
    },
    updateDisplayMode: (lyrics, displayMode, settings) => {
        if (pendingDisplayState && pendingDisplayState.type === 'lyrics') {
            pendingDisplayState.args[0] = lyrics;
            pendingDisplayState.args[2] = displayMode;
            pendingDisplayState.args[3] = settings;
        }
        if (!lyricsRendererInstance) return;
        const res = lyricsRendererInstance.updateDisplayMode(lyrics, displayMode, settings);
        syncFullscreenContainerClass();
        refreshScrollBindingAndPosition();
        return res;
    },
    updateCurrentTick: (currentTime, ...args) => {
        if (lyricsRendererInstance) {
            if (lyricsRendererInstance._containerDisplayCache !== 'block' && lyricsRendererInstance.lyricsContainer?.isConnected) {
                lyricsRendererInstance._containerDisplayCache = undefined;
            }
            if (!lyricsRendererInstance._scrollPaddingTopCache) {
                lyricsRendererInstance._scrollPaddingTopCache = undefined;
            }
        }
        return lyricsRendererInstance?.updateCurrentTick(currentTime, ...args);
    },
    setPlaybackState: (...args) => lyricsRendererInstance?.setPlaybackState(...args),
    setTranslationLoading: (...args) => lyricsRendererInstance?.setTranslationLoading(...args),
    showToast: (...args) => lyricsRendererInstance?.showToast(...args),
    setUserOffset: (...args) => lyricsRendererInstance?.setUserOffset(...args),
    setAvailableProviders: (...args) => lyricsRendererInstance?.setAvailableProviders(...args)
};

function injectPlatformCSS() {
    if (document.querySelector('link[data-lyrics-plus-platform-style]')) return;
    const linkElement = document.createElement('link');
    linkElement.rel = 'stylesheet';
    linkElement.type = 'text/css';
    const pBrowser = typeof browser !== 'undefined' ? browser : (typeof chrome !== 'undefined' ? chrome : null);
    if (!pBrowser?.runtime?.getURL) {
        console.warn('Tidal: runtime.getURL unavailable, skipping CSS inject');
        return;
    }
    linkElement.href = pBrowser.runtime.getURL('src/modules/tidal/style.css');
    linkElement.setAttribute('data-lyrics-plus-platform-style', 'true');
    document.head.appendChild(linkElement);
}

function injectDOMScript() {
    const pBrowser = typeof browser !== 'undefined' ? browser : (typeof chrome !== 'undefined' ? chrome : null);
    if (!pBrowser?.runtime?.getURL) {
        console.warn('TIDAL: runtime.getURL unavailable, skipping DOM script inject');
        return;
    }
    const script = document.createElement('script');
    script.src = pBrowser.runtime.getURL('src/inject/tidal/songTracker.js');
    script.onload = function () { this.remove(); };
    (document.head || document.documentElement).appendChild(script);

    const parser = document.createElement('script');
    parser.src = pBrowser.runtime.getURL('src/lib/parser.js');
    parser.type = 'module';
    parser.onload = function () { this.remove(); };
    (document.head || document.documentElement).appendChild(parser);
}

function isNewUI() {
    return !!(
        document.querySelector('[data-test="toggle-lyrics"]') ||
        document.querySelector('[data-test="new-now-playing"]')
    );
}

function refreshScrollBindingAndPosition() {
    if (!lyricsRendererInstance || !lyricsRendererInstance.lyricsContainer) return;

    lyricsRendererInstance.lyricsContainer.style.display = 'block';
    lyricsRendererInstance._containerDisplayCache = undefined;
    lyricsRendererInstance._scrollPaddingTopCache = undefined;
    lyricsRendererInstance._springConfigCache = null;

    lyricsRendererInstance.scrollEventHandlerAttached = false;
    lyricsRendererInstance._attachScrollListeners();
    lyricsRendererInstance._setupContainerObserver();

    if (lyricsRendererInstance.visibilityObserver) {
        lyricsRendererInstance.visibilityObserver.disconnect();
    }
    lyricsRendererInstance.visibilityObserver = lyricsRendererInstance._setupVisibilityTracking();

    if (lyricsRendererInstance.resizeObserver) {
        lyricsRendererInstance.resizeObserver.disconnect();
    }
    lyricsRendererInstance._setupResizeObserver();

    requestAnimationFrame(() => {
        if (!lyricsRendererInstance || !lyricsRendererInstance.lyricsContainer) return;
        lyricsRendererInstance._containerDisplayCache = undefined;
        lyricsRendererInstance._scrollPaddingTopCache = undefined;
        syncFullscreenContainerClass();
        const activeLine =
            lyricsRendererInstance.currentPrimaryActiveLine ||
            lyricsRendererInstance.cachedLyricsLines?.[0];
        if (activeLine) {
            lyricsRendererInstance._updatePositionClassesAndScroll(activeLine, true, 0);
            lyricsRendererInstance._scrollToActiveLine(activeLine, true, true, 0);
        }
        lyricsRendererInstance._runScheduledSync(true);
    });
}

// ============================================================
// NEW UI (2024+)
// ============================================================

function getNowPlayingRoot(el) {
    return el?.closest?.('[data-test="new-now-playing"], #nowPlaying') || null;
}

function syncWimpState() {
    const wimp = document.getElementById('wimp');
    const roots = Array.from(document.querySelectorAll('[data-test="new-now-playing"]'));

    roots.forEach(nnp => {
        nnp.classList.toggle('has-blur-container', !!nnp.querySelector('.lyplus-blur-container'));
    });

    if (!wimp) return;

    const isEnabled = typeof currentSettings === 'undefined' || currentSettings.isEnabled !== false;
    wimp.classList.toggle('lyplus-enabled', isEnabled);

    if (typeof currentSettings !== 'undefined') {
        wimp.classList.toggle('dynamic-player', !!currentSettings.dynamicPlayer);
    }

    const nonFsRoots = roots.filter(el => !isRootFullscreen(el));
    const nonFsHidden = nonFsRoots.length > 0 && nonFsRoots.every(el => isRootHidden(el));
    wimp.classList.toggle('has-hidden-now-playing', nonFsHidden);
    wimp.classList.toggle('lyplus-fullscreen', isTidalFullscreenActive());
}

function syncBlurContainerToActiveRoot() {
    const targetRoot = getActiveNowPlayingRoot();
    if (!targetRoot) {
        syncWimpState();
        return;
    }

    const shouldHaveBlur = (typeof currentSettings !== 'undefined' && currentSettings.dynamicPlayer) || isTidalFullscreenActive();
    let attached = typeof LYPLUS_attachBgContainer === 'function'
        ? LYPLUS_attachBgContainer(targetRoot)
        : false;

    if (!attached) {
        const existingBlur = document.querySelector('.lyplus-blur-container');
        if (existingBlur) {
            if (existingBlur.parentElement !== targetRoot) {
                targetRoot.prepend(existingBlur);
            }
            attached = true;
        }
    }

    if (!attached && shouldHaveBlur && typeof LYPLUS_setupBlurEffect === 'function') {
        const created = LYPLUS_setupBlurEffect();
        if (created && created.parentElement !== targetRoot) {
            targetRoot.prepend(created);
        }
        if (created && LYPLUS_currentSong?.artwork && typeof LYPLUS_requestProcessNewArtwork === 'function') {
            LYPLUS_requestProcessNewArtwork(LYPLUS_currentSong.artwork);
        }
    }

    if (typeof handleResize === 'function') {
        handleResize();
    }

    syncWimpState();
}

function hideTidalLyricsIn(root) {
    if (!root) return;
    root.classList.add('lyplus-active');
    const line = root.querySelector('span[data-test="lyrics-line"]');
    const container = line?.parentElement?.parentElement;
    if (container && !container.hasAttribute('data-lyplus-patch') && container.id !== 'lyplus-patch-container') {
        const tidalClasses = Array.from(container.classList).filter(c => c.startsWith('_'));
        if (!container.dataset.lyplusSavedClasses && tidalClasses.length) {
            container.dataset.lyplusSavedClasses = tidalClasses.join(' ');
        }
        tidalClasses.forEach(c => container.classList.remove(c));
    }
}

function restoreTidalLyricsIn(root) {
    if (!root) return;
    root.classList.remove('lyplus-active');
    delete root.dataset.lyplusForcedOpen;
    const line = root.querySelector('span[data-test="lyrics-line"]');
    const container = line?.parentElement?.parentElement;
    if (container) {
        const saved = container.dataset.lyplusSavedClasses;
        if (saved) {
            saved.split(' ').forEach(c => { if (c) container.classList.add(c); });
            delete container.dataset.lyplusSavedClasses;
        }
    }
    root.querySelector('[data-lyplus-patch]')?.remove();
    root.querySelector('[data-lyplus-fallback-panel]')?.remove();
    root.removeAttribute('data-lyplus-btn-parent');
    syncButtonsWrapperPlacement(root, null);
}

function getOrCreateLyricsPanel(root) {
    let lyricsPanel = root.querySelector('[data-test="now-playing-lyrics"]');
    if (lyricsPanel) return lyricsPanel;

    if (root.dataset.lyplusForcedOpen === 'true') {
        const rightPane = root.querySelector('[class*="_panelWrapper_"]')
            || root.querySelector('[class*="_content_"] > :last-child')
            || root.querySelector('[class*="_content_"]');
        if (rightPane) {
            lyricsPanel = document.createElement('div');
            lyricsPanel.setAttribute('data-test', 'now-playing-lyrics');
            lyricsPanel.setAttribute('data-lyplus-fallback-panel', 'true');
            rightPane.appendChild(lyricsPanel);
            return lyricsPanel;
        }
    }
    return null;
}

function isLyricsToggleActive(nativeLyricsBtn, root) {
    return nativeLyricsBtn?.getAttribute('aria-pressed') === 'true' || root?.dataset?.lyplusForcedOpen === 'true';
}

function ensureCustomButton(nativeLyricsBtn, buttonsContainer, root) {
    let customBtn = buttonsContainer.querySelector('[data-lyplus-custom-btn]');
    if (customBtn) return customBtn;

    customBtn = document.createElement('button');
    customBtn.setAttribute('type', 'button');
    customBtn.setAttribute('data-lyplus-custom-btn', 'true');
    customBtn.innerHTML = nativeLyricsBtn.innerHTML;
    buttonsContainer.insertBefore(customBtn, nativeLyricsBtn);

    customBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();

        const isNativeDisabled = nativeLyricsBtn.disabled || nativeLyricsBtn.getAttribute('aria-disabled') === 'true';
        if (!isNativeDisabled) {
            delete root.dataset.lyplusForcedOpen;
            nativeLyricsBtn.click();
            setTimeout(() => {
                if (nativeLyricsBtn.getAttribute('aria-pressed') !== 'true' && !root.querySelector('[data-lyplus-patch]')) {
                    root.dataset.lyplusForcedOpen = 'true';
                    syncCustomButtonState(nativeLyricsBtn, buttonsContainer, root);
                    ensureLyricsPatchContainer(root);
                }
            }, 120);
        } else {
            const nextOpen = root.dataset.lyplusForcedOpen !== 'true';
            if (nextOpen) {
                root.dataset.lyplusForcedOpen = 'true';
                syncCustomButtonState(nativeLyricsBtn, buttonsContainer, root);
                ensureLyricsPatchContainer(root);
            } else {
                restoreTidalLyricsIn(root);
                syncCustomButtonState(nativeLyricsBtn, buttonsContainer, root);
            }
        }
    });

    return customBtn;
}

function syncCustomButtonState(nativeLyricsBtn, buttonsContainer, root) {
    const customBtn = buttonsContainer.querySelector('[data-lyplus-custom-btn]');
    if (!customBtn) return;

    const siblings = Array.from(buttonsContainer.querySelectorAll('button:not([data-lyplus-custom-btn])'));
    let activeClass = '', inactiveClass = '';
    siblings.forEach(btn => {
        Array.from(btn.classList).forEach(c => {
            if (c.toLowerCase().includes('primary') || c.toLowerCase().includes('active')) activeClass = c;
            if (c.toLowerCase().includes('secondary') || c.toLowerCase().includes('inactive')) inactiveClass = c;
        });
    });

    const baseClasses = siblings[0]
        ? Array.from(siblings[0].classList).filter(c => c !== activeClass && c !== inactiveClass)
        : [];

    const isActive = isLyricsToggleActive(nativeLyricsBtn, root);
    customBtn.className = baseClasses.join(' ');
    customBtn.setAttribute('data-lyplus-custom-btn', 'true');
    customBtn.removeAttribute('disabled');
    customBtn.setAttribute('aria-disabled', 'false');

    if (isActive && activeClass) {
        customBtn.classList.add(activeClass);
        customBtn.setAttribute('aria-pressed', 'true');
    } else {
        if (inactiveClass) customBtn.classList.add(inactiveClass);
        customBtn.setAttribute('aria-pressed', 'false');
    }
}

function ensureLyricsPatchContainer(root) {
    if (!root || isRootHidden(root)) return;

    const activeRoot = getActiveNowPlayingRoot();
    if (activeRoot && root !== activeRoot) return;

    syncBlurContainerToActiveRoot();
    if (isTidalFullscreenActive()) {
        ensureFullscreenSongInfo(root);
    }

    const lyricsPanel = getOrCreateLyricsPanel(root);
    if (!lyricsPanel) return;

    hideTidalLyricsIn(root);

    let patchWrapper = lyricsPanel.querySelector('[data-lyplus-patch]');
    if (!patchWrapper) {
        patchWrapper = document.createElement('div');
        patchWrapper.setAttribute('data-lyplus-patch', 'true');
        lyricsPanel.appendChild(patchWrapper);
    }

    document.querySelectorAll('[data-lyplus-patch]').forEach(el => {
        if (el !== patchWrapper && el.id === 'lyplus-patch-container') {
            el.removeAttribute('id');
        }
    });
    patchWrapper.id = 'lyplus-patch-container';
    syncButtonsWrapperPlacement(root, lyricsPanel);

    if (!lyricsRendererInstance && typeof LyricsPlusRenderer !== 'undefined') {
        lyricsRendererInstance = new LyricsPlusRenderer(uiConfig);
    }

    if (!lyricsRendererInstance) return;

    lyricsRendererInstance.uiConfig.patchParent = '#lyplus-patch-container';
    lyricsRendererInstance.uiConfig.buttonParent = '[data-lyplus-btn-parent="true"]';

    const existingContainer = document.getElementById('lyrics-plus-container');
    const wasMoved = !patchWrapper.contains(existingContainer) && !!lyricsRendererInstance.lyricsContainer;
    if (wasMoved) {
        patchWrapper.appendChild(lyricsRendererInstance.lyricsContainer);
    }

    const renderedForCurrentSong = isSameSong(lyricsRendererInstance.lastKnownSongInfo, LYPLUS_currentSong);
    const hasRenderedDOM = !!(
        renderedForCurrentSong &&
        lyricsRendererInstance.lyricsContainer &&
        patchWrapper.contains(lyricsRendererInstance.lyricsContainer) &&
        (
            (lyricsRendererInstance.cachedLyricsLines?.length > 0 && lyricsRendererInstance.lyricsContainer.querySelector('.lyrics-line')) ||
            lyricsRendererInstance.lyricsContainer.classList.contains('plain-text-mode') ||
            lyricsRendererInstance.lyricsContainer.classList.contains('lyrics-plus-message')
        )
    );

    const isLoadingCurrent = !!(
        lyricsRendererInstance.lyricsContainer &&
        patchWrapper.contains(lyricsRendererInstance.lyricsContainer) &&
        lyricsRendererInstance.lyricsContainer.querySelector('.loading-container')
    );

    if (hasRenderedDOM) {
        if (wasMoved) {
            lyricsRendererInstance.restore();
            const activeMedia = getTidalMediaElement();
            if (activeMedia) lyricsRendererInstance._playerElement = activeMedia;
            refreshScrollBindingAndPosition();
        } else {
            syncFullscreenContainerClass();
        }
    } else if (pendingDisplayState && (!LYPLUS_currentSong?.title || isSameSong(pendingDisplayState.songInfo, LYPLUS_currentSong))) {
        renderPendingDisplayState();
    } else if (!isLoadingCurrent && LYPLUS_currentSong?.title && typeof fetchAndDisplayLyrics === 'function') {
        lyricsRendererInstance.lyricsContainer = null;
        fetchAndDisplayLyrics(LYPLUS_currentSong, true);
    }
}

function setupNowPlayingInstance(nativeLyricsBtn) {
    const buttonsContainer = nativeLyricsBtn.parentElement;
    if (!buttonsContainer) return;

    const root = getNowPlayingRoot(nativeLyricsBtn) || buttonsContainer.parentElement;
    if (!root) return;

    nativeLyricsBtn.style.display = 'none';
    ensureCustomButton(nativeLyricsBtn, buttonsContainer, root);
    syncCustomButtonState(nativeLyricsBtn, buttonsContainer, root);

    if (!nativeLyricsBtn.hasAttribute('data-lyplus-observed')) {
        nativeLyricsBtn.setAttribute('data-lyplus-observed', 'true');

        new MutationObserver(() => {
            if (nativeLyricsBtn.getAttribute('aria-pressed') === 'true') {
                delete root.dataset.lyplusForcedOpen;
            }
            syncCustomButtonState(nativeLyricsBtn, buttonsContainer, root);
            if (isLyricsToggleActive(nativeLyricsBtn, root)) {
                ensureLyricsPatchContainer(root);
                setTimeout(() => ensureLyricsPatchContainer(root), 80);
            } else {
                restoreTidalLyricsIn(root);
            }
        }).observe(nativeLyricsBtn, {
            attributes: true,
            attributeFilter: ['aria-pressed', 'aria-disabled', 'disabled', 'class']
        });
    }

    if (isLyricsToggleActive(nativeLyricsBtn, root) && !isRootHidden(root)) {
        ensureLyricsPatchContainer(root);
    }
}

function ensureLyricsNewUI() {
    document.querySelectorAll('[data-test="toggle-lyrics"]').forEach(setupNowPlayingInstance);
    syncBlurContainerToActiveRoot();
}

// ============================================================
// OLD UI (legacy tablist)
// ============================================================
function ensureLyricsTab() {
    const tablist = document.querySelector('[role="tablist"]');
    if (!tablist) return;

    const panelContainer = tablist.parentNode;
    if (!panelContainer) return;

    const originalLyricsTab = tablist.querySelector('[data-test="tabs-lyrics"]');
    if (originalLyricsTab) originalLyricsTab.style.display = 'none';

    let customLyricsTab = document.getElementById('lyrics-plus-tab');
    if (!customLyricsTab) {
        customLyricsTab = document.createElement('li');
        const sibling = tablist.querySelector('[role="tab"]:not(#lyrics-plus-tab)');
        customLyricsTab.className = sibling
            ? sibling.className.replace(/\s*\S*active\S*/gi, '').trim()
            : '';
        customLyricsTab.dataset.test = 'tabs-lyrics-plus';
        customLyricsTab.id = 'lyrics-plus-tab';
        customLyricsTab.setAttribute('role', 'tab');
        customLyricsTab.setAttribute('aria-selected', 'false');
        customLyricsTab.setAttribute('aria-disabled', 'false');
        customLyricsTab.setAttribute('data-rttab', 'true');
        customLyricsTab.innerHTML = `<svg viewBox="0 0 20 20"><use href="#general__lyrics"></use></svg><span data-wave-color="textDefault" class="wave-text-description-demi">Lyrics</span>`;

        customLyricsTab.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (customLyricsTab.getAttribute('aria-selected') === 'true') return;

            const currentTablist = document.querySelector('[role="tablist"]');
            const activeClass = (() => {
                const activeTab = currentTablist?.querySelector('[role="tab"][aria-selected="true"]');
                if (!activeTab) return null;
                return Array.from(activeTab.classList).find(c => c.toLowerCase().includes('active'));
            })();

            currentTablist?.querySelectorAll('[role="tab"]').forEach(tab => {
                tab.setAttribute('aria-selected', 'false');
                if (activeClass) tab.classList.remove(activeClass);
            });
            currentTablist?.parentNode?.querySelectorAll('[role="tabpanel"]:not(#lyrics-plus-panel)').forEach(panel => {
                panel.style.display = 'none';
                panel.classList.remove('react-tabs__tab-panel--selected');
            });

            customLyricsTab.setAttribute('aria-selected', 'true');
            if (activeClass) customLyricsTab.classList.add(activeClass);

            const lyricsPanel = document.getElementById('lyrics-plus-panel');
            if (lyricsPanel) {
                lyricsPanel.style.display = 'block';
                lyricsPanel.classList.add('react-tabs__tab-panel--selected');
                refreshScrollBindingAndPosition();
            }
        });
    }

    if (!tablist.contains(customLyricsTab)) tablist.appendChild(customLyricsTab);

    let lyricsPanel = document.getElementById('lyrics-plus-panel');
    if (!lyricsPanel) {
        const firstPanel = panelContainer.querySelector('div[role="tabpanel"]:not(#lyrics-plus-panel)');
        lyricsPanel = document.createElement('div');
        lyricsPanel.id = 'lyrics-plus-panel';
        lyricsPanel.className = firstPanel ? firstPanel.className : '';
        lyricsPanel.setAttribute('role', 'tabpanel');
        lyricsPanel.style.display = 'none';
        lyricsPanel.setAttribute('aria-labelledby', 'lyrics-plus-tab');
    }

    if (!panelContainer.contains(lyricsPanel)) panelContainer.appendChild(lyricsPanel);
    customLyricsTab.setAttribute('aria-controls', 'lyrics-plus-panel');

    let patchWrapper = document.getElementById('lyplus-patch-container');
    if (!patchWrapper) {
        patchWrapper = document.createElement('div');
        patchWrapper.id = 'lyplus-patch-container';
    }
    if (!lyricsPanel.contains(patchWrapper)) lyricsPanel.appendChild(patchWrapper);

    lyricsPanel.setAttribute('data-lyplus-btn-parent', 'true');

    if (!lyricsRendererInstance && typeof LyricsPlusRenderer !== 'undefined') {
        lyricsRendererInstance = new LyricsPlusRenderer({
            ...uiConfig,
            buttonParent: '#lyrics-plus-panel'
        });
    }

    if (lyricsRendererInstance) {
        lyricsRendererInstance.uiConfig.patchParent = '#lyplus-patch-container';
        lyricsRendererInstance.uiConfig.buttonParent = '#lyrics-plus-panel';

        if (!document.getElementById('lyrics-plus-container')) {
            if (lyricsRendererInstance.lyricsContainer && isSameSong(lyricsRendererInstance.lastKnownSongInfo, LYPLUS_currentSong)) {
                patchWrapper.appendChild(lyricsRendererInstance.lyricsContainer);
                lyricsRendererInstance.restore();
                refreshScrollBindingAndPosition();
            } else if (pendingDisplayState && (!LYPLUS_currentSong?.title || isSameSong(pendingDisplayState.songInfo, LYPLUS_currentSong))) {
                renderPendingDisplayState();
            } else if (LYPLUS_currentSong?.title && typeof fetchAndDisplayLyrics === 'function') {
                lyricsRendererInstance.lyricsContainer = null;
                fetchAndDisplayLyrics(LYPLUS_currentSong, true);
            }
        }
    }

    tablist.querySelectorAll('[role="tab"]:not(#lyrics-plus-tab)').forEach(tab => {
        if (!tab.hasAttribute('data-lyrics-plus-listener')) {
            tab.setAttribute('data-lyrics-plus-listener', 'true');
            tab.addEventListener('click', () => {
                setTimeout(() => {
                    const lTab = document.getElementById('lyrics-plus-tab');
                    const lPanel = document.getElementById('lyrics-plus-panel');
                    const activeClass = (() => {
                        const activeTab = document.querySelector('[role="tablist"] [role="tab"][aria-selected="true"]');
                        if (!activeTab) return null;
                        return Array.from(activeTab.classList).find(c => c.toLowerCase().includes('active'));
                    })();

                    if (lTab) {
                        lTab.setAttribute('aria-selected', 'false');
                        if (activeClass) lTab.classList.remove(activeClass);
                    }
                    if (lPanel) {
                        lPanel.style.display = 'none';
                        lPanel.classList.remove('react-tabs__tab-panel--selected');
                    }

                    const currentTablist = document.querySelector('[role="tablist"]');
                    currentTablist?.querySelectorAll('[role="tab"]:not(#lyrics-plus-tab)').forEach(t => {
                        t.setAttribute('aria-selected', 'false');
                        if (activeClass) t.classList.remove(activeClass);
                    });
                    currentTablist?.parentNode?.querySelectorAll('[role="tabpanel"]:not(#lyrics-plus-panel)').forEach(panel => {
                        panel.style.display = '';
                        panel.classList.remove('react-tabs__tab-panel--selected');
                    });

                    tab.setAttribute('aria-selected', 'true');
                    if (activeClass) tab.classList.add(activeClass);

                    const panelId = tab.getAttribute('aria-controls');
                    if (panelId) {
                        const targetPanel = document.getElementById(panelId);
                        if (targetPanel) {
                            targetPanel.style.display = '';
                            targetPanel.classList.add('react-tabs__tab-panel--selected');
                        }
                    }
                }, 10);
            });
        }
    });

    if (customLyricsTab.getAttribute('aria-selected') === 'true') {
        lyricsPanel.style.display = 'block';
    }
}

function ensureLyricsUI() {
    if (isNewUI()) {
        ensureLyricsNewUI();
    } else {
        ensureLyricsTab();
    }
}

function handleVisibilityOrFullscreenTransition() {
    const activeRoot = getActiveNowPlayingRoot();
    const isVisibleNow = !!(activeRoot && !isRootHidden(activeRoot));
    const isFsNow = isTidalFullscreenActive();

    syncBlurContainerToActiveRoot();

    const btn = activeRoot?.querySelector('[data-test="toggle-lyrics"]');
    const lyricsShouldBeAttached = !!(
        activeRoot &&
        isVisibleNow &&
        (isLyricsToggleActive(btn, activeRoot) || (!btn && !!activeRoot.querySelector('[data-test="now-playing-lyrics"]')))
    );
    const existingLyricsContainer = document.getElementById('lyrics-plus-container');
    const needsLyricsAttach = !!(
        lyricsShouldBeAttached &&
        (!existingLyricsContainer || !activeRoot.contains(existingLyricsContainer))
    );

    if ((isVisibleNow && !wasNowPlayingVisible) || isFsNow !== wasFullscreenActive || activeRoot !== lastActiveRoot || needsLyricsAttach) {
        wasFullscreenActive = isFsNow;
        lastActiveRoot = activeRoot;
        ensureLyricsUI();
        if (lyricsShouldBeAttached) {
            ensureLyricsPatchContainer(activeRoot);
        }
        window.postMessage({ type: 'LYPLUS_REQUEST_TIME_SYNC' }, '*');
        refreshScrollBindingAndPosition();
    }

    if (isTidalFullscreenActive()) {
        ensureFullscreenSongInfo(activeRoot);
    }
    if (typeof applyFullscreenCursorState === 'function') {
        applyFullscreenCursorState();
    }

    wasNowPlayingVisible = isVisibleNow;
}

const uiObserver = new MutationObserver((mutations) => {
    let shouldCheckUI = false;
    let shouldSyncBg = false;
    let shouldCheckTransition = false;
    let shouldSyncButtons = false;
    let hasRelevantMutation = false;
    const panelRoots = new Set();

    mutations.forEach(mutation => {
        if (mutation.type === 'attributes') {
            const target = mutation.target;
            if (target?.nodeType !== 1) return;
            if (
                target.id === 'lyrics-plus-container' ||
                target.id === 'lyrics-plus-buttons-wrapper' ||
                target.classList?.contains('lyplus-blur-container') ||
                target.hasAttribute?.('data-lyplus-patch') ||
                target.closest?.('[data-lyplus-patch], #lyrics-plus-container, #lyrics-plus-buttons-wrapper, .lyplus-blur-container')
            ) {
                return;
            }
            if (mutation.attributeName === 'style' || mutation.attributeName === 'hidden' || mutation.attributeName === 'aria-hidden') {
                if (target.matches?.('[data-test="new-now-playing"], #nowPlaying, [class*="_fullscreen_"]')) {
                    shouldCheckTransition = true;
                    hasRelevantMutation = true;
                }
                return;
            }
            if (
                target.matches?.('#wimp, [data-test="new-now-playing"], #nowPlaying, [class*="_fullscreen_"]') ||
                target.closest?.('[data-test="new-now-playing"]')
            ) {
                shouldCheckTransition = true;
                hasRelevantMutation = true;
                if (target.matches?.('[class*="_panelWrapper_"], [data-test="now-playing-lyrics"]')) {
                    shouldSyncButtons = true;
                }
            }
            return;
        }

        if (mutation.type !== 'childList') return;

        Array.from(mutation.addedNodes).forEach(node => {
            if (node.nodeType !== 1) return;

            if (
                node.classList?.contains('lyplus-blur-container') ||
                node.hasAttribute?.('data-lyplus-patch') ||
                node.hasAttribute?.('data-lyplus-custom-btn') ||
                node.hasAttribute?.('data-lyplus-fallback-panel') ||
                node.id === 'lyrics-plus-container' ||
                node.id === 'lyrics-plus-buttons-wrapper' ||
                node.closest?.('[data-lyplus-patch], .lyplus-blur-container')
            ) {
                return;
            }

            if (
                node.querySelector?.('[data-test="toggle-lyrics"]') ||
                node.querySelector?.('[role="tablist"]') ||
                node.matches?.('[data-test="toggle-lyrics"]') ||
                node.matches?.('[role="tablist"]')
            ) {
                shouldCheckUI = true;
                hasRelevantMutation = true;
            }

            if (
                node.matches?.('[data-test="new-now-playing"], header, [class*="_content_"], [class*="_fullscreen_"]') ||
                node.querySelector?.('[data-test="new-now-playing"]')
            ) {
                shouldSyncBg = true;
                shouldCheckTransition = true;
                hasRelevantMutation = true;
            }

            const lyricsPanelNode = node.matches?.('[data-test="now-playing-lyrics"]')
                ? node
                : node.querySelector?.('[data-test="now-playing-lyrics"]');

            if (lyricsPanelNode) {
                const root = getNowPlayingRoot(lyricsPanelNode) || lyricsPanelNode.parentElement;
                if (root) {
                    panelRoots.add(root);
                    hasRelevantMutation = true;
                }
            }
        });

        Array.from(mutation.removedNodes).forEach(node => {
            if (node.nodeType !== 1) return;
            if (
                node.classList?.contains('lyplus-blur-container') ||
                node.querySelector?.('.lyplus-blur-container') ||
                node.matches?.('[data-test="new-now-playing"], [class*="_fullscreen_"]') ||
                node.querySelector?.('[data-test="new-now-playing"], [class*="_fullscreen_"]')
            ) {
                shouldSyncBg = true;
                shouldCheckTransition = true;
                hasRelevantMutation = true;
            }
            if (
                node.matches?.('[data-test="now-playing-lyrics"], [data-lyplus-patch]') ||
                node.querySelector?.('[data-test="now-playing-lyrics"], [data-lyplus-patch]')
            ) {
                shouldSyncButtons = true;
                hasRelevantMutation = true;
            }
        });
    });

    if (!hasRelevantMutation && !shouldCheckUI && !shouldSyncBg && !shouldCheckTransition && !shouldSyncButtons && panelRoots.size === 0) {
        return;
    }

    syncWimpState();
    panelRoots.forEach(root => {
        hideTidalLyricsIn(root);
        ensureLyricsPatchContainer(root);
    });
    if (shouldSyncButtons) syncButtonsWrapperPlacement();
    if (shouldSyncBg) syncBlurContainerToActiveRoot();
    if (shouldCheckTransition) handleVisibilityOrFullscreenTransition();
    if (shouldCheckUI) setTimeout(ensureLyricsUI, 50);
    if (shouldSyncBg) setTimeout(syncBlurContainerToActiveRoot, 50);
    if (shouldCheckTransition) setTimeout(handleVisibilityOrFullscreenTransition, 60);
});

function startUiObserver() {
    const appRoot = document.body || document.getElementById('wimp');
    if (appRoot) {
        uiObserver.observe(appRoot, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class', 'style', 'hidden', 'aria-hidden']
        });

        const onFullscreenChange = () => {
            if (document.fullscreenElement || document.webkitFullscreenElement) {
                fsExitedUntil = 0;
            } else {
                fsExitedUntil = performance.now() + 800;
            }
            handleVisibilityOrFullscreenTransition();
            setTimeout(handleVisibilityOrFullscreenTransition, 50);
            setTimeout(handleVisibilityOrFullscreenTransition, 250);
        };
        document.addEventListener('fullscreenchange', onFullscreenChange, { passive: true });
        document.addEventListener('webkitfullscreenchange', onFullscreenChange, { passive: true });

        document.addEventListener('visibilitychange', () => {
            if (document.hidden) return;
            cachedMediaEl = null;
            const mediaEl = getTidalMediaElement();
            if (mediaEl && typeof mediaEl.currentTime === 'number' && Number.isFinite(mediaEl.currentTime)) {
                lastKnownTime = mediaEl.currentTime;
                lastSyncPerfTime = performance.now();
                lastSyncPlaying = !mediaEl.paused && !mediaEl.ended;
            }
            window.postMessage({ type: 'LYPLUS_REQUEST_TIME_SYNC' }, '*');
            if (lyricsRendererInstance) {
                lyricsRendererInstance._lastHighlightTime = undefined;
                lyricsRendererInstance._lastPredictiveTime = undefined;
                refreshScrollBindingAndPosition();
                setTimeout(() => {
                    if (!document.hidden && lyricsRendererInstance) {
                        window.postMessage({ type: 'LYPLUS_REQUEST_TIME_SYNC' }, '*');
                        lyricsRendererInstance._runScheduledSync(true);
                    }
                }, 120);
            }
        }, { passive: true });

        setTimeout(() => {
            ensureLyricsUI();
            handleVisibilityOrFullscreenTransition();
        }, 500);
        syncWimpState();
    } else {
        setTimeout(startUiObserver, 1000);
    }
}

function initialize() {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initialize);
        return;
    }
    injectPlatformCSS();
    injectDOMScript();
    startUiObserver();
}

window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data) return;
    const data = event.data;

    if (data.type === 'LYPLUS_TIME_UPDATE' && typeof data.currentTime === 'number') {
        lastKnownTime = data.currentTime;
        lastSyncPerfTime = typeof data.timestamp === 'number' ? data.timestamp : performance.now();
        if (typeof data.isPlaying === 'boolean') {
            lastSyncPlaying = data.isPlaying;
        }
        if (typeof data.playbackRate === 'number' && data.playbackRate > 0) {
            lastSyncRate = data.playbackRate;
        }
        if (lyricsRendererInstance) {
            const activeMedia = getTidalMediaElement();
            if (activeMedia) lyricsRendererInstance._playerElement = activeMedia;
        }
        LyricsPlusAPI.updateCurrentTick(data.currentTime, data);
        return;
    }

    if (data.type === 'LYPLUS_PLAYBACK_STATE' && typeof data.isPlaying === 'boolean') {
        lastSyncPlaying = data.isPlaying;
        const el = getTidalMediaElement();
        if (lyricsRendererInstance && el) {
            lyricsRendererInstance._playerElement = el;
        }
        if (el && typeof el.currentTime === 'number' && Number.isFinite(el.currentTime) && (el.currentTime > 0 || lastKnownTime === 0)) {
            lastKnownTime = el.currentTime;
        } else {
            lastKnownTime = getInterpolatedTime();
        }
        lastSyncPerfTime = performance.now();
        LyricsPlusAPI.setPlaybackState(data.isPlaying);
        if (data.isPlaying && !document.hidden && lyricsRendererInstance) {
            lyricsRendererInstance._runScheduledSync(false);
        }
        return;
    }

    if (data.type === 'LYPLUS_SONG_CHANGED') {
        LYPLUS_currentSong = data.songInfo;
        lastKnownTime = 0;
        lastSyncPerfTime = performance.now();
        syncBlurContainerToActiveRoot();
        updateFullscreenSongInfo(data.songInfo);

        const activeRoot = getActiveNowPlayingRoot();
        if (activeRoot && !isRootHidden(activeRoot)) {
            if (isTidalFullscreenActive()) ensureFullscreenSongInfo(activeRoot);
            const btn = activeRoot.querySelector('[data-test="toggle-lyrics"]');
            if (isLyricsToggleActive(btn, activeRoot)) {
                ensureLyricsPatchContainer(activeRoot);
            }
        }
    }
});

// ============================================================
// FULLSCREEN SONG INFO & AUTO-HIDE CURSOR / CONTROLS
// ============================================================
const TIDAL_MARQUEE_GAP = 60;
const TIDAL_MARQUEE_SPEED = 30;
const tidalMarqueePending = new Set();
const tidalMarqueeLastWidth = new WeakMap();
let tidalMarqueeFlushQueued = false;

const tidalSongTitleEl = document.createElement('p');
tidalSongTitleEl.id = 'lyrics-song-title';
tidalSongTitleEl.className = 'marquee-container';

const tidalSongArtistEl = document.createElement('p');
tidalSongArtistEl.id = 'lyrics-song-artist';
tidalSongArtistEl.className = 'marquee-container';

const tidalSongInfoElem = document.createElement('div');
tidalSongInfoElem.className = 'lyplus-tidal-song-info lyrics-song-container';
tidalSongInfoElem.append(tidalSongTitleEl, tidalSongArtistEl);

function queueTidalMarqueeMeasure(container) {
    tidalMarqueePending.add(container);
    if (tidalMarqueeFlushQueued) return;
    tidalMarqueeFlushQueued = true;
    requestAnimationFrame(flushTidalMarquee);
}

function flushTidalMarquee() {
    tidalMarqueeFlushQueued = false;
    const jobs = [];

    for (const container of tidalMarqueePending) {
        const wrapper = container.querySelector('.marquee-wrapper');
        const content = container.querySelector('.marquee-content');
        if (!wrapper || !content) continue;

        const cs = getComputedStyle(container);
        const available =
            container.clientWidth -
            (parseFloat(cs.paddingLeft) || 0) -
            (parseFloat(cs.paddingRight) || 0);
        const contentWidth = Math.ceil(content.getBoundingClientRect().width || content.scrollWidth);
        jobs.push({ container, wrapper, content, available, contentWidth });
    }
    tidalMarqueePending.clear();

    for (const { container, wrapper, content, available, contentWidth } of jobs) {
        const text = container.dataset.currentText || '';
        let duplicate = wrapper.querySelector('.marquee-duplicate');

        if (contentWidth > available && available > 0) {
            if (!duplicate) {
                duplicate = document.createElement('span');
                duplicate.className = 'marquee-content marquee-duplicate';
                duplicate.setAttribute('aria-hidden', 'true');
                wrapper.appendChild(duplicate);
            }
            duplicate.textContent = text;

            const scrollDistance = contentWidth + TIDAL_MARQUEE_GAP;
            const totalDuration = scrollDistance / TIDAL_MARQUEE_SPEED / 0.8;

            wrapper.style.setProperty('--marquee-distance', `${scrollDistance}px`);
            wrapper.style.setProperty('--total-duration', `${totalDuration.toFixed(2)}s`);
            wrapper.style.setProperty('--gap', `${TIDAL_MARQUEE_GAP}px`);

            container.classList.add('marquee-active');
            wrapper.classList.add('animate');
        } else {
            duplicate?.remove();
            container.classList.remove('marquee-active');
            wrapper.classList.remove('animate');
        }
    }
}

function updateTidalMarqueeText(container, text) {
    if (text !== undefined) {
        container.dataset.currentText = text;
    } else {
        text = container.dataset.currentText || '';
    }

    let wrapper = container.querySelector('.marquee-wrapper');
    let content = container.querySelector('.marquee-content');

    if (!wrapper || !content) {
        container.textContent = '';
        wrapper = document.createElement('div');
        wrapper.className = 'marquee-wrapper';

        content = document.createElement('span');
        content.className = 'marquee-content';
        content.textContent = text;

        wrapper.appendChild(content);
        container.appendChild(wrapper);
    } else if (content.textContent !== text) {
        content.textContent = text;
        wrapper.querySelector('.marquee-duplicate')?.remove();
        container.classList.remove('marquee-active');
        wrapper.classList.remove('animate');
    } else {
        return;
    }

    queueTidalMarqueeMeasure(container);
}

const tidalMarqueeResizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
        const width = Math.round(entry.contentRect.width);
        if (tidalMarqueeLastWidth.get(entry.target) === width) continue;
        tidalMarqueeLastWidth.set(entry.target, width);
        if (entry.target.dataset.currentText) queueTidalMarqueeMeasure(entry.target);
    }
});
tidalMarqueeResizeObserver.observe(tidalSongTitleEl);
tidalMarqueeResizeObserver.observe(tidalSongArtistEl);

function updateFullscreenSongInfo(songInfo = LYPLUS_currentSong) {
    let title = songInfo?.title || '';
    let artist = songInfo?.album && songInfo?.artist
        ? `${songInfo.artist} • ${songInfo.album}`
        : (songInfo?.artist || '');

    if (!title) {
        title = document.querySelector('[data-test="footer-track-title"]')?.textContent?.trim() || '';
    }
    if (!artist) {
        artist = document.querySelector('[data-test="grid-item-detail-text-title-artist"], [data-test="footer-player"] a[href*="/artist/"]')?.textContent?.trim() || '';
    }

    if (title) updateTidalMarqueeText(tidalSongTitleEl, title);
    if (artist) updateTidalMarqueeText(tidalSongArtistEl, artist);
}

function ensureFullscreenSongInfo(root) {
    const targetRoot = root || getActiveNowPlayingRoot();
    if (!targetRoot) return;

    const mediaAnchor = targetRoot.querySelector('[data-test="now-playing-artwork"], [data-test="current-media-imagery"]');
    const artworkCol =
        targetRoot.querySelector('[class*="_artworkWrapper_"]') ||
        mediaAnchor?.closest('[class*="_artwork_"], figure') ||
        mediaAnchor?.parentElement;
    if (!artworkCol) return;

    if (tidalSongInfoElem.parentElement !== artworkCol) {
        artworkCol.appendChild(tidalSongInfoElem);
    }
    updateFullscreenSongInfo();
}

const CURSOR_IDLE_DELAY = 2000;
let isFsCursorActive = false;
let isCursorHidden = false;
let fsIdleTimer = 0;
let fsLastActivity = 0;
let fsActivityAbort = null;

function setTidalCursorHidden(hidden) {
    if (isCursorHidden === hidden) return;
    isCursorHidden = hidden;
    document.documentElement.classList.toggle('lyplus-hide-cursor', hidden);
    document.body?.classList.toggle('lyplus-hide-cursor', hidden);
}

function hasOpenLyricsDropdown() {
    const trans = document.getElementById('lyrics-plus-translation-dropdown');
    const opts = document.getElementById('lyrics-plus-options-dropdown');
    return !!(
        (trans && !trans.classList.contains('hidden')) ||
        (opts && !opts.classList.contains('hidden'))
    );
}

function checkFullscreenIdle() {
    fsIdleTimer = 0;
    const remaining = CURSOR_IDLE_DELAY - (performance.now() - fsLastActivity);
    if (remaining > 16) {
        fsIdleTimer = setTimeout(checkFullscreenIdle, remaining);
        return;
    }
    if (!isFsCursorActive) return;
    if (hasOpenLyricsDropdown()) {
        fsIdleTimer = setTimeout(checkFullscreenIdle, CURSOR_IDLE_DELAY);
        return;
    }
    setTidalCursorHidden(true);
}

function onFullscreenUserActivity() {
    fsLastActivity = performance.now();
    if (isCursorHidden) setTidalCursorHidden(false);
    if (!fsIdleTimer) fsIdleTimer = setTimeout(checkFullscreenIdle, CURSOR_IDLE_DELAY);
}

function applyFullscreenCursorState() {
    const next = isTidalFullscreenActive();
    if (next === isFsCursorActive) return;
    isFsCursorActive = next;

    if (next) {
        fsActivityAbort = new AbortController();
        const opts = { passive: true, signal: fsActivityAbort.signal };
        window.addEventListener('pointermove', onFullscreenUserActivity, opts);
        window.addEventListener('pointerdown', onFullscreenUserActivity, opts);
        window.addEventListener('keydown', onFullscreenUserActivity, opts);
        window.addEventListener('wheel', onFullscreenUserActivity, opts);
        window.addEventListener('blur', () => setTidalCursorHidden(false), opts);
        onFullscreenUserActivity();
    } else {
        fsActivityAbort?.abort();
        fsActivityAbort = null;
        clearTimeout(fsIdleTimer);
        fsIdleTimer = 0;
        setTidalCursorHidden(false);
    }
}

window.addEventListener('YOUPLUS_SETTINGS_UPDATED', ({ detail }) => {
    const changedKeys = detail?.changedKeys || [];
    if (changedKeys.includes('isEnabled')) {
        syncWimpState();
    }
    if (changedKeys.includes('dynamicPlayer') || changedKeys.includes('dynamicBgStyle')) {
        syncBlurContainerToActiveRoot();
    }
});

applyFullscreenCursorState();
initialize();
