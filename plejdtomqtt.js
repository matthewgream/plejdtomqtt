#!/usr/bin/env node

// -----------------------------------------------------------------------------------------------------------------------------------------
// plejdtomqtt: a Plejd site to MQTT and back, through the site's Plejd gateway (GWY-01) and Plejd's cloud - no Bluetooth needed.
//
// The gateway relays the site's mesh over a cloud WebSocket (wss://ws-ie.api.plejd.cloud, as reverse-engineered from the Plejd app by
// github.com/8408323/ha-plejd). This logs in to the Plejd cloud with the app's account, reads the site (its lights and relays, rooms and
// scenes, by name), connects to the gateway, asks it for the state of every output, then follows every change:
//
//   <topic>/devices/<address>  retained, each output: {"address","name","room","type","dimmable","state":"on|off","level":0-100,"ts"}
//                              - every one at start and after a reconnect: a subscription gets the whole house, then its changes;
//                              and each refresh, asked of the gateway afresh and published changed or not (a light left alone says
//                              nothing for days)
//   <topic>/events             what was asked for: switch, level, scene and room commands (from the app, a schedule, or this bridge)
//   <topic>/site               retained: the site - its devices, rooms and scenes, by name; each scene with the outputs it
//                              sets (devices: [{address, state, level}])
//   <topic>/status             retained: online (connected to the gateway), offline - and afresh each refresh, its beat: a status
//                              said once, at the connection, is gone from a few days' archive
//   <topic>/request            commands to it, devices/rooms/scenes by address/index or name ("room/name" where a name repeats):
//                              {"device":38,"state":"on"} {"device":"Kontor/Lampa","level":30} {"room":"Kontor","state":"off"}
//                              {"scene":"Kitchen on"} {"site":"reload"} (the site read afresh now)
//
// A device's state comes from its own reports (and the gateway's snapshots), never from commands: a slider drag sends dozens of commands
// and the device reports once, where it settled. Its level is kept while it's off (what it comes back on at).
//
// Settings: a key=value config file (--config <file>, default plejdtomqtt.cfg), each also a --key value flag:
//   mqtt-server=mqtt://localhost mqtt-client=plejdtomqtt mqtt-topic=plejd
//   plejd-site=<the site's name in the app> plejd-username=<the app's login> plejd-password=<its password>
//   resync=900 (seconds between state snapshots, to catch anything missed) debug=false
//   refresh=43200 (seconds: every output afresh and the status, on the clock - UTC 00:00 and 12:00 - changed or not)
//   site-refresh=900 (seconds: the site read afresh from the cloud - renamed, added, reordered - and published if changed)
// -----------------------------------------------------------------------------------------------------------------------------------------

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const mqtt = require('mqtt');

const CONFIG_FILE_DEFAULT = 'plejdtomqtt.cfg';

const PLEJD_API = 'https://cloud.plejd.com/parse/';
const PLEJD_APP_ID = 'zHtVqXt8k4yFyk2QGmgp48D9xZr2G94xWYnF4dak'; // the Plejd app's (public) Parse application id
const PLEJD_GATEWAY = 'wss://ws-ie.api.plejd.cloud';

const CMD_ONOFF = 0x0097; // [state]
const CMD_LEVEL = 0x0098; // command [state, level, level]; a device's report [state, level lo, level hi, ...]
const CMD_READ = 0x00c8; // the app reading a device (types 0x02 request, 0x03 reply): not a change
const CMD_SCENE = 0x0021; // [scene index], to address 0
const TYPE_DONT_RESPOND = 0x10; // as the app sends its commands
const PACKET_LENGTH = 23; // the gateway's packet: [type, command lo, command hi, length, data...]

const PING_INTERVAL = 60 * 1000;
const PONG_TIMEOUT = 10 * 1000;
const RECONNECT_MIN = 5 * 1000;
const RECONNECT_MAX = 300 * 1000;
const LEVEL_SETTLE = 1500; // a level command's event once the slider has been still this long

// -----------------------------------------------------------------------------------------------------------------------------------------
// -----------------------------------------------------------------------------------------------------------------------------------------

