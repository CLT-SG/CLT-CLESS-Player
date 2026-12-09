# Widget Slots

Widgets are configured on the CLESS server and published at their own URL
(`/demo/widget/<id>/preview`). The player does not know what a weather widget or a
KPI card is: it hosts the published page in a `<webview>`, rotates the widgets of a
slot, honours the slot schedule, keeps a copy of the data for offline use and reports
metrics back to the server. A new widget type therefore needs a server change only.

## Layout XML

Widget slots arrive as `<widget>` elements inside `<Configuration><display><slots>`,
next to `media`, `text`, `html` and `table` slots, so `layoutxml.js` handles them in the
same loop:

```xml
<widget id="7" name="Corner" top="0" left="0" width="480" height="320" layer="2"
        rotation="0" enabled="Y" transparent="Y" bgcolor="#000000" interactive="N"
        scheduled="Y" active="Y" days="0,1,2,3,4" starttime="09:00" endtime="17:00"
        contract="1" layout="4">
  <item id="12" widget="3" name="Lobby Weather" type="live-weather" renderer="weather"
        duration="60" enabled="Y" refresh="600" transport="polling" cache="900"
        offline="Y" path="/demo/widget/3/preview" data_path="/demo/widget/3/data"
        data="http://server:8000/demo/widget/3/data"
        stream="http://server:8000/demo/widget/3/stream"
        url="http://server:8000/demo/widget/3/preview"/>
</widget>
```

`src/assets/js/slot-widget.js` implements a modular `WidgetSlotInstance` lifecycle
and exposes `widgetFunc(slot, slotid)` for `layoutxml.js`.

## Behaviour

| Concern | Implementation |
| --- | --- |
| Rendering | one `<webview partition="persist:widgets">` per slot on Electron; Capacitor/mobile uses an `<iframe>`. The first item URL is set at creation time (same pattern as HTML slots) |
| URL resolution | relative `path` / `data_path` are preferred; absolute URLs are rewritten to `config.hostserver` so preview-host mismatches cannot blank the slot |
| Rotation | `setTimeout` per item using its `duration`; a single-item slot never swaps |
| Scheduling | `active` from the server is a hint only — the player re-evaluates `days` / `starttime` / `endtime` (also accepting legacy `timestart` / `timeend`) every 20 s. Windows crossing midnight (`22:00 → 06:00`) are supported |
| Data refresh | the published page refreshes itself (polling, SSE, WebSocket or MQTT). The player mirrors `data` into `localStorage` for offline fallback and latency metrics, without overlapping requests |
| Offline | if the widget page cannot be loaded, the player shows the widget name plus the last cached payload and retries with exponential backoff (5 s → 2 min) |
| Analytics | `view`, `render`, `refresh_ok` / `refresh_fail` and `error` events are batched to `/widget/event/` every 30 s with player metrics every 60 s |
| Diagnostics | `widgetDiagnostics(slotId)` / `widgetAllDiagnostics()` expose phase, widget id/type, last render, last error |
| Isolation | a failed widget never stops other slots; `widgetStopAll()` destroys timers and clears views on layout change |
| Rotation angle | the slot `rotation` attribute is applied as a CSS transform on the container |

## Keeping the display alive

* A widget page that crashes is reloaded rather than left blank (`crashed` and
  `did-fail-load` both fall back and retry).
* A layout change stops every widget slot (`widgetStopAll()`) before the DOM is
  rebuilt, so no timer of a removed slot keeps firing.
* `errorCode -3` (aborted) is ignored, because that is what a rotation swap produces.

## Cloudflare / cookie sessions

Widget `<webview>` elements use the **default Electron session** (same as HTML
slots). Do not put widgets in a separate `partition=` — a distinct partition
does not inherit `cf_clearance` / auth cookies, so Cloudflare-protected hosts
show a blank challenge page instead of the widget.

Analytics POSTs to `/<prefix>/widget/event/` from the player shell. A GET to
that URL is only a health probe and must not be treated as a widget failure.

## Integration test plan

1. Publish a layout from CLESS-Server that contains several widget slots (mixed types + two instances of the same type).
2. Confirm `ds.xml` items include `path` / `data_path` and that the player rewrites them to `config.hostserver`.
3. Boot Electron player: each slot shows the published widget page; `widgetAllDiagnostics()` reports `phase: ready`.
4. Boot Capacitor/mobile build: the same layout uses iframes and still fills the slots.
5. Rotate a multi-item slot and confirm only one view is active; no duplicate timers after `widgetStopAll()`.
6. Force a bad URL / offline network: the slot shows the offline fallback and retries without blanking other slots.
7. Switch to another layout in a loop and back: previous widget webviews/iframes are destroyed.

## Tests

```bash
npm test
```

`test/slot-widget.test.js` covers item parsing, host rewriting, schedules (weekday sets,
daily windows, overnight windows, date ranges, legacy `timestart`/`timeend`), contract
fields, multi-instance configuration, and offline fallback formatting.
