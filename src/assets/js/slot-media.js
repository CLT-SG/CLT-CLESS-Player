var previewContainer
var videoJSPlayer = new Array() //videojs call function
var mediaTimeout = new Array()
var mediaCurIndex = new Array()
var medialoop = new Array()
var mediaEl = new Array()
var mediasrcList = new Array()
var mediafilenameList = new Array()
var videoIdIncrease = new Array()
/** Active Video.js player per media slot (for seamless loop / swap). */
var slotActiveVideoPlayer = {}
/** Optional hold-frame layer per slot to hide black gaps. */
var slotVideoHoldFrame = {}
/** Per-slot hard fail for unsupported codecs (stops MEDIA_ERR_DECODE retry loops). */
var slotVideoDecodeBlocked = {}

function generateRandomNumber() {
    const minDigits = 7;
    const randomNumber = Math.floor(Math.random() * Math.pow(10, minDigits - 1)) + Math.pow(10, minDigits - 1);
    return randomNumber;
}

/**
 * Parse streaming URL format from server
 * Supports new format: {protocol:url}
 * Examples:
 *   {m3u8:http://server/playlist.m3u8}
 *   {rtsp://server/stream}
 *   {rtmp://server/stream}
 *   {http://server/video.mp4}
 *   {https://server/video.mp4}
 * 
 * @param {string} rawSrc - Raw source from server (may contain {protocol:url} format)
 * @returns {Object} Parsed streaming info: { protocol, url, isStreaming, originalSrc }
 */
function parseStreamingUrl(rawSrc) {
    if (!rawSrc || typeof rawSrc !== 'string') {
        return {
            protocol: null,
            url: rawSrc,
            isStreaming: false,
            originalSrc: rawSrc
        };
    }
    
    const trimmed = rawSrc.trim();
    
    // Check if it's in {protocol:url} format
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        // Remove curly braces
        const content = trimmed.slice(1, -1);
        
        // Check for protocol prefix (e.g., "m3u8:", "rtsp:", etc.)
        const colonIndex = content.indexOf(':');
        
        if (colonIndex > 0) {
            const potentialProtocol = content.substring(0, colonIndex).toLowerCase();
            const remainingUrl = content.substring(colonIndex + 1);
            
            // List of supported streaming protocols
            const streamingProtocols = ['m3u8', 'rtsp', 'rtmp', 'http', 'https'];
            
            // Check if it's a known streaming protocol
            if (streamingProtocols.includes(potentialProtocol)) {
                // For http/https, the URL will be "http://..." or "https://...", so reconstruct
                let finalUrl;
                if (potentialProtocol === 'http' || potentialProtocol === 'https') {
                    finalUrl = potentialProtocol + ':' + remainingUrl;
                } else if (potentialProtocol === 'm3u8') {
                    // M3U8 format: {m3u8:http://...} - the remaining URL should be complete
                    finalUrl = remainingUrl;
                } else {
                    // RTSP/RTMP format: {rtsp://...} or {rtmp://...}
                    // The protocol is part of the URL already
                    finalUrl = potentialProtocol + ':' + remainingUrl;
                }
                
                console.log('[parseStreamingUrl] ✓ Detected streaming format:', potentialProtocol, '→', finalUrl);
                
                return {
                    protocol: potentialProtocol,
                    url: finalUrl,
                    isStreaming: true,
                    originalSrc: rawSrc
                };
            }
        }
        
        // If no protocol prefix found, just strip the braces (backward compatibility)
        console.log('[parseStreamingUrl] No protocol prefix, stripping braces:', content);
        return {
            protocol: null,
            url: content,
            isStreaming: false,
            originalSrc: rawSrc
        };
    }
    
    // Not in curly brace format - return as-is
    return {
        protocol: null,
        url: trimmed,
        isStreaming: false,
        originalSrc: rawSrc
    };
}


// ------------------------------
// Video support / error helpers
// ------------------------------

/** Basename from a media src (handles http URLs and plain filenames). */
function _mediaFileNameFromSrc(src) {
    if (!src || typeof src !== 'string') return ''
    var clean = src.split('?')[0].split('#')[0]
    var parts = clean.split('/').filter(Boolean)
    return parts.length ? parts[parts.length - 1] : clean
}

/** MIME type for common video containers (avoid forcing video/mp4 on webm/mkv). */
function _videoContentType(ext) {
    var e = (ext || '').toLowerCase()
    if (e === 'webm') return 'video/webm'
    if (e === 'mkv') return 'video/x-matroska'
    if (e === 'mov') return 'video/quicktime'
    return 'video/mp4'
}

function _disposeSlotVideoPlayer(slotid) {
    var player = slotActiveVideoPlayer[slotid]
    if (player) {
        try {
            if (typeof player.dispose === 'function' && !player.isDisposed()) {
                player.dispose()
            }
        } catch (e) {}
    }
    slotActiveVideoPlayer[slotid] = null
}

/**
 * Capture last painted frame so the slot stays filled while the next clip starts.
 */