function configLoad(argv) {
    const flags = {};
    for (let i = 2; i < argv.length; i++)
        if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    const file = flags.config || CONFIG_FILE_DEFAULT;
    const config = {};
    try {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
            const text = line.trim();
            const equals = text.indexOf('=');
            if (text && !text.startsWith('#') && equals > 0) config[text.slice(0, equals).trim()] = text.slice(equals + 1).trim();
        }
    } catch (e) {
        console.error(`config: could not load '${file}': ${e.message}`);
    }
    delete flags.config;
    Object.assign(config, flags);
    console.log(
        `config: file='${file}', ` +
            Object.entries(config)
                .map(([k, v]) => `${k}='${/password/.test(k) ? '***' : v}'`)
                .join(', ')
    );
    return config;
}

const config = configLoad(process.argv);
const MQTT_SERVER = config['mqtt-server'] || 'mqtt://localhost';
const MQTT_CLIENT = config['mqtt-client'] || 'plejdtomqtt';
const TOPIC = config['mqtt-topic'] || 'plejd';
const SITE_NAME = config['plejd-site'];
const USERNAME = config['plejd-username'];
const PASSWORD = config['plejd-password'];
const RESYNC = Math.max(Number(config.resync) || 900, 60) * 1000;
const REFRESH = Math.max(Number(config.refresh) || 43200, 60);
const SITE_REFRESH = Math.max(Number(config['site-refresh']) || 900, 60); // the site read afresh (names, scenes, their order): this often
const DEBUG = config.debug === 'true' || config.debug === '1';

if (!SITE_NAME || !USERNAME || !PASSWORD) {
    console.error('config: plejd-site, plejd-username and plejd-password are needed');
    process.exit(1);
}

const now = () => Math.floor(Date.now() / 1000);
const percent = (level8) => Math.round((level8 * 100) / 255);
const hex = (n) => '0x' + n.toString(16).padStart(4, '0');

// -----------------------------------------------------------------------------------------------------------------------------------------
// the site, from the Plejd cloud: its outputs (by mesh address), rooms (group addresses) and scenes (indexes), by name
// -----------------------------------------------------------------------------------------------------------------------------------------

