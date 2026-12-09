/**
 * Widget Slot Runtime for CLESS-Player.
 *
 * Hosts widgets published by CLESS-Server at /<prefix>/widget/<id>/preview.
 * Each layout <widget> slot becomes an independent runtime instance with its
 * own webview/iframe, rotation timer, schedule check, offline cache and
 * diagnostics. A failure in one slot never stops the others.
 *
 * Architecture:
 *   WidgetRegistry  - slotid -> WidgetSlotInstance
 *   WidgetSlotInstance - lifecycle: initialize / render / update / destroy
 *   WidgetDataService  - offline cache + latency measurement
 *   WidgetMetrics      - batched analytics to /widget/event/
 *
 * Called from layoutxml.js for every <widget> element of a layout.
 */

var WIDGET_CACHE_PREFIX = 'widget-cache-'
var WIDGET_QUEUE_KEY = 'widget-metric-queue'
var WIDGET_METRIC_INTERVAL = 30000
var WIDGET_PLAYER_INTERVAL = 60000
var WIDGET_RETRY_MIN = 5000
var WIDGET_RETRY_MAX = 120000
var WIDGET_SCHEDULE_INTERVAL = 20000
var WIDGET_CONTRACT_VERSION = '1'
// Widgets are overlays: keep them above media/text/html even when the XML
// layer is the default 0 (Layout Editor also paints widgets last / on top).
var WIDGET_STACK_BASE = 10000

/**
 * Resolve the CSS z-index for a widget slot.
 * Relative layer order among widgets is preserved (base + layer).
 */
function widgetStackZIndex(layer) {
    var parsed = parseInt(layer, 10)
    if (isNaN(parsed)) parsed = 0
    return WIDGET_STACK_BASE + parsed
}

var widgetSlotRegistry = {}
var widgetDataCache = {}
var widgetMetricQueue = []
var widgetMetricTimer = null
var widgetPlayerTimer = null
var widgetStartedAt = Date.now()

function widgetLog(level, message, detail) {
    var text = 'Widget slot : ' + message
    try {
        if (typeof log !== 'undefined' && log[level]) {
            log[level](text)
            if (detail && log.debug) log.debug(detail)
            return
        }
    } catch (e) { /* electron-log unavailable */ }
    if (detail) {
        console.log('[widget] ' + message, detail)
    } else {
        console.log('[widget] ' + message)
    }
}

/**
 * Resolve a widget URL against the player's configured hostserver.
 *
 * Absolute URLs from ds.xml may point at a hostname the player cannot reach
 * (reverse proxy, IP vs DNS). Prefer relative path attributes and always
 * rebuild against config.hostserver when available — same approach media uses.
 */
function widgetHostOrigin() {
    var host = ''
    try {
        host = (config && config.hostserver) || ''
    } catch (e) { host = '' }
    if (!host) return ''
    var parts = String(host).split('/')
    if (parts.length < 3) return host.replace(/\/$/, '')
    return parts[0] + '//' + parts[2]
}

function widgetAbsoluteUrl(url, relativePath) {
    var origin = widgetHostOrigin()
    var path = relativePath || ''
    if (path && origin) {
        return origin + (path.charAt(0) === '/' ? path : '/' + path)
    }
    if (!url) return path || ''
    if (/^https?:\/\//i.test(url)) {
        if (!origin) return url
        try {
            var remotePath = url.replace(/^https?:\/\/[^/]+/i, '')
            if (!remotePath) remotePath = '/'
            return origin + remotePath
        } catch (e) {
            return url
        }
    }
    if (!origin) return url
    return origin + (url.charAt(0) === '/' ? url : '/' + url)
}

function widgetPlayerId() {
    try {
        if (typeof dsid !== 'undefined' && dsid) return String(dsid)
        if (config && config.id) return String(config.id)
    } catch (e) { /* config not loaded yet */ }
    return 'unknown'
}