function _holdVideoFrame(slotid, previewele, player) {
    try {
        var el = player && player.el && player.el()
        var vid = el && el.querySelector && el.querySelector('video')
        if (!vid || !vid.videoWidth) return
        var canvas = document.createElement('canvas')
        canvas.width = vid.videoWidth
        canvas.height = vid.videoHeight
        var ctx = canvas.getContext('2d')
        ctx.drawImage(vid, 0, 0, canvas.width, canvas.height)
        var dataUri = canvas.toDataURL('image/jpeg', 0.85)
        var $slot = $(previewele)
        $slot.css('position', 'relative')
        $slot.find('.vjs-hold-frame').remove()
        $slot.append(
            '<img class="vjs-hold-frame" alt="" src="' + dataUri +
            '" style="position:absolute;inset:0;width:100%;height:100%;object-fit:fill;z-index:3;pointer-events:none;" />'
        )
        slotVideoHoldFrame[slotid] = true
    } catch (e) {
        // ignore capture failures
    }
}

function _clearVideoHoldFrame(slotid, previewele) {
    if (!slotVideoHoldFrame[slotid]) return
    try {
        $(previewele).find('.vjs-hold-frame').remove()
    } catch (e) {}
    slotVideoHoldFrame[slotid] = false
}

function _codecUtils() {
    return (typeof MediaCodecUtils !== 'undefined' && MediaCodecUtils) ? MediaCodecUtils : null
}

function _showVideoCodecOverlay(previewele, message) {
    var detail = message || 'Please provide H.264/MP4 (avc1, yuv420p 8-bit) or HLS.'
    $(previewele).html(
        '<div style="display:flex;align-items:center;justify-content:center;height:100%;background:#1a1a1a;color:#ff6b6b;font-size:14px;padding:20px;text-align:center;">' +
        '<div><strong>Video Codec Error</strong><br/>' + detail + '</div></div>'
    )
}

function _blockSlotVideoDecode(slotid, url, fourcc) {
    slotVideoDecodeBlocked[slotid] = {
        url: url || '',
        fourcc: fourcc || '',
        at: Date.now()
    }
}

function _isSlotVideoDecodeBlocked(slotid, url) {
    var blocked = slotVideoDecodeBlocked[slotid]
    if (!blocked) return false
    if (url && blocked.url && String(url) !== String(blocked.url)) return false
    return true
}

function _clearSlotVideoDecodeBlock(slotid) {
    delete slotVideoDecodeBlocked[slotid]
}

/**
 * Read the MP4 moov/stsd tail (common for non-faststart files) and return video fourcc.
 */
function _sniffLocalMp4Fourcc(filePath) {
    try {
        var utils = _codecUtils()
        if (!utils || typeof fs === 'undefined' || !fs.existsSync || !filePath) return null
        if (String(filePath).indexOf('://') !== -1) return null
        if (!fs.existsSync(filePath)) return null
        var stat = fs.statSync(filePath)
        var size = stat && stat.size ? stat.size : 0
        if (!size) return null
        var readSize = Math.min(size, 512 * 1024)
        var start = Math.max(0, size - readSize)
        var fd = fs.openSync(filePath, 'r')
        var buf = Buffer.alloc(readSize)
        fs.readSync(fd, buf, 0, readSize, start)
        fs.closeSync(fd)
        return utils.sniffMp4VideoFourcc(buf)
    } catch (e) {
        return null
    }
}

/**
 * Centralized VideoJS error handler.
 * Captures the error safely, shows a friendly overlay and skips to next media.
 * MEDIA_ERR_DECODE on a single-item playlist must NOT recreate the player (avoids infinite retry).
 */
function _handleVideoJsError(player, previewele, slotid, reason) {
    var err = null
    var currentSrc = ''
    try {
        if (player && typeof player.error === 'function') {
            err = player.error()
        }
    } catch (e) {
        // ignore
    }
    try {
        if (player && typeof player.currentSrc === 'function') {
            currentSrc = player.currentSrc() || ''
        }
    } catch (e2) {}

    log.warn('VIDEOJS ERROR : ', err && err.code, err && err.type, err && err.message, reason || '')
    console.log('VIDEOJS ERROR : ', err, reason || '')

    var playlistLen = (medialoop[slotid] && medialoop[slotid].length) || 0
    var isDecodeOrUnsupported = err && (err.code === 3 || err.code === 4)
    var sniffed = _sniffLocalMp4Fourcc(currentSrc)
    var utils = _codecUtils()
    var detail = utils ? utils.codecErrorMessage(sniffed) : 'This device/browser does not support the video codec used. Please provide H.264/MP4 or HLS.'

    if (err && err.code === 3) {
        _showVideoCodecOverlay(previewele, detail)
        _blockSlotVideoDecode(slotid, currentSrc, sniffed)
    } else if (err && err.code === 4) {
        $(previewele).html('<div style="display:flex;align-items:center;justify-content:center;height:100%;background:#1a1a1a;color:#ff6b6b;font-size:14px;padding:20px;text-align:center;"><div><strong>Video Source Error</strong><br/>File missing, still downloading, or format/MIME not supported. Use H.264 MP4 (avc1).</div></div>')
        _blockSlotVideoDecode(slotid, currentSrc, sniffed)
    } else {
        $(previewele).html('<div style="display:flex;align-items:center;justify-content:center;height:100%;background:#1a1a1a;color:#ff6b6b;font-size:14px;padding:20px;text-align:center;"><div><strong>Video Error</strong><br/>An error occurred while playing this video.</div></div>')
    }

    try {
        if (slotActiveVideoPlayer[slotid] === player) {
            slotActiveVideoPlayer[slotid] = null
        }
        if (player && typeof player.dispose === 'function' && !player.isDisposed()) {
            player.dispose()
        }
    } catch (e) {
        // ignore
    }

    // Single-item playlists used to recreate forever on decode errors.
    if (isDecodeOrUnsupported && playlistLen <= 1) {
        return
    }

    // Multi-item: advance after a short pause; changeMedia skips blocked URLs.
    setTimeout(function () {
        changeMedia(slotid)
    }, 3000)
}

