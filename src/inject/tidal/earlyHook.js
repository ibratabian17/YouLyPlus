// src/inject/tidal/earlyHook.js
// Captures Tidal API Bearer token & countryCode from the earliest network calls.

(function () {
    if (window.__lyplusTidalAuthHooked) return;
    window.__lyplusTidalAuthHooked = true;

    const originalFetch = window.fetch;
    const state = window.__lyplusTidalAuth || {
        token: '',
        countryCode: 'US',
        originalFetch
    };
    state.originalFetch = originalFetch;
    window.__lyplusTidalAuth = state;

    function captureCountryFromUrl(url) {
        if (typeof url !== 'string') return;
        try {
            const urlObj = new URL(url, window.location.origin);
            const countryParam = urlObj.searchParams.get('countryCode');
            if (countryParam) state.countryCode = countryParam;
        } catch (_) {}
    }

    function captureAuthFromHeaders(headers) {
        if (!headers) return;
        let authHeader = null;
        if (headers instanceof Headers) {
            authHeader = headers.get('Authorization');
        } else if (Array.isArray(headers)) {
            const entry = headers.find(h => Array.isArray(h) && String(h[0]).toLowerCase() === 'authorization');
            authHeader = entry?.[1] || null;
        } else if (typeof headers === 'object') {
            const key = Object.keys(headers).find(k => k.toLowerCase() === 'authorization');
            if (key) authHeader = headers[key];
        }
        if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
            state.token = authHeader;
        }
    }

    window.fetch = function (...args) {
        const input = args[0];
        const init = args[1];
        const url = input instanceof Request ? input.url : input;
        captureCountryFromUrl(url);
        if (input instanceof Request) {
            captureAuthFromHeaders(input.headers);
        }
        if (init && init.headers) {
            captureAuthFromHeaders(init.headers);
        }
        return originalFetch.apply(this, args);
    };

    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this._lyplusUrl = url;
        captureCountryFromUrl(url);
        return originalOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.setRequestHeader = function (header, value) {
        if (typeof header === 'string' && header.toLowerCase() === 'authorization' && typeof value === 'string' && value.startsWith('Bearer ')) {
            state.token = value;
        }
        return originalSetRequestHeader.call(this, header, value);
    };
})();
