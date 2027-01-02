/**
 * 상동경희부부한의원 공통 유입·전환 분석 스크립트 (GA4 + 네이버 애널리틱스 + AI 유입 추적)
 *
 * [설정 방법]
 * 1) GA4 측정 ID 발급 후 아래 ga4MeasurementId에 입력 (예: 'G-ABC1234567')
 * 2) 네이버 애널리틱스 사이트 ID 발급 후 naverAnalyticsId에 입력 (예: '1234567890abcd')
 *    ※ 값이 비어 있으면 외부 분석 스크립트를 로드하지 않으며 오류도 발생하지 않습니다.
 * 3) 테스트 방법: 브라우저 주소 뒤에 ?khbb_debug=1 을 붙여 접속하면 콘솔에서 유입 분류와 클릭 이벤트를 확인할 수 있습니다.
 */
(function () {
  'use strict';

  var KHBB_ANALYTICS_CONFIG = {
    ga4MeasurementId: '', // 예: 'G-XXXXXXXXXX'
    naverAnalyticsId: '', // 예: 'xxxxxxxxxxxxxx'
    debug: false,
  };

  // 페이지에서 window.KHBB_ANALYTICS_OVERRIDE 로 설정 덮어쓰기 가능
  if (window.KHBB_ANALYTICS_OVERRIDE && typeof window.KHBB_ANALYTICS_OVERRIDE === 'object') {
    if (window.KHBB_ANALYTICS_OVERRIDE.ga4MeasurementId) {
      KHBB_ANALYTICS_CONFIG.ga4MeasurementId = String(window.KHBB_ANALYTICS_OVERRIDE.ga4MeasurementId).trim();
    }
    if (window.KHBB_ANALYTICS_OVERRIDE.naverAnalyticsId) {
      KHBB_ANALYTICS_CONFIG.naverAnalyticsId = String(window.KHBB_ANALYTICS_OVERRIDE.naverAnalyticsId).trim();
    }
    if (typeof window.KHBB_ANALYTICS_OVERRIDE.debug === 'boolean') {
      KHBB_ANALYTICS_CONFIG.debug = window.KHBB_ANALYTICS_OVERRIDE.debug;
    }
  }

  var params;
  try {
    params = new URLSearchParams(window.location.search || '');
  } catch (e) {
    params = { get: function () { return null; } };
  }
  var isDebug = KHBB_ANALYTICS_CONFIG.debug || params.get('khbb_debug') === '1';

  function logDebug(label, payload) {
    if (!isDebug || !window.console) return;
    try {
      console.log('[KHBB Analytics] ' + label, payload || '');
    } catch (e) {}
  }

  // ---------------------------------------------------------------------------
  // 1. 유입 출처 분류 (AI 검색엔진 · 포털 검색 · 네이버 생태계 · SNS · 직접 유입)
  // ---------------------------------------------------------------------------
  var AI_HOST_MAP = [
    { match: /(^|\.)chatgpt\.com$|(^|\.)chat\.openai\.com$|(^|\.)openai\.com$/i, engine: 'chatgpt' },
    { match: /(^|\.)perplexity\.ai$/i, engine: 'perplexity' },
    { match: /(^|\.)claude\.ai$/i, engine: 'claude' },
    { match: /(^|\.)gemini\.google\.com$|(^|\.)bard\.google\.com$/i, engine: 'gemini' },
    { match: /(^|\.)copilot\.microsoft\.com$/i, engine: 'copilot' },
    { match: /(^|\.)cue\.naver\.com$/i, engine: 'naver_cue' },
    { match: /(^|\.)wrtn\.ai$/i, engine: 'wrtn' },
    { match: /(^|\.)deepseek\.com$/i, engine: 'deepseek' },
    { match: /(^|\.)grok\.com$|(^|\.)x\.ai$/i, engine: 'grok' },
    { match: /(^|\.)poe\.com$/i, engine: 'poe' },
    { match: /(^|\.)you\.com$/i, engine: 'you' },
    { match: /(^|\.)phind\.com$/i, engine: 'phind' },
  ];

  var AI_UTM_MAP = [
    { match: /chatgpt|openai/i, engine: 'chatgpt' },
    { match: /perplexity/i, engine: 'perplexity' },
    { match: /claude/i, engine: 'claude' },
    { match: /gemini/i, engine: 'gemini' },
    { match: /copilot/i, engine: 'copilot' },
    { match: /wrtn/i, engine: 'wrtn' },
  ];

  function safeParseHost(urlStr) {
    if (!urlStr) return '';
    try {
      return new URL(urlStr).hostname.toLowerCase();
    } catch (e) {
      return '';
    }
  }

  function detectAttribution() {
    var storageKey = 'khbb_attribution_v1';
    var utmSource = (params.get('utm_source') || '').trim();
    var utmMedium = (params.get('utm_medium') || '').trim();
    var utmCampaign = (params.get('utm_campaign') || '').trim();
    var refHost = safeParseHost(document.referrer);
    var curHost = (window.location.hostname || '').toLowerCase();
    var isInternalRef = refHost && (refHost === curHost || refHost === 'www.' + curHost || curHost === 'www.' + refHost);

    var saved = null;
    try {
      var raw = window.sessionStorage.getItem(storageKey);
      if (raw) saved = JSON.parse(raw);
    } catch (e) {}

    // 외부 유입이 새로 발생한 경우에만 기존 세션 유입 출처를 갱신
    if (saved && !utmSource && (!refHost || isInternalRef)) {
      return saved;
    }

    var channel = 'direct';
    var sourceName = 'direct';
    var aiEngine = 'none';

    // 1) UTM 기반 AI 엔진 탐지 (ChatGPT는 utm_source=chatgpt.com 자동 부여)
    if (utmSource) {
      for (var i = 0; i < AI_UTM_MAP.length; i++) {
        if (AI_UTM_MAP[i].match.test(utmSource)) {
          channel = 'ai_search';
          sourceName = AI_UTM_MAP[i].engine;
          aiEngine = AI_UTM_MAP[i].engine;
          break;
        }
      }
    }

    // 2) Referrer 호스트 기반 분류
    if (aiEngine === 'none' && refHost && !isInternalRef) {
      for (var j = 0; j < AI_HOST_MAP.length; j++) {
        if (AI_HOST_MAP[j].match.test(refHost)) {
          channel = 'ai_search';
          sourceName = AI_HOST_MAP[j].engine;
          aiEngine = AI_HOST_MAP[j].engine;
          break;
        }
      }

      if (aiEngine === 'none') {
        if (/(^|\.)search\.naver\.com$/i.test(refHost)) {
          channel = 'organic_search';
          sourceName = 'naver_search';
        } else if (/(^|\.)google\./i.test(refHost)) {
          channel = 'organic_search';
          sourceName = 'google_search';
        } else if (/(^|\.)search\.daum\.net$|(^|\.)daum\.net$/i.test(refHost)) {
          channel = 'organic_search';
          sourceName = 'daum_search';
        } else if (/(^|\.)bing\.com$/i.test(refHost)) {
          channel = 'organic_search';
          sourceName = 'bing_search';
        } else if (/(^|\.)duckduckgo\.com$|(^|\.)zum\.com$/i.test(refHost)) {
          channel = 'organic_search';
          sourceName = refHost;
        } else if (/(^|\.)map\.naver\.com$|(^|\.)place\.naver\.com$/i.test(refHost)) {
          channel = 'naver_place';
          sourceName = 'naver_place';
        } else if (/(^|\.)blog\.naver\.com$/i.test(refHost)) {
          channel = 'naver_blog';
          sourceName = 'naver_blog';
        } else if (/(^|\.)cafe\.naver\.com$/i.test(refHost)) {
          channel = 'naver_cafe';
          sourceName = 'naver_cafe';
        } else if (/(^|\.)booking\.naver\.com$/i.test(refHost)) {
          channel = 'naver_booking';
          sourceName = 'naver_booking';
        } else if (/(^|\.)naver\.com$/i.test(refHost)) {
          channel = 'naver_other';
          sourceName = refHost;
        } else if (/(^|\.)instagram\.com$|(^|\.)l\.instagram\.com$/i.test(refHost)) {
          channel = 'social';
          sourceName = 'instagram';
        } else if (/(^|\.)kakao\.com$|(^|\.)kakaocorp\.com$/i.test(refHost)) {
          channel = 'social';
          sourceName = 'kakao';
        } else if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$/i.test(refHost)) {
          channel = 'social';
          sourceName = 'youtube';
        } else {
          channel = 'referral';
          sourceName = refHost;
        }
      }
    } else if (aiEngine === 'none' && utmSource) {
      channel = utmMedium || 'campaign';
      sourceName = utmSource;
    }

    var attr = {
      traffic_channel: channel,
      traffic_source: sourceName,
      ai_engine: aiEngine,
      landing_path: window.location.pathname || '/',
      referrer_host: isInternalRef ? '' : refHost,
      utm_source: utmSource,
      utm_medium: utmMedium,
      utm_campaign: utmCampaign,
    };

    try {
      window.sessionStorage.setItem(storageKey, JSON.stringify(attr));
    } catch (e) {}

    return attr;
  }

  function getPageType() {
    var p = (window.location.pathname || '/').toLowerCase();
    if (p === '/' || p === '/index.html') return 'home';
    if (p === '/pricing' || p === '/pricing/' || p === '/pricing.html' || p === '/pricing/index.html') return 'pricing';
    if (p === '/posts' || p === '/posts/' || p === '/posts/index.html') return 'column_archive';
    if (p.indexOf('/posts/') === 0 && p.length > 7) return 'column_article';
    return 'other';
  }

  var attribution = detectAttribution();
  var pageType = getPageType();

  // ---------------------------------------------------------------------------
  // 2. GA4 및 네이버 애널리틱스(wcs) 로더
  // ---------------------------------------------------------------------------
  var gaReady = false;
  var naverReady = false;

  function initGA4(measurementId) {
    if (!measurementId || !/^G-[A-Z0-9]+$/i.test(measurementId)) return;

    window.dataLayer = window.dataLayer || [];
    window.gtag = window.gtag || function () {
      window.dataLayer.push(arguments);
    };

    var script = document.createElement('script');
    script.async = true;
    script.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(measurementId);
    document.head.appendChild(script);

    window.gtag('js', new Date());
    window.gtag('config', measurementId, {
      send_page_view: true,
      traffic_channel: attribution.traffic_channel,
      traffic_source: attribution.traffic_source,
      ai_engine: attribution.ai_engine,
      page_type: pageType,
      landing_path: attribution.landing_path,
    });

    gaReady = true;
    logDebug('GA4 initialized', { id: measurementId, attribution: attribution, pageType: pageType });
  }

  function initNaverAnalytics(siteId) {
    if (!siteId) return;
    if (window.wcs_add && window.wcs_add.wa) {
      naverReady = true;
      return;
    }

    window.wcs_add = window.wcs_add || {};
    window.wcs_add.wa = siteId;

    var script = document.createElement('script');
    script.async = true;
    script.src = 'https://wcs.pstatic.net/wcslog.js';
    script.onload = function () {
      try {
        if (window.wcs) {
          window.wcs_do();
          naverReady = true;
          logDebug('Naver Analytics initialized', { id: siteId });
        }
      } catch (e) {}
    };
    document.head.appendChild(script);
  }

  initGA4(KHBB_ANALYTICS_CONFIG.ga4MeasurementId);
  if (!gaReady && typeof window.gtag === 'function') {
    gaReady = true;
    try {
      window.gtag('set', {
        traffic_channel: attribution.traffic_channel,
        traffic_source: attribution.traffic_source,
        ai_engine: attribution.ai_engine,
        page_type: pageType,
        landing_path: attribution.landing_path,
      });
    } catch (e) {}
    logDebug('Connected to existing Google Tag (GTM/gtag)', { attribution: attribution, pageType: pageType });
  }
  initNaverAnalytics(KHBB_ANALYTICS_CONFIG.naverAnalyticsId);

  // ---------------------------------------------------------------------------
  // 3. 공통 이벤트 전송 함수 (window.khbbTrack)
  // ---------------------------------------------------------------------------
  function trackEvent(eventName, extraParams) {
    var payload = {
      traffic_channel: attribution.traffic_channel,
      traffic_source: attribution.traffic_source,
      ai_engine: attribution.ai_engine,
      page_type: pageType,
      page_path: window.location.pathname || '/',
      landing_path: attribution.landing_path,
    };

    if (extraParams && typeof extraParams === 'object') {
      Object.keys(extraParams).forEach(function (k) {
        if (extraParams[k] !== undefined && extraParams[k] !== null && extraParams[k] !== '') {
          payload[k] = extraParams[k];
        }
      });
    }

    logDebug('Event: ' + eventName, payload);

    if (gaReady && typeof window.gtag === 'function') {
      try {
        window.gtag('event', eventName, payload);
      } catch (e) {}
    }

    // 네이버 애널리틱스 주요 전환 집계 (예약/카톡/전화)
    var hasNaverWcs = naverReady || (window.wcs && window.wcs_add && window.wcs_add.wa);
    if (hasNaverWcs && window.wcs && typeof window.wcs.trans === 'function') {
      var naverConvMap = {
        naver_booking_click: '1',
        kakao_chat_click: '2',
        phone_call_click: '3',
      };
      if (naverConvMap[eventName]) {
        try {
          window.wcs.trans({ type: 'custom00' + naverConvMap[eventName], value: '1' });
        } catch (e) {}
      }
    }
  }

  window.khbbTrack = trackEvent;
  window.khbbAttribution = attribution;

  // AI 유입 최초 랜딩 시 별도 이벤트 기록 (GA4 리포트 필터링 편의성 향상)
  if (attribution.ai_engine !== 'none') {
    var aiSessionFlag = 'khbb_ai_landing_sent';
    try {
      if (!window.sessionStorage.getItem(aiSessionFlag)) {
        window.sessionStorage.setItem(aiSessionFlag, '1');
        trackEvent('ai_referral_landing', {
          ai_engine: attribution.ai_engine,
          referrer_host: attribution.referrer_host,
        });
      }
    } catch (e) {}
  }

  // ---------------------------------------------------------------------------
  // 4. 클릭 위치 판별 및 전환 이벤트 자동 위임 추적
  // ---------------------------------------------------------------------------
  function detectPlacement(el) {
    if (!el || !el.closest) return 'content';
    if (el.closest('header')) return 'header';
    if (el.closest('footer')) return 'footer';
    if (el.closest('.fixed-bar, .mobile-bar, .floating-bar')) return 'floating_bar';
    if (el.closest('aside[aria-label*="PC"]')) return 'pc_floating_bar';
    if (el.closest('.fixed.bottom-0')) return 'mobile_bottom_bar';
    if (el.closest('#specialtyModal, #feeModal, #privacyModal, #lightboxModal')) return 'modal';
    if (el.closest('#preview')) return 'specialty_preview';
    if (el.closest('#first-visit')) return 'first_visit';
    if (el.closest('#columns')) return 'columns_section';
    if (el.closest('#location')) return 'location_section';
    if (el.closest('#clinic-cta, .cta-card, .soft-consult-box, .trust-section')) return 'article_cta';
    return 'hero_or_body';
  }

  function trimLabel(el) {
    return ((el && (el.getAttribute('aria-label') || el.textContent)) || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60);
  }

  document.addEventListener(
    'click',
    function (event) {
      var target = event.target;
      if (!target || !target.closest) return;

      var link = target.closest('a[href]');
      if (link) {
        var href = (link.getAttribute('href') || '').trim();
        var placement = detectPlacement(link);
        var label = trimLabel(link);

        if (/booking\.naver\.com/i.test(href)) {
          trackEvent('naver_booking_click', { cta_location: placement, link_text: label });
          return;
        }
        if (/pf\.kakao\.com/i.test(href)) {
          trackEvent('kakao_chat_click', { cta_location: placement, link_text: label });
          return;
        }
        if (/^tel:/i.test(href)) {
          trackEvent('phone_call_click', { cta_location: placement, method: 'tel_link', link_text: label });
          return;
        }
        if (/map\.naver\.com|map\.kakao\.com/i.test(href)) {
          trackEvent('map_direction_click', {
            cta_location: placement,
            map_provider: /kakao/i.test(href) ? 'kakao_map' : 'naver_map',
            link_text: label,
          });
          return;
        }
        if (/blog\.naver\.com/i.test(href)) {
          trackEvent('outbound_blog_click', { cta_location: placement, link_text: label });
          return;
        }
        return;
      }

      var btn = target.closest('button');
      if (!btn) return;

      var onclickAttr = btn.getAttribute('onclick') || '';
      var btnPlacement = detectPlacement(btn);
      var btnLabel = trimLabel(btn);

      if (onclickAttr.indexOf('copyPhoneNumber') !== -1) {
        trackEvent('phone_call_click', { cta_location: btnPlacement, method: 'copy_number', link_text: btnLabel });
      } else if (onclickAttr.indexOf('copyAddress') !== -1) {
        trackEvent('address_copy', { cta_location: btnPlacement });
      } else if (onclickAttr.indexOf("openModal('feeModal')") !== -1) {
        trackEvent('fee_modal_open', { cta_location: btnPlacement });
      } else if (btn.classList.contains('specialty-tab') || onclickAttr.indexOf('openSpecialtyModal') !== -1) {
        trackEvent('specialty_interest', {
          cta_location: btnPlacement,
          specialty_label: btnLabel,
        });
      }
    },
    true
  );

  // ---------------------------------------------------------------------------
  // 5. 개별 의학 칼럼 정독률(스크롤 50% / 90%) 추적
  // ---------------------------------------------------------------------------
  if (pageType === 'column_article') {
    var sent50 = false;
    var sent90 = false;
    var articleTitle = (document.querySelector('h1') && document.querySelector('h1').textContent || document.title || '').trim().slice(0, 80);

    function onScrollDepth() {
      var scrollTop = window.scrollY || document.documentElement.scrollTop || 0;
      var maxScroll = document.documentElement.scrollHeight - window.innerHeight;
      if (maxScroll <= 0) return;
      var pct = (scrollTop / maxScroll) * 100;

      if (!sent50 && pct >= 50) {
        sent50 = true;
        trackEvent('column_read_depth', { depth_percent: 50, article_title: articleTitle });
      }
      if (!sent90 && pct >= 90) {
        sent90 = true;
        trackEvent('column_read_depth', { depth_percent: 90, article_title: articleTitle });
        window.removeEventListener('scroll', onScrollDepth);
      }
    }

    window.addEventListener('scroll', onScrollDepth, { passive: true });
  }

  // ---------------------------------------------------------------------------
  // 6. 내부 칼럼 링크 즉시 프리페치 (클릭 전 HTML 미리 받기 — GA4/네이버 조회수 왜곡 없음)
  // ---------------------------------------------------------------------------
  (function initInstantPrefetch() {
    if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return;
    var conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (conn && (conn.saveData || /(^|-)2g$/i.test(conn.effectiveType || ''))) return;

    // 1) Chrome / Android / Samsung Internet 등 지원 브라우저용 Speculation Rules (prefetch 전용)
    try {
      if (HTMLScriptElement.supports && HTMLScriptElement.supports('speculationrules')) {
        var ruleEl = document.createElement('script');
        ruleEl.type = 'speculationrules';
        ruleEl.textContent = JSON.stringify({
          prefetch: [
            {
              source: 'document',
              where: {
                and: [
                  { href_matches: '/*' },
                  { not: { href_matches: '/*\\?*' } },
                ],
              },
              eagerness: 'moderate',
            },
          ],
        });
        document.head.appendChild(ruleEl);
      }
    } catch (e) {}

    // 2) Safari 및 모든 모바일 브라우저용 touchstart / pointerenter 프리페치
    var prefetched = {};
    function prefetchUrl(href) {
      if (!href || prefetched[href]) return;
      try {
        var u = new URL(href, window.location.href);
        if (u.origin !== window.location.origin) return;
        if (u.pathname === window.location.pathname && u.search === window.location.search) return;
        var path = u.pathname.toLowerCase();
        if (!(path === '/' || path === '/pricing' || path === '/posts' || path.indexOf('/posts/') === 0 || path.endsWith('.html'))) return;
        var key = u.origin + u.pathname;
        if (prefetched[key]) return;
        prefetched[key] = true;

        var link = document.createElement('link');
        link.rel = 'prefetch';
        link.as = 'document';
        link.href = key;
        document.head.appendChild(link);
      } catch (e) {}
    }

    function handleIntent(e) {
      var target = e.target;
      if (!target || !target.closest) return;
      var a = target.closest('a[href]');
      if (!a) return;
      var raw = (a.getAttribute('href') || '').trim();
      if (!raw || raw.charAt(0) === '#' || /^mailto:|^tel:|^javascript:/i.test(raw)) return;
      prefetchUrl(raw);
    }

    document.addEventListener('pointerenter', handleIntent, true);
    document.addEventListener('touchstart', handleIntent, { capture: true, passive: true });
  })();

  logDebug('Loaded', { attribution: attribution, pageType: pageType });
})();
