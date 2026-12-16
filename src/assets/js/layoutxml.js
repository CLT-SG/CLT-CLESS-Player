var refreshTimeout
var mediapath
var lywidth
var lyheight
var layoutfirstRun = true
var layoutolddate
var tableolddate
var tablefirstrun = true
var slotnameList = []
var tableSlotRegistry = {} // Stores table slot configuration for silent data refresh
var tableRefreshInProgress = {} // Guard to prevent concurrent refresh requests per table

function updatelayout(result2) {
    var layoutnewupdate = result2['elements']['0']['attributes']['update']
    var lytsvrrefresh = parseInt(result2['elements']['0']['attributes']['serverRefresh']) * 1000
    var lytslotlist = result2['elements']['0']['elements']['0']['elements']['0']['elements']

    //refresh layout
    refreshTimeout = setTimeout(function () {
        layoutolddate = result2['elements']['0']['attributes']['update']
        log.warn('Player info : Refresh')
        getxml()
    }, lytsvrrefresh)

    //first run
    if (layoutfirstRun) {
        log.warn('Player info : eCLESS booting up')
        layoutfirstRun = false
        getLayoutXML(result2)
    }

    //check if layout slot got update
    if (layoutnewupdate > layoutolddate) {
        if (typeof widgetStopAll === 'function') widgetStopAll()
        $('.main-slot').not(".mslot-table").remove()
        log.warn('Player info : Layout content updated')
        getLayoutXML(result2)
    }

    //check if table got update
    lytslotlist.forEach(function (slot, index) {
        var tableCheckLoop = setInterval(() => {
            if (slot['name'] == 'table') {
                var tablenewupdate = slot['attributes']['update']
                var slotitem = slot['elements']
                var slotid = slot['attributes']['id']
                //compare update server time with pc time
                if (tablenewupdate >= tableolddate) {
                    if (result2['elements']['0']['elements']['1']) {
                        var tableRecordList = result2['elements']['0']['elements']['1']['elements']
                        if (!tableRecordList[0]['elements']) {
                            return
                        }
                        log.warn('Player info : Table content updated')
                        pagerow = []
                        $('#slot-' + slotid).find('table').remove()
                        $('#slot-' + slotid).find('.clearfix').first().remove()
                        $('#pagination-' + slotid).remove()
                        $('#pagination').empty()
                        log.info('table have records')
                        tableFunc(slotitem, slotid, slot['attributes'])
                        tableRecordList.forEach(function (records, tindex) {
                            tableRecord(records['elements'], slotid, records['attributes'])
                        })
                        clearInterval(tableCheckLoop)

                    }
                }
            }
        }, 1000)
    })
}