/** Quick feature test: is AV1 likely supported by this browser? */
function _isAv1Supported() {
    try {
        var v = document.createElement('video')
        return v.canPlayType('video/mp4; codecs="av01"') !== ''
    } catch (e) {
        return false
    }
}

function mediaFunc(slotitem, slotid, mediapath) {
    mediaCurIndex[slotid] = 1
    medialoop[slotid] = []
    _clearSlotVideoDecodeBlock(slotid)
    var serverAdd = config.hostserver
    serverAdd = serverAdd.split('/')
    serverAdd = serverAdd[0] + '//' + serverAdd[2]
    if (mediapath.length != 0) {
        medialoop[slotid] = []
    }
    slotitem.forEach(function (media, mindex) {
        // Parse source with new streaming parser
        const rawSrc = media['elements']['0']['text'];
        const parsed = parseStreamingUrl(rawSrc);
        var src = parsed.url;
        
        // Skip "none" media items
        if (!src || src === 'none' || src === 'None' || src === 'NONE' || src.toLowerCase() === 'none') {
            console.log('[mediaFunc] Skipping "none" media at index', mindex)
            return // Continue to next iteration
        }
        
        var duration = media['attributes']['duration']
        var srcPathOnly = (src || '').split('?')[0].split('#')[0]
        var n = srcPathOnly.lastIndexOf('.')
        var mediamode = (n >= 0 ? srcPathOnly.substring(n + 1) : '').toLowerCase()
        var ytbe = src.split("/")
        //media file location
        var mediaLocalPath

        //check media file if exist
        var mediaDownloadURL = serverAdd + mediapath + '/' + src
        
        // === Handle Streaming Formats (from new {protocol:url} format) ===
        if (parsed.isStreaming && parsed.protocol) {
            console.log('[mediaFunc] Streaming format detected:', parsed.protocol, '→', src);
            
            // M3U8/HLS streaming
            if (parsed.protocol === 'm3u8') {
                var contentObj = new Object()
                contentObj.contentUrl = src
                contentObj.contentDuration = duration
                contentObj.contentType = "application/x-mpegURL"
                contentObj.mediaType = "STREAM"
                contentObj.streamProtocol = "m3u8"
                medialoop[slotid].push(contentObj)
                
                if (mindex === slotitem.length - 1 && medialoop[slotid][0]) {
                    appendMediaElement(medialoop[slotid][0], '#slot-' + slotid, slotid)
                }
                return
            }
            
            // RTSP streaming
            if (parsed.protocol === 'rtsp') {
                console.warn('[mediaFunc] RTSP requires transcoding - check if URL is pre-transcoded');
                var contentObj = new Object()
                contentObj.contentUrl = src
                contentObj.contentDuration = duration
                contentObj.contentType = "application/x-rtsp"
                contentObj.mediaType = "RTSP_STREAM"
                contentObj.streamProtocol = "rtsp"
                medialoop[slotid].push(contentObj)
                
                if (mindex === slotitem.length - 1 && medialoop[slotid][0]) {
                    appendMediaElement(medialoop[slotid][0], '#slot-' + slotid, slotid)
                }
                return
            }
            
            // RTMP streaming
            if (parsed.protocol === 'rtmp') {
                var contentObj = new Object()
                contentObj.contentUrl = src
                contentObj.contentDuration = duration
                contentObj.contentType = "video/x-flv"
                contentObj.mediaType = "RTMP_STREAM"
                contentObj.streamProtocol = "rtmp"
                medialoop[slotid].push(contentObj)
                
                if (mindex === slotitem.length - 1 && medialoop[slotid][0]) {
                    appendMediaElement(medialoop[slotid][0], '#slot-' + slotid, slotid)
                }
                return
            }
            
            // HTTP/HTTPS external URLs
            if (parsed.protocol === 'http' || parsed.protocol === 'https') {
                // Detect if it's a streaming URL or regular video
                if (src.toLowerCase().includes('.m3u8') || src.toLowerCase().includes('.m3u')) {
                    var contentObj = new Object()
                    contentObj.contentUrl = src
                    contentObj.contentDuration = duration
                    contentObj.contentType = "application/x-mpegURL"
                    contentObj.mediaType = "STREAM"
                    contentObj.streamProtocol = "m3u8"
                    medialoop[slotid].push(contentObj)
                } else if (src.toLowerCase().includes('.flv')) {
                    var contentObj = new Object()
                    contentObj.contentUrl = src
                    contentObj.contentDuration = duration
                    contentObj.contentType = "video/x-flv"
                    contentObj.mediaType = "CCTV"
                    contentObj.streamProtocol = "flv"
                    medialoop[slotid].push(contentObj)
                } else {
                    // Regular external video
                    var contentObj = new Object()
                    contentObj.contentUrl = src
                    contentObj.contentDuration = duration
                    var ext = _mediaFileNameFromSrc(src).split('.').pop()
                    contentObj.contentType = _videoContentType(ext)
                    contentObj.mediaType = "VIDEO"
                    medialoop[slotid].push(contentObj)
                }
                
                if (mindex === slotitem.length - 1 && medialoop[slotid][0]) {
                    appendMediaElement(medialoop[slotid][0], '#slot-' + slotid, slotid)
                }
                return
            }
        }
        
        // === Handle Legacy Formats (backward compatibility) ===
        if (['png', 'jpg', 'jpeg', 'bmp', 'gif', 'mp4', 'webm', 'mkv', 'mov'].includes(mediamode)) { //image and video format
            if (src != 'none') {
                // Use last path segment (NOT [1]) so http://host/path/file.mp4 and bare filenames work
                var mediaName = _mediaFileNameFromSrc(src)
                //add source to media list and isnert to cpanel
                mediafilenameList.push(mediaName)
                mediaLocalPath = homedir + '/clessapp/res/' + mediaName
                if (!fs.existsSync(mediaLocalPath)) {
                    //using ipc to download media cause electron not allow to use axios
                    //https://stackoverflow.com/questions/65602941/axios-error-data-pipe-is-not-a-function
                    ipcRenderer.invoke('app-downloadmedia', {
                        mediaURL: mediaDownloadURL,
                        mediaPathSrc: mediaLocalPath
                    }).then((result) => {
                        log.info('Saved to ' + mediaLocalPath)
                    })
                }
            }
        }

        //add source to media list and isnert to column image inside table slot
        mediasrcList.push(mediaLocalPath)

        if (['png', 'jpg', 'jpeg', 'bmp', 'gif'].includes(mediamode)) { //image format
            var contentObj = new Object()
            contentObj.contentUrl = mediaLocalPath
            contentObj.contentDuration = duration
            contentObj.contentType = "image/" + mediamode
            contentObj.mediaType = "IMAGE"
            medialoop[slotid].push(contentObj)
        } else if (ytbe[2] == 'youtu.be') {
            var contentObj = new Object()
            contentObj.contentUrl = ytbe[3]
            contentObj.contentDuration = duration
            contentObj.contentType = "youtube"
            contentObj.mediaType = "YTB"
            medialoop[slotid].push(contentObj)
        } else if (mediamode == 'm3u8' || mediamode == 'm3u') { //video m3u8 format
            var contentObj = new Object()
            contentObj.contentUrl = src
            contentObj.contentDuration = duration
            contentObj.contentType = "application/x-mpegURL"
            contentObj.mediaType = "STREAM"
            medialoop[slotid].push(contentObj)
        } else if (['mp4', 'webm', 'mkv', 'mov'].includes(mediamode)) { //video mp4/webm format
            var contentObj = new Object()
            contentObj.contentUrl = mediaLocalPath
            contentObj.contentDuration = duration
            contentObj.contentType = _videoContentType(mediamode)
            contentObj.mediaType = "VIDEO"
            contentObj.downloadUrl = mediaDownloadURL
            medialoop[slotid].push(contentObj)
        } else if (['flv'].includes(mediamode)) { //video flv format
            var contentObj = new Object()
            contentObj.contentUrl = src
            contentObj.contentDuration = duration
            contentObj.contentType = "video/x-flv"
            contentObj.mediaType = "CCTV"
            medialoop[slotid].push(contentObj)
        } else { //none 
        }
        if (mindex === slotitem.length - 1) {
            if (!medialoop[slotid][0]) {
                medialoop[slotid][0] = 10
            }
            appendMediaElement(medialoop[slotid][0], '#slot-' + slotid, slotid)
        }
    })
}