function widgetSupportsWebview() {
    try {
        // Capacitor / mobile builds use iframes; desktop Electron matches HTML slots
        // and hosts widgets in a <webview> (no custom partition — same cookie jar).
        if (typeof window !== 'undefined' && (window.capacitorAPI || window.mobileAPI)) {
            return false
        }
        var ua = (typeof navigator !== 'undefined' && navigator.userAgent) || ''
        if (/Electron\//i.test(ua)) return true
        if (typeof process !== 'undefined' && process.versions && process.versions.electron) {
            return true
        }
        return false
    } catch (e) {
        return false
    }
}

function widgetViewUrl(item) {
    var url = (item && item.url) || ''
    if (!url) return ''
    var version = (item && (item.version || item.contract)) || ''
    if (!version) return url
    return url + (url.indexOf('?') === -1 ? '?' : '&') + 'v=' + encodeURIComponent(version)
}

/**
 * Read the <item> children of a <widget> element into plain contract objects.
 */
function widgetSlotItems(slot) {
    var items = []
    var elements = slot && slot['elements']
    if (!elements) return items
    Object.keys(elements).forEach(function (key) {
        var element = elements[key]
        if (!element || element['name'] !== 'item') return
        var attributes = element['attributes'] || {}
        if (attributes['enabled'] === 'N') return
        var path = attributes['path'] || ''
        var url = attributes['url'] || ''
        if (!url && element['elements'] && element['elements'][0]) {
            url = element['elements'][0]['text'] || ''
        }
        if (!url && !path) return
        var dataPath = attributes['data_path'] || ''
        var streamPath = attributes['stream_path'] || ''
        items.push({
            id: attributes['id'],
            widget: attributes['widget'],
            name: attributes['name'] || '',
            type: attributes['type'] || attributes['template'] || '',
            template: attributes['template'] || attributes['type'] || '',
            renderer: attributes['renderer'] || 'custom',
            category: attributes['category'] || '',
            version: attributes['version'] || '',
            contract: attributes['contract'] || WIDGET_CONTRACT_VERSION,
            duration: (parseInt(attributes['duration'], 10) || 60) * 1000,
            refresh: parseInt(attributes['refresh'], 10) || 0,
            transport: attributes['transport'] || 'polling',
            cache: parseInt(attributes['cache'], 10) || 0,
            offline: attributes['offline'] !== 'N',
            path: path,
            dataPath: dataPath,
            streamPath: streamPath,
            bgTransparent: attributes['bg_transparent'] === 'Y',
            url: widgetAbsoluteUrl(url, path),
            dataUrl: widgetAbsoluteUrl(attributes['data'] || '', dataPath),
            streamUrl: widgetAbsoluteUrl(attributes['stream'] || '', streamPath),
            realtime: attributes['realtime'] || '',
            topic: attributes['topic'] || '',
            theme: attributes['theme'] || ''
        })
    })
    return items
}

function widgetSlotActive(schedule, now) {
    if (!schedule || !schedule.enabled) return true
    now = now || new Date()
    if (schedule.start && now < schedule.start) return false
    if (schedule.end && now > schedule.end) return false
    if (schedule.days && schedule.days.length) {
        // python weekday(): Monday is 0
        var weekday = (now.getDay() + 6) % 7
        if (schedule.days.indexOf(String(weekday)) === -1) return false
    }
    if (schedule.starttime && schedule.endtime) {
        var minutes = now.getHours() * 60 + now.getMinutes()
        var from = widgetMinutes(schedule.starttime)
        var to = widgetMinutes(schedule.endtime)
        if (from === null || to === null) return true
        if (from <= to) {
            if (minutes < from || minutes > to) return false
        } else if (minutes < from && minutes > to) {
            // window crossing midnight, e.g. 22:00 -> 06:00
            return false
        }
    }
    return true
}

function widgetMinutes(value) {
    var parts = String(value).split(':')
    if (parts.length < 2) return null
    var hours = parseInt(parts[0], 10)
    var minutes = parseInt(parts[1], 10)
    if (isNaN(hours) || isNaN(minutes)) return null
    return hours * 60 + minutes
}

function widgetScheduleOf(attributes) {
    var days = (attributes['days'] || '').split(',').filter(function (d) { return d !== '' })
    // Accept both documented starttime/endtime and legacy timestart/timeend.
    var starttime = attributes['starttime'] || attributes['timestart'] || ''
    var endtime = attributes['endtime'] || attributes['timeend'] || ''
    return {
        enabled: attributes['scheduled'] === 'Y',
        days: days,
        starttime: starttime,
        endtime: endtime,
        start: attributes['start'] ? new Date(String(attributes['start']).replace(' ', 'T')) : null,
        end: attributes['end'] ? new Date(String(attributes['end']).replace(' ', 'T')) : null
    }
}

function widgetEscape(value) {
    return String(value === undefined || value === null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
}

function widgetSummarise(data) {
    if (data === null || data === undefined) return ''
    if (typeof data === 'string' || typeof data === 'number') return String(data)
    try {
        return JSON.stringify(data, null, 2).slice(0, 800)
    } catch (e) {
        return ''
    }
}

function widgetDiagnostics(slotid) {
    var state = widgetSlotRegistry[slotid]
    if (!state) return null
    var item = state.items[state.index] || null
    return {
        slotId: slotid,
        layoutId: state.layoutId || '',
        name: state.name,
        phase: state.phase,
        itemCount: state.items.length,
        index: state.index,
        widgetId: item ? item.widget : null,
        widgetType: item ? (item.type || item.renderer) : null,
        widgetName: item ? item.name : null,
        url: item ? item.url : null,
        lastRenderAt: state.lastRenderAt || null,
        lastError: state.lastError || null,
        lastDataAt: item ? (widgetDataCache[item.widget] && widgetDataCache[item.widget].fetched_at) : null,
        retry: state.retry,
        contract: item ? item.contract : WIDGET_CONTRACT_VERSION
    }
}

/**
 * WidgetSlotInstance lifecycle — one per layout slot.
 */
function WidgetSlotInstance(slot, slotid) {
    this.slotid = slotid
    this.attributes = (slot && slot['attributes']) || {}
    this.items = widgetSlotItems(slot)
    this.index = 0
    this.schedule = widgetScheduleOf(this.attributes)
    this.interactive = this.attributes['interactive'] === 'Y'
    this.rotation = parseInt(this.attributes['rotation'], 10) || 0
    this.layoutId = this.attributes['layout'] || ''
    this.name = this.attributes['name'] || ''
    this.rotateTimer = null
    this.scheduleTimer = null
    this.retryTimer = null
    this.retry = WIDGET_RETRY_MIN
    this.startedAt = 0
    this.lastRenderAt = null
    this.lastError = null
    this.phase = 'created'
    this.useWebview = widgetSupportsWebview()
    this._bound = {}
}

WidgetSlotInstance.prototype.initialize = function () {
    var self = this
    var container = $('#slot-' + this.slotid)
    this.phase = 'initializing'
    if (!this.items.length) {
        this.phase = 'empty'
        this.lastError = 'no enabled widget'
        widgetLog('warn', 'slot ' + this.slotid + ' has no enabled widget')
        return
    }

    widgetStopSlot(this.slotid)
    widgetSlotRegistry[this.slotid] = this

    if (this.rotation) {
        container.css({
            'transform': 'rotate(' + this.rotation + 'deg)',
            'transform-origin': 'center center'
        })
    }
    container.addClass('widget-slot')
    // Widgets stack above media/text/html; layer still orders widgets vs widgets.
    container.css({
        overflow: 'hidden',
        position: container.css('position') || 'absolute',
        'z-index': widgetStackZIndex(this.attributes['layer'])
    })

    var first = this.items[0]
    var firstUrl = widgetViewUrl(first)
    var boxW = Math.max(1, Math.round(container.width() || parseInt(this.attributes['width'], 10) || 400))
    var boxH = Math.max(1, Math.round(container.height() || parseInt(this.attributes['height'], 10) || 300))
    var viewHtml
    var transparentGuest = !!(first && first.bgTransparent)
    // Transparent widgets need a clear guest surface so media behind shows through.
    var guestStyle = 'width:' + boxW + 'px;height:' + boxH + 'px;display:inline-flex;background:transparent;'
    // Desktop: same <webview> element HTML slots use. Size with explicit px —
    // percentage height on guests often collapses to an invisible box.
    if (this.useWebview) {
        viewHtml =
            '<webview id="widget-' + this.slotid + '" class="widget-slot-view' +
            (transparentGuest ? ' widget-slot-view-transparent' : '') + '" ' +
            'src="' + widgetEscape(firstUrl) + '" ' +
            (transparentGuest ? 'allowtransparency="on" ' : '') +
            'style="' + guestStyle + '"></webview>'
    } else {
        viewHtml =
            '<iframe id="widget-' + this.slotid + '" class="widget-slot-view' +
            (transparentGuest ? ' widget-slot-view-transparent' : '') + '" ' +
            'src="' + widgetEscape(firstUrl) + '" ' +
            'width="' + boxW + '" height="' + boxH + '" ' +
            'style="' + guestStyle + '" ' +
            'frameborder="0" scrolling="no" allow="autoplay; fullscreen"' +
            (transparentGuest ? ' allowtransparency="true"' : '') +
            '></iframe>'
    }
    container.html(
        viewHtml +
        '<div id="widget-fallback-' + this.slotid + '" class="widget-slot-fallback"></div>'
    )

    var view = document.getElementById('widget-' + this.slotid)
    if (view) {
        this._bound.domReady = function () {
            self.retry = WIDGET_RETRY_MIN
            self.phase = 'ready'
            self.lastError = null
            widgetHideFallback(self.slotid)
            widgetFitView(self.slotid)
            var item = self.items[self.index]
            if (item && self.startedAt) {
                self.lastRenderAt = Date.now()
                widgetReport({
                    widget: item.widget,
                    slot: self.slotid,
                    type: 'render',
                    render_time: Date.now() - self.startedAt
                })
            }
            widgetLog('info', 'slot ' + self.slotid + ' rendered', widgetDiagnostics(self.slotid))
        }
        this._bound.failLoad = function (event) {
            if (event && event.errorCode === -3) return
            var reason = (event && (event.errorDescription || event.message)) || 'load failed'
            self.phase = 'error'
            self.lastError = reason
            widgetLog('warn', 'slot ' + self.slotid + ' failed to load: ' + reason)
            widgetShowFallback(self.slotid, reason)
            widgetRetryLater(self.slotid)
        }
        this._bound.crashed = function () {
            self.phase = 'error'
            self.lastError = 'renderer crashed'
            widgetLog('warn', 'slot ' + self.slotid + ' view crashed')
            widgetShowFallback(self.slotid, 'renderer crashed')
            widgetRetryLater(self.slotid)
        }
        if (this.useWebview) {
            view.addEventListener('dom-ready', this._bound.domReady)
            view.addEventListener('did-fail-load', this._bound.failLoad)
            view.addEventListener('crashed', this._bound.crashed)
        } else {
            view.addEventListener('load', this._bound.domReady)
            view.addEventListener('error', this._bound.failLoad)
        }
    }

    this.startedAt = Date.now()
    this.index = 0
    this.phase = 'loading'
    widgetReport({ widget: first.widget, slot: this.slotid, type: 'view' })
    widgetCacheData(first)

    this.scheduleTimer = setInterval(function () {
        widgetApplySchedule(self.slotid)
    }, WIDGET_SCHEDULE_INTERVAL)
    widgetApplySchedule(this.slotid)

    if (this.items.length > 1) {
        this.rotateTimer = setTimeout(function () {
            widgetShowItem(self.slotid, 1)
        }, first.duration)
    }

    widgetStartMetrics()
    widgetLog('info', 'slot ' + this.slotid + ' initialized with ' + this.items.length + ' widget(s)')
}

WidgetSlotInstance.prototype.render = function () {
    return widgetShowItem(this.slotid, this.index)
}

WidgetSlotInstance.prototype.destroy = function () {
    this.phase = 'destroyed'
    if (this.rotateTimer) clearTimeout(this.rotateTimer)
    if (this.scheduleTimer) clearInterval(this.scheduleTimer)
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.rotateTimer = null
    this.scheduleTimer = null
    this.retryTimer = null
    var view = document.getElementById('widget-' + this.slotid)
    if (view) {
        try {
            if (this._bound.domReady) view.removeEventListener('dom-ready', this._bound.domReady)
            if (this._bound.failLoad) view.removeEventListener('did-fail-load', this._bound.failLoad)
            if (this._bound.crashed) view.removeEventListener('crashed', this._bound.crashed)
            if (this._bound.domReady) view.removeEventListener('load', this._bound.domReady)
            if (this._bound.failLoad) view.removeEventListener('error', this._bound.failLoad)
        } catch (e) { /* already detached */ }
        try {
            if (this.useWebview) {
                view.setAttribute('src', 'about:blank')
            } else {
                view.src = 'about:blank'
            }
        } catch (e2) { /* torn down */ }
    }
    this.startedAt = 0
    this._bound = {}
}

/**
 * Public entry point used by layoutxml.js.
 */
function widgetFunc(slot, slotid) {
    try {
        var instance = new WidgetSlotInstance(slot, slotid)
        instance.initialize()
    } catch (error) {
        widgetLog('error', 'slot ' + slotid + ' failed to initialize: ' + (error && error.message ? error.message : error))
        try {
            $('#slot-' + slotid).html(
                '<div class="widget-slot-fallback" style="display:block">' +
                '<div class="widget-slot-fallback-name">Widget error</div>' +
                '<div class="widget-slot-fallback-time">' + widgetEscape(error && error.message ? error.message : error) + '</div>' +
                '</div>'
            )
        } catch (e) { /* keep layout alive */ }
    }
}

function widgetApplySchedule(slotid) {
    var state = widgetSlotRegistry[slotid]
    if (!state) return
    var active = widgetSlotActive(state.schedule)
    var container = $('#slot-' + slotid)
    if (active) {
        if (container.is(':hidden')) {
            container.show()
        }
        if (!state.startedAt || state.phase === 'paused') {
            widgetShowItem(slotid, state.index)
        }
    } else {
        container.hide()
        widgetPauseSlot(slotid)
    }
}

function widgetFitView(slotid) {
    var container = document.getElementById('slot-' + slotid)
    var view = document.getElementById('widget-' + slotid)
    if (!container || !view) return
    var boxW = Math.max(1, Math.round(container.clientWidth || container.offsetWidth || 0))
    var boxH = Math.max(1, Math.round(container.clientHeight || container.offsetHeight || 0))
    if (!boxW || !boxH) return
    try {
        view.style.width = boxW + 'px'
        view.style.height = boxH + 'px'
        view.style.display = view.tagName === 'WEBVIEW' ? 'inline-flex' : 'block'
        if (view.tagName === 'IFRAME') {
            view.setAttribute('width', String(boxW))
            view.setAttribute('height', String(boxH))
        }
    } catch (e) { /* guest may be tearing down */ }
}

function widgetShowItem(slotid, index) {
    var state = widgetSlotRegistry[slotid]
    if (!state) return
    var item = state.items[index]
    if (!item) return

    state.index = index
    state.startedAt = Date.now()
    state.phase = 'loading'
    state.lastError = null

    var view = document.getElementById('widget-' + slotid)
    if (view) {
        try {
            var nextUrl = widgetViewUrl(item)
            widgetFitView(slotid)
            if (state.useWebview) {
                view.setAttribute('src', nextUrl)
            } else {
                view.src = nextUrl
            }
        } catch (e) {
            state.phase = 'error'
            state.lastError = e.message
            widgetLog('warn', 'unable to set widget url: ' + e.message)
            widgetShowFallback(slotid, e.message)
            widgetRetryLater(slotid)
            return
        }
    }
    widgetReport({ widget: item.widget, slot: slotid, type: 'view' })
    widgetCacheData(item)

    if (state.rotateTimer) clearTimeout(state.rotateTimer)
    if (state.items.length > 1) {
        state.rotateTimer = setTimeout(function () {
            widgetShowItem(slotid, (index + 1) % state.items.length)
        }, item.duration)
    }
}

function widgetPauseSlot(slotid) {
    var state = widgetSlotRegistry[slotid]
    if (!state) return
    if (state.rotateTimer) {
        clearTimeout(state.rotateTimer)
        state.rotateTimer = null
    }
    state.startedAt = 0
    state.phase = 'paused'
    var view = document.getElementById('widget-' + slotid)
    if (view) {
        try {
            if (state.useWebview) {
                view.setAttribute('src', 'about:blank')
            } else {
                view.src = 'about:blank'
            }
        } catch (e) { /* torn down */ }
    }
}

function widgetStopSlot(slotid) {
    var state = widgetSlotRegistry[slotid]
    if (!state) return
    if (typeof state.destroy === 'function') {
        state.destroy()
    } else {
        if (state.rotateTimer) clearTimeout(state.rotateTimer)
        if (state.scheduleTimer) clearInterval(state.scheduleTimer)
        if (state.retryTimer) clearTimeout(state.retryTimer)
    }
    delete widgetSlotRegistry[slotid]
}

function widgetStopAll() {
    Object.keys(widgetSlotRegistry).forEach(widgetStopSlot)
}

function widgetRetryLater(slotid) {
    var state = widgetSlotRegistry[slotid]
    if (!state) return
    if (state.retryTimer) clearTimeout(state.retryTimer)
    var delay = state.retry
    state.retry = Math.min(state.retry * 2, WIDGET_RETRY_MAX)
    state.retryTimer = setTimeout(function () {
        if (!widgetSlotRegistry[slotid]) return
        widgetShowItem(slotid, state.index)
    }, delay)
}

function widgetShowFallback(slotid, reason) {
    var state = widgetSlotRegistry[slotid]
    if (!state) return
    var item = state.items[state.index]
    var cached = item ? widgetReadCache(item.widget) : null
    var body = ''
    if (cached && cached.data) {
        body = '<pre class="widget-slot-fallback-data">' +
            widgetEscape(widgetSummarise(cached.data)) + '</pre>' +
            '<div class="widget-slot-fallback-time">last updated ' +
            widgetEscape(cached.fetched_at || '') + '</div>'
    } else {
        body = '<div class="widget-slot-fallback-time">' + widgetEscape(reason || 'offline') + '</div>'
    }
    $('#widget-fallback-' + slotid)
        .html('<div class="widget-slot-fallback-name">' + widgetEscape(item ? item.name : '') + '</div>' + body)
        .show()
    if (item) {
        widgetReport({ widget: item.widget, slot: slotid, type: 'error', message: reason || 'offline' })
    }
}

function widgetHideFallback(slotid) {
    $('#widget-fallback-' + slotid).hide().empty()
}

function widgetCacheData(item) {
    if (!item || !item.dataUrl || !item.offline) return
    if (item._refreshing) return
    item._refreshing = true
    var started = Date.now()
    $.ajax({
        url: item.dataUrl,
        type: 'GET',
        dataType: 'json',
        timeout: 15000,
        success: function (payload) {
            item._refreshing = false
            var latency = Date.now() - started
            if (payload && payload.ok) {
                payload.fetched_at = new Date().toISOString()
                widgetDataCache[item.widget] = payload
                try {
                    localStorage.setItem(WIDGET_CACHE_PREFIX + item.widget, JSON.stringify(payload))
                } catch (e) { /* quota */ }
                widgetReport({
                    widget: item.widget,
                    type: 'refresh_ok',
                    latency: latency
                })
            } else {
                widgetReport({
                    widget: item.widget,
                    type: 'refresh_fail',
                    latency: latency,
                    message: (payload && payload.error) || 'no data'
                })
            }
        },
        error: function (xhr, status) {
            item._refreshing = false
            widgetReport({
                widget: item.widget,
                type: 'refresh_fail',
                latency: Date.now() - started,
                message: status || 'request failed'
            })
        }
    })
}

function widgetReadCache(widgetid) {
    if (widgetDataCache[widgetid]) return widgetDataCache[widgetid]
    try {
        var raw = localStorage.getItem(WIDGET_CACHE_PREFIX + widgetid)
        if (!raw) return null
        widgetDataCache[widgetid] = JSON.parse(raw)
        return widgetDataCache[widgetid]
    } catch (e) {
        return null
    }
}

function widgetReport(event) {
    event.at = new Date().toISOString()
    widgetMetricQueue.push(event)
    if (widgetMetricQueue.length > 500) {
        widgetMetricQueue = widgetMetricQueue.slice(-500)
    }
    try {
        localStorage.setItem(WIDGET_QUEUE_KEY, JSON.stringify(widgetMetricQueue))
    } catch (e) { /* quota */ }
}

function widgetEventUrl() {
    var host = ''
    try { host = (config && config.hostserver) || '' } catch (e) { host = '' }
    // hostserver already includes the app prefix (e.g. https://host/demo)
    if (host) {
        return String(host).replace(/\/$/, '') + '/widget/event/'
    }
    var origin = widgetHostOrigin()
    if (!origin) return ''
    return origin + '/widget/event/'
}

function widgetFlushMetrics(metrics) {
    var url = widgetEventUrl()
    if (!url) return
    if (!widgetMetricQueue.length && !metrics) return

    var events = widgetMetricQueue
    widgetMetricQueue = []
    var payload = { player: widgetPlayerId(), events: events }
    if (typeof dsid !== 'undefined' && dsid) payload.ds = dsid
    if (metrics) payload.metrics = metrics
    var body = JSON.stringify(payload)

    function requeue() {
        widgetMetricQueue = events.concat(widgetMetricQueue)
        try {
            localStorage.setItem(WIDGET_QUEUE_KEY, JSON.stringify(widgetMetricQueue))
        } catch (e) { /* quota */ }
    }

    // Prefer fetch with an explicit POST. Analytics must never surface as a
    // player-facing failure (and must never use GET against the ingest URL).
    try {
        if (typeof fetch === 'function') {
            fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: body,
                mode: 'cors',
                keepalive: true
            }).then(function (response) {
                if (response && response.ok) {
                    try { localStorage.removeItem(WIDGET_QUEUE_KEY) } catch (e) { /* quota */ }
                } else {
                    requeue()
                }
            }).catch(function () {
                requeue()
            })
            return
        }
    } catch (e) { /* fall through */ }

    if (typeof $ !== 'undefined' && $.ajax) {
        $.ajax({
            url: url,
            type: 'POST',
            method: 'POST',
            contentType: 'application/json',
            data: body,
            timeout: 15000,
            success: function () {
                try { localStorage.removeItem(WIDGET_QUEUE_KEY) } catch (e) { /* quota */ }
            },
            error: function () { requeue() }
        })
    }
}

