# plejdtomqtt

A [Plejd](https://www.plejd.com) site to MQTT and back, through the site's Plejd gateway (GWY-01) and Plejd's cloud — no
Bluetooth needed. Every light and relay's state, retained, so a subscription gets the whole house at once and then its changes;
what was asked for (switches, levels, scenes, rooms), from the app, a schedule or here; and commands to switch devices and rooms
and trigger scenes.

One of a small family of single-purpose *tomqtt bridges (p1metertomqtt, evoaira100sg3tomqtt, gqgmctomqtt, rtsptomqtt, ...) that
share a config convention.

## How it works

The gateway relays the site's Bluetooth mesh over a cloud WebSocket (`wss://ws-ie.api.plejd.cloud`), as reverse-engineered from the
Plejd app by [8408323/ha-plejd](https://github.com/8408323/ha-plejd). This:

1. logs in to the Plejd cloud with the app's account and reads the site: its outputs (by mesh address), rooms (group addresses) and
   scenes (indexes), by name;
2. connects to the gateway, and asks it for the state (on/off and level) of every output — so it has the whole house at once,
   without waiting for anything to change;
3. follows every change: each device reports its state after a change (the truth: a slider drag sends dozens of commands, the
   device reports once, where it settled), and the commands themselves are relayed too (who asked for what);
4. asks for the state again every `resync` seconds, to catch anything missed; reconnects (with a fresh login) when the connection
   goes, and pings the gateway each minute to notice a dead one;
5. every `refresh` seconds, on the clock (by default 00:00 and 12:00 UTC), publishes every output's state changed or not, and says
   its status again (its beat): a light left alone says nothing for days, so an absence then means something.

Needs a site with a gateway. Not affiliated with Plejd; their cloud may change.

## MQTT

| topic | retained | |
|---|---|---|
| `plejd/devices/<address>` | yes | each output's state: `{"address":38,"name":"Belysning tak","room":"Kontor","type":"light","dimmable":true,"state":"on","level":100,"ts":…}` |
| `plejd/events` | no | what was asked for — see below |
| `plejd/site` | yes | the site: `{"name", "devices":[…], "rooms":[{"address","name"}], "scenes":[{"index","name"}], "ts"}` |
| `plejd/status` | yes | `online` (connected to the gateway) or `offline`; again each `refresh` |
| `plejd/request` | — | commands to it — see below |

Devices are by mesh address because names repeat (a "Belysning tak" in every room). `level` is 0–100 and is kept while a device is
off: it's what it comes back on at. `type` is the load set in the app (`light`, `relay`); `dimmable` is the device's capability.
All the devices are published at start and after a reconnect; after that, a device is published when it changes.

Events:

```
{"type":"switch","device":"Belysning tak","room":"Kontor","address":38,"state":"on","source":"other","ts":…}
{"type":"level","device":"Lampa","room":"Kontor","address":130,"state":"on","level":30,"source":"bridge","ts":…}
{"type":"switch","room":"Kontor","address":37,"state":"off","source":"other","ts":…}       a whole room
{"type":"scene","scene":"Kitchen on","index":7,"source":"other","ts":…}
{"type":"request","ok":false,"error":"…","request":"…","ts":…}                         a request refused
```

`source` is `bridge` for a command from here, `other` for the app, a schedule, or anything else. A level is one event, once the
slider has been still for a moment. A message the bridge doesn't know yet (a button, say) is an event of type `report` or
`command`, with its raw command and data.

Requests — devices and rooms by address or name, scenes by index or name; where a device name repeats, `"room/name"`:

```
mosquitto_pub -t plejd/request -m '{"device":38,"state":"on"}'
mosquitto_pub -t plejd/request -m '{"device":"Kontor/Belysning tak","state":"off"}'
mosquitto_pub -t plejd/request -m '{"device":"Kontor/Lampa","level":30}'
mosquitto_pub -t plejd/request -m '{"room":"Kontor","state":"off"}'
mosquitto_pub -t plejd/request -m '{"scene":"Kitchen on"}'
```

The result shows on `plejd/devices/…` as the devices report it. A `level` on a device that isn't dimmable just switches it on.

## Build and install

Node 22 or newer (fetch and WebSocket are built in) and npm; the one dependency is `mqtt`.

    make                    # npm ci
    make test               # run against the local .cfg, with debug
    make lint               # node --check
    make format             # prettier

**Host-specific config convention:** the Makefile installs `plejdtomqtt.<hostname>.cfg` if it exists, otherwise the generic
`plejdtomqtt.cfg`. A host config holds the Plejd account, so it's in `.gitignore` and installed root-only.

    make install            # config  -> /etc/default/plejdtomqtt (mode 600)
                            # unit    -> plejdtomqtt.service (enabled, restarted), running from this directory
    make restart

## Configuration

A `key=value` config file (`--config <file>`, default `plejdtomqtt.cfg`); each key is also a `--key value` flag.

| key | default | |
|---|---|---|
| `mqtt-server` | `mqtt://localhost` | broker URL |
| `mqtt-client` | `plejdtomqtt` | client id (prefix) |
| `mqtt-topic` | `plejd` | the topics' prefix |
| `plejd-site` | | the site's name, as in the Plejd app |
| `plejd-username` | | the Plejd app's login |
| `plejd-password` | | its password |
| `resync` | `900` | seconds between state snapshots |
| `refresh` | `43200` | seconds between snapshots published changed or not, and the status said again (on the clock; min 60) |
| `debug` | `false` | log every message from the gateway, and every change |

## License

CC BY-NC-SA 4.0 — see [LICENSE](LICENSE).