//play next media after current media has finished
function changeMedia(slotid) {
    if (!medialoop[slotid] || !medialoop[slotid].length) {
        return
    }
    if (mediaCurIndex[slotid] >= medialoop[slotid].length) {
        // modified this so it would display the first image/video when looping
        mediaCurIndex[slotid] = 0
    }
    var next = medialoop[slotid][mediaCurIndex[slotid]]
    // Single-item VIDEO loops natively (no dispose). Other single items stay put.
    if (medialoop[slotid].length === 1) {
        if (next && next.mediaType === 'VIDEO') {
            if (_isSlotVideoDecodeBlocked(slotid, next.contentUrl)) {
                return
            }
            var active = slotActiveVideoPlayer[slotid]
            if (active && !active.isDisposed()) {
                try {
                    active.currentTime(0)
                    var p = active.play()
                    if (p && typeof p.catch === 'function') p.catch(function () {})
                    return
                } catch (e) {}
            }
            appendMediaElement(next, '#slot-' + slotid, slotid)
        }
        return
    }
    // Skip items that already failed decode in this layout cycle.
    var attempts = 0
    while (
        next &&
        next.mediaType === 'VIDEO' &&
        _isSlotVideoDecodeBlocked(slotid, next.contentUrl) &&
        attempts < medialoop[slotid].length
    ) {
        mediaCurIndex[slotid]++
        if (mediaCurIndex[slotid] >= medialoop[slotid].length) {
            mediaCurIndex[slotid] = 0
        }
        next = medialoop[slotid][mediaCurIndex[slotid]]
        attempts++
    }
    if (!next || (next.mediaType === 'VIDEO' && _isSlotVideoDecodeBlocked(slotid, next.contentUrl))) {
        return
    }
    appendMediaElement(next, '#slot-' + slotid, slotid)
    mediaCurIndex[slotid]++
}