async function cloud(fn, body, token) {
    const headers = { 'X-Parse-Application-Id': PLEJD_APP_ID, 'Content-Type': 'application/json' };
    if (token) headers['X-Parse-Session-Token'] = token;
    const response = await fetch(PLEJD_API + fn, { method: 'POST', headers, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`${fn}: HTTP ${response.status}${response.status === 400 || response.status === 401 ? ' (the login?)' : ''}`);
    return response.json();
}

async function siteLoad() {
    const login = await cloud('login', { username: USERNAME, password: PASSWORD });
    if (!login.sessionToken) throw new Error('login: no session token');
    const list = await cloud('functions/getSiteList', {}, login.sessionToken);
    const entry = (list.result || []).find((x) => x.site && x.site.title === SITE_NAME);
    if (!entry) throw new Error(`no site named '${SITE_NAME}' (there's: ${(list.result || []).map((x) => x.site && x.site.title).join(', ')})`);
    const details = await cloud('functions/getSiteById', { siteId: entry.site.siteId }, login.sessionToken);
    const site = (details.result || [])[0];
    if (!site) throw new Error('getSiteById: no site');
    return { token: login.sessionToken, site: siteModel(site) };
}

function siteModel(site) {
    const roomsById = {};
    for (const r of site.rooms || []) roomsById[r.roomId] = { name: r.title, address: (site.roomAddress || {})[r.roomId] };
    const devices = {};
    for (const d of site.devices || []) {
        const settings = (site.outputSettings || []).find((o) => o.deviceParseId === d.objectId);
        if (!settings) continue; // an input alone (a button): no state of its own
        const address = ((site.outputAddress || {})[d.deviceId] || {})[settings.output];
        if (address === undefined) continue;
        const type = (d.outputType || 'light').toLowerCase();
        devices[address] = {
            address: Number(address),
            name: d.title || `output ${address}`,
            room: roomsById[d.roomId] ? roomsById[d.roomId].name : null,
            type,
            // traits: a bit field - 0x2 dimmable (11 a dimmer, 9 switched: a non-dim light or a relay, 8 nothing connected); else the dim curve
            dimmable: typeof d.traits === 'number' ? (d.traits & 0x2) !== 0 : !['NonDimmable', 'RelayNormal'].includes(settings.dimCurve),
        };
    }
    const rooms = {};
    for (const r of Object.values(roomsById)) if (r.address !== undefined) rooms[r.address] = { address: Number(r.address), name: r.name };
    // each scene's steps: the outputs it sets, by mesh address (the device, and its output on it), and to what
    const outputOf = (deviceId, output) => ((site.outputAddress || {})[deviceId] || {})[output ?? 0];
    const steps = {};
    for (const step of site.sceneSteps || []) {
        const address = outputOf(step.deviceId, step.output);
        if (address === undefined || !devices[address]) continue;
        const on = typeof step.state === 'string' ? step.state.toLowerCase() === 'on' : Boolean(step.state);
        const level = typeof step.value === 'number' ? percent(step.value) : undefined;
        (steps[step.sceneId] = steps[step.sceneId] || []).push({ address: Number(address), state: on ? 'on' : 'off', ...(on && level !== undefined && devices[address].dimmable ? { level } : {}) });
    }
    if ((site.sceneSteps || []).length && !Object.keys(steps).length) console.warn(`plejd: scene steps not understood (a step: ${Object.keys(site.sceneSteps[0]).join(', ')})`);
    // the scenes in the cloud's order (as they were made: the app's own order is kept on the phone, not in the site)
    const scenes = {};
    const order = [];
    for (const s of site.scenes || []) {
        const index = (site.sceneIndex || {})[s.sceneId];
        if (index === undefined) continue;
        scenes[index] = { index: Number(index), name: s.title, devices: steps[s.sceneId] || [] };
        order.push(Number(index));
    }
    return { name: site.site.title, id: site.site.siteId, gateway: (site.gateways || [])[0], devices, rooms, scenes, order };
}

// a device, room or scene by its address/index or its name (case aside); "room/name" for a name that repeats
function find(table, what, kind) {
    if (typeof what === 'number' || /^\d+$/.test(String(what))) {
        const found = table[Number(what)];
        return found ? { found } : { error: `no ${kind} ${what}` };
    }
    const text = String(what).toLowerCase();
    let matches = Object.values(table).filter((x) => (x.name || '').toLowerCase() === text);
    if (matches.length === 0 && text.includes('/')) {
        const [room, name] = [text.slice(0, text.indexOf('/')), text.slice(text.indexOf('/') + 1)];
        matches = Object.values(table).filter((x) => (x.name || '').toLowerCase() === name && (x.room || '').toLowerCase() === room);
    }
    if (matches.length === 1) return { found: matches[0] };
    if (matches.length === 0) return { error: `no ${kind} named '${what}'` };
    return {
        error: `${matches.length} ${kind}s named '${what}' (${matches.map((x) => `${x.room}/${x.name} [${x.address}]`).join(', ')}): use "room/name" or the address`,
    };
}

// -----------------------------------------------------------------------------------------------------------------------------------------
// MQTT
// -----------------------------------------------------------------------------------------------------------------------------------------

let site = null; // from siteLoad()
const states = {}; // address -> { on, level (0-255) }
let gatewayOnline = false;

const client = mqtt.connect(MQTT_SERVER, {
    clientId: `${MQTT_CLIENT}-${crypto.randomBytes(3).toString('hex')}`,
    will: { topic: `${TOPIC}/status`, payload: 'offline', retain: true },
    reconnectPeriod: 5000,
});
client.on('connect', () => {
    console.log(`mqtt: connected to ${MQTT_SERVER}, publishing ${TOPIC}/#, requests on ${TOPIC}/request`);
    client.subscribe(`${TOPIC}/request`);
    client.publish(`${TOPIC}/status`, gatewayOnline ? 'online' : 'offline', { retain: true });
});
client.on('error', (e) => console.error(`mqtt: ${e.message}`));
client.on('message', (topic, message) => {
    if (topic === `${TOPIC}/request`) request(message.toString());
});

function publish(subtopic, object, retain = false) {
    client.publish(`${TOPIC}/${subtopic}`, typeof object === 'string' ? object : JSON.stringify(object), { retain });
}

function statusSet(online) {
    gatewayOnline = online;
    publish('status', online ? 'online' : 'offline', true);
}

function sitePublish() {
    publish(
        'site',
        { name: site.name, devices: Object.values(site.devices), rooms: Object.values(site.rooms), scenes: site.order.map((i) => site.scenes[i]), ts: now() },
        true
    );
}

function deviceUpdate(address, on, level, force) {
    const before = states[address];
    if (!force && before && before.on === on && before.level === level) return;
    states[address] = { on, level };
    const device = site.devices[address] || { address: Number(address), name: null, room: null, type: null, dimmable: null };
    publish(`devices/${address}`, { ...device, state: on ? 'on' : 'off', level: percent(level), ts: now() }, true);
    if (DEBUG && before) console.log(`state: ${device.name} [${address}] ${on ? 'on' : 'off'} ${percent(level)}%`);
}

function event(object) {
    publish('events', { ...object, ts: now() });
    if (DEBUG) console.log(`event: ${JSON.stringify(object)}`);
}

function target(address) {
    if (site.devices[address]) return { device: site.devices[address].name, room: site.devices[address].room, address };
    if (site.rooms[address]) return { room: site.rooms[address].name, address };
    return { address };
}

// -----------------------------------------------------------------------------------------------------------------------------------------
// the gateway
// -----------------------------------------------------------------------------------------------------------------------------------------

let ws = null;
let reconnectDelay = RECONNECT_MIN;
let reconnectTimer = null;
let pingTimer = null;
let resyncTimer = null;
let pong = true;
let snapshotForce = false; // the first snapshot after a (re)connect, or a refresh, republishes every device
let refreshTimer = null;
const levelTimers = {}; // a slider's commands settling, by address

const b64 = (object) => Buffer.from(JSON.stringify(object)).toString('base64');
function send(message) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(message));
    return true;
}
const control = (inner) => send({ op: 'publish', topic: ['control.in'], data: b64(inner) });

