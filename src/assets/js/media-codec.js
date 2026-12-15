/**
 * Lightweight MP4 codec helpers for CLESS Player.
 * Used to detect HEVC/H.265 before Video.js hits MEDIA_ERR_DECODE.
 */
(function (root) {
    'use strict'

    var HEVC_FOURCC = { hvc1: true, hev1: true, dvh1: true, dvhe: true }
    var AVC_FOURCC = { avc1: true, avc3: true }
    var AV1_FOURCC = { av01: true }
    var VP9_FOURCC = { vp09: true }

    /**
     * Scan a buffer (typically the file tail containing moov/stsd) for a video sample entry fourcc.
     * @param {Uint8Array|Buffer} bytes
     * @returns {string|null} fourcc such as 'hvc1', 'avc1', or null
     */
    function sniffMp4VideoFourcc(bytes) {
        if (!bytes || !bytes.length) return null
        var data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
        // Prefer the sample description box when present.
        var stsd = indexOfAscii(data, 'stsd')
        if (stsd >= 0) {
            var windowEnd = Math.min(data.length, stsd + 512)
            for (var i = stsd; i < windowEnd - 4; i++) {
                var tag = fourccAt(data, i)
                if (HEVC_FOURCC[tag] || AVC_FOURCC[tag] || AV1_FOURCC[tag] || VP9_FOURCC[tag]) {
                    return tag
                }
            }
        }
        // Fallback: first known video fourcc anywhere in the buffer.
        for (var j = 0; j < data.length - 4; j++) {
            var fcc = fourccAt(data, j)
            if (HEVC_FOURCC[fcc] || AVC_FOURCC[fcc] || AV1_FOURCC[fcc] || VP9_FOURCC[fcc]) {
                return fcc
            }
        }
        return null
    }

    function isHevcFourcc(fourcc) {
        return !!HEVC_FOURCC[String(fourcc || '').toLowerCase()]
    }

    function isAvcFourcc(fourcc) {
        return !!AVC_FOURCC[String(fourcc || '').toLowerCase()]
    }

    /**
     * Browser/Electron canPlayType probe for HEVC.
     * Returns false when unsupported; "maybe" still returns true (decode may later fail for Main 10).
     */
    function browserLikelySupportsHevc(doc) {
        try {
            var documentRef = doc || (typeof document !== 'undefined' ? document : null)
            if (!documentRef || !documentRef.createElement) return false
            var video = documentRef.createElement('video')
            if (!video || typeof video.canPlayType !== 'function') return false
            var probes = [
                'video/mp4; codecs="hvc1.1.6.L93.B0"',
                'video/mp4; codecs="hev1.1.6.L93.B0"',
                'video/mp4; codecs="hvc1"',
                'video/mp4; codecs="hev1"'
            ]
            for (var i = 0; i < probes.length; i++) {
                if (video.canPlayType(probes[i])) return true
            }
            return false
        } catch (e) {
            return false
        }
    }

    function codecErrorMessage(fourcc) {
        if (isHevcFourcc(fourcc)) {
            return 'This MP4 is HEVC/H.265 (often Main 10 / 10-bit), which Electron/Chromium cannot decode on this device. Re-encode to H.264 (avc1, yuv420p 8-bit) with +faststart.'
        }
        return 'This device/browser cannot decode this video. Prefer H.264/MP4 (avc1, yuv420p 8-bit) or HLS.'
    }

    function fourccAt(data, offset) {
        return String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3])
    }

    function indexOfAscii(data, ascii) {
        var a0 = ascii.charCodeAt(0)
        var a1 = ascii.charCodeAt(1)
        var a2 = ascii.charCodeAt(2)
        var a3 = ascii.charCodeAt(3)
        for (var i = 0; i < data.length - 3; i++) {
            if (data[i] === a0 && data[i + 1] === a1 && data[i + 2] === a2 && data[i + 3] === a3) {
                return i
            }
        }
        return -1
    }

    var api = {
        sniffMp4VideoFourcc: sniffMp4VideoFourcc,
        isHevcFourcc: isHevcFourcc,
        isAvcFourcc: isAvcFourcc,
        browserLikelySupportsHevc: browserLikelySupportsHevc,
        codecErrorMessage: codecErrorMessage
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api
    }
    root.MediaCodecUtils = api
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this)
