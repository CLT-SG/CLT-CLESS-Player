/**
 * Widget slot parsing, scheduling, URL rewriting and contract tests.
 *
 * Run with: npm test
 */

const test = require('node:test')
const assert = require('node:assert')

const widget = require('../src/assets/js/slot-widget.js')

function slot(attributes, items) {
    return {
        name: 'widget',
        attributes: attributes,
        elements: (items || []).map(function (item) {
            return { name: 'item', attributes: item }
        })
    }
}

test('items are read from the widget element', () => {
    const items = widget.widgetSlotItems(slot({}, [
        {
            id: '1', widget: '3', name: 'Weather', renderer: 'weather', duration: '45',
            refresh: '600', enabled: 'Y', offline: 'Y',
            template: 'live-weather', type: 'live-weather',
            path: '/demo/widget/3/preview',
            data_path: '/demo/widget/3/data',
            url: 'http://server:8000/demo/widget/3/preview',
            data: 'http://server:8000/demo/widget/3/data'
        },
        { id: '2', widget: '4', enabled: 'N', url: 'http://server:8000/demo/widget/4/preview' }
    ]))

    assert.strictEqual(items.length, 1)
    assert.strictEqual(items[0].name, 'Weather')
    assert.strictEqual(items[0].type, 'live-weather')
    assert.strictEqual(items[0].duration, 45000)
    assert.strictEqual(items[0].refresh, 600)
    assert.strictEqual(items[0].path, '/demo/widget/3/preview')
    assert.ok(items[0].url.indexOf('/demo/widget/3/preview') !== -1)
    assert.ok(items[0].dataUrl.indexOf('/demo/widget/3/data') !== -1)
})

test('an item url may be the element text instead of an attribute', () => {
    const items = widget.widgetSlotItems({
        name: 'widget',
        attributes: {},
        elements: [{
            name: 'item',
            attributes: { widget: '3', path: '/demo/widget/3/preview' },
            elements: [{ type: 'text', text: 'http://server:8000/demo/widget/3/preview' }]
        }]
    })
    assert.ok(items[0].url.indexOf('/demo/widget/3/preview') !== -1)
})

test('absolute widget urls are rewritten to the player host origin when available', () => {
    // Simulate config.hostserver the way the player exposes it.
    global.config = { hostserver: 'http://192.168.1.50:8000/demo' }
    try {
        assert.strictEqual(
            widget.widgetAbsoluteUrl(
                'http://wrong-host:8000/demo/widget/3/preview',
                '/demo/widget/3/preview'
            ),
            'http://192.168.1.50:8000/demo/widget/3/preview'
        )
        assert.strictEqual(
            widget.widgetAbsoluteUrl('http://wrong-host:8000/demo/widget/3/preview'),
            'http://192.168.1.50:8000/demo/widget/3/preview'
        )
        assert.strictEqual(
            widget.widgetAbsoluteUrl('/demo/widget/3/preview'),
            'http://192.168.1.50:8000/demo/widget/3/preview'
        )
    } finally {
        delete global.config
    }
})

test('an unscheduled slot is always active', () => {
    const schedule = widget.widgetScheduleOf({})
    assert.strictEqual(widget.widgetSlotActive(schedule, new Date('2026-01-12T03:00:00')), true)
})

test('weekdays and the daily window are honoured', () => {
    const schedule = widget.widgetScheduleOf({
        scheduled: 'Y', days: '0,1,2,3,4', starttime: '09:00', endtime: '17:00'
    })
    // 2026-01-12 is a Monday
    assert.strictEqual(widget.widgetSlotActive(schedule, new Date('2026-01-12T10:00:00')), true)
    assert.strictEqual(widget.widgetSlotActive(schedule, new Date('2026-01-12T18:00:00')), false)
    // 2026-01-17 is a Saturday
    assert.strictEqual(widget.widgetSlotActive(schedule, new Date('2026-01-17T10:00:00')), false)
})

test('legacy timestart/timeend attributes are accepted', () => {
    const schedule = widget.widgetScheduleOf({
        scheduled: 'Y', timestart: '09:00', timeend: '17:00'
    })
    assert.strictEqual(schedule.starttime, '09:00')
    assert.strictEqual(schedule.endtime, '17:00')
    assert.strictEqual(widget.widgetSlotActive(schedule, new Date('2026-01-12T10:00:00')), true)
    assert.strictEqual(widget.widgetSlotActive(schedule, new Date('2026-01-12T18:00:00')), false)
})

test('a window crossing midnight stays active overnight', () => {
    const schedule = widget.widgetScheduleOf({
        scheduled: 'Y', starttime: '22:00', endtime: '06:00'
    })
    assert.strictEqual(widget.widgetSlotActive(schedule, new Date('2026-01-12T23:30:00')), true)
    assert.strictEqual(widget.widgetSlotActive(schedule, new Date('2026-01-12T05:30:00')), true)
    assert.strictEqual(widget.widgetSlotActive(schedule, new Date('2026-01-12T12:00:00')), false)
})