// this client's id, as the app's installation id: stable for this host and site, and a well-formed (version 4) UUID - the gateway
// refuses one that isn't
function installationId() {
    const h = crypto.createHash('sha256').update(`plejdtomqtt:${os.hostname()}:${site.id}`).digest('hex');
    const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function connect() {
    reconnectTimer = null;
    let token;
    try {
        const loaded = await siteLoad();
        token = loaded.token;
        site = loaded.site;
    } catch (e) {
        console.error(`plejd: the cloud: ${e.message}`);
        return reconnectLater();
    }
    if (!site.gateway || !site.gateway.resourceSetId) {
        console.error(`plejd: site '${site.name}' has no gateway: nothing to connect to`);
        return reconnectLater();
    }
    sitePublish();
    ws = new WebSocket(PLEJD_GATEWAY, {
        headers: {
            'Client-Type': 'app',
            Authorization: `Bearer ${token}`,
            'Site-ID': site.id,
            'Resource-Set-ID': site.gateway.resourceSetId,
            'Client-ID': installationId(),
        },
    });
    const socket = ws;
    socket.onopen = () => {
        console.log(
            `plejd: connected to site '${site.name}' via gateway '${site.gateway.title || site.gateway.deviceId}' (${Object.keys(site.devices).length} devices, ${Object.keys(site.rooms).length} rooms, ${Object.keys(site.scenes).length} scenes)`
        );
        reconnectDelay = RECONNECT_MIN;
        send({ op: 'subscribe', topic: ['control.out'] });
        send({ op: 'subscribe', topic: ['mesh.out'] });
        snapshotForce = true;
        control({ controlType: 'MeshStateRequest' });
        statusSet(true);
        pong = true;
        pingTimer = setInterval(() => {
            if (!pong) {
                console.error('plejd: no pong from the gateway, reconnecting');
                return socket.close();
            }
            pong = false;
            control({ controlType: 'Ping' });
            setTimeout(() => !pong && socket === ws && socket.close(), PONG_TIMEOUT);
        }, PING_INTERVAL);
        resyncTimer = setInterval(() => control({ controlType: 'MeshStateRequest' }), RESYNC);
    };
    socket.onmessage = (message) => frame(String(message.data));
    socket.onerror = (e) => console.error(`plejd: gateway connection: ${e.message || e.type}`);
    socket.onclose = (e) => {
        if (socket !== ws) return;
        clearInterval(pingTimer);
        clearInterval(resyncTimer);
        ws = null;
        statusSet(false);
        console.error(`plejd: gateway connection closed (${e.code}${e.reason ? ' ' + e.reason : ''})`);
        reconnectLater();
    };
}

// the site read afresh (renamed, added, reordered in the app): published if it's changed; the gateway connection is left as it is
let siteTimer = null;
const siteKey = (s) => JSON.stringify([s.devices, s.rooms, s.order.map((i) => s.scenes[i])]);
async function siteReload(why) {
    if (!site) return;
    let loaded;
    try {
        loaded = await siteLoad();
    } catch (e) {
        return console.error(`plejd: the site afresh (${why}): the cloud: ${e.message}`);
    }
    if (siteKey(loaded.site) === siteKey(site)) return DEBUG && console.log(`plejd: the site afresh (${why}): unchanged`);
    const before = new Set(site.order.map((i) => site.scenes[i].name));
    const scenes = loaded.site.order.map((i) => loaded.site.scenes[i].name);
    site = { ...loaded.site, gateway: site.gateway };
    sitePublish();
    console.log(`plejd: the site afresh (${why}): changed; scenes new or renamed: ${scenes.filter((n) => !before.has(n)).join(', ') || 'none'}`);
}
function siteLater() {
    siteTimer = setTimeout(() => siteReload('every ' + SITE_REFRESH + 's').finally(siteLater), SITE_REFRESH * 1000);
}

// on the clock: every output asked for afresh, and published changed or not; and the status said again, as it is (its beat)
function refreshLater() {
    const next = (Math.floor(now() / REFRESH) + 1) * REFRESH;
    refreshTimer = setTimeout(
        () => {
            if (ws && ws.readyState === WebSocket.OPEN) {
                snapshotForce = true;
                control({ controlType: 'MeshStateRequest' });
            }
            statusSet(gatewayOnline);
            refreshLater();
        },
        Math.max(1000, next * 1000 - Date.now())
    );
}

function reconnectLater() {
    if (stopping || reconnectTimer) return;
    console.log(`plejd: reconnecting in ${reconnectDelay / 1000}s`);
    reconnectTimer = setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX);
}

