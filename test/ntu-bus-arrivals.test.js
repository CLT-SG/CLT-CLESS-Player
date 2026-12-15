/**
 * Unit checks for NTU Bus Arrivals player module.
 * Run: node --test test/ntu-bus-arrivals.test.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadModule(extra = {}) {
    const code = fs.readFileSync(
        path.join(__dirname, '..', 'src', 'assets', 'js', 'ntu-bus-arrivals.js'),
        'utf8'
    );
    const store = new Map();
    const sandbox = {
        window: {},
        console,
        setTimeout,
        clearTimeout,
        Date,
        JSON,
        Math,
        Promise,
        Map,
        encodeURIComponent,
        String,
        Number,
        Boolean,
        Array,
        Object,
        Error,
        localStorage: {
            getItem: (k) => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => store.set(k, String(v)),
            removeItem: (k) => store.delete(k)
        },
        updateTextSlotContent: (...args) => {
            sandbox._updates.push(args);
            return true;
        },
        fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }),
        config: { hostserver: 'https://cless.example/demo/' },
        ...extra
    };
    if (extra.config) sandbox.config = { ...sandbox.config, ...extra.config };
    sandbox.window = sandbox;
    sandbox._updates = [];
    sandbox._store = store;
    vm.runInNewContext(code, sandbox, { filename: 'ntu-bus-arrivals.js' });
    return sandbox;
}

describe('NtuBusArrivalsPlayer', () => {
    it('exports player API', () => {
        const s = loadModule();
        assert.ok(s.NtuBusArrivalsPlayer);
        assert.equal(typeof s.NtuBusArrivalsPlayer.onLayoutRendered, 'function');
        assert.equal(s.NtuBusArrivalsPlayer.DATA_SOURCE, 'ntu_bus_arrivals');
    });

    it('extracts config from layout object', () => {
        const s = loadModule();
        const cfg = s.NtuBusArrivalsPlayer._extractConfig({
            ntu_bus_arrivals: {
                enabled: true,
                layout_id: '12',
                stop_code: 'Hall 6',
                slots: [{ slot_id: '45', slot_name: 'BusBoard', data_source: 'ntu_bus_arrivals' }]
            }
        });
        assert.equal(cfg.enabled, true);
        assert.equal(cfg.layout_id, '12');
        assert.equal(cfg.slots.length, 1);
    });

    it('keeps empty rendered_text instead of falling back to raw board', () => {
        const s = loadModule();
        const result = s.NtuBusArrivalsPlayer._composeSlotText(
            {
                slot_id: '2',
                slot_name: 'next_stop_name',
                offline_message: 'Unable to refresh arrivals'
            },
            {
                ok: true,
                data_state: 'live',
                stop: { name: 'Hall 6', code: 'Hall 6' },
                slots: [{ slot_id: '2', slot_name: 'next_stop_name', rendered_text: '', data_state: 'live' }],
                raw: {
                    arrivals: [
                        { route_name: 'Blue', next_arrival: 5, following_arrival: 10 }
                    ]
                }
            },
            null
        );
        assert.equal(result.text, '');
        assert.doesNotMatch(result.text, /Next Bus/i);
    });

    it('keeps rendered_text clean when data is stale (no banner append)', () => {
        const s = loadModule();
        const result = s.NtuBusArrivalsPlayer._composeSlotText(
            {
                slot_id: '1',
                slot_name: 'BusBoard',
                stale_message: 'Arrival data may be outdated',
                offline_message: 'Unable to refresh arrivals'
            },
            {
                ok: true,
                data_state: 'stale',
                slots: [{ slot_id: '1', rendered_text: 'NORTH SPINE\nBLUE 2 min', data_state: 'stale' }]
            },
            'stale'
        );
        assert.equal(typeof result.text, 'string');
        assert.match(result.text, /NORTH SPINE/);
        assert.doesNotMatch(result.text, /outdated/i);
        assert.equal(result.text, 'NORTH SPINE\nBLUE 2 min');
        assert.notEqual(result.state, 'live');
    });

    it('builds poll URL from hostserver including URL_PREFIX', () => {
        const s = loadModule({
            config: { hostserver: 'https://cless.example/demo/' }
        });
        const url = s.NtuBusArrivalsPlayer._buildPollUrl('21');
        assert.equal(
            url,
            'https://cless.example/demo/api/ntu-bus-arrivals/player/layout/21/'
        );
    });

    it('caches and reloads last snapshot', () => {
        const s = loadModule();
        const payload = {
            ok: true,
            data_state: 'live',
            retrieved_at: '2026-12-14T02:00:00Z',
            slots: [{ slot_id: '1', rendered_text: 'Hello', data_state: 'live' }]
        };
        s.localStorage.setItem('ntu-bus-arrivals-9', JSON.stringify({ layout_id: '9', payload, saved_at: Date.now() }));
        const cached = s.NtuBusArrivalsPlayer._loadCache('9');
        assert.equal(cached.payload.slots[0].rendered_text, 'Hello');
    });

    it('onLayoutRendered is safe when config missing', async () => {
        const s = loadModule({
            fetch: async () => ({
                ok: false,
                status: 404,
                json: async () => ({ ok: false, error_code: 'NO_CONFIG' })
            })
        });
        const result = await Promise.resolve(
            s.NtuBusArrivalsPlayer.onLayoutRendered({
                elements: [{ attributes: { id: '1', layout: 'Plain' }, elements: [] }]
            })
        );
        assert.equal(result.active, false);
        assert.equal(result.reason, 'NO_CONFIG');
    });

    it('isolates failures from layout hook', () => {
        const s = loadModule();
        const result = s.NtuBusArrivalsPlayer.onLayoutRendered(null);
        assert.equal(result.active, false);
    });

    it('falls back to config API when layout XML has no ntu_bus_arrivals', async () => {
        const s = loadModule({
            fetch: async (url) => {
                assert.match(String(url), /\/config\/?/);
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        ntu_bus_arrivals: {
                            enabled: true,
                            layout_id: '21',
                            stop_code: 'Hall 6',
                            refresh_interval_seconds: 30,
                            slots: [{
                                slot_id: '45',
                                slot_name: 'BusBoard',
                                data_source: 'ntu_bus_arrivals'
                            }]
                        }
                    })
                };
            }
        });
        const result = await Promise.resolve(
            s.NtuBusArrivalsPlayer.onLayoutRendered({
                elements: [{
                    attributes: { id: '21', layout: 'Bus' },
                    elements: [{
                        elements: [{
                            elements: [{
                                name: 'text',
                                attributes: { id: '45', name: 'BusBoard', enabled: 'Y' }
                            }]
                        }]
                    }]
                }]
            })
        );
        assert.equal(result.active, true);
        assert.equal(result.layout_id, '21');
        assert.equal(result.source, 'config_api');
        assert.equal(result.slots, 1);
        s.NtuBusArrivalsPlayer.stop('test');
    });

    it('builds config URL from hostserver including URL_PREFIX', () => {
        const s = loadModule({
            config: { hostserver: 'https://cless5.closed-loop.biz/demo' }
        });
        const url = s.NtuBusArrivalsPlayer._buildConfigUrl('507');
        assert.equal(
            url,
            'https://cless5.closed-loop.biz/demo/api/ntu-bus-arrivals/player/layout/507/config/'
        );
    });

    it('applySlotStyles updates typography CSS vars for set_style color and font_size', () => {
        const props = {};
        const cssVars = {
            '--slot-fill-color': '#7DF9FF',
            '--slot-font-size': '48px'
        };
        const el = {
            style: {
                getPropertyValue: (name) => cssVars[name] || '',
                setProperty: (name, value) => { cssVars[name] = value; },
                removeProperty: (name) => { delete cssVars[name]; }
            }
        };
        const classList = new Set(['has-typography', 'fill-solid']);
        const $el = {
            length: 1,
            0: el,
            hasClass: (name) => classList.has(name),
            addClass: (name) => { classList.add(name); return $el; },
            removeClass: (name) => { classList.delete(name); return $el; },
            css: (prop, value) => {
                if (typeof prop === 'object') {
                    Object.assign(props, prop);
                    return $el;
                }
                if (value !== undefined) {
                    props[prop] = value;
                    return $el;
                }
                return props[prop] || cssVars['--slot-font-size'] || '';
            },
            find: () => ({
                css: (prop, value) => {
                    if (typeof prop === 'object') Object.assign(props, prop);
                    else if (value !== undefined) props[prop] = value;
                    return this;
                }
            }),
            add: function () { return this; }
        };
        // jQuery-like: $('#slot-1') and chain .add(...).find(...) used via typographyTargets
        const $ = (sel) => {
            if (sel === '#slot-1') return $el;
            return { length: 0 };
        };
        // typographyTargets does $el.add($el.find(...)) — provide add returning object with css
        $el.add = function (other) {
            const merged = Object.assign({}, $el, {
                css: (prop, value) => {
                    $el.css(prop, value);
                    if (other && typeof other.css === 'function') other.css(prop, value);
                    return merged;
                },
                find: $el.find
            });
            return merged;
        };
        $el.find = function () {
            return {
                css: (prop, value) => {
                    if (typeof prop === 'object') Object.assign(props, prop);
                    else if (value !== undefined) props[prop] = value;
                    return this;
                }
            };
        };

        const s = loadModule({ $ });
        const sess = { originalStyles: {} };
        s.NtuBusArrivalsPlayer._applySlotStyles(1, { color: '#FFD700', fontSize: '170px' }, sess);

        assert.equal(cssVars['--slot-fill-color'], '#FFD700');
        assert.equal(cssVars['--slot-font-size'], '170px');
        assert.equal(props.color, '#FFD700');
        assert.equal(props.fontSize, '170px');
        assert.ok(classList.has('fill-solid'));
        assert.equal(classList.has('fill-gradient'), false);
    });
});