function widgetPlayerMetrics() {
    var metrics = {
        uptime: Math.round((Date.now() - widgetStartedAt) / 1000),
        widgets_active: Object.keys(widgetSlotRegistry).length
    }
    if (window.performance && window.performance.memory) {
        metrics.memory = Math.round(
            window.performance.memory.usedJSHeapSize / window.performance.memory.jsHeapSizeLimit * 100
        )
    }
    if (typeof process !== 'undefined' && process.getCPUUsage) {
        metrics.cpu = Math.round(process.getCPUUsage().percentCPUUsage * 100) / 100
    }
    return metrics
}

function widgetStartMetrics() {
    if (widgetMetricTimer) return
    try {
        var stored = localStorage.getItem(WIDGET_QUEUE_KEY)
        if (stored) widgetMetricQueue = JSON.parse(stored).concat(widgetMetricQueue)
    } catch (e) { /* corrupt cache */ }

    widgetMetricTimer = setInterval(function () {
        widgetFlushMetrics(null)
    }, WIDGET_METRIC_INTERVAL)
    widgetPlayerTimer = setInterval(function () {
        widgetFlushMetrics(widgetPlayerMetrics())
    }, WIDGET_PLAYER_INTERVAL)
}

function widgetAllDiagnostics() {
    var out = {}
    Object.keys(widgetSlotRegistry).forEach(function (slotid) {
        out[slotid] = widgetDiagnostics(slotid)
    })
    return out
}

if (typeof window !== 'undefined') {
    window.widgetDiagnostics = widgetDiagnostics
    window.widgetAllDiagnostics = widgetAllDiagnostics
}

if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = {
        widgetSlotActive: widgetSlotActive,
        widgetSlotItems: widgetSlotItems,
        widgetScheduleOf: widgetScheduleOf,
        widgetMinutes: widgetMinutes,
        widgetSummarise: widgetSummarise,
        widgetEscape: widgetEscape,
        widgetAbsoluteUrl: widgetAbsoluteUrl,
        widgetHostOrigin: widgetHostOrigin,
        widgetEventUrl: widgetEventUrl,
        widgetViewUrl: widgetViewUrl,
        widgetSupportsWebview: widgetSupportsWebview,
        widgetFitView: widgetFitView,
        widgetStackZIndex: widgetStackZIndex,
        widgetDiagnostics: widgetDiagnostics,
        WidgetSlotInstance: WidgetSlotInstance,
        WIDGET_CONTRACT_VERSION: WIDGET_CONTRACT_VERSION,
        WIDGET_STACK_BASE: WIDGET_STACK_BASE
    }
}