function frame(text) {
    let outer, inner;
    try {
        outer = JSON.parse(text);
        if (typeof outer.data !== 'string') return DEBUG && console.log(`gateway: ${text.slice(0, 200)}`);
        inner = JSON.parse(Buffer.from(outer.data, 'base64').toString());
    } catch {
        return DEBUG && console.log(`gateway: unreadable frame: ${text.slice(0, 200)}`);
    }
    if (inner.controlType === 'MeshStateReply') return snapshot(inner);
    if (inner.controlType === 'Pong') return (pong = true);
    if (inner.controlType) return DEBUG && console.log(`gateway: control ${inner.controlType}`);
    if (typeof inner.raw === 'string' && inner.index !== undefined) return push(outer, Buffer.from(inner.raw, 'base64'), Number(inner.index));
}

// the gateway's snapshot: every output's "state,level" (level 16-bit)
function snapshot(reply) {
    let count = 0;
    for (const [key, value] of Object.entries(reply)) {
        if (key === 'controlType') continue;
        const [state, level] = String(value).split(',');
        if (!/^\d+$/.test(key) || (state !== '0' && state !== '1') || !/^\d+$/.test(level || '')) continue;
        deviceUpdate(Number(key), state === '1', Math.min(Number(level), 0xffff) >> 8, snapshotForce);
        count++;
    }
    if (snapshotForce) console.log(`plejd: state of ${count} outputs published`);
    snapshotForce = false;
}

// a mesh message: a device's report (op 'update') - its state; or a command relayed (op 'published') - an event
function push(outer, packet, address) {
    if (packet.length !== PACKET_LENGTH) return;
    const type = packet[0];
    const command = packet[1] | (packet[2] << 8);
    const data = packet.subarray(4, 4 + Math.min(packet[3], PACKET_LENGTH - 4));
    const source = outer.publisher === true ? 'bridge' : 'other';
    if (DEBUG) console.log(`gateway: ${outer.op} [${address}] ${hex(command)} type 0x${type.toString(16)} data ${data.toString('hex')}`);
    if (command === CMD_READ) return;
    if (command === CMD_LEVEL && outer.op === 'update' && data.length >= 3) return deviceUpdate(address, data[0] !== 0, data[2]);
    if (outer.op === 'update') return event({ type: 'report', ...target(address), command: hex(command), data: data.toString('hex') }); // not seen yet: a button?
    if (command === CMD_ONOFF && data.length >= 1) return event({ type: 'switch', ...target(address), state: data[0] ? 'on' : 'off', source });
    if (command === CMD_SCENE && data.length >= 1) {
        const scene = site.scenes[data[0]];
        return event({ type: 'scene', scene: scene ? scene.name : null, index: data[0], source });
    }
    if (command === CMD_LEVEL && data.length >= 3) {
        clearTimeout(levelTimers[address]);
        levelTimers[address] = setTimeout(() => {
            delete levelTimers[address];
            event({ type: 'level', ...target(address), state: data[0] ? 'on' : 'off', level: percent(data[2]), source });
        }, LEVEL_SETTLE);
        return;
    }
    event({ type: 'command', ...target(address), command: hex(command), data: data.toString('hex'), source });
}