test('a slot outside its date range is inactive', () => {
    const schedule = widget.widgetScheduleOf({
        scheduled: 'Y', start: '2026-01-10 00:00:00', end: '2026-01-20 00:00:00'
    })
    assert.strictEqual(widget.widgetSlotActive(schedule, new Date('2026-01-15T12:00:00')), true)
    assert.strictEqual(widget.widgetSlotActive(schedule, new Date('2026-01-21T12:00:00')), false)
})

test('the offline fallback escapes and truncates the cached payload', () => {
    assert.strictEqual(widget.widgetEscape('<b>&</b>'), '&lt;b&gt;&amp;&lt;/b&gt;')
    assert.strictEqual(widget.widgetEscape('http://x/"y"'), 'http://x/&quot;y&quot;')
    assert.strictEqual(widget.widgetSummarise('27 C'), '27 C')
    assert.ok(widget.widgetSummarise({ rows: new Array(500).fill({ a: 1 }) }).length <= 800)
})

test('analytics event url keeps the hostserver app prefix and never omits /demo', () => {
    global.config = { hostserver: 'https://cless5.closed-loop.biz/demo' }
    try {
        assert.strictEqual(
            widget.widgetEventUrl(),
            'https://cless5.closed-loop.biz/demo/widget/event/'
        )
    } finally {
        delete global.config
    }
})

test('widget preview urls are cache-busted', () => {
    assert.strictEqual(
        widget.widgetViewUrl({ url: 'https://host/demo/widget/3/preview', version: '1' }),
        'https://host/demo/widget/3/preview?v=1'
    )
})

test('widgets stack above media/text even when layer is 0', () => {
    assert.strictEqual(widget.WIDGET_STACK_BASE, 10000)
    assert.strictEqual(widget.widgetStackZIndex(0), 10000)
    assert.strictEqual(widget.widgetStackZIndex('2'), 10002)
    assert.strictEqual(widget.widgetStackZIndex(undefined), 10000)
    // Media/text commonly sit at layer 0–N; widgets must clear that range.
    assert.ok(widget.widgetStackZIndex(0) > 100)
})

test('widget items expose bg_transparent from XML', () => {
    const opaque = widget.widgetSlotItems(slot({}, [
        { id: '1', widget: '3', enabled: 'Y', path: '/w/3/preview', url: 'http://h/w/3/preview' }
    ]))
    assert.strictEqual(opaque[0].bgTransparent, false)

    const clear = widget.widgetSlotItems(slot({}, [
        {
            id: '1', widget: '3', enabled: 'Y', bg_transparent: 'Y',
            path: '/w/3/preview', url: 'http://h/w/3/preview'
        }
    ]))
    assert.strictEqual(clear[0].bgTransparent, true)
})

test('mobile capacitor builds force iframe instead of webview', () => {
    global.window = global.window || {}
    const previous = global.window.capacitorAPI
    try {
        global.window.capacitorAPI = {}
        assert.strictEqual(widget.widgetSupportsWebview(), false)
    } finally {
        if (previous === undefined) delete global.window.capacitorAPI
        else global.window.capacitorAPI = previous
    }
})

test('a malformed time is ignored instead of hiding the slot', () => {
    assert.strictEqual(widget.widgetMinutes('bad'), null)
    const schedule = widget.widgetScheduleOf({ scheduled: 'Y', starttime: 'bad', endtime: 'bad' })
    assert.strictEqual(widget.widgetSlotActive(schedule, new Date('2026-01-12T12:00:00')), true)
})

test('contract version is exported for diagnostics', () => {
    assert.strictEqual(widget.WIDGET_CONTRACT_VERSION, '1')
})

test('multiple items keep independent configuration', () => {
    const items = widget.widgetSlotItems(slot({ layout: '9' }, [
        {
            id: '1', widget: '3', name: 'Weather A', type: 'live-weather', renderer: 'weather',
            duration: '30', enabled: 'Y', path: '/demo/widget/3/preview',
            url: 'http://server/demo/widget/3/preview'
        },
        {
            id: '2', widget: '5', name: 'Weather B', type: 'live-weather', renderer: 'weather',
            duration: '45', enabled: 'Y', path: '/demo/widget/5/preview',
            url: 'http://server/demo/widget/5/preview', refresh: '120'
        }
    ]))
    assert.strictEqual(items.length, 2)
    assert.strictEqual(items[0].widget, '3')
    assert.strictEqual(items[1].widget, '5')
    assert.strictEqual(items[0].duration, 30000)
    assert.strictEqual(items[1].duration, 45000)
    assert.strictEqual(items[1].refresh, 120)
})