//generate xml file from cless server
function getLayoutXML(result2) {
    //the previous layout's widget slots are about to be removed from the dom
    if (typeof widgetStopAll === 'function') widgetStopAll()
    //reset pagination table when playing loop
    if (isLoopLyt) {
        pagerow = []
        videoJSPlayer = []
    }
    //if layout cannot read go to offline page
    if (!result2) {
        remote.getCurrentWindow().focus()
        log.warn('layout xml : unable to read : ' + result2)
        location.href = 'offline.html'
    }
    var layoutproperties = result2['elements']['0']['attributes'] // properties and info of layouts
    var dsname = result2['elements']['0']['attributes']['ds']
    var layoutID = result2['elements']['0']['attributes']['id']
    var lytname = result2['elements']['0']['attributes']['layout']
    var lytresolution = result2['elements']['0']['elements']['0']['attributes']['resolution']
    var lytautoscale = result2['elements']['0']['elements']['0']['attributes']['autoscale']
    var lytbgcolor = result2['elements']['0']['elements']['0']['attributes']['bgcolor']
    var lytbgscretch = result2['elements']['0']['elements']['0']['attributes']['bgscretch']
    var lytbgimage = result2['elements']['0']['elements']['0']['attributes']['bgimage']
    var lytslotlist = result2['elements']['0']['elements']['0']['elements']['0']['elements']
    mediapath = result2['elements']['0']['attributes']['mediapath']
    lywidth = lytresolution.split('x')[0]
    lyheight = lytresolution.split('_')[0].split("x").pop()
    var isTableslot = result2['elements']['0']['elements']['1']['elements']

    //adjust window size
    if (lytautoscale == 'Y') {
        remote.getCurrentWindow().setBounds({
            y: 0,
            x: 0,
            width: screen.width,
            height: screen.height
        })
    } else {
        remote.getCurrentWindow().setBounds({
            y: 0,
            x: 0,
            width: parseInt(lywidth),
            height: parseInt(lyheight)
        })
    }

    //custom background
    // Check if #main exists (from loop transitions) - preserve it to maintain transition classes
    var mainExists = $('#main').length > 0;
    
    if (mainExists && isLoopLyt) {
        // In loop mode with existing #main, only clear contents and preserve element/classes
        log.info('Layout XML: Preserving #main element for loop transition');
        $('#main').empty(); // Clear contents but keep the element and classes
    } else {
        // First load or non-loop mode: remove and recreate #main
        $('body *').not('.no-network').remove();
        $('body').append('<div id="main"></div>');
    }
    
    // Apply or update #main styles
    $('#main').css({
        "background-color": "black",
    });
    $('#main').css({
        "background-color": lytbgcolor,
        "background-repeat": "no-repeat",
        "overflow": "hidden",
        "width": "100%",
        "height": "100%",
        "cursor": "none"
    });

    if (lytbgscretch == 'Y') {
        $('#main').css({
            "background-size": "cover"
        })
    } else {
        $('#main').css({
            "background-size": "auto"
        })
    }

    //check and then use background image if available
    if (lytbgimage != 'none') {
        var serverAdd = config.hostserver
        serverAdd = serverAdd.split('/')
        serverAdd = serverAdd[0] + '//' + serverAdd[2]
        $('#main').css({
            "background-image": 'url("' + serverAdd + mediapath + '/' + lytbgimage + '")'
        })
    } else {
        // Clear any previous background image when current layout has none
        // This prevents stale background images from persisting across loop layouts
        $('#main').css({
            "background-image": "none"
        })
    }

    if (lytslotlist && lytslotlist.length > 0) {
        //slots
        lytslotlist.forEach(function (slot, index) {
            var slotid = slot['attributes']['id']
            var slotbgColor = slot['attributes']['bgcolor']
            var slottop = slot['attributes']['top']
            var slotleft = slot['attributes']['left']
            var slotwidth = slot['attributes']['width']
            var slotheight = slot['attributes']['height']
            // Prefer the layout editor "layer". Widgets are overlays and must
            // sit above media/text/html even when layer defaults to 0.
            var slotlayer = parseInt(slot['attributes']['layer'], 10)
            if (isNaN(slotlayer)) slotlayer = index
            if (slot['name'] === 'widget') {
                slotlayer = (typeof widgetStackZIndex === 'function')
                    ? widgetStackZIndex(slot['attributes']['layer'])
                    : (10000 + (isNaN(parseInt(slot['attributes']['layer'], 10))
                        ? 0
                        : parseInt(slot['attributes']['layer'], 10)))
            }
            var slottransparent = slot['attributes']['transparent']
            var slotitem = slot['elements']

            //if slot name found
            if (isLoopLyt == false) {
                if (slot['attributes']['name']) {
                    var slotname = slot['attributes']['name']
                    var slottype = slot['name']
                    var slotlistobj = new Object()
                    slotlistobj.layoutid = layoutID
                    slotlistobj.layoutname = lytname
                    slotlistobj.slottype = slottype
                    slotlistobj.slotid = 'slot-' + slotid
                    slotlistobj.slotname = slotname
                    slotnameList.push(slotlistobj)
                }
            }

            var slotele = '<div id="slot-' + slotid + '" class="main-slot mslot-' + slot['name'] + '" ></div>'
            if (slot['attributes']['enabled'] == 'Y') {
                //render every slot to body
                $('#main').append(slotele)
                //customize slot
                if (lytautoscale == 'Y') {
                    var demoWidth = (slotwidth / lywidth * 100)
                    var demoHeight = (slotheight / lyheight * 100)
                    var demoTop = (slottop / lywidth * 100)
                    var demoLeft = (slotleft / lyheight * 100)
                    var windowsscreenx = $(document).width()
                    var windowsscreeny = $(document).height()
                    demoWidth = ((windowsscreenx / 100) * demoWidth)
                    demoHeight = ((windowsscreeny / 100) * demoHeight)
                    demoTop = ((windowsscreeny / 100) * demoTop)
                    demoLeft = ((windowsscreenx / 100) * demoLeft)

                    $('#slot-' + slotid).css({
                        "z-index": parseInt(slotlayer),
                        "position": "absolute",
                        "top": demoTop + "px",
                        "left": demoLeft + "px",
                        "width": demoWidth + "px",
                        "height": demoHeight + "px",
                        "cursor": "none"
                    })
                } else {
                    $('#slot-' + slotid).css({
                        "z-index": parseInt(slotlayer),
                        "position": "absolute",
                        "top": slottop + "px",
                        "left": slotleft + "px",
                        "width": slotwidth + "px",
                        "height": slotheight + "px",
                        "cursor": "none"
                    })
                }

                //if this not table then follow the background color
                if (slot['name'] != 'table') {
                    if (slottransparent == 'Y') {
                        $('#slot-' + slotid).css({
                            "background": 'none',
                        })
                    } else {
                        $('#slot-' + slotid).css({
                            "background": slotbgColor,
                        })
                    }
                }

                //customize text slot when available
                textCustomFunc(slot, slotid)
                //slot statements
                //media slot
                if (slot['name'] == 'media') {
                    mediaFunc(slotitem, slotid, mediapath)
                } //text slot
                else if (slot['name'] == 'text') {
                    textFunc(slotitem, slotid, index)
                } //ticker slot
                else if (slot['name'] == 'ticker') {
                    tickerFunc(slot, slotid)
                } //scroller slot
                else if (slot['name'] == 'scroller') {
                    scrollerFunc(slot, slotid)
                } //text fader slot
                else if (slot['name'] == 'fader') {
                    faderFunc(slot, slotid)
                } //date slot 
                else if (slot['name'] == 'date') {
                    dateFunc(slot, slotid)
                } //time slot 
                else if (slot['name'] == 'time') {
                    timeFunc(slot, slotid)
                } //datetime slot - Combined date and time
                else if (slot['name'] == 'datetime') {
                    datetimeFunc(slot, slotid)
                } //html slot
                else if (slot['name'] == 'html') {
                    htmlFunc(slotitem, slotid)
                } //widget slot
                else if (slot['name'] == 'widget') {
                    widgetFunc(slot, slotid)
                } //table slot
                else if (slot['name'] == 'table') {
                    // Store table slot config for silent data refresh on pagination loop
                    tableSlotRegistry[slot['attributes']['id']] = {
                        slotid: slotid
                    }
                    if (tablefirstrun) {
                        var tableRecordList = result2['elements']['0']['elements']['1']['elements']
                        if (!tableRecordList[0]['elements']) {
                            tableNorecords(slotitem, slotid, slot['attributes'])
                            return
                        }
                        tableFunc(slotitem, slotid, slot['attributes'])
                    }
                }

                //else if (slot['name'] == 'records') {
                //    tableRecord(slotitem, slotid)
                //}
            }
            //check if table record available
            //table record
            if (index === lytslotlist.length - 1) {
                if (result2['elements']['0']['elements']['1']) {
                    var tableRecordList = result2['elements']['0']['elements']['1']['elements']
                    if (tableRecordList && !tableRecordList[0]['elements']) return
                    if (tableRecordList) {
                        tableRecordList.forEach(function (records, tindex) {
                            console.log('[slot table record]', records)
                            tableRecord(records['elements'], slotid, records['attributes'])
                        })
                    }
                }
            }
        })
    }

    if (typeof NtuBusArrivalsPlayer !== 'undefined' && NtuBusArrivalsPlayer &&
        typeof NtuBusArrivalsPlayer.onLayoutRendered === 'function') {
        try {
            NtuBusArrivalsPlayer.onLayoutRendered(result2)
        } catch (e) {
            log.warn('NTU Bus Arrivals hook failed: ' + (e && e.message))
        }
    }
}