/**
 * Play a VIDEO asset without a black flash:
 * - single-item playlist → native Video.js loop (no dispose/recreate)
 * - multi-item playlist → hold last frame, preload next under it, swap on playing
 */
async function _appendSeamlessVideo(asset, previewele, slotid, videojsid, duration) {
    var $slot = $(previewele)
    $slot.css({ position: 'relative', overflow: 'hidden', backgroundColor: '#000' })

    var playUrl = asset.contentUrl
    if (_isSlotVideoDecodeBlocked(slotid, playUrl)) {
        var blocked = slotVideoDecodeBlocked[slotid] || {}
        var utilsBlocked = _codecUtils()
        _showVideoCodecOverlay(
            previewele,
            utilsBlocked ? utilsBlocked.codecErrorMessage(blocked.fourcc) : null
        )
        return
    }

    // Wait briefly if local file is still downloading (avoids MEDIA_ERR_SRC_NOT_SUPPORTED)
    try {
        if (playUrl && typeof playUrl === 'string' && playUrl.indexOf('://') === -1 && typeof fs !== 'undefined' && fs.existsSync) {
            if (!fs.existsSync(playUrl) && asset.downloadUrl) {
                try {
                    await ipcRenderer.invoke('app-downloadmedia', {
                        mediaURL: asset.downloadUrl,
                        mediaPathSrc: playUrl
                    })
                } catch (e) {
                    log.warn('VIDEO download wait failed', e)
                }
            }
            var waited = 0
            while (!fs.existsSync(playUrl) && waited < 8000) {
                await new Promise(function (r) { setTimeout(r, 250) })
                waited += 250
            }
            if (!fs.existsSync(playUrl)) {
                log.warn('VIDEO local file missing after wait:', playUrl)
            }
        }
    } catch (e) {}

    // Preflight: local HEVC/H.265 (especially Main 10) often yields MEDIA_ERR_DECODE in Electron.
    try {
        var utils = _codecUtils()
        var fourcc = _sniffLocalMp4Fourcc(playUrl)
        if (utils && utils.isHevcFourcc(fourcc) && !utils.browserLikelySupportsHevc()) {
            log.warn('VIDEO rejected unsupported HEVC fourcc=', fourcc, playUrl)
            _blockSlotVideoDecode(slotid, playUrl, fourcc)
            _showVideoCodecOverlay(previewele, utils.codecErrorMessage(fourcc))
            var playlistLenReject = (medialoop[slotid] && medialoop[slotid].length) || 0
            if (playlistLenReject > 1) {
                setTimeout(function () { changeMedia(slotid) }, 3000)
            }
            return
        }
    } catch (ePre) {}

    var playlistLen = (medialoop[slotid] && medialoop[slotid].length) || 0
    var useNativeLoop = playlistLen === 1

    var oldPlayer = slotActiveVideoPlayer[slotid]
    if (oldPlayer && !oldPlayer.isDisposed()) {
        _holdVideoFrame(slotid, previewele, oldPlayer)
    }

    var videoHtml =
        '<video id="video-' + videojsid + '" class="video-js vjs-default-skin vjs-fill media-slot" playsinline preload="auto" data-setup="{}"' +
        ' style="position:absolute;inset:0;width:100%;height:100%;background:#000;">'
    videoHtml += "<source src='" + playUrl + "' type='" + (asset.contentType || 'video/mp4') + "'>"
    videoHtml += '</video>'

    // Layer the next player above the hold-frame but under nothing else until playing
    var $layer = $('<div class="vjs-seamless-layer" style="position:absolute;inset:0;z-index:2;opacity:0;background:#000;"></div>')
    $layer.html(videoHtml)
    // Keep previous player DOM until new one is playing (then dispose)
    if (!oldPlayer || oldPlayer.isDisposed()) {
        $slot.find('.vjs-seamless-layer').remove()
        // Keep hold-frame if present
        $slot.children().not('.vjs-hold-frame').remove()
    }
    $slot.append($layer)

    var player = videojs('video-' + videojsid, {
        autoplay: true,
        controls: false,
        preload: 'auto',
        loop: useNativeLoop,
        fill: true,
        sources: [{ src: playUrl, type: asset.contentType || 'video/mp4' }]
    }, function () {})
    player.controls(false)
    videoJSPlayer[videojsid] = player
    slotActiveVideoPlayer[slotid] = player

    if (typeof setupVideoSync === 'function') {
        setupVideoSync(player, videojsid)
    }

    var revealed = false
    function revealNewPlayer() {
        if (revealed) return
        revealed = true
        $layer.css('opacity', '1')
        _clearVideoHoldFrame(slotid, previewele)
        if (oldPlayer && oldPlayer !== player) {
            try {
                if (!oldPlayer.isDisposed()) oldPlayer.dispose()
            } catch (e) {}
        }
        // Remove any leftover seamless layers except current
        $slot.find('.vjs-seamless-layer').each(function () {
            if (this !== $layer[0]) {
                $(this).remove()
            }
        })
    }

    player.ready(function () {
        player.one('playing', revealNewPlayer)
        player.one('loadeddata', function () {
            // Fallback if autoplay is blocked from firing "playing" immediately
            setTimeout(revealNewPlayer, 50)
        })
        var playPromise = player.play()
        if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch(function () {
                revealNewPlayer()
            })
        }
    })

    player.on('error', function () {
        _handleVideoJsError(this, previewele, slotid, 'VIDEO')
    })

    if (useNativeLoop) {
        // Background / single clip: HTML5 loop — no dispose, no black gap
        return
    }

    // Playlist: advance once without blanking the slot
    var advanced = false
    function advanceOnce() {
        if (advanced) return
        advanced = true
        try { player.off('ended') } catch (e) {}
        try { player.off('timeupdate') } catch (e) {}
        _holdVideoFrame(slotid, previewele, player)
        changeMedia(slotid)
    }

    if (duration == 0) {
        player.on('ended', advanceOnce)
        // Chrome sometimes skips ended; near-end timeupdate backup
        player.on('timeupdate', function () {
            try {
                var d = player.duration()
                var t = player.currentTime()
                if (d && isFinite(d) && d > 0 && t >= d - 0.15) {
                    advanceOnce()
                }
            } catch (e) {}
        })
    } else {
        mediaTimeout[slotid] = setTimeout(advanceOnce, duration)
    }
}

