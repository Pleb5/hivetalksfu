'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const roomClientSource = fs.readFileSync(path.join(__dirname, '../public/js/RoomClient.js'), 'utf8');

function loadRoomClient(extraGlobals = {}) {
    return vm.runInNewContext(`${roomClientSource}\nRoomClient;`, {
        console: { log() {}, warn() {}, error() {} },
        handleAspectRatio() {},
        ...extraGlobals,
    });
}

describe('Audio quality constraints and Opus codec options', () => {
    it('applies identical Voice defaults to presenters and non-presenters without latency/volume bugs', () => {
        for (const isPresenter of [true, false]) {
            const RoomClient = loadRoomClient({
                isRulesActive: true,
                isPresenter,
                audioProfileSelect: { value: 'voice' },
                switchAutoGainControl: { checked: false },
                switchEchoCancellation: { checked: false },
                switchNoiseSuppression: { checked: false },
                sampleRateSelect: { value: '48000' },
                sampleSizeSelect: { value: '16' },
                channelCountSelect: { value: '1' },
                micLatencyRange: { value: '50' },
                micVolumeRange: { value: '80' },
            });
            const client = Object.create(RoomClient.prototype);
            const constraints = client.getAudioConstraints('mic-usb-1');
            assert.equal(constraints.audio.autoGainControl, true);
            assert.equal(constraints.audio.echoCancellation, true);
            assert.equal(constraints.audio.noiseSuppression, true);
            assert.equal(constraints.audio.sampleRate, 48000);
            assert.equal(constraints.audio.channelCount, 1);
            assert.equal(constraints.audio.deviceId, 'mic-usb-1');
            assert.equal('latency' in constraints.audio, false);
            assert.equal('volume' in constraints.audio, false);

            const codec = client.getAudioCodecOptions(constraints.audio);
            assert.deepEqual(
                { ...codec },
                {
                    opusStereo: false,
                    opusDtx: false,
                    opusFec: true,
                    opusMaxPlaybackRate: 48000,
                    opusMaxAverageBitrate: 64000,
                },
            );
        }
    });

    it('uses uncompressed 128 kbps high-fidelity Opus settings in Studio Mic mode', () => {
        const RoomClient = loadRoomClient({
            isRulesActive: true,
            isPresenter: false,
            audioProfileSelect: { value: 'studio' },
            sampleRateSelect: { value: '48000' },
            channelCountSelect: { value: '1' },
        });
        const client = Object.create(RoomClient.prototype);
        const constraints = client.getAudioConstraints('studio-mic');
        assert.equal(constraints.audio.autoGainControl, false);
        assert.equal(constraints.audio.echoCancellation, false);
        assert.equal(constraints.audio.noiseSuppression, false);
        assert.equal(constraints.audio.channelCount, 1);

        const codec = client.getAudioCodecOptions(constraints.audio);
        assert.deepEqual(
            { ...codec },
            {
                opusStereo: false,
                opusDtx: false,
                opusFec: true,
                opusMaxPlaybackRate: 48000,
                opusMaxAverageBitrate: 128000,
            },
        );
    });

    it('converts Custom latency from milliseconds to seconds and omits bogus volume constraint', () => {
        const RoomClient = loadRoomClient({
            isRulesActive: true,
            isPresenter: true,
            audioProfileSelect: { value: 'custom' },
            switchAutoGainControl: { checked: false },
            switchEchoCancellation: { checked: true },
            switchNoiseSuppression: { checked: false },
            sampleRateSelect: { value: '48000' },
            sampleSizeSelect: { value: '16' },
            channelCountSelect: { value: '2' },
            micLatencyRange: { value: '50' },
            micVolumeRange: { value: '75' },
        });
        const client = Object.create(RoomClient.prototype);
        const constraints = client.getAudioConstraints('mic-custom');
        assert.equal(constraints.audio.latency, 0.05);
        assert.equal('volume' in constraints.audio, false);
        assert.equal(constraints.audio.channelCount, 2);

        const codec = client.getAudioCodecOptions(constraints.audio);
        assert.equal(codec.opusStereo, true);
        assert.equal(codec.opusDtx, false);
        assert.equal(codec.opusMaxAverageBitrate, 96000);
        assert.equal('opusNack' in codec, false);
    });
});
