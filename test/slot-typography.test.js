/**
 * Slot typography parse + CSS var builder tests.
 *
 * Run with: node --test test/slot-typography.test.js
 */

const test = require('node:test')
const assert = require('node:assert')

const typo = require('../src/assets/js/slot-typography.js')

const SAMPLE = {
    version: 1,
    presetId: 'neon_cyan_bold',
    typography: {
        fontFamily: 'Arial Black',
        fontCategory: 'neon',
        fontSize: 72,
        fontWeight: 900,
        fontStyle: 'normal',
        letterSpacing: 4,
        lineHeight: 1.05,
        textAlign: 'center',
        verticalAlign: 'middle',
        textTransform: 'uppercase',
        textDecoration: 'none',
        opacity: 1,
        rotation: 0,
        maxWidthPercent: 100,
        whiteSpace: 'pre-wrap',
        wordBreak: 'normal'
    },
    fill: {
        type: 'solid',
        color: '#7DF9FF',
        colors: ['#7DF9FF', '#00DFFF'],
        angle: 90,
        opacity: 1
    },
    effects: {
        shadow: { enabled: false, color: '#000000', blur: 8, offsetX: 2, offsetY: 2, opacity: 0.55 },
        outline: { enabled: false, color: '#FFFFFF', width: 1, opacity: 1 },
        glow: { enabled: true, color: '#00DFFF', intensity: 0.85, radius: 18 }
    },
    background: { enabled: true, color: '#000033', opacity: 1 }
}

test('parseSlotTypography returns null for missing/invalid values', () => {
    assert.strictEqual(typo.parseSlotTypography(null), null)
    assert.strictEqual(typo.parseSlotTypography(''), null)
    assert.strictEqual(typo.parseSlotTypography('not-json'), null)
    assert.strictEqual(typo.parseSlotTypography('[]'), null)
})

test('parseSlotTypography accepts JSON string and object', () => {
    const fromString = typo.parseSlotTypography(JSON.stringify(SAMPLE))
    assert.strictEqual(fromString.presetId, 'neon_cyan_bold')
    const fromObj = typo.parseSlotTypography(SAMPLE)
    assert.strictEqual(fromObj.typography.fontFamily, 'Arial Black')
})

test('typographyToCssVars matches server var names for neon sample', () => {
    const vars = typo.typographyToCssVars(SAMPLE)
    assert.strictEqual(vars['--slot-font-family'], 'Arial Black')
    assert.strictEqual(vars['--slot-font-size'], '72px')
    assert.strictEqual(vars['--slot-font-weight'], '900')
    assert.strictEqual(vars['--slot-letter-spacing'], '4px')
    assert.strictEqual(vars['--slot-line-height'], '1.05')
    assert.strictEqual(vars['--slot-text-align'], 'center')
    assert.strictEqual(vars['--slot-text-transform'], 'uppercase')
    assert.strictEqual(vars['--slot-fill-type'], 'solid')
    assert.strictEqual(vars['--slot-fill-color'], '#7DF9FF')
    assert.strictEqual(vars['--slot-text-gradient'], 'none')
    assert.strictEqual(vars['--slot-text-stroke'], '0 transparent')
    assert.ok(vars['--slot-text-shadow'].indexOf('rgba(') !== -1)
    // Glow capped at max 3 layers: count "0 0 <n>px" prefixes (ignore commas inside rgba()).
    const glowLayers = vars['--slot-text-shadow'].match(/0 0 \d+px rgba\(/g) || []
    assert.ok(glowLayers.length <= typo.SLOT_TYPOGRAPHY_MAX_GLOW_LAYERS)
    assert.strictEqual(glowLayers.length, 3)
    assert.strictEqual(typo.SLOT_TYPOGRAPHY_MAX_GLOW_LAYERS, 3)
})

test('typographyToCssVars builds linear gradient fill', () => {
    const vars = typo.typographyToCssVars({
        typography: { fontFamily: 'Arial', fontSize: 40 },
        fill: { type: 'linear', color: '#FF0000', colors: ['#FF0000', '#00FF00'], angle: 45, opacity: 1 },
        effects: { shadow: { enabled: false }, outline: { enabled: false }, glow: { enabled: false } }
    })
    assert.strictEqual(vars['--slot-fill-type'], 'linear')
    assert.strictEqual(vars['--slot-text-gradient'], 'linear-gradient(45deg, #FF0000, #00FF00)')
})

test('applySlotTypography no-ops without DOM / typography', () => {
    assert.strictEqual(typo.applySlotTypography(null, 1), false)
    assert.strictEqual(typo.applySlotTypography({ attributes: {} }, 1), false)
    assert.strictEqual(typo.applySlotTypography({ attributes: { typography: 'bad' } }, 1), false)
})