//render every media slot
async function appendMediaElement(asset, previewele, slotid) {
    videoIdIncrease[slotid] = generateRandomNumber()
    var videojsid = parseInt(slotid) + videoIdIncrease[slotid]
    if (mediaTimeout[slotid]) { //clear mediaTimeout to reset
        clearTimeout(mediaTimeout[slotid])
    }
    var duration = parseInt(asset.contentDuration * 1000)
    if (asset.mediaType == "IMAGE") { //image player
        //object-fit to fit image inside the image elements //fill : image stretched on slot
        mediaEl[slotid] = '<img id="lp-preview-image" class="media-slot" style="object-fit: fill;" src="' + asset.contentUrl + '">'
        $(previewele).html(mediaEl[slotid])
        // image: go to the next media after specific seconds
        if (medialoop[slotid].length > 1) {
            mediaTimeout[slotid] = setTimeout(function () {
                changeMedia(slotid)
            }, duration)
        }

    } else if (asset.mediaType == "YTB") {
        mediaEl[slotid] = '<iframe src="https://www.youtube.com/embed/' + asset.contentUrl + '?autoplay=1&controls=0" frameborder="0" allow="accelerometer;" ></iframe>'
        $(previewele).html(mediaEl[slotid])
        // image: go to the next media after specific seconds
        mediaTimeout[slotid] = setTimeout(function () {
            changeMedia(slotid)
        }, duration)
    } else if (asset.mediaType == "STREAM") { //streaming player
        mediaEl[slotid] = ""
        mediaEl[slotid] =
            '<video id="video-' + videojsid + '" poster="http://dummyimage.com/320x240/ffffff/fff" class="video-js vjs-default-skin vjs-fill" class="media-slot" autoplay controls preload="metadata" data-setup="{}">'
        mediaEl[slotid] += "<source src='" + asset.contentUrl + "' type='" + asset.contentType + "'>"
        mediaEl[slotid] += "</video>"
        $(previewele).html(mediaEl[slotid])
        videoJSPlayer[videojsid] = videojs('video-' + videojsid, {}, function () {})
        videoJSPlayer[videojsid].controls(false)

        // Add synchronization support to VideoJS player
        if (videoJSPlayer[videojsid]) {
            setupVideoSync(videoJSPlayer[videojsid], videojsid);
        }

        //check if duration 0 then play full duration
        if (duration == 0) {
            videoJSPlayer[videojsid].on('ended', function () {
                videoJSPlayer[videojsid].dispose()
                changeMedia(slotid)
            })

            // if not play with duration 
        } else {
            setTimeout(function () {
                const frame = captureVideoFrame('video-' + videojsid, 'png')
                try {
                    videoJSPlayer[videojsid].poster(frame.dataUri)
                } catch (e) {
                    // ignore if poster setting fails
                }
                try {
                    videoJSPlayer[videojsid].dispose()
                } catch (e) {}
                changeMedia(slotid)
            }, duration)
        }
        videoJSPlayer[videojsid].on('error', function () {
            _handleVideoJsError(this, previewele, slotid, 'STREAM')
        })
    } else if (asset.mediaType == "VIDEO") { //basic video player — seamless loop / next
        await _appendSeamlessVideo(asset, previewele, slotid, videojsid, duration)
    } else if (asset.mediaType == "CCTV") { //cctv video player
        mediaEl[slotid] =
            '<video id="video-' + videojsid + '" poster="http://dummyimage.com/320x240/ffffff/fff" class="video-js vjs-default-skin vjs-fill" class="media-slot" autoplay controls preload="metadata" data-setup="{}">'
        mediaEl[slotid] += "<source src='" + asset.contentUrl + "' type='" + asset.contentType + "'>"
        mediaEl[slotid] += "</video>"
        $(previewele).html(mediaEl[slotid])
        videoJSPlayer[videojsid] = videojs('video-' + videojsid, {
            techOrder: ['html5', 'flvjs'],
            flvjs: {
                mediaDataSource: {
                    isLive: true,
                    cors: true,
                    withCredentials: false,
                }
            },
        }, function () {})
        videoJSPlayer[videojsid].controls(false)
        //check if duration 0 then play full duration
        if (duration == 0) {
            videoJSPlayer[videojsid].on('ended', function () {
                videoJSPlayer[videojsid].dispose()
                changeMedia(slotid)
            })
            // if not play with duration 
        } else {
            setTimeout(function () {
                videoJSPlayer[videojsid].dispose()
                changeMedia(slotid)
            }, duration)
        }
        videoJSPlayer[videojsid].on('error', function () {
            _handleVideoJsError(this, previewele, slotid, 'CCTV')
        })
    } else if (asset.mediaType == "RTSP_STREAM") { //RTSP streaming player
        console.log('[appendMediaElement] RTSP stream detected:', asset.contentUrl);
        
        // RTSP cannot be played directly in Electron/browsers
        // Check if URL is transcoded (contains .m3u8)
        if (asset.contentUrl.includes('.m3u8')) {
            console.log('[appendMediaElement] RTSP appears transcoded - treating as HLS');
            
            mediaEl[slotid] = '<video id="video-' + videojsid + '" poster="http://dummyimage.com/320x240/ffffff/fff" class="video-js vjs-default-skin vjs-fill" class="media-slot" autoplay controls preload="metadata" data-setup="{}">'
            mediaEl[slotid] += "<source src='" + asset.contentUrl + "' type='application/x-mpegURL'>"
            mediaEl[slotid] += "</video>"
            $(previewele).html(mediaEl[slotid])
            videoJSPlayer[videojsid] = videojs('video-' + videojsid, {}, function () {})
            videoJSPlayer[videojsid].controls(false)
            
            if (duration == 0) {
                videoJSPlayer[videojsid].on('ended', function () {
                    videoJSPlayer[videojsid].dispose()
                    changeMedia(slotid)
                })
            } else {
                setTimeout(function () {
                    videoJSPlayer[videojsid].dispose()
                    changeMedia(slotid)
                }, duration)
            }
            
            videoJSPlayer[videojsid].on('error', function () {
                _handleVideoJsError(this, previewele, slotid, 'RTSP')
            })
        } else {
            // Pure RTSP - show error
            console.error('[appendMediaElement] RTSP requires transcoding');
            log.warn('RTSP streams require server-side transcoding to HLS');
            
            mediaEl[slotid] = '<div style="display: flex; align-items: center; justify-content: center; height: 100%; background: #1a1a1a; color: #ff6b6b; font-size: 14px; padding: 20px; text-align: center;">';
            mediaEl[slotid] += '<div><strong>RTSP Stream Error</strong><br/>Requires server-side transcoding to HLS<br/><small>' + asset.contentUrl + '</small></div>';
            mediaEl[slotid] += '</div>';
            $(previewele).html(mediaEl[slotid])
            
            setTimeout(function () {
                changeMedia(slotid)
            }, 5000)
        }
    } else if (asset.mediaType == "RTMP_STREAM") { //RTMP streaming player
        console.log('[appendMediaElement] RTMP stream detected:', asset.contentUrl);
        
        mediaEl[slotid] = '<video id="video-' + videojsid + '" poster="http://dummyimage.com/320x240/ffffff/fff" class="video-js vjs-default-skin vjs-fill" class="media-slot" autoplay controls preload="metadata" data-setup="{}">'
        mediaEl[slotid] += "<source src='" + asset.contentUrl + "' type='video/x-flv'>"
        mediaEl[slotid] += "</video>"
        $(previewele).html(mediaEl[slotid])
        videoJSPlayer[videojsid] = videojs('video-' + videojsid, {
            techOrder: ['html5', 'flvjs'],
            flvjs: {
                mediaDataSource: {
                    type: 'flv',
                    isLive: true,
                    cors: true,
                    withCredentials: false,
                    url: asset.contentUrl
                }
            },
        }, function () {})
        videoJSPlayer[videojsid].controls(false)
        
        if (duration == 0) {
            videoJSPlayer[videojsid].on('ended', function () {
                videoJSPlayer[videojsid].dispose()
                changeMedia(slotid)
            })
        } else {
            setTimeout(function () {
                videoJSPlayer[videojsid].dispose()
                changeMedia(slotid)
            }, duration)
        }
        
        videoJSPlayer[videojsid].on('error', function () {
            _handleVideoJsError(this, previewele, slotid, 'RTMP')
        })
    }
}

