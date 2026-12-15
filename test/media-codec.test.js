/**
 * MP4 codec sniff helpers used before Video.js playback.
 * Run: node --test test/media-codec.test.js
 */
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const codec = require('../src/assets/js/media-codec.js')

describe('MediaCodecUtils', () => {
    it('exports sniff and HEVC helpers', () => {
        assert.equal(typeof codec.sniffMp4VideoFourcc, 'function')
        assert.equal(typeof codec.isHevcFourcc, 'function')
        assert.equal(typeof codec.browserLikelySupportsHevc, 'function')
        assert.ok(codec.isHevcFourcc('hvc1'))
        assert.ok(codec.isHevcFourcc('hev1'))
        assert.equal(codec.isHevcFourcc('avc1'), false)
        assert.ok(codec.isAvcFourcc('avc1'))
    })

    it('finds hvc1 in stsd-like buffers', () => {
        const payload = Buffer.from(
            '....stsd........hvc1................' +
            'padding'.repeat(20),
            'ascii'
        )
        assert.equal(codec.sniffMp4VideoFourcc(payload), 'hvc1')
    })

    it('finds avc1 fourcc', () => {
        // stsd path miss → fallback scan
        assert.equal(codec.sniffMp4VideoFourcc(Buffer.from('zzzzavc1yyyy', 'ascii')), 'avc1')
    })

    it('sniffs real HEVC sample when present on disk', () => {
        const sample = path.join(
            '/home/ubuntu/.cursor/projects/agent/uploads',
            'NTU-ShuttleBus-DigitalTwin-Tuned_42fd.mp4'
        )
        if (!fs.existsSync(sample)) {
            return
        }
        const size = fs.statSync(sample).size
        const readSize = Math.min(size, 512 * 1024)
        const start = Math.max(0, size - readSize)
        const fd = fs.openSync(sample, 'r')
        const buf = Buffer.alloc(readSize)
        fs.readSync(fd, buf, 0, readSize, start)
        fs.closeSync(fd)
        assert.equal(codec.sniffMp4VideoFourcc(buf), 'hvc1')
        assert.match(codec.codecErrorMessage('hvc1'), /HEVC|H\.265/)
    })

    it('reports no HEVC support without a DOM video element', () => {
        assert.equal(codec.browserLikelySupportsHevc({ createElement: () => ({}) }), false)
    })
})
