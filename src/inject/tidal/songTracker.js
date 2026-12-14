// src/inject/tidal/songTracker.js

(function () {
    if (window.__lyplusTidalTrackerInjected) return;
    window.__lyplusTidalTrackerInjected = true;

    const DRIFT_THRESHOLD_SEC = 0.010;
    const DRIFT_CHECK_INTERVAL_MS = 1000;
    const SETTLE_SYNC_DELAY_MS = 120;

    // Share auth state with earlyHook.js if present; install fallback hooks if not
    const authState = window.__lyplusTidalAuth || {
        token: '',
        countryCode: 'US',
        originalFetch: window.fetch
    };
    window.__lyplusTidalAuth = authState;

    if (!window.__lyplusTidalAuthHooked) {
        window.__lyplusTidalAuthHooked = true;
        const origFetch = authState.originalFetch || window.fetch;
        authState.originalFetch = origFetch;

        const captureUrlCountry = (url) => {
            if (typeof url !== 'string') return;
            try {
                const urlObj = new URL(url, window.location.origin);
                const countryParam = urlObj.searchParams.get('countryCode');
                if (countryParam) authState.countryCode = countryParam;
            } catch (_) {}
        };

        const captureHeadersToken = (headers) => {
            if (!headers) return;
            let authHeader = null;
            if (headers instanceof Headers) {
                authHeader = headers.get('Authorization');
            } else if (Array.isArray(headers)) {
                authHeader = headers.find(h => Array.isArray(h) && String(h[0]).toLowerCase() === 'authorization')?.[1];
            } else if (typeof headers === 'object') {
                const key = Object.keys(headers).find(k => k.toLowerCase() === 'authorization');
                if (key) authHeader = headers[key];
            }
            if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
                authState.token = authHeader;
            }
        };

        window.fetch = function (...args) {
            const input = args[0];
            const init = args[1];
            const url = input instanceof Request ? input.url : input;
            captureUrlCountry(url);
            if (input instanceof Request) captureHeadersToken(input.headers);
            if (init && init.headers) captureHeadersToken(init.headers);
            return origFetch.apply(this, args);
        };

        const origOpen = XMLHttpRequest.prototype.open;
        const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
        XMLHttpRequest.prototype.open = function (method, url, ...rest) {
            captureUrlCountry(url);
            return origOpen.call(this, method, url, ...rest);
        };
        XMLHttpRequest.prototype.setRequestHeader = function (header, value) {
            if (typeof header === 'string' && header.toLowerCase() === 'authorization' && typeof value === 'string' && value.startsWith('Bearer ')) {
                authState.token = value;
            }
            return origSetHeader.call(this, header, value);
        };
    }

    const baseFetch = authState.originalFetch || window.fetch;

    function getAuthToken() {
        if (authState.token) return authState.token;
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (!key || !key.toLowerCase().includes('tidal')) continue;
                const raw = localStorage.getItem(key);
                if (!raw || raw[0] !== '{') continue;
                const parsed = JSON.parse(raw);
                const tok = parsed?.accessToken || parsed?.token || parsed?.oAuthAccessToken;
                if (typeof tok === 'string' && tok.length > 20) {
                    authState.token = tok.startsWith('Bearer ') ? tok : `Bearer ${tok}`;
                    if (parsed.countryCode) authState.countryCode = parsed.countryCode;
                    return authState.token;
                }
            }
        } catch (_) {}
        return '';
    }

    function getCountryCode() {
        return authState.countryCode || 'US';
    }

    // --- Media Element & Playback Time Sync ---
    let boundMediaEl = null;
    let lastSyncAudioTime = -1;
    let lastSyncPerfTime = null;
    let lastSyncPlaying = null;
    let lastSyncRate = 1;
    let driftCheckTimer = null;
    let settleTimer = null;

    function isExcludedLoopMedia(el, videoOne) {
        if (!el || el === videoOne) return false;
        if (el.closest?.('amp-ambient-video, [data-test*="artwork"], [data-test*="imagery"]')) return true;
        if (el.tagName === 'VIDEO' && (el.loop || el.hasAttribute('loop') || el.hasAttribute('data-loop') || el.muted)) {
            return true;
        }
        return false;
    }

    function getMediaElement() {
        if (boundMediaEl && boundMediaEl.isConnected && !boundMediaEl.paused && !boundMediaEl.ended && boundMediaEl.readyState >= 1) {
            return boundMediaEl;
        }
        const candidates = [];
        const videoOne = document.getElementById('video-one');
        if (videoOne) candidates.push(videoOne);
        document.querySelectorAll('audio, video:not([data-loop])').forEach(el => {
            if (!isExcludedLoopMedia(el, videoOne)) {
                candidates.push(el);
            }
        });

        for (const el of candidates) {
            if (el.isConnected && !el.paused && !el.ended && el.readyState >= 1) {
                return el;
            }
        }
        if (boundMediaEl && boundMediaEl.isConnected && (boundMediaEl.currentTime > 0 || boundMediaEl.currentSrc || boundMediaEl.src || boundMediaEl.readyState > 0)) {
            return boundMediaEl;
        }
        for (const el of candidates) {
            if (el.isConnected && el.currentTime > 0) {
                return el;
            }
        }
        for (const el of candidates) {
            if (el.isConnected && (el.currentSrc || el.src || el.readyState > 0)) {
                return el;
            }
        }
        return videoOne && videoOne.isConnected ? videoOne : (candidates[0] || null);
    }

    function getPreciseTime() {
        const el = getMediaElement();
        return (el && typeof el.currentTime === 'number' && Number.isFinite(el.currentTime))
            ? el.currentTime
            : 0;
    }

    function getPlaybackRate() {
        const el = getMediaElement();
        const r = el?.playbackRate;
        return (typeof r === 'number' && r > 0) ? r : 1;
    }

    function isActuallyPlaying() {
        const el = getMediaElement();
        if (!el || typeof el.paused !== 'boolean') return false;
        return !el.paused && !el.ended && el.readyState >= 1;
    }

    function emitTimeSync(force = false) {
        const now = performance.now();
        const actualTime = getPreciseTime();
        const rate = getPlaybackRate();
        const activePlaying = isActuallyPlaying();
        const stateChanged = activePlaying !== lastSyncPlaying;

        const expectedTime = (lastSyncPlaying && lastSyncPerfTime !== null)
            ? lastSyncAudioTime + ((now - lastSyncPerfTime) / 1000) * lastSyncRate
            : lastSyncAudioTime;
        const drift = Math.abs(actualTime - expectedTime);

        if (
            force ||
            stateChanged ||
            rate !== lastSyncRate ||
            lastSyncPerfTime === null ||
            drift > DRIFT_THRESHOLD_SEC
        ) {
            lastSyncAudioTime = actualTime;
            lastSyncPerfTime = now;
            lastSyncPlaying = activePlaying;
            lastSyncRate = rate;

            window.postMessage({
                type: 'LYPLUS_TIME_UPDATE',
                currentTime: actualTime,
                timestamp: now,
                isPlaying: activePlaying,
                playbackRate: rate
            }, '*');

            if (stateChanged) {
                window.postMessage({
                    type: 'LYPLUS_PLAYBACK_STATE',
                    isPlaying: activePlaying
                }, '*');
            }
        }
    }

    function scheduleSettleCheck() {
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
            settleTimer = null;
            if (!document.hidden && isActuallyPlaying()) {
                emitTimeSync(false);
            }
        }, SETTLE_SYNC_DELAY_MS);
    }

    const onMediaActiveEvent = () => {
        bindMediaEvents();
        emitTimeSync(true);
        scheduleSettleCheck();
        if (!document.hidden && isActuallyPlaying()) {
            startTimeUpdater();
        }
    };

    const onMediaStateEvent = () => {
        bindMediaEvents();
        emitTimeSync(true);
        const el = getMediaElement();
        if (!el || el.paused || el.ended) {
            stopTimeUpdater();
        }
    };

    const onMediaTimeUpdate = () => {
        if (!document.hidden && isActuallyPlaying()) {
            emitTimeSync(lastSyncPlaying === false);
            if (!driftCheckTimer) {
                startTimeUpdater();
            }
        }
    };

    function bindMediaEvents() {
        const el = getMediaElement();
        if (el === boundMediaEl) return;

        const opts = { passive: true };
        if (boundMediaEl) {
            boundMediaEl.removeEventListener('play', onMediaActiveEvent, opts);
            boundMediaEl.removeEventListener('playing', onMediaActiveEvent, opts);
            boundMediaEl.removeEventListener('canplay', onMediaActiveEvent, opts);
            boundMediaEl.removeEventListener('canplaythrough', onMediaActiveEvent, opts);
            boundMediaEl.removeEventListener('loadeddata', onMediaActiveEvent, opts);
            boundMediaEl.removeEventListener('seeked', onMediaActiveEvent, opts);
            boundMediaEl.removeEventListener('ratechange', onMediaActiveEvent, opts);
            boundMediaEl.removeEventListener('pause', onMediaStateEvent, opts);
            boundMediaEl.removeEventListener('waiting', onMediaStateEvent, opts);
            boundMediaEl.removeEventListener('stalled', onMediaStateEvent, opts);
            boundMediaEl.removeEventListener('seeking', onMediaStateEvent, opts);
            boundMediaEl.removeEventListener('ended', onMediaStateEvent, opts);
            boundMediaEl.removeEventListener('timeupdate', onMediaTimeUpdate, opts);
        }

        boundMediaEl = el;
        if (boundMediaEl) {
            boundMediaEl.addEventListener('play', onMediaActiveEvent, opts);
            boundMediaEl.addEventListener('playing', onMediaActiveEvent, opts);
            boundMediaEl.addEventListener('canplay', onMediaActiveEvent, opts);
            boundMediaEl.addEventListener('canplaythrough', onMediaActiveEvent, opts);
            boundMediaEl.addEventListener('loadeddata', onMediaActiveEvent, opts);
            boundMediaEl.addEventListener('seeked', onMediaActiveEvent, opts);
            boundMediaEl.addEventListener('ratechange', onMediaActiveEvent, opts);
            boundMediaEl.addEventListener('pause', onMediaStateEvent, opts);
            boundMediaEl.addEventListener('waiting', onMediaStateEvent, opts);
            boundMediaEl.addEventListener('stalled', onMediaStateEvent, opts);
            boundMediaEl.addEventListener('seeking', onMediaStateEvent, opts);
            boundMediaEl.addEventListener('ended', onMediaStateEvent, opts);
            boundMediaEl.addEventListener('timeupdate', onMediaTimeUpdate, opts);
        }
    }

    function startTimeUpdater() {
        stopTimeUpdater();
        bindMediaEvents();
        emitTimeSync(true);
        scheduleSettleCheck();

        driftCheckTimer = setInterval(() => {
            if (!document.hidden && isActuallyPlaying()) {
                bindMediaEvents();
                emitTimeSync(false);
            } else if (document.hidden || !getMediaElement() || getMediaElement().paused || getMediaElement().ended) {
                stopTimeUpdater();
            }
        }, DRIFT_CHECK_INTERVAL_MS);
    }

    function stopTimeUpdater() {
        if (driftCheckTimer) {
            clearInterval(driftCheckTimer);
            driftCheckTimer = null;
        }
        if (settleTimer) {
            clearTimeout(settleTimer);
            settleTimer = null;
        }
    }

    // --- Metadata Helpers ---
    function upgradeTidalCoverUrl(url) {
        if (!url || typeof url !== 'string') return '';
        return url.replace(/\/\d+x\d+\.(jpg|png|webp)(\?.*)?$/i, '/1280x1280.$1$2');
    }

    function parseIsoDuration(raw) {
        if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
        if (typeof raw === 'string' && raw.startsWith('PT')) {
            const match = raw.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/);
            if (match) {
                const h = parseInt(match[1] || '0', 10);
                const m = parseInt(match[2] || '0', 10);
                const s = parseFloat(match[3] || '0');
                return Math.round((h * 3600) + (m * 60) + s);
            }
        }
        return 0;
    }

    async function fetchTidalJson(url, token) {
        const res = await baseFetch(url, {
            headers: {
                'Authorization': token,
                'Accept': 'application/json'
            }
        });
        if (!res.ok) return null;
        return await res.json();
    }

    async function fetchMediaMetadata(mediaId, isVideo) {
        const token = getAuthToken();
        if (!token || !mediaId || !/^\d+$/.test(mediaId)) return null;

        const endpoint = isVideo ? 'videos' : 'tracks';
        const url = `https://api.tidal.com/v1/${endpoint}/${mediaId}?countryCode=${encodeURIComponent(getCountryCode())}`;

        try {
            const data = await fetchTidalJson(url, token);
            if (!data) return null;

            let title = '';
            let finalArtist = '';
            let duration = 0;
            let albumId = null;
            let albumName = '';
            let coverUrl = '';
            let isrc = null;

            if (data.data && data.data.attributes) {
                const attrs = data.data.attributes;
                title = attrs.title || '';
                isrc = attrs.isrc || null;
                duration = parseIsoDuration(attrs.duration);

                const rels = data.data.relationships || {};
                albumId = rels.albums?.data?.[0]?.id || null;

                if (Array.isArray(data.included)) {
                    const artistNames = data.included
                        .filter(item => item.type === 'artists' && item.attributes?.name)
                        .map(item => item.attributes.name);
                    if (artistNames.length > 0) finalArtist = artistNames.join(', ');

                    const albumObj = data.included.find(item => item.type === 'albums');
                    if (albumObj?.attributes) {
                        albumName = albumObj.attributes.title || '';
                    }
                }
            } else {
                title = data.title || '';
                duration = parseIsoDuration(data.duration);
                isrc = data.isrc || null;
                if (data.album) {
                    if (data.album.id) albumId = String(data.album.id);
                    if (data.album.title) albumName = data.album.title;
                    if (data.album.cover) {
                        coverUrl = `https://resources.tidal.com/images/${data.album.cover.replace(/-/g, '/')}/1280x1280.jpg`;
                    }
                }
                if (data.imageId && !coverUrl) {
                    coverUrl = `https://resources.tidal.com/images/${data.imageId.replace(/-/g, '/')}/1280x1280.jpg`;
                }
                if (data.artists && data.artists.length > 0) {
                    finalArtist = data.artists.map(a => a.name).filter(Boolean).join(', ');
                } else if (data.artist?.name) {
                    finalArtist = data.artist.name;
                }
            }

            return {
                title,
                artist: finalArtist,
                album: albumName,
                artwork: coverUrl,
                isrc,
                duration,
                albumId,
                isVideo: !!isVideo
            };
        } catch (e) {
            console.error('LYPLUS TIDAL Fetch Error', e);
            return null;
        }
    }

    async function fetchAlbumMetadata(albumId) {
        const token = getAuthToken();
        if (!albumId || !token) return null;

        const url = `https://api.tidal.com/v1/albums/${albumId}?countryCode=${encodeURIComponent(getCountryCode())}`;
        try {
            return await fetchTidalJson(url, token);
        } catch (e) {
            console.error('LYPLUS TIDAL Fetch Album Error', e);
            return null;
        }
    }

    function getMetadataFromDOMAndSession() {
        const footer = document.querySelector('[data-test="footer-player"]') || document;
        const leftCol = footer.querySelector('[data-test="left-column-footer-player"]') || footer;

        const titleEl = leftCol.querySelector('[data-test="footer-track-title"] a, [data-test="footer-track-title"]');
        const artistEls = leftCol.querySelectorAll('[data-test="grid-item-detail-text-title-artist"] a, [data-test="grid-item-detail-text-title-artist"]');
        const albumEl = leftCol.querySelector('a[href*="/album/"]');
        const coverEl = leftCol.querySelector('img[data-test="current-media-imagery"], [data-test="current-media-imagery"] img, .media-imagery img')
            || document.querySelector('img[data-test="now-playing-artwork"], [data-test="now-playing-artwork"] img');

        const ms = navigator.mediaSession?.metadata || null;

        const title = titleEl?.textContent?.trim() || ms?.title?.trim() || '';
        let artist = '';
        if (artistEls.length > 0) {
            const uniqueArtists = [];
            artistEls.forEach(el => {
                const txt = el.textContent?.trim();
                if (txt && !uniqueArtists.includes(txt)) uniqueArtists.push(txt);
            });
            artist = uniqueArtists.join(', ');
        }
        if (!artist && ms?.artist) artist = ms.artist.trim();

        let album = albumEl?.textContent?.trim() || ms?.album?.trim() || '';
        let albumId = null;
        const albumHref = albumEl?.getAttribute?.('href');
        if (albumHref) {
            const match = albumHref.match(/\/album\/(\d+)/);
            if (match) albumId = match[1];
        }

        let artwork = '';
        if (coverEl?.src) {
            artwork = upgradeTidalCoverUrl(coverEl.src);
        } else if (Array.isArray(ms?.artwork) && ms.artwork.length > 0) {
            artwork = upgradeTidalCoverUrl(ms.artwork[ms.artwork.length - 1].src);
        }

        const mediaEl = getMediaElement();
        const duration = (mediaEl && Number.isFinite(mediaEl.duration) && mediaEl.duration > 0)
            ? Math.round(mediaEl.duration)
            : 0;

        return { title, artist, album, albumId, artwork, duration };
    }

    // --- Song Change Handling ---
    let currentSongKey = null;
    let pendingTokenRetryTimer = null;

    async function handleSongChange(songKey, mediaId, isVideo, retryCount = 0) {
        if (songKey !== currentSongKey) return;

        const domMeta = getMetadataFromDOMAndSession();
        let token = getAuthToken();

        // Wait briefly for Bearer token if this is a numeric Tidal ID and we haven't retried yet
        if (!token && mediaId && retryCount < 2) {
            clearTimeout(pendingTokenRetryTimer);
            pendingTokenRetryTimer = setTimeout(() => {
                handleSongChange(songKey, mediaId, isVideo, retryCount + 1);
            }, 350);
            return;
        }

        const apiInfo = mediaId ? await fetchMediaMetadata(mediaId, isVideo) : null;
        if (songKey !== currentSongKey) return;

        let albumId = apiInfo?.albumId || domMeta.albumId;
        let albumName = apiInfo?.album || domMeta.album || '';
        let coverUrl = apiInfo?.artwork || domMeta.artwork || '';

        if (albumId && (!albumName || !coverUrl) && token) {
            const albumData = await fetchAlbumMetadata(albumId);
            if (songKey !== currentSongKey) return;
            if (albumData) {
                if (!albumName) albumName = albumData.title || '';
                if (!coverUrl && albumData.cover) {
                    const uuid = albumData.cover.replace(/-/g, '/');
                    coverUrl = `https://resources.tidal.com/images/${uuid}/1280x1280.jpg`;
                }
            }
        }

        const finalTitle = (apiInfo?.title || domMeta.title || '').trim();
        const finalArtist = (apiInfo?.artist || domMeta.artist || '').trim();
        if (!finalTitle || !finalArtist) {
            if (retryCount < 4) {
                clearTimeout(pendingTokenRetryTimer);
                pendingTokenRetryTimer = setTimeout(() => {
                    handleSongChange(songKey, mediaId, isVideo, retryCount + 1);
                }, 400);
            }
            return;
        }

        const finalSongInfo = {
            songId: mediaId || songKey,
            title: finalTitle,
            artist: finalArtist,
            isrc: apiInfo?.isrc || null,
            album: albumName,
            duration: apiInfo?.duration || domMeta.duration || 0,
            artwork: coverUrl,
            isVideo: !!isVideo
        };

        lastSyncAudioTime = -1;
        lastSyncPerfTime = null;
        bindMediaEvents();

        window.postMessage({
            type: 'LYPLUS_SONG_CHANGED',
            songInfo: finalSongInfo
        }, '*');

        window.postMessage({
            type: 'LYPLUS_updateFullScreenAnimatedBg',
            artworkUrl: coverUrl
        }, '*');

        startTimeUpdater();
    }

    function checkCurrentTrack() {
        const footer = document.querySelector('[data-test="footer-player"]');
        if (!footer) return;

        const mediaAnchor = footer.querySelector(
            '[data-test="footer-track-title"] a[href*="/track/"], [data-test="footer-track-title"] a[href*="/video/"]'
        );

        let mediaId = null;
        let isVideo = false;
        let nextKey = null;

        if (mediaAnchor) {
            const href = mediaAnchor.getAttribute('href') || '';
            const trackMatch = href.match(/\/track\/(\d+)/);
            const videoMatch = href.match(/\/video\/(\d+)/);
            if (trackMatch) {
                mediaId = trackMatch[1];
                nextKey = `track:${mediaId}`;
            } else if (videoMatch) {
                mediaId = videoMatch[1];
                isVideo = true;
                nextKey = `video:${mediaId}`;
            }
        }

        if (!nextKey) {
            const domMeta = getMetadataFromDOMAndSession();
            if (!domMeta.title || !domMeta.artist) return;
            nextKey = `dom:${domMeta.title}::${domMeta.artist}`;
        }

        if (nextKey !== currentSongKey) {
            currentSongKey = nextKey;
            clearTimeout(pendingTokenRetryTimer);
            handleSongChange(nextKey, mediaId, isVideo, 0);
        }
    }

    function setupMessageListeners() {
        window.addEventListener('message', (event) => {
            if (event.source !== window || !event.data) return;

            if (event.data.type === 'LYPLUS_SEEK_TO' && typeof event.data.time === 'number') {
                const mediaEl = getMediaElement();
                if (mediaEl) {
                    const targetTime = Math.max(0, event.data.time);
                    mediaEl.currentTime = targetTime;
                    const now = performance.now();
                    lastSyncAudioTime = targetTime;
                    lastSyncPerfTime = now;
                    window.postMessage({
                        type: 'LYPLUS_TIME_UPDATE',
                        currentTime: targetTime,
                        timestamp: now,
                        isPlaying: isActuallyPlaying(),
                        playbackRate: getPlaybackRate()
                    }, '*');
                    scheduleSettleCheck();
                }
                return;
            }

            if (event.data.type === 'LYPLUS_REQUEST_TIME_SYNC') {
                bindMediaEvents();
                emitTimeSync(true);
                if (!document.hidden && isActuallyPlaying()) {
                    startTimeUpdater();
                }
            }
        });

        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                stopTimeUpdater();
            } else {
                bindMediaEvents();
                emitTimeSync(true);
                scheduleSettleCheck();
                if (isActuallyPlaying()) startTimeUpdater();
                setTimeout(() => {
                    if (!document.hidden) {
                        bindMediaEvents();
                        emitTimeSync(true);
                        if (isActuallyPlaying() && !driftCheckTimer) startTimeUpdater();
                    }
                }, 150);
            }
        }, { passive: true });
    }

    function initObserver() {
        setupMessageListeners();
        bindMediaEvents();

        const config = { childList: true, subtree: true, attributes: true, attributeFilter: ['href', 'title'] };
        const observer = new MutationObserver(() => {
            clearTimeout(window._lyplusTidalCheckTimer);
            window._lyplusTidalCheckTimer = setTimeout(checkCurrentTrack, 350);
        });

        const targetNode = document.body;
        if (targetNode) observer.observe(targetNode, config);

        setInterval(() => {
            checkCurrentTrack();
            bindMediaEvents();
            if (!document.hidden && isActuallyPlaying() && !driftCheckTimer) {
                startTimeUpdater();
            }
        }, 2000);
        checkCurrentTrack();
    }

    console.log('LYPLUS TIDAL: Tracker injected.');

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initObserver);
    } else {
        initObserver();
    }
})();
