'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const roomClientSource = fs.readFileSync(path.join(__dirname, '../public/js/RoomClient.js'), 'utf8');
const Peer = require('../app/src/Peer');

function loadRoomClient(extraGlobals = {}) {
    return vm.runInNewContext(`${roomClientSource}\nRoomClient;`, {
        console: { log() {}, warn() {}, error() {} },
        handleAspectRatio() {},
        ...extraGlobals,
    });
}

describe('Long-call stability, transport recovery, and security hardening', () => {
    it('extracts peer IDs ending or starting with underscores accurately (#261)', () => {
        const RoomClient = loadRoomClient();
        const client = Object.create(RoomClient.prototype);

        assert.equal(client.extractPeerIdFromUid('remotePeer___AbCdEf12345____kickOut', 'kickOut'), 'AbCdEf12345_');
        assert.equal(client.extractPeerIdFromUid('remotePeer____AbCdEf12345____ban', 'ban'), '_AbCdEf12345_');
        assert.equal(client.extractPeerIdFromUid('Alice___AbCdEf12345____lobbyAccept', 'lobbyAccept'), 'AbCdEf12345_');
        assert.equal(client.extractPeerIdFromUid('prod1____leadingUnderscore___video', 'video'), '_leadingUnderscore');
    });

    it('recovers dead producer transport mid-call without losing active tracks (#276)', async () => {
        const RoomClient = loadRoomClient();
        const liveTrack = {
            readyState: 'live',
            kind: 'audio',
            getSettings: () => ({ channelCount: 1 }),
        };
        let oldTransportClosed = false;
        let producedWith = null;

        const oldTransport = {
            id: 'transport-old',
            closed: false,
            close() {
                oldTransportClosed = true;
                this.closed = true;
            },
        };
        const newTransport = {
            id: 'transport-new',
            closed: false,
            async produce(params) {
                producedWith = params;
                return {
                    id: 'prod-new-1',
                    track: params.track,
                    paused: false,
                    pause() {
                        this.paused = true;
                    },
                    on() {},
                };
            },
        };

        const logs = [];
        const client = Object.assign(Object.create(RoomClient.prototype), {
            room_id: 'budabit-test',
            peer_id: 'peer-1',
            _isConnected: true,
            _isExiting: false,
            device: {},
            socket: { emit() {} },
            producerTransport: oldTransport,
            producers: new Map([
                ['prod-old-1', { id: 'prod-old-1', track: liveTrack, paused: false }],
            ]),
            producerLabel: new Map([['audioType', 'prod-old-1']]),
            consumers: new Map(),
            audioProducerId: 'prod-old-1',
            async initProducerTransport() {
                this.producerTransport = newTransport;
                return newTransport;
            },
            userLog(level, msg) {
                logs.push({ level, msg });
            },
        });

        const ok = await client.recoverTransport('producer', 'transport-old');
        assert.equal(ok, true);
        assert.equal(oldTransportClosed, true);
        assert.equal(client.producerTransport, newTransport);
        assert.equal(client.producerLabel.get('audioType'), 'prod-new-1');
        assert.equal(producedWith.track, liveTrack);
        assert.equal(producedWith.stopTracks, false);
        assert.equal(producedWith.codecOptions.opusDtx, false);
        assert.equal(logs.some((l) => l.level === 'success'), true);
    });

    it('recovers dead consumer transport and requests room producers (#276)', async () => {
        const RoomClient = loadRoomClient();
        const emitted = [];
        const removed = [];
        const newTransport = { id: 'recv-new', closed: false };

        const client = Object.assign(Object.create(RoomClient.prototype), {
            _isConnected: true,
            _isExiting: false,
            device: {},
            socket: { emit: (ev) => emitted.push(ev) },
            consumerTransport: { id: 'recv-old', closed: false, close() { this.closed = true; } },
            consumers: new Map([['c-1', { kind: 'audio' }]]),
            producerLabel: new Map(),
            removeConsumer(id, kind) {
                removed.push({ id, kind });
                this.consumers.delete(id);
            },
            async initConsumerTransport() {
                this.consumerTransport = newTransport;
                return newTransport;
            },
            userLog() {},
        });

        const ok = await client.recoverTransport('consumer', 'recv-old');
        assert.equal(ok, true);
        assert.deepEqual(removed, [{ id: 'c-1', kind: 'audio' }]);
        assert.deepEqual(emitted, ['getProducers']);
    });

    it('skips transport recovery while exiting the room', async () => {
        const RoomClient = loadRoomClient();
        const client = Object.assign(Object.create(RoomClient.prototype), {
            _isConnected: true,
            _isExiting: true,
            device: {},
            producerTransport: { id: 't-1' },
        });
        const ok = await client.recoverTransport('producer', 't-1');
        assert.equal(ok, false);
    });

    it('queues blocked Safari autoplay audio elements and resumes them on next gesture (#278)', async () => {
        const listeners = {};
        const doc = {
            addEventListener(ev, fn) {
                listeners[ev] = fn;
            },
            removeEventListener(ev) {
                delete listeners[ev];
            },
        };
        const RoomClient = loadRoomClient({ document: doc });
        const client = Object.assign(Object.create(RoomClient.prototype), {
            userLog() {},
        });

        let playCalls = 0;
        const audioEl = {
            play() {
                playCalls += 1;
                if (playCalls === 1) {
                    return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
                }
                return Promise.resolve();
            },
        };

        client.ensureAudioPlayback(audioEl);
        await new Promise((r) => setImmediate(r));
        assert.equal(playCalls, 1);
        assert.equal(typeof listeners.pointerdown, 'function');

        listeners.pointerdown();
        assert.equal(playCalls, 2);
        assert.equal(listeners.pointerdown, undefined);
    });

    it('prevents unprivileged updatePeerInfo from tampering with presenter status (cd8633fb)', () => {
        const peer = new Peer('sock-1', {
            peer_info: {
                peer_uuid: 'u-1',
                peer_name: 'Guest',
                peer_presenter: false,
                peer_audio: true,
                peer_video: false,
            },
        });

        assert.equal(peer.updatePeerInfo({ type: 'presenter', status: true }), false);
        assert.equal(peer.peer_presenter, false);
        assert.equal(peer.peer_info.peer_presenter, false);

        assert.equal(peer.updatePeerInfo({ type: 'presenter', status: true }, true), true);
        assert.equal(peer.peer_presenter, true);
        assert.equal(peer.peer_info.peer_presenter, true);
    });

    it('keeps server transport alive on transient ICE disconnected and notifies client on close', async () => {
        // Load Room with stubbed config env
        process.env.HIVETALK_REVISION = '0'.repeat(40);
        process.env.API_KEY_SECRET = 'test-api-secret';
        process.env.JWT_KEY = 'test-jwt-secret';
        const Room = require('../app/src/Room');

        const sent = [];
        const io = {
            to(id) {
                return {
                    emit(event, data) {
                        sent.push({ id, event, data });
                    },
                };
            },
        };

        const fakeTransport = new EventEmitter();
        fakeTransport.id = 'srv-t-1';
        fakeTransport.closed = false;
        fakeTransport.observer = new EventEmitter();
        fakeTransport.iceParameters = {};
        fakeTransport.iceCandidates = [];
        fakeTransport.dtlsParameters = {};
        fakeTransport.setMaxIncomingBitrate = async () => {};
        fakeTransport.close = () => {
            fakeTransport.closed = true;
            fakeTransport.observer.emit('close');
        };

        let receivedOptions = null;
        const fakeWorker = {
            appData: {},
            createRouter: async () => ({
                createAudioLevelObserver: async () => new EventEmitter(),
                createWebRtcTransport: async (opts) => {
                    receivedOptions = opts;
                    return fakeTransport;
                },
                observer: new EventEmitter(),
                close() {},
            }),
        };

        const room = new Room('budabit-room-1', fakeWorker, io);
        await new Promise((r) => setImmediate(r));
        const peer = new Peer('sock-1', { peer_info: { peer_name: 'Alice', peer_uuid: 'u1' } });
        room.addPeer(peer);

        await room.createWebRtcTransport('sock-1');
        assert.equal(receivedOptions.iceConsentTimeout, 35);

        // Transient ICE disconnect must NOT close transport!
        fakeTransport.emit('icestatechange', 'disconnected');
        assert.equal(fakeTransport.closed, false);

        // Actual close notifies client so it auto-recovers
        fakeTransport.close();
        assert.equal(peer.getTransport('srv-t-1'), undefined);
        assert.deepEqual(sent, [{ id: 'sock-1', event: 'transportClosed', data: { transport_id: 'srv-t-1' } }]);
    });
});