// -----------------------------------------------------------------------------------------------------------------------------------------
// requests: {"device"|"room": address or name, "state": "on"|"off", "level": 0-100} or {"scene": index or name}
// -----------------------------------------------------------------------------------------------------------------------------------------

function meshPublish(address, command, data) {
    const packet = Buffer.alloc(PACKET_LENGTH);
    packet[0] = TYPE_DONT_RESPOND;
    packet[1] = command & 0xff;
    packet[2] = (command >> 8) & 0xff;
    packet[3] = data.length;
    Buffer.from(data).copy(packet, 4);
    return send({ op: 'publish', ack: true, topic: ['mesh.in'], data: b64({ raw: packet.toString('base64'), index: address }) });
}

function request(text) {
    const refuse = (error) => {
        console.error(`request: ${error}: ${text.slice(0, 200)}`);
        event({ type: 'request', ok: false, error, request: text.slice(0, 200) });
    };
    if (!site) return refuse('not connected to the site yet');
    let r;
    try {
        r = JSON.parse(text);
    } catch {
        return refuse('not JSON');
    }
    if (r === null || typeof r !== 'object') return refuse('not a JSON object');
    if (r.site !== undefined) {
        if (r.site !== 'reload') return refuse('"site": "reload"');
        console.log('request: the site afresh');
        return siteReload('asked');
    }
    if (r.scene !== undefined) {
        const { found, error } = find(site.scenes, r.scene, 'scene');
        if (error) return refuse(error);
        if (!meshPublish(0, CMD_SCENE, [found.index])) return refuse('not connected to the gateway');
        return console.log(`request: scene '${found.name}'`);
    }
    const { found, error } = r.device !== undefined ? find(site.devices, r.device, 'device') : r.room !== undefined ? find(site.rooms, r.room, 'room') : {};
    if (error) return refuse(error);
    if (!found) return refuse('needs "device", "room" or "scene"');
    const level = r.level !== undefined ? Number(r.level) : undefined;
    if (level !== undefined && !(level >= 0 && level <= 100)) return refuse('"level" is 0-100');
    const state = r.state !== undefined ? String(r.state).toLowerCase() : level !== undefined ? 'on' : undefined;
    if (state !== 'on' && state !== 'off') return refuse('"state" is "on" or "off"');
    let ok;
    if (state === 'off' || level === 0) ok = meshPublish(found.address, CMD_ONOFF, [0]);
    else if (level !== undefined && found.dimmable !== false) {
        const level8 = Math.max(1, Math.round((level * 255) / 100));
        ok = meshPublish(found.address, CMD_LEVEL, [1, level8, level8]);
    } else ok = meshPublish(found.address, CMD_ONOFF, [1]);
    if (!ok) return refuse('not connected to the gateway');
    console.log(
        `request: ${found.room && r.device !== undefined ? found.room + '/' : ''}${found.name} [${found.address}] ${state}${level !== undefined && state === 'on' ? ' ' + level + '%' : ''}`
    );
}

// -----------------------------------------------------------------------------------------------------------------------------------------
// -----------------------------------------------------------------------------------------------------------------------------------------

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'])
    process.on(signal, () => {
        if (stopping) return;
        stopping = true;
        console.log('stopping');
        clearTimeout(reconnectTimer);
        clearTimeout(refreshTimer);
        clearTimeout(siteTimer);
        if (ws) ws.close();
        client.publish(`${TOPIC}/status`, 'offline', { retain: true }, () => client.end(false, () => process.exit(0)));
        setTimeout(() => process.exit(0), 3000);
    });

console.log(`plejdtomqtt: site '${SITE_NAME}' via its gateway, to ${MQTT_SERVER} ${TOPIC}/#, refreshed every ${REFRESH}s`);
connect();
refreshLater();
siteLater();

// -----------------------------------------------------------------------------------------------------------------------------------------
// -----------------------------------------------------------------------------------------------------------------------------------------
