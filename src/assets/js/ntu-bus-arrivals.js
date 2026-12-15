/**
 * NTU Bus Arrivals — Text Slot data source for CLESS-Player.
 *
 * The Player never talks to NTU / Omnibus. CLESS-Server owns collection and
 * template rendering; the Player only polls:
 *
 *   GET {hostserver}/api/ntu-bus-arrivals/player/layout/{layout_id}/
 *   (hostserver already includes the Server URL_PREFIX, e.g. …/demo)
 *   -> { ok, data_state, retrieved_at, stop, slots: [{ slot_id, slot_name,
 *        rendered_text, data_state }], raw }
 *
 * and writes `rendered_text` into the layout's existing text / ticker /
 * fader / scroller slots through updateTextSlotContent().
 *
 * Layout config (`ntu_bus_arrivals`) is discovered from the published layout
 * JSON (see docs/NTU_BUS_ARRIVALS.md for accepted shapes).
 *
 * Every entry point is guarded: a failure here must never break other slots,
 * media, widgets or the layout loop.
 */
(function (global) {
    'use strict';

    var DATA_SOURCE = 'ntu_bus_arrivals';
    var CACHE_PREFIX = 'ntu-bus-arrivals-';
    var STATUS_URL = 'https://localhost:9000/api/ntu-bus-arrivals/status';
    var TEXT_LIKE_TYPES = ['text', 'ticker', 'fader', 'scroller'];

    var DEFAULT_REFRESH_SECONDS = 30;
    var MIN_REFRESH_SECONDS = 5;
    var MAX_REFRESH_SECONDS = 3600;
    var MAX_RETRY_SECONDS = 15;
    var REQUEST_TIMEOUT_MS = 10000;
    // textFunc() renders a slot's static text asynchronously after
    // getLayoutXML(); applying earlier would be overwritten by it.
    var INITIAL_APPLY_DELAY_MS = 400;

    var DEFAULT_MESSAGES = {
        no_arrival_message: 'No buses expected',
        stale_message: 'Arrival data may be outdated',
        offline_message: 'Unable to refresh arrivals',
        not_operating_message: 'Service not operating',
        unavailable_message: ''
    };

    var DEFAULT_DISPLAY_TEXT = {
        arriving_label: 'Arriving',
        minutes_format: '{n} min',
        empty_eta_label: '—',
        no_arrival_message: DEFAULT_MESSAGES.no_arrival_message,
        stale_message: DEFAULT_MESSAGES.stale_message,
        offline_message: DEFAULT_MESSAGES.offline_message,
        not_operating_message: DEFAULT_MESSAGES.not_operating_message
    };

    var STATE_LABELS = {
        live: 'Live',
        cached: 'Cached',
        stale: 'Stale',
        unavailable: 'Unavailable',
        not_operating: 'Not operating',
        offline: 'Offline'
    };

    var session = null;
    var generation = 0;
    var lastReportedSignature = '';

    function log(level, message, extra) {
        try {
            var fn = console[level] || console.log;
            if (extra !== undefined) {
                fn.call(console, 'NTU Bus Arrivals: ' + message, extra);
            } else {
                fn.call(console, 'NTU Bus Arrivals: ' + message);
            }
        } catch (e) { /* ignore */ }
    }

    function nowMs() {
        return Date.now();
    }

    function parseMaybeJson(value) {
        if (value == null) return null;
        if (typeof value === 'object') return value;
        if (typeof value !== 'string') return null;
        var trimmed = value.trim();
        if (!trimmed || (trimmed.charAt(0) !== '{' && trimmed.charAt(0) !== '[')) return null;
        try {
            return JSON.parse(trimmed);
        } catch (e) {
            log('warn', 'invalid ntu_bus_arrivals JSON', e && e.message);
            return null;
        }
    }

    function unwrapConfig(obj) {
        if (obj && typeof obj === 'object' && !Array.isArray(obj) && obj[DATA_SOURCE] &&
            typeof obj[DATA_SOURCE] === 'object') {
            return obj[DATA_SOURCE];
        }
        return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
    }

    function stripSlotPrefix(id) {
        if (id == null) return '';
        return String(id).trim().replace(/^slot-/, '');
    }

    function toList(value) {
        if (Array.isArray(value)) return value.map(String);
        if (typeof value === 'string' && value.trim()) {
            return value.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
        }
        return [];
    }

    function isDisabledFlag(value) {
        return value === false || value === 0 || value === '0' ||
            (typeof value === 'string' && ['false', 'n', 'no', 'off'].indexOf(value.toLowerCase()) !== -1);
    }

    function clampRefresh(value) {
        var n = Number(value);
        if (!isFinite(n) || n <= 0) return DEFAULT_REFRESH_SECONDS;
        return Math.min(MAX_REFRESH_SECONDS, Math.max(MIN_REFRESH_SECONDS, Math.floor(n)));
    }

    // ---------------------------------------------------------------------
    // Layout discovery
    // ---------------------------------------------------------------------

    function getLayoutMeta(layoutJson) {
        var meta = { layoutId: '', layoutName: '', slots: {}, slotsByName: {}, slotList: [] };
        if (!layoutJson || typeof layoutJson !== 'object') return meta;
        if (!Array.isArray(layoutJson.elements)) {
            meta.layoutId = String(layoutJson.layout_id || layoutJson.id || '');
            return meta;
        }
        try {
            var root = layoutJson.elements[0] || {};
            var attrs = root.attributes || {};
            meta.layoutId = attrs.id != null ? String(attrs.id) : '';
            meta.layoutName = attrs.layout || '';
            var list = root.elements[0].elements[0].elements || [];
            list.forEach(function (slot) {
                if (!slot || !slot.attributes) return;
                var info = {
                    id: stripSlotPrefix(slot.attributes.id),
                    type: String(slot.name || '').toLowerCase(),
                    name: slot.attributes.name || '',
                    enabled: slot.attributes.enabled !== 'N',
                    attributes: slot.attributes
                };
                if (!info.id) return;
                meta.slots[info.id] = info;
                if (info.name && !meta.slotsByName[info.name]) meta.slotsByName[info.name] = info;
                meta.slotList.push(info);
            });
        } catch (e) { /* layout without the standard slot tree */ }
        return meta;
    }

    function elementText(node) {
        var out = '';
        (node.elements || []).forEach(function (child) {
            if (!child) return;
            if (child.type === 'text' && child.text != null) out += child.text;
            if (child.type === 'cdata' && child.cdata != null) out += child.cdata;
        });
        return out;
    }

    function configFromElement(node) {
        var fromText = unwrapConfig(parseMaybeJson(elementText(node)));
        if (fromText) return fromText;
        var attrs = node.attributes || {};
        var cfg = {};
        Object.keys(attrs).forEach(function (k) { cfg[k] = attrs[k]; });
        var slots = [];
        (node.elements || []).forEach(function (child) {
            if (child && child.name === 'slot' && child.attributes) {
                var slotCfg = {};
                Object.keys(child.attributes).forEach(function (k) { slotCfg[k] = child.attributes[k]; });
                slots.push(slotCfg);
            }
        });
        if (slots.length) cfg.slots = slots;
        return Object.keys(cfg).length ? cfg : null;
    }

    function findRawConfig(layoutJson) {
        if (!layoutJson || typeof layoutJson !== 'object') return null;
        if (layoutJson[DATA_SOURCE] != null) {
            return unwrapConfig(parseMaybeJson(layoutJson[DATA_SOURCE]));
        }
        var found = null;
        (function walk(node, depth) {
            if (found || !node || typeof node !== 'object' || depth > 8) return;
            var attrs = node.attributes;
            if (attrs && attrs[DATA_SOURCE] != null) {
                var fromAttr = unwrapConfig(parseMaybeJson(attrs[DATA_SOURCE]));
                if (fromAttr) {
                    found = fromAttr;
                    return;
                }
            }
            if (node.name === DATA_SOURCE) {
                found = configFromElement(node);
                if (found) return;
            }
            if (Array.isArray(node.elements)) {
                for (var i = 0; i < node.elements.length && !found; i++) {
                    walk(node.elements[i], depth + 1);
                }
            }
        })(layoutJson, 0);
        return found;
    }

    function slotDataSource(attrs) {
        if (!attrs) return '';
        return String(attrs.data_source || attrs.datasource || attrs['data-source'] || '').toLowerCase();
    }

    function slotsFromLayoutAttributes(meta) {
        return meta.slotList.filter(function (info) {
            return slotDataSource(info.attributes) === DATA_SOURCE;
        }).map(function (info) {
            var a = info.attributes;
            return {
                slot_id: info.id,
                slot_name: info.name,
                slot_type: info.type,
                data_source: DATA_SOURCE,
                no_arrival_message: a.no_arrival_message,
                stale_message: a.stale_message,
                offline_message: a.offline_message,
                unavailable_message: a.unavailable_message
            };
        });
    }

    function normalizeSlot(raw, defaults) {
        if (!raw || typeof raw !== 'object') return null;
        var source = raw.data_source != null ? String(raw.data_source).toLowerCase() : '';
        if (source && source !== DATA_SOURCE) return null;
        var slot = {
            slot_id: stripSlotPrefix(raw.slot_id != null ? raw.slot_id : raw.id),
            slot_name: raw.slot_name || raw.name || '',
            slot_type: String(raw.slot_type || raw.type || '').toLowerCase(),
            stop_code: raw.stop_code || defaults.stop_code || '',
            stop_name: raw.stop_name || defaults.stop_name || '',
            routes: toList(raw.routes).length ? toList(raw.routes) : defaults.routes.slice(),
            max_arrivals: Number(raw.max_arrivals) > 0 ? Math.floor(Number(raw.max_arrivals)) : 2
        };
        Object.keys(DEFAULT_MESSAGES).forEach(function (key) {
            var v = raw[key];
            if (v == null || v === '') v = defaults[key];
            slot[key] = v == null ? DEFAULT_MESSAGES[key] : String(v);
        });
        if (!slot.slot_id && !slot.slot_name) return null;
        return slot;
    }

    function normalizeSlots(rawSlots, defaults) {
        var out = [];
        (Array.isArray(rawSlots) ? rawSlots : []).forEach(function (raw) {
            var s = normalizeSlot(raw, defaults);
            if (s) out.push(s);
        });
        return out;
    }

    function resolveDisplayText(raw) {
        raw = raw || {};
        var src = (raw.display_text && typeof raw.display_text === 'object') ? raw.display_text : {};
        var out = {};
        Object.keys(DEFAULT_DISPLAY_TEXT).forEach(function (key) {
            var v = src[key];
            if (v == null || v === '') v = raw[key];
            out[key] = (v == null || v === '') ? DEFAULT_DISPLAY_TEXT[key] : String(v);
            if (key === 'minutes_format' && out[key].indexOf('{n}') === -1) {
                out[key] = DEFAULT_DISPLAY_TEXT.minutes_format;
            }
        });
        return out;
    }

    function slotDefaults(raw) {
        raw = raw || {};
        var display = resolveDisplayText(raw);
        var d = {
            stop_code: raw.stop_code || '',
            stop_name: raw.stop_name || '',
            routes: toList(raw.routes),
            display_text: display
        };
        Object.keys(DEFAULT_MESSAGES).forEach(function (key) {
            if (raw[key] != null && raw[key] !== '') {
                d[key] = String(raw[key]);
            } else if (display[key]) {
                d[key] = display[key];
            } else {
                d[key] = DEFAULT_MESSAGES[key];
            }
        });
        return d;
    }

    /**
     * Returns a normalized config, or null when the layout has no NTU data.
     */
    function extractConfig(layoutJson, metaIn) {
        var meta = metaIn || getLayoutMeta(layoutJson);
        var raw = findRawConfig(layoutJson);
        var attrSlots = slotsFromLayoutAttributes(meta);
        if (!raw && !attrSlots.length) return null;
        raw = raw || { enabled: true };

        var defaults = slotDefaults(raw);
        var slots = normalizeSlots(raw.slots, defaults);
        if (!slots.length && attrSlots.length) {
            slots = normalizeSlots(attrSlots, defaults);
        }
        var layoutId = raw.layout_id != null && raw.layout_id !== '' ? String(raw.layout_id) : meta.layoutId;
        return {
            enabled: !isDisabledFlag(raw.enabled),
            layout_id: layoutId,
            stop_code: defaults.stop_code,
            stop_name: defaults.stop_name,
            routes: defaults.routes,
            refresh_interval_seconds: clampRefresh(raw.refresh_interval_seconds),
            stale_after_seconds: Number(raw.stale_after_seconds) > 0 ? Number(raw.stale_after_seconds) : 0,
            display_text: defaults.display_text,
            defaults: defaults,
            slots: slots
        };
    }

    // ---------------------------------------------------------------------
    // Server access + cache
    // ---------------------------------------------------------------------

    /**
     * Full CLESS-Server base including URL_PREFIX (e.g. https://host/demo).
     * Do not strip the path — NTU APIs are mounted under that prefix.
     */
    function getHostServerBase() {
        try {
            if (typeof config !== 'undefined' && config && config.hostserver) {
                return String(config.hostserver).replace(/\/+$/, '');
            }
        } catch (e) { /* ignore */ }
        return '';
    }

    function withCorsProxy(url) {
        try {
            if (typeof config !== 'undefined' && config && config.corsproxy == 'Y') {
                return 'https://corsproxy.io/?url=' + encodeURIComponent(url);
            }
        } catch (e) { /* ignore */ }
        return url;
    }

    function buildPollUrl(layoutId) {
        var base = getHostServerBase();
        if (!base || !layoutId) return '';
        return withCorsProxy(
            base + '/api/ntu-bus-arrivals/player/layout/' + encodeURIComponent(String(layoutId)) + '/'
        );
    }

    function buildConfigUrl(layoutId) {
        var base = getHostServerBase();
        if (!base || !layoutId) return '';
        return withCorsProxy(
            base + '/api/ntu-bus-arrivals/player/layout/' +
            encodeURIComponent(String(layoutId)) + '/config/'
        );
    }

    /**
     * Ask CLESS-Server whether this layout has an NTU assignment.
     * Used when published layout XML has no embedded ntu_bus_arrivals block yet.
     */
    function fetchRemoteConfig(layoutId) {
        var url = buildConfigUrl(layoutId);
        if (!url) return Promise.resolve(null);
        return httpGetJson(url, REQUEST_TIMEOUT_MS).then(function (body) {
            if (!body || typeof body !== 'object' || body.ok === false) return null;
            return unwrapConfig(body) || unwrapConfig(body.ntu_bus_arrivals) || body.ntu_bus_arrivals || null;
        }).catch(function (err) {
            log('info', 'no remote NTU config for layout ' + layoutId, err && err.message);
            return null;
        });
    }

    function httpGetJson(url, timeoutMs) {
        return new Promise(function (resolve, reject) {
            var settled = false;
            var controller = null;
            var timer = null;
            function finish(err, value) {
                if (settled) return;
                settled = true;
                if (timer != null) {
                    try { clearTimeout(timer); } catch (e) { /* ignore */ }
                }
                if (err) reject(err); else resolve(value);
            }
            timer = setTimeout(function () {
                try { if (controller) controller.abort(); } catch (e) { /* ignore */ }
                finish(new Error('NTU_REQUEST_TIMEOUT'));
            }, timeoutMs);

            try {
                if (typeof fetch === 'function') {
                    try {
                        if (typeof AbortController === 'function') controller = new AbortController();
                    } catch (e) { controller = null; }
                    fetch(url, {
                        method: 'GET',
                        headers: { Accept: 'application/json' },
                        cache: 'no-store',
                        signal: controller ? controller.signal : undefined
                    }).then(function (res) {
                        if (!res) {
                            finish(new Error('HTTP_ERROR'));
                            return null;
                        }
                        return res.json().then(function (body) {
                            if (!res.ok) {
                                var code = body && (body.error_code || body.error) || ('HTTP_' + res.status);
                                finish(new Error(String(code)));
                                return;
                            }
                            finish(null, body);
                        }).catch(function () {
                            finish(new Error('HTTP_' + res.status));
                        });
                    }).catch(function (err) {
                        finish(err || new Error('NTU_REQUEST_FAILED'));
                    });
                    return;
                }
                if (typeof XMLHttpRequest !== 'undefined') {
                    var xhr = new XMLHttpRequest();
                    xhr.open('GET', url, true);
                    xhr.setRequestHeader('Accept', 'application/json');
                    xhr.onload = function () {
                        if (xhr.status < 200 || xhr.status >= 300) {
                            finish(new Error('HTTP_' + xhr.status));
                            return;
                        }
                        try {
                            finish(null, JSON.parse(xhr.responseText));
                        } catch (e) {
                            finish(new Error('INVALID_JSON'));
                        }
                    };
                    xhr.onerror = function () { finish(new Error('NETWORK_ERROR')); };
                    xhr.send();
                    return;
                }
                finish(new Error('NO_HTTP_TRANSPORT'));
            } catch (err) {
                finish(err);
            }
        });
    }

    function cacheKey(layoutId) {
        return CACHE_PREFIX + String(layoutId);
    }

    function saveCache(layoutId, payload) {
        var entry = { layout_id: String(layoutId), payload: payload, saved_at: new Date(nowMs()).toISOString() };
        try {
            localStorage.setItem(cacheKey(layoutId), JSON.stringify(entry));
        } catch (e) {
            log('warn', 'failed to cache payload', e && e.message);
        }
        return entry;
    }

    function loadCache(layoutId) {
        try {
            var raw = localStorage.getItem(cacheKey(layoutId));
            if (!raw) return null;
            var entry = JSON.parse(raw);
            if (!entry || typeof entry !== 'object' || !entry.payload) return null;
            return entry;
        } catch (e) {
            return null;
        }
    }

    // ---------------------------------------------------------------------
    // Text composition
    // ---------------------------------------------------------------------

    function escapeHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function normalizeNewlines(text) {
        return String(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(/\\n/g, '\n');
    }

    function currentDisplayText() {
        try {
            if (session && session.config && session.config.display_text) {
                return session.config.display_text;
            }
            if (session && session.config && session.config.defaults && session.config.defaults.display_text) {
                return session.config.defaults.display_text;
            }
        } catch (e) { /* ignore */ }
        return DEFAULT_DISPLAY_TEXT;
    }

    function formatArrival(value) {
        var labels = currentDisplayText();
        if (value == null || value === '') return labels.empty_eta_label || '';
        if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(String(value).trim()))) {
            var mins = parseInt(value, 10);
            if (isNaN(mins)) return String(value);
            if (mins <= 0) return labels.arriving_label || DEFAULT_DISPLAY_TEXT.arriving_label;
            var fmt = labels.minutes_format || DEFAULT_DISPLAY_TEXT.minutes_format;
            return String(fmt).split('{n}').join(String(mins));
        }
        if (typeof value === 'string') return String(value);
        if (typeof value === 'object') {
            if (value.text) return String(value.text);
            if (value.display) return String(value.display);
            if (value.eta) return String(value.eta);
            if (value.minutes != null) return formatArrival(value.minutes);
            if (value.arrival_time) return String(value.arrival_time);
        }
        return '';
    }

    /**
     * Only used when the server sent no rendered_text for a slot.
     */
    function fallbackTextFromRaw(payload, slot) {
        var raw = (payload && payload.raw) || {};
        var stop = (payload && payload.stop) || {};
        var arrivals = Array.isArray(raw.arrivals) ? raw.arrivals : [];
        var routes = slot.routes || [];
        var lines = [];
        var stopName = stop.name || slot.stop_name || stop.code || slot.stop_code || '';
        if (stopName) lines.push(stopName);
        var routeLines = [];
        arrivals.forEach(function (a) {
            if (!a || typeof a !== 'object') return;
            var name = String(a.route_name || a.route || '');
            if (routes.length && name && routes.indexOf(name) === -1) return;
            var list = Array.isArray(a.arrivals) ? a.arrivals : [];
            var next = formatArrival(a.next_arrival || a.arrival_time || list[0]);
            var following = formatArrival(a.following_arrival || list[1]);
            if (!next) return;
            routeLines.push(name ? name : 'Bus');
            routeLines.push('Next Bus: ' + next);
            if (following && slot.max_arrivals > 1) routeLines.push('Following Bus: ' + following);
        });
        if (routeLines.length) {
            lines = lines.concat(routeLines);
        } else {
            lines.push(slot.no_arrival_message || DEFAULT_MESSAGES.no_arrival_message);
        }
        return lines.join('\n');
    }

    function messageForState(state, slot) {
        // Never treat "cached" as stale — cached data is still usable.
        if (state === 'offline') return slot.offline_message;
        if (state === 'unavailable') return slot.unavailable_message || slot.offline_message;
        // Stale banners are not auto-appended onto every slot (see composeSlotText).
        return '';
    }

    function relabelLiveTokens(text, state) {
        var label = STATE_LABELS[state] || state;
        return text.replace(/\blive\b/gi, function (match) {
            if (match === match.toUpperCase()) return label.toUpperCase();
            if (match.charAt(0) === match.charAt(0).toUpperCase()) return label;
            return label.toLowerCase();
        });
    }

    function findPayloadSlot(payload, slot, onlySlot) {
        var list = payload && Array.isArray(payload.slots) ? payload.slots : [];
        var i;
        if (slot.slot_id) {
            for (i = 0; i < list.length; i++) {
                if (list[i] && stripSlotPrefix(list[i].slot_id) === slot.slot_id) return list[i];
            }
        }
        if (slot.slot_name) {
            for (i = 0; i < list.length; i++) {
                if (list[i] && list[i].slot_name && list[i].slot_name === slot.slot_name) return list[i];
            }
        }
        if (onlySlot && list.length === 1) return list[0];
        return null;
    }

    /**
     * @param displayOverride  null when the payload was just received from the
     *   server; 'offline' when the server is unreachable; 'cached' / 'stale'
     *   when replaying a localStorage snapshot.
     */
    function composeSlotText(slot, payload, displayOverride, onlySlot) {
        if (!payload) {
            return { text: slot.offline_message || DEFAULT_MESSAGES.offline_message, state: 'offline', source: 'none' };
        }
        var payloadSlot = findPayloadSlot(payload, slot, onlySlot);
        var serverState = String((payloadSlot && payloadSlot.data_state) || payload.data_state || 'live').toLowerCase();
        var state = displayOverride || serverState;
        // Honor server rendered_text even when empty (e.g. no previous stop at
        // route start). Falling back to raw board text produced junk like
        // "Bus Next Bus: - Following Bus: -" for {{next_stop_name}} slots.
        var hasRendered = payloadSlot && typeof payloadSlot.rendered_text === 'string';
        var text = hasRendered
            ? normalizeNewlines(payloadSlot.rendered_text)
            : fallbackTextFromRaw(payload, slot);
        var style = {};
        if (payloadSlot && payloadSlot.style && typeof payloadSlot.style === 'object') {
            Object.keys(payloadSlot.style).forEach(function (key) {
                var v = payloadSlot.style[key];
                if (v != null && String(v).trim() !== '') style[key] = String(v).trim();
            });
        }
        if (payloadSlot && payloadSlot.font_color != null && String(payloadSlot.font_color).trim() !== '') {
            style.color = String(payloadSlot.font_color).trim();
        }
        // Prefer the server's rendered_text as-is. Do not append stale/offline
        // banners onto stop names / ETAs — that produced text like
        // "Hall 11 Arrival data may be outdated" on every slot after refresh.
        if (state !== 'live') {
            text = relabelLiveTokens(text, state);
        }
        if (!hasRendered && (state === 'offline' || state === 'unavailable')) {
            var message = messageForState(state, slot);
            if (message && text.indexOf(message) === -1) {
                text = message;
            }
        }
        return {
            text: text,
            state: state,
            source: hasRendered ? 'rendered_text' : 'raw',
            font_color: style.color || '',
            style: style
        };
    }

    var STYLE_PROPS = ['color', 'fontSize', 'textAlign', 'fontWeight', 'fontStyle'];
    // Map NTU template style props → typography CSS custom properties so
    // {{set_style}} / {{set_font_size}} still win on slots that use the
    // Typography Designer (those slots style via --slot-* vars + .text-slot-inner).
    var STYLE_TO_CSS_VAR = {
        color: '--slot-fill-color',
        fontSize: '--slot-font-size',
        textAlign: '--slot-text-align',
        fontWeight: '--slot-font-weight',
        fontStyle: '--slot-font-style'
    };

    function typographyTargets($el) {
        return $el.add($el.find('.text-slot-inner, .js-marquee, .fader-slot, .scroller-slot'));
    }

    function readCssVar(el, name) {
        try {
            return (el.style && el.style.getPropertyValue(name)) || '';
        } catch (e) {
            return '';
        }
    }

    function writeCssVar(el, name, value) {
        if (!el || !el.style || !name) return;
        if (value == null || value === '') {
            try { el.style.removeProperty(name); } catch (e) { /* ignore */ }
            return;
        }
        try { el.style.setProperty(name, value); } catch (e) { /* ignore */ }
    }

    function applySlotStyles(numericId, style, sess) {
        if (typeof $ !== 'function' || !numericId) return;
        var $el = $('#slot-' + numericId);
        if (!$el || !$el.length) return;
        var el = $el[0];
        var hasTypography = $el.hasClass('has-typography');
        var $targets = typographyTargets($el);
        if (!sess.originalStyles) sess.originalStyles = {};
        if (!sess.originalStyles[numericId]) {
            var originals = { cssVars: {} };
            STYLE_PROPS.forEach(function (prop) {
                try {
                    originals[prop] = $el.css(prop) || '';
                } catch (e) {
                    originals[prop] = '';
                }
                var varName = STYLE_TO_CSS_VAR[prop];
                if (varName) {
                    originals.cssVars[varName] = readCssVar(el, varName);
                }
            });
            sess.originalStyles[numericId] = originals;
        }
        var next = style && typeof style === 'object' ? style : {};
        var originalsForSlot = sess.originalStyles[numericId];
        STYLE_PROPS.forEach(function (prop) {
            var varName = STYLE_TO_CSS_VAR[prop];
            if (next[prop]) {
                $targets.css(prop, next[prop]);
                if (hasTypography && varName) {
                    writeCssVar(el, varName, next[prop]);
                    // Dynamic template colors must paint as solid fill; otherwise
                    // gradient typography keeps color:transparent on the inner text.
                    if (prop === 'color') {
                        $el.removeClass('fill-gradient').addClass('fill-solid');
                        writeCssVar(el, '--slot-fill-type', 'solid');
                        writeCssVar(el, '--slot-text-gradient', 'none');
                        $el.find('.text-slot-inner').css({
                            color: next[prop],
                            backgroundImage: 'none',
                            webkitBackgroundClip: 'border-box',
                            backgroundClip: 'border-box'
                        });
                    }
                }
            } else if (originalsForSlot[prop]) {
                $targets.css(prop, originalsForSlot[prop]);
                if (hasTypography && varName) {
                    writeCssVar(el, varName, originalsForSlot.cssVars[varName] || '');
                }
            }
        });
    }

    function toSlotMarkup(text, slotType) {
        if (slotType === 'text') {
            return escapeHtml(text).replace(/\n/g, '<br>');
        }
        return text.split('\n')
            .map(function (line) { return line.trim(); })
            .filter(Boolean)
            .join('  \u2022  ');
    }

    // ---------------------------------------------------------------------
    // Slot targeting + rendering
    // ---------------------------------------------------------------------

    function typeFromDomClass($el) {
        try {
            var cls = String(($el.attr && $el.attr('class')) || '');
            var m = cls.match(/\bmslot-([a-z_]+)/);
            return m ? m[1] : '';
        } catch (e) {
            return '';
        }
    }

    function resolveTarget(slot, meta) {
        var info = null;
        if (slot.slot_id && meta.slots[slot.slot_id]) info = meta.slots[slot.slot_id];
        if (!info && slot.slot_name && meta.slotsByName[slot.slot_name]) info = meta.slotsByName[slot.slot_name];
        var numericId = info ? info.id : slot.slot_id;
        if (!numericId) {
            return { ok: false, error_code: 'SLOT_NOT_FOUND' };
        }
        if (info && !info.enabled) {
            return { ok: false, error_code: 'SLOT_DISABLED', numericId: numericId };
        }
        var type = info && info.type ? info.type : '';
        if (typeof $ === 'function') {
            var $el = $('#slot-' + numericId);
            if (!$el || !$el.length) {
                return { ok: false, error_code: 'SLOT_NOT_IN_DOM', numericId: numericId };
            }
            if (!type) type = typeFromDomClass($el);
        }
        if (!type) type = slot.slot_type || 'text';
        if (TEXT_LIKE_TYPES.indexOf(type) === -1) {
            return { ok: false, error_code: 'SLOT_TYPE_UNSUPPORTED', numericId: numericId, type: type };
        }
        return { ok: true, numericId: numericId, type: type };
    }

    function renderIntoSlot(numericId, slotType, markup) {
        if (typeof updateTextSlotContent === 'function') {
            // preserveLoop: a periodic data refresh must not cancel the layout loop timer.
            updateTextSlotContent(numericId, slotType, markup, null, { preserveLoop: true, source: DATA_SOURCE });
            return 'updateTextSlotContent';
        }
        if (typeof $ === 'function') {
            var $el = $('#slot-' + numericId);
            if (slotType === 'text') {
                $el.html('<div id="text-' + numericId + '" class="text-slot"><span class="text-slot-inner">' + markup + '</span></div>');
            } else {
                $el.text(markup);
            }
            return 'dom';
        }
        throw new Error('NO_RENDERER');
    }

    function effectiveSlots(sess, payload) {
        if (sess.config.slots.length) return sess.config.slots;
        return normalizeSlots(payload && payload.slots, sess.config.defaults);
    }

    function applyPayload(sess, payload, displayOverride) {
        var slots = effectiveSlots(sess, payload);
        var onlySlot = slots.length === 1;
        var results = [];
        slots.forEach(function (slot) {
            var key = slot.slot_id || ('name:' + slot.slot_name);
            var result = { slot_id: slot.slot_id, slot_name: slot.slot_name, ok: false };
            try {
                var target = resolveTarget(slot, sess.meta);
                if (!target.ok) {
                    result.error_code = target.error_code;
                    result.numeric_id = target.numericId || null;
                    results.push(result);
                    return;
                }
                var composed = composeSlotText(slot, payload, displayOverride, onlySlot);
                var markup = toSlotMarkup(composed.text, target.type);
                result.numeric_id = target.numericId;
                result.slot_type = target.type;
                result.data_state = composed.state;
                result.source = composed.source;
                result.text = composed.text;
                result.font_color = composed.font_color || '';
                result.style = composed.style || {};
                var styleKey = STYLE_PROPS.map(function (p) {
                    return p + '=' + (result.style[p] || '');
                }).join(';');
                var renderKey = target.type + '|' + markup + '|' + styleKey;
                if (sess.lastRendered[key] === renderKey) {
                    result.ok = true;
                    result.unchanged = true;
                } else {
                    result.via = renderIntoSlot(target.numericId, target.type, markup);
                    // Content replace rebuilds .text-slot-inner; re-apply typography
                    // baseline (glow/outline/font) before NTU template style overrides.
                    if (typeof reapplySlotTypography === 'function') {
                        try { reapplySlotTypography(target.numericId); } catch (e) { /* ignore */ }
                    }
                    sess.lastRendered[key] = renderKey;
                    result.ok = true;
                    result.rendered_at = new Date(nowMs()).toISOString();
                }
                applySlotStyles(target.numericId, result.style, sess);
            } catch (err) {
                result.ok = false;
                result.error_code = 'RENDER_FAILED';
                result.message = String(err && err.message || err);
                log('warn', 'slot render failed (' + key + ')', result.message);
            }
            results.push(result);
        });
        sess.slotResults = results;
        return results;
    }

    // ---------------------------------------------------------------------
    // Polling lifecycle
    // ---------------------------------------------------------------------

    function staleAfterMs(sess) {
        var configured = Number(sess.config.stale_after_seconds) || 0;
        var seconds = configured > 0 ? configured : Math.max(sess.config.refresh_interval_seconds * 3, 90);
        return seconds * 1000;
    }

    function snapshotDisplayState(sess, entry) {
        var savedAt = entry && entry.saved_at ? Date.parse(entry.saved_at) : NaN;
        if (!isFinite(savedAt)) return 'stale';
        return (nowMs() - savedAt) > staleAfterMs(sess) ? 'stale' : 'cached';
    }

    function currentDataState(sess) {
        var results = sess.slotResults || [];
        for (var i = 0; i < results.length; i++) {
            if (results[i].data_state) return results[i].data_state;
        }
        if (sess.connection === 'offline') return 'offline';
        return sess.lastPayload ? String(sess.lastPayload.data_state || 'live') : 'unknown';
    }

    function buildStatus() {
        if (!session) {
            return { active: false, connection: 'idle', data_state: 'unknown', slots: [] };
        }
        return {
            active: true,
            layout_id: session.layoutId,
            rendered_layout_id: session.meta.layoutId || '',
            url: session.url,
            connection: session.connection,
            data_state: currentDataState(session),
            refresh_interval_seconds: session.config.refresh_interval_seconds,
            last_attempt_at: session.lastAttemptAt,
            last_success_at: session.lastSuccessAt,
            last_error: session.lastError,
            consecutive_failures: session.consecutiveFailures,
            snapshot_saved_at: session.snapshotSavedAt,
            slots: (session.slotResults || []).map(function (r) {
                return {
                    slot_id: r.slot_id,
                    slot_name: r.slot_name,
                    numeric_id: r.numeric_id || null,
                    slot_type: r.slot_type || null,
                    ok: !!r.ok,
                    data_state: r.data_state || null,
                    error_code: r.error_code || null
                };
            })
        };
    }

    function reportStatus(force) {
        var status = buildStatus();
        var signature = [
            status.active, status.layout_id, status.connection, status.data_state,
            status.last_error,
            (status.slots || []).map(function (s) { return s.slot_id + ':' + s.ok + ':' + s.error_code; }).join(',')
        ].join('|');
        if (!force && signature === lastReportedSignature) return;
        lastReportedSignature = signature;
        var payload = Object.assign({ type: DATA_SOURCE, timestamp: new Date(nowMs()).toISOString() }, status);
        try {
            if (typeof XMLHttpRequest !== 'undefined') {
                var xhr = new XMLHttpRequest();
                xhr.open('POST', STATUS_URL, true);
                xhr.setRequestHeader('Content-Type', 'application/json');
                xhr.send(JSON.stringify(payload));
            }
        } catch (e) { /* ignore */ }
    }

    function scheduleNext(sess, delayMs) {
        if (!session || session !== sess || sess.generation !== generation) return;
        if (sess.timerId != null) {
            try { clearTimeout(sess.timerId); } catch (e) { /* ignore */ }
        }
        sess.timerId = setTimeout(function () {
            sess.timerId = null;
            pollOnce(sess);
        }, delayMs);
    }

    function isCurrent(sess) {
        return !!session && session === sess && sess.generation === generation;
    }

    function handleSuccess(sess, body) {
        sess.connection = 'online';
        sess.consecutiveFailures = 0;
        sess.lastError = null;
        sess.lastSuccessAt = new Date(nowMs()).toISOString();
        sess.lastPayload = body;
        var entry = saveCache(sess.layoutId, body);
        sess.snapshotSavedAt = entry.saved_at;
        applyPayload(sess, body, null);
        if (sess.recovering) {
            log('info', 'connection recovered for layout ' + sess.layoutId);
            sess.recovering = false;
        }
    }

    function handleFailure(sess, err) {
        sess.connection = 'offline';
        sess.consecutiveFailures += 1;
        sess.lastError = String(err && err.message || err || 'NTU_REQUEST_FAILED');
        sess.recovering = true;
        if (!sess.lastPayload) {
            var entry = loadCache(sess.layoutId);
            if (entry) {
                sess.lastPayload = entry.payload;
                sess.snapshotSavedAt = entry.saved_at;
            }
        }
        log('warn', 'refresh failed for layout ' + sess.layoutId + ' (' + sess.lastError +
            '); showing ' + (sess.lastPayload ? 'last snapshot' : 'offline message'));
        applyPayload(sess, sess.lastPayload || null, 'offline');
    }

    function pollOnce(sess) {
        if (!isCurrent(sess)) return Promise.resolve(null);
        if (sess.inFlight) return sess.inFlight;
        sess.lastAttemptAt = new Date(nowMs()).toISOString();
        var p = (sess.url ? httpGetJson(sess.url, REQUEST_TIMEOUT_MS) : Promise.reject(new Error('HOSTSERVER_MISSING')))
            .then(function (body) {
                if (!isCurrent(sess)) return null;
                if (!body || typeof body !== 'object' || body.ok === false) {
                    var code = body && body.error && (body.error.code || body.error) || 'SERVER_NOT_OK';
                    throw new Error(String(code));
                }
                handleSuccess(sess, body);
                return body;
            })
            .catch(function (err) {
                if (!isCurrent(sess)) return null;
                try {
                    handleFailure(sess, err);
                } catch (inner) {
                    log('warn', 'offline handling failed', inner && inner.message);
                }
                return null;
            })
            .then(function (result) {
                sess.inFlight = null;
                if (!isCurrent(sess)) return result;
                reportStatus(false);
                var intervalMs = sess.config.refresh_interval_seconds * 1000;
                var delay = sess.connection === 'offline'
                    ? Math.min(intervalMs, MAX_RETRY_SECONDS * 1000)
                    : intervalMs;
                scheduleNext(sess, delay);
                return result;
            });
        sess.inFlight = p;
        return p;
    }

    function stop(reason) {
        if (!session) return false;
        try {
            if (session.timerId != null) clearTimeout(session.timerId);
        } catch (e) { /* ignore */ }
        log('info', 'stopped polling for layout ' + session.layoutId + ' (' + (reason || 'stop') + ')');
        generation += 1;
        session = null;
        reportStatus(false);
        return true;
    }

    function start(cfg, meta, options) {
        options = options || {};
        stop('restart');
        generation += 1;
        var sess = {
            generation: generation,
            layoutId: cfg.layout_id,
            config: cfg,
            meta: meta,
            url: buildPollUrl(cfg.layout_id),
            connection: 'connecting',
            consecutiveFailures: 0,
            lastError: null,
            lastAttemptAt: null,
            lastSuccessAt: null,
            lastPayload: null,
            snapshotSavedAt: null,
            slotResults: [],
            lastRendered: {},
            timerId: null,
            inFlight: null,
            recovering: false
        };
        session = sess;
        log('info', 'polling layout ' + cfg.layout_id + ' every ' + cfg.refresh_interval_seconds + 's (' +
            cfg.slots.length + ' slot(s))');

        var delay = options.initialDelayMs != null ? options.initialDelayMs : INITIAL_APPLY_DELAY_MS;
        sess.timerId = setTimeout(function () {
            sess.timerId = null;
            if (!isCurrent(sess)) return;
            try {
                var entry = loadCache(sess.layoutId);
                if (entry) {
                    sess.lastPayload = entry.payload;
                    sess.snapshotSavedAt = entry.saved_at;
                    applyPayload(sess, entry.payload, snapshotDisplayState(sess, entry));
                }
            } catch (e) {
                log('warn', 'failed to replay cached snapshot', e && e.message);
            }
            pollOnce(sess);
        }, delay);
        return sess;
    }

    function activateConfig(cfg, meta, options, source) {
        if (!cfg || !cfg.enabled) {
            stop(cfg ? 'disabled' : 'layout-without-ntu');
            return { active: false, reason: !cfg ? 'NO_CONFIG' : 'DISABLED', source: source || null };
        }
        if (!cfg.layout_id) {
            stop('layout-id-missing');
            return { active: false, reason: 'LAYOUT_ID_MISSING', source: source || null };
        }
        start(cfg, meta, options);
        return {
            active: true,
            layout_id: cfg.layout_id,
            slots: cfg.slots.length,
            source: source || 'layout'
        };
    }

    /**
     * Called by getLayoutXML() after a layout's slots are in the DOM.
     * Prefers embedded layout config; falls back to the Server config API so
     * assignments still work before/without republishing layout XML.
     */
    function onLayoutRendered(layoutJson, options) {
        try {
            var meta = getLayoutMeta(layoutJson);
            var cfg = extractConfig(layoutJson, meta);
            if (cfg) {
                return activateConfig(cfg, meta, options, 'layout');
            }
            if (!meta.layoutId) {
                stop('layout-without-ntu');
                return { active: false, reason: 'NO_CONFIG' };
            }
            return fetchRemoteConfig(meta.layoutId).then(function (remote) {
                if (!remote) {
                    stop('layout-without-ntu');
                    return { active: false, reason: 'NO_CONFIG', source: 'config_api' };
                }
                var normalized = extractConfig({ ntu_bus_arrivals: remote }, meta);
                return activateConfig(normalized, meta, options, 'config_api');
            }).catch(function (err) {
                log('warn', 'config API fallback failed', err && err.message);
                stop('layout-without-ntu');
                return { active: false, reason: 'NO_CONFIG', source: 'config_api' };
            });
        } catch (err) {
            log('warn', 'layout hook failed', err && err.message);
            try { stop('error'); } catch (e) { /* ignore */ }
            return { active: false, reason: 'ERROR', message: String(err && err.message || err) };
        }
    }

    function refreshNow() {
        if (!session) return Promise.resolve(null);
        var sess = session;
        if (sess.timerId != null) {
            try { clearTimeout(sess.timerId); } catch (e) { /* ignore */ }
            sess.timerId = null;
        }
        return pollOnce(sess);
    }

    global.NtuBusArrivalsPlayer = {
        DATA_SOURCE: DATA_SOURCE,
        CACHE_PREFIX: CACHE_PREFIX,
        onLayoutRendered: onLayoutRendered,
        stop: stop,
        refreshNow: refreshNow,
        getStatus: buildStatus,
        isActive: function () { return !!session; },
        _extractConfig: extractConfig,
        _getLayoutMeta: getLayoutMeta,
        _composeSlotText: composeSlotText,
        _applySlotStyles: applySlotStyles,
        _toSlotMarkup: toSlotMarkup,
        _buildPollUrl: buildPollUrl,
        _buildConfigUrl: buildConfigUrl,
        _loadCache: loadCache,
        _pollOnce: function () { return session ? pollOnce(session) : Promise.resolve(null); }
    };
})(window);