/**
 * Silently refresh table data from server when pagination loops back to first page.
 * Fetches latest XML, compares table update timestamp, and updates data rows if changed.
 * This preserves the table structure (header, styles) and only refreshes data rows.
 * Called automatically by pagination/line mode when looping back to the beginning.
 * @param {string} tableid - The table ID to refresh
 */
function silentTableDataRefresh(tableid) {
    // Guard: prevent concurrent refresh requests for the same table
    if (tableRefreshInProgress[tableid]) return

    var tableConfig = tableSlotRegistry[tableid]
    if (!tableConfig) {
        log.info('Silent table refresh: No config found for table ' + tableid)
        return
    }

    tableRefreshInProgress[tableid] = true
    log.info('Silent table refresh: Checking for updates on table ' + tableid)

    var serverAdd = config.hostserver
    var playerVersion = ''
    try { playerVersion = remote.app.getVersion() } catch (e) { playerVersion = '' }
    var urlServer = serverAdd + '/' + dsid + '/ds.xml' + (playerVersion ? ('?v=' + encodeURIComponent(playerVersion)) : '')
    if (config.corsproxy == 'Y') {
        urlServer = 'https://corsproxy.io/?url=' + encodeURIComponent(serverAdd + '/' + dsid + '/ds.xml' + (playerVersion ? ('?v=' + encodeURIComponent(playerVersion)) : ''))
    }

    $.ajax({
        url: urlServer,
        type: 'GET',
        timeout: 5000,
        // Same header the main poll in looplayout.js sends; table refresh is
        // also a layout request and must not overwrite a vue heartbeat with a
        // blank renderer.
        headers: { 'X-CLESS-Player-Renderer': 'legacy' },
        success: function (data) {
            try {
                if (typeof data === 'string' || !data) {
                    tableRefreshInProgress[tableid] = false
                    return
                }

                var xmlText = new XMLSerializer().serializeToString(data)
                var xml = '<?xml version="1.0" encoding="utf-8"?>' + xmlText
                var result2 = convert.xml2json(xml, { compact: false, spaces: 4, trim: false })
                result2 = JSON.parse(result2)

                // Update localStorage cache
                localStorage.setItem(dsid, JSON.stringify(result2))

                // Find the table slot in the new data
                var lytslotlist = result2['elements']['0']['elements']['0']['elements']['0']['elements']
                if (!lytslotlist) {
                    tableRefreshInProgress[tableid] = false
                    return
                }

                var tableSlot = null
                lytslotlist.forEach(function (slot) {
                    if (slot['name'] == 'table' && slot['attributes']['id'] == tableid) {
                        tableSlot = slot
                    }
                })

                if (!tableSlot) {
                    tableRefreshInProgress[tableid] = false
                    return
                }

                var tablenewupdate = tableSlot['attributes']['update']

                // Only refresh if data has actually changed (strictly newer timestamp)
                if (tablenewupdate > tableolddate) {
                    log.info('Silent table refresh: Table ' + tableid + ' has new data (update: ' + tablenewupdate + ' > ' + tableolddate + ')')

                    // Get new table records
                    if (!result2['elements']['0']['elements']['1']) {
                        tableRefreshInProgress[tableid] = false
                        return
                    }
                    var tableRecordList = result2['elements']['0']['elements']['1']['elements']
                    if (!tableRecordList || !tableRecordList[0] || !tableRecordList[0]['elements']) {
                        tableRefreshInProgress[tableid] = false
                        return
                    }

                    // Update stored timestamp
                    tableolddate = tablenewupdate

                    // Clear existing pagination interval
                    if (pageAutoInterval[tableid]) {
                        clearInterval(pageAutoInterval[tableid])
                        pageAutoInterval[tableid] = null
                    }

                    // Stop all cell animations for this table
                    if (typeof stopAllCellAnimations === 'function') {
                        stopAllCellAnimations(tableid)
                    }

                    // Remove existing tbody and colgroup only (keep table header and structure intact)
                    $('.slot-tbody-' + tableid).remove()
                    $('.slot-colgroup-' + tableid).remove()

                    // Re-render table records silently
                    tableRecordList.forEach(function (records, tindex) {
                        tableRecord(records['elements'], tableConfig.slotid, records['attributes'])
                    })

                    log.info('Silent table refresh: Table ' + tableid + ' data refreshed successfully')
                } else {
                    log.info('Silent table refresh: Table ' + tableid + ' data unchanged')
                }
            } catch (e) {
                log.warn('Silent table refresh error: ' + e.message)
            } finally {
                tableRefreshInProgress[tableid] = false
            }
        },
        error: function () {
            log.warn('Silent table refresh: Failed to fetch XML for table ' + tableid)
            tableRefreshInProgress[tableid] = false
        }
    })
}


// Convert hex to rgba. Delegates to the shared core so this renderer and the
// Vue renderer cannot produce different colours for the same layout. The
// output is byte-identical to the implementation this replaced, except that a
// malformed colour now yields black instead of throwing.
function hexToRgbA(hex, transparent) {
    return ClessCore.hexToRgbA(hex, transparent);
}