(() => {
    const measurementId = 'G-B17N7FXSP7';
    const pagePath = document.currentScript.dataset.pagePath;
    const funnelEvents = new Set(['preview_form_start', 'preview_request_success']);
    const sentEvents = new Set();
    let enabled = false;

    function analyticsPageLocation() {
        const clean = new URL(pagePath, location.origin);
        const current = new URL(location.href);
        for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id']) {
            const value = current.searchParams.get(key);
            if (value && /^[a-zA-Z0-9._~-]{1,100}$/.test(value)) clean.searchParams.set(key, value);
        }
        return clean.href;
    }

    function analyticsReferrer() {
        if (!document.referrer) return '';
        const referrer = new URL(document.referrer);
        if (referrer.protocol !== 'https:' && referrer.protocol !== 'http:') return '';
        if (referrer.origin === location.origin && ['/', '/NewSketch'].includes(referrer.pathname)) {
            return referrer.origin + referrer.pathname;
        }
        return referrer.origin;
    }

    function tag() {
        window.dataLayer.push(arguments);
    }

    function enable() {
        if (enabled || !/^G-[A-Z0-9]+$/.test(measurementId)) return;
        try {
            if (localStorage.getItem('cookiesAccepted') !== 'true') return;
        } catch {
            return;
        }
        enabled = true;
        window.dataLayer = window.dataLayer || [];
        window.gtag = tag;

        tag('consent', 'default', {
            analytics_storage: 'denied',
            ad_storage: 'denied',
            ad_user_data: 'denied',
            ad_personalization: 'denied'
        });
        tag('consent', 'update', { analytics_storage: 'granted' });
        tag('js', new Date());
        tag('config', measurementId, {
            page_location: analyticsPageLocation(),
            page_referrer: analyticsReferrer(),
            allow_google_signals: false,
            allow_ad_personalization_signals: false,
            ...(new URLSearchParams(location.search).has('gtm_debug') ? { debug_mode: true } : {})
        });

        const script = document.createElement('script');
        script.async = true;
        script.src = `https://www.googletagmanager.com/gtag/js?id=${measurementId}`;
        document.head.append(script);
    }

    function trackOnce(eventName) {
        if (!enabled || pagePath !== '/NewSketch' || !funnelEvents.has(eventName) || sentEvents.has(eventName)) return;
        sentEvents.add(eventName);
        tag('event', eventName);
    }

    window.SiteSnapAnalytics = { enable, trackOnce };
    enable();
})();
