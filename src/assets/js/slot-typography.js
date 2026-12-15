/**
 * Text Slot typography renderer for CLESS-Player.
 *
 * Parses the compact layout XML `typography` attribute (JSON) and applies CSS
 * custom properties matching server `core.typography.schema.typography_to_css_vars`.
 *
 * Exposes:
 *   window.parseSlotTypography(attr)
 *   window.applySlotTypography(slot, index)
 *   window.typographyToCssVars(config)
 */

var SLOT_TYPOGRAPHY_MAX_GLOW_LAYERS = 3
var _typographySlotRefs = {}

function parseSlotTypography(attr) {
    if (attr == null || attr === '') {
        return null
    }
    if (typeof attr === 'object' && !Array.isArray(attr)) {
        return attr
    }
    if (typeof attr !== 'string') {
        return null
    }
    var trimmed = attr.trim()
    if (!trimmed || trimmed === 'null' || trimmed === '{}') {
        return null
    }
    try {
        var parsed = JSON.parse(trimmed)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return null
        }
        return parsed
    } catch (e) {
        return null
    }
}

function _typoClamp(n, lo, hi, fallback) {
    var v = Number(n)
    if (!isFinite(v)) {
        v = fallback
    }
    return Math.max(lo, Math.min(hi, v))
}

function _typoHexColor(v, fallback) {
    var s = String(v == null ? '' : v).trim()
    if (!s) {
        return fallback || '#FFFFFF'
    }
    if (s.charAt(0) !== '#') {
        s = '#' + s
    }
    if (s.length !== 4 && s.length !== 7 && s.length !== 9) {
        return fallback || '#FFFFFF'
    }
    return s.length === 7 ? s.toUpperCase() : s
}

