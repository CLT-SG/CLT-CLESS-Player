# NTU Bus Arrivals (CLESS-Player)

Displays NTU shuttle arrival text in existing Text / ticker / fader / scroller slots.

## Data flow

CLESS-Server collects Omnibus data and renders templates. The Player polls:

```http
GET {hostserver}/api/ntu-bus-arrivals/player/layout/{layout_id}/
```

`hostserver` must include the Server `URL_PREFIX` (for example `https://cless5.closed-loop.biz/demo`). The player joins that base with `/api/ntu-bus-arrivals/...` — it does not strip the path down to the host origin.

and applies `slots[].rendered_text` through `updateTextSlotContent()` without reloading the layout.

The Player never runs the `ntu` CLI and never contacts NTU upstream services.

## Layout config

Published layouts may include:

```json
{
  "ntu_bus_arrivals": {
    "enabled": true,
    "layout_id": "12",
    "stop_code": "Hall 6",
    "refresh_interval_seconds": 30,
    "slots": [
      {
        "slot_id": "45",
        "slot_name": "BusBoard",
        "data_source": "ntu_bus_arrivals"
      }
    ]
  }
}
```

`NtuBusArrivalsPlayer.onLayoutRendered()` is invoked at the end of `getLayoutXML()`.

If the published layout has no embedded `ntu_bus_arrivals` block, the player asks:

```http
GET {hostserver}/api/ntu-bus-arrivals/player/layout/{layout_id}/config/
```

Templates like `{{ next_arrival }}` belong on the Server layout assignment form, not in the layout editor text content. Layout text is only a static placeholder until the player overwrites it with `rendered_text`.

## Offline / stale

- Last successful payload is stored in `localStorage` under `ntu-bus-arrivals-<layout_id>`
- While disconnected, the last snapshot remains on screen with stale/offline messaging
- Polling resumes automatically when the server responds again
- Failures are isolated and must not interrupt media, widgets, or the layout loop

## Control Panel

- `POST /api/ntu-bus-arrivals/status` — renderer status relay
- `GET /api/ntu-bus-arrivals/health` — module health for operators