// ========================================
// VIDEO SYNCHRONIZATION FUNCTIONS
// ========================================

// Global variables for video synchronization
var videoSyncConfig = null;
var videoSyncLastUpdate = {};

// Setup video synchronization for a VideoJS player
function setupVideoSync(player, playerIndex) {
    if (!player || typeof player.on !== 'function') return;
    
    try {
        // Initialize sync tracking for this player
        videoSyncLastUpdate[playerIndex] = {
            lastSyncTime: 0,
            lastCurrentTime: 0,
            syncEnabled: true
        };
        
        console.log('=== VIDEO SYNC: Setup sync for player:', playerIndex);
        
        // Add event listeners for sync broadcasting (if master)
        player.on('play', function() {
            console.log('=== VIDEO SYNC: Player', playerIndex, 'started playing');
            if (typeof broadcastVideoTime === 'function') {
                setTimeout(() => broadcastVideoTime(), 100);
            }
        });
        
        player.on('pause', function() {
            console.log('=== VIDEO SYNC: Player', playerIndex, 'paused');
            if (typeof broadcastVideoTime === 'function') {
                setTimeout(() => broadcastVideoTime(), 100);
            }
        });
        
        player.on('seeked', function() {
            console.log('=== VIDEO SYNC: Player', playerIndex, 'seeked to:', player.currentTime());
            if (typeof broadcastVideoTime === 'function') {
                setTimeout(() => broadcastVideoTime(), 100);
            }
        });
        
        // Periodic sync check for smooth synchronization
        var syncInterval = setInterval(function() {
            if (player && !player.isDisposed()) {
                checkVideoSyncDrift(player, playerIndex);
            } else {
                clearInterval(syncInterval);
                delete videoSyncLastUpdate[playerIndex];
            }
        }, 1000); // Check every second
        
    } catch (error) {
        console.warn('=== VIDEO SYNC: Failed to setup sync for player:', playerIndex, error);
    }
}