function _typoRgba(hexColor, opacity) {
    var h = _typoHexColor(hexColor, '#000000').replace(/^#/, '')
    if (h.length === 3) {
        h = h.charAt(0) + h.charAt(0) + h.charAt(1) + h.charAt(1) + h.charAt(2) + h.charAt(2)
    }
    var r = 0
    var g = 0
    var b = 0
    if (h.length >= 6) {
        r = parseInt(h.slice(0, 2), 16)
        g = parseInt(h.slice(2, 4), 16)
        b = parseInt(h.slice(4, 6), 16)
    }
    var a = _typoClamp(opacity, 0, 1, 1)
    return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')'
}

function _typoOneOf(value, choices, fallback) {
    var v = String(value == null ? '' : value).toLowerCase()
    for (var i = 0; i < choices.length; i++) {
        if (v === String(choices[i]).toLowerCase()) {
            return choices[i]
        }
    }
    return fallback
}

/**
 * Build CSS custom properties matching server typography_to_css_vars.
 * @param {object} config Parsed typography JSON
 * @returns {object} Map of --slot-* vars
 */
function typographyToCssVars(config) {
    var t = (config && config.typography) || {}
    var f = (config && config.fill) || {}
    var e = (config && config.effects) || {}
    var shadow = e.shadow || {}
    var outline = e.outline || {}
    var glow = e.glow || {}

    var fillType = _typoOneOf(f.type, ['solid', 'linear', 'radial'], 'solid')
    var colors = Array.isArray(f.colors) ? f.colors.slice(0, 8) : []
    if (!colors.length) {
        colors = [f.color || '#00DFFF', '#66CCFF']
    }
    colors = colors.map(function (c) {
        return _typoHexColor(c, '#00DFFF')
    })
    if (colors.length < 2) {
        colors.push(colors[0])
    }
    var fillColor = _typoHexColor(f.color || colors[0], '#00DFFF')

    var fontSize = Math.round(_typoClamp(t.fontSize, 8, 400, 48))
    var letterSpacing = _typoClamp(t.letterSpacing, -10, 40, 0)
    var lineHeight = _typoClamp(t.lineHeight, 0.7, 3.0, 1.15)
    var opacity = _typoClamp(t.opacity, 0, 1, 1)
    var rotation = _typoClamp(t.rotation, -180, 180, 0)
    var maxWidth = Math.round(_typoClamp(t.maxWidthPercent, 10, 100, 100))
    var fillOpacity = _typoClamp(f.opacity, 0, 1, 1)
    var angle = Math.round(_typoClamp(f.angle, 0, 360, 90))

    var varsMap = {
        '--slot-font-family': String(t.fontFamily || 'Arial'),
        '--slot-font-size': fontSize + 'px',
        '--slot-font-weight': String(Math.round(_typoClamp(t.fontWeight, 100, 900, 700))),
        '--slot-font-style': String(t.fontStyle || '').toLowerCase() === 'italic' ? 'italic' : 'normal',
        '--slot-letter-spacing': letterSpacing + 'px',
        '--slot-line-height': String(lineHeight),
        '--slot-text-align': _typoOneOf(t.textAlign, ['left', 'center', 'right'], 'center'),
        '--slot-text-transform': _typoOneOf(
            t.textTransform,
            ['none', 'uppercase', 'lowercase', 'capitalize'],
            'none'
        ),
        '--slot-text-decoration': _typoOneOf(
            t.textDecoration,
            ['none', 'underline', 'line-through'],
            'none'
        ),
        '--slot-text-opacity': String(opacity),
        '--slot-rotation': rotation + 'deg',
        '--slot-max-width': maxWidth + '%',
        '--slot-white-space': _typoOneOf(
            t.whiteSpace,
            ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line'],
            'pre-wrap'
        ),
        '--slot-word-break': _typoOneOf(
            t.wordBreak,
            ['normal', 'break-all', 'break-word', 'keep-all'],
            'normal'
        ),
        '--slot-fill-type': fillType,
        '--slot-fill-color': fillColor,
        '--slot-fill-opacity': String(fillOpacity)
    }

    if (fillType === 'linear' || fillType === 'radial') {
        var stops = colors.join(', ')
        if (fillType === 'linear') {
            varsMap['--slot-text-gradient'] = 'linear-gradient(' + angle + 'deg, ' + stops + ')'
        } else {
            varsMap['--slot-text-gradient'] = 'radial-gradient(circle, ' + stops + ')'
        }
    } else {
        varsMap['--slot-text-gradient'] = 'none'
    }

    var shadowParts = []
    if (glow.enabled === true || glow.enabled === 1 || glow.enabled === '1' || glow.enabled === 'true') {
        var glowRadius = Math.round(_typoClamp(glow.radius, 0, 80, 16))
        var glowColor = _typoRgba(glow.color || '#00BFFF', _typoClamp(glow.intensity, 0, 1, 0.75))
        var glowLayers = [
            '0 0 ' + Math.max(2, Math.floor(glowRadius / 3)) + 'px ' + glowColor,
            '0 0 ' + glowRadius + 'px ' + glowColor,
            '0 0 ' + Math.floor(glowRadius * 1.6) + 'px ' + glowColor
        ]
        shadowParts = shadowParts.concat(glowLayers.slice(0, SLOT_TYPOGRAPHY_MAX_GLOW_LAYERS))
    }
    if (shadow.enabled === true || shadow.enabled === 1 || shadow.enabled === '1' || shadow.enabled === 'true') {
        shadowParts.push(
            Math.round(_typoClamp(shadow.offsetX, -80, 80, 2)) +
                'px ' +
                Math.round(_typoClamp(shadow.offsetY, -80, 80, 2)) +
                'px ' +
                Math.round(_typoClamp(shadow.blur, 0, 80, 8)) +
                'px ' +
                _typoRgba(shadow.color || '#000000', _typoClamp(shadow.opacity, 0, 1, 0.55))
        )
    }
    varsMap['--slot-text-shadow'] = shadowParts.length ? shadowParts.join(', ') : 'none'

    if (outline.enabled === true || outline.enabled === 1 || outline.enabled === '1' || outline.enabled === 'true') {
        varsMap['--slot-text-stroke'] =
            _typoClamp(outline.width, 0, 20, 1) +
            'px ' +
            _typoRgba(outline.color || '#FFFFFF', _typoClamp(outline.opacity, 0, 1, 1))
    } else {
        varsMap['--slot-text-stroke'] = '0 transparent'
    }

    return varsMap
}

function _typoAsBool(v, fallback) {
    if (typeof v === 'boolean') {
        return v
    }
    if (v === 1 || v === '1' || v === 'true' || v === 'True' || v === 'yes' || v === 'on') {
        return true
    }
    if (v === 0 || v === '0' || v === 'false' || v === 'False' || v === 'no' || v === 'off' || v == null || v === '') {
        return false
    }
    return !!fallback
}

/**
 * Apply typography JSON from slot.attributes.typography onto #slot-{index}.
 * @returns {boolean} true when typography was applied
 */
function reapplySlotTypography(index) {
    var slot = _typographySlotRefs[index]
    if (!slot) {
        return false
    }
    return applySlotTypography(slot, index)
}

function applySlotTypography(slot, index) {
    if (!slot || !slot.attributes) {
        return false
    }
    var config = parseSlotTypography(slot.attributes.typography)
    if (!config) {
        return false
    }
    // Prefer classic Region Settings font size from XML over preset sizes.
    var classicSize = slot.attributes.fontsize
    if (classicSize != null && classicSize !== '') {
        var parsedSize = parseInt(classicSize, 10)
        if (isFinite(parsedSize) && parsedSize > 0) {
            config = JSON.parse(JSON.stringify(config))
            if (!config.typography) {
                config.typography = {}
            }
            config.typography.fontSize = parsedSize
        }
    }
    _typographySlotRefs[index] = slot

    var el = null
    if (typeof document !== 'undefined' && document.getElementById) {
        el = document.getElementById('slot-' + index)
    }
    if (!el && typeof window !== 'undefined' && window.$) {
        var $found = window.$('#slot-' + index)
        if ($found && $found.length) {
            el = $found[0]
        }
    }
    if (!el) {
        return false
    }

    var varsMap = typographyToCssVars(config)
    var key
    for (key in varsMap) {
        if (Object.prototype.hasOwnProperty.call(varsMap, key)) {
            el.style.setProperty(key, varsMap[key])
        }
    }

    el.classList.add('has-typography', 'slot')
    el.classList.remove('fill-solid', 'fill-gradient')
    var fillType = varsMap['--slot-fill-type'] || 'solid'
    if (fillType === 'linear' || fillType === 'radial') {
        el.classList.add('fill-gradient')
    } else {
        el.classList.add('fill-solid')
    }

    var t = config.typography || {}
    var textAlign = _typoOneOf(t.textAlign, ['left', 'center', 'right'], 'center')
    var verticalAlign = _typoOneOf(t.verticalAlign, ['top', 'middle', 'bottom'], 'middle')
    var alignItems = 'center'
    if (verticalAlign === 'top') {
        alignItems = 'flex-start'
    } else if (verticalAlign === 'bottom') {
        alignItems = 'flex-end'
    }
    var justifyContent = 'flex-start'
    if (textAlign === 'center') {
        justifyContent = 'center'
    } else if (textAlign === 'right') {
        justifyContent = 'flex-end'
    }

    el.style.display = 'flex'
    el.style.alignItems = alignItems
    el.style.justifyContent = justifyContent
    el.style.padding = '0'
    el.setAttribute('data-valign', verticalAlign)

    // Prefer typography font/size/color/align over classic inline attrs.
    el.style.fontFamily = varsMap['--slot-font-family']
    el.style.fontSize = varsMap['--slot-font-size']
    el.style.fontWeight = varsMap['--slot-font-weight']
    el.style.fontStyle = varsMap['--slot-font-style']
    el.style.letterSpacing = varsMap['--slot-letter-spacing']
    el.style.lineHeight = varsMap['--slot-line-height']
    el.style.textAlign = varsMap['--slot-text-align']
    el.style.textTransform = varsMap['--slot-text-transform']
    el.style.textDecoration = varsMap['--slot-text-decoration']
    el.style.opacity = varsMap['--slot-text-opacity']
    el.style.textShadow = varsMap['--slot-text-shadow']
    el.style.webkitTextStroke = varsMap['--slot-text-stroke']
    el.style.whiteSpace = varsMap['--slot-white-space']
    el.style.wordBreak = varsMap['--slot-word-break']

    if (fillType === 'solid') {
        el.style.color = varsMap['--slot-fill-color']
    } else {
        el.style.color = 'transparent'
    }

    var rotation = (config.typography && config.typography.rotation) || 0
    if (Number(rotation)) {
        el.style.transform = 'rotate(' + varsMap['--slot-rotation'] + ')'
    } else {
        el.style.transform = ''
    }

    var bg = config.background || {}
    if (_typoAsBool(bg.enabled, false)) {
        el.style.background = _typoRgba(bg.color || '#000033', _typoClamp(bg.opacity, 0, 1, 1))
    } else {
        // Keep typography slots transparent over layout media by default.
        el.style.background = 'none'
        el.style.backgroundColor = 'transparent'
    }

    var inner = el.querySelector('.text-slot-inner')
    if (inner) {
        for (key in varsMap) {
            if (Object.prototype.hasOwnProperty.call(varsMap, key)) {
                inner.style.setProperty(key, varsMap[key])
            }
        }
        if (fillType === 'linear' || fillType === 'radial') {
            inner.style.color = 'transparent'
            inner.style.backgroundImage = varsMap['--slot-text-gradient']
            inner.style.webkitBackgroundClip = 'text'
            inner.style.backgroundClip = 'text'
        } else {
            inner.style.color = varsMap['--slot-fill-color']
            inner.style.backgroundImage = ''
            inner.style.webkitBackgroundClip = ''
            inner.style.backgroundClip = ''
        }
        inner.style.textShadow = varsMap['--slot-text-shadow']
        inner.style.webkitTextStroke = varsMap['--slot-text-stroke']
        inner.style.fontFamily = varsMap['--slot-font-family']
        inner.style.fontSize = varsMap['--slot-font-size']
        inner.style.fontWeight = varsMap['--slot-font-weight']
        inner.style.letterSpacing = varsMap['--slot-letter-spacing']
        inner.style.lineHeight = varsMap['--slot-line-height']
        inner.style.textTransform = varsMap['--slot-text-transform']
        inner.style.textDecoration = varsMap['--slot-text-decoration']
        inner.style.whiteSpace = varsMap['--slot-white-space']
        inner.style.wordBreak = varsMap['--slot-word-break']
        if (t.maxWidthPercent && Number(t.maxWidthPercent) < 100) {
            inner.style.maxWidth = varsMap['--slot-max-width']
        }
    }

    return true
}

if (typeof window !== 'undefined') {
    window.parseSlotTypography = parseSlotTypography
    window.applySlotTypography = applySlotTypography
    window.reapplySlotTypography = reapplySlotTypography
    window.typographyToCssVars = typographyToCssVars
    window.SLOT_TYPOGRAPHY_MAX_GLOW_LAYERS = SLOT_TYPOGRAPHY_MAX_GLOW_LAYERS
}

if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = {
        parseSlotTypography: parseSlotTypography,
        typographyToCssVars: typographyToCssVars,
        applySlotTypography: applySlotTypography,
        reapplySlotTypography: reapplySlotTypography,
        SLOT_TYPOGRAPHY_MAX_GLOW_LAYERS: SLOT_TYPOGRAPHY_MAX_GLOW_LAYERS
    }
}