// Check for video synchronization drift
function checkVideoSyncDrift(player, playerIndex) {
    if (!player || typeof player.currentTime !== 'function') return;
    
    try {
        var currentTime = player.currentTime();
        var now = Date.now();
        var syncData = videoSyncLastUpdate[playerIndex];
        
        if (!syncData) return;
        
        // Update tracking data
        syncData.lastCurrentTime = currentTime;
        syncData.lastSyncTime = now;
        
        // Additional drift checking could be added here if needed
        
    } catch (error) {
        console.warn('=== VIDEO SYNC: Failed to check drift for player:', playerIndex, error);
    }
}

// Synchronize video player to target time and state (Slave function)
function syncVideoPlayer(player, playerIndex, targetTime, isPaused, tolerance) {
    if (!player || typeof player.currentTime !== 'function') return false;
    
    tolerance = tolerance || 0.5; // Default tolerance of 0.5 seconds
    
    try {
        var currentTime = player.currentTime();
        var timeDifference = Math.abs(currentTime - targetTime);
        
        console.log('=== VIDEO SYNC: Player', playerIndex, 'current:', currentTime, 'target:', targetTime, 'diff:', timeDifference);
        
        // Sync time if difference exceeds tolerance
        if (timeDifference > tolerance) {
            console.log('=== VIDEO SYNC: Correcting time drift for player:', playerIndex, 'by', timeDifference, 'seconds');
            player.currentTime(targetTime);
        }
        
        // Sync play/pause state
        var isCurrentlyPaused = player.paused();
        if (isPaused && !isCurrentlyPaused) {
            console.log('=== VIDEO SYNC: Pausing player:', playerIndex);
            player.pause();
        } else if (!isPaused && isCurrentlyPaused) {
            console.log('=== VIDEO SYNC: Playing player:', playerIndex);
            player.play().catch(function(error) {
                console.warn('=== VIDEO SYNC: Failed to play player:', playerIndex, error);
            });
        }
        
        // Update sync tracking
        if (videoSyncLastUpdate[playerIndex]) {
            videoSyncLastUpdate[playerIndex].lastCurrentTime = targetTime;
            videoSyncLastUpdate[playerIndex].lastSyncTime = Date.now();
        }
        
        return true;
        
    } catch (error) {
        console.warn('=== VIDEO SYNC: Failed to sync player:', playerIndex, error);
        return false;
    }
}

// Get all active video players sync data (Master function)
function getAllVideoPlayersData() {
    var playersData = [];
    
    try {
        if (typeof videoJSPlayer !== 'undefined' && Array.isArray(videoJSPlayer)) {
            videoJSPlayer.forEach((player, index) => {
                if (player && !player.isDisposed() && typeof player.currentTime === 'function') {
                    playersData.push({
                        playerIndex: index,
                        currentTime: player.currentTime(),
                        paused: player.paused(),
                        duration: player.duration() || 0,
                        playbackRate: player.playbackRate() || 1,
                        volume: player.volume() || 1,
                        muted: player.muted() || false
                    });
                }
            });
        }
    } catch (error) {
        console.warn('=== VIDEO SYNC: Failed to get players data:', error);
    }
    
    return playersData;
}

// Initialize video synchronization settings
function initVideoSyncSettings() {
    try {
        if (typeof config !== 'undefined' && config && config.syncSettings) {
            videoSyncConfig = config.syncSettings;
            console.log('=== VIDEO SYNC: Initialized with config:', videoSyncConfig);
        } else {
            console.log('=== VIDEO SYNC: No sync config found, using defaults');
            videoSyncConfig = {
                videoSyncEnabled: true,
                videoSyncThreshold: 0.5,
                masterBroadcastInterval: 1000
            };
        }
    } catch (error) {
        console.warn('=== VIDEO SYNC: Failed to initialize sync settings:', error);
        videoSyncConfig = null;
    }
}

// Auto-initialize when script loads
if (typeof window !== 'undefined') {
    window.addEventListener('load', function() {
        setTimeout(initVideoSyncSettings, 1000);
    });
}

// ========================================
// END VIDEO SYNCHRONIZATION FUNCTIONS  
// ========================================