'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { finalizeEvent, generateSecretKey, getPublicKey } = require('nostr-tools/pure');
process.env.HIVETALK_REVISION = process.env.HIVETALK_REVISION || '0'.repeat(40);
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || 'test-api-secret';
process.env.JWT_KEY = process.env.JWT_KEY || 'test-jwt-secret';

const { BudabitAuthManager, BudabitCommunityResolver } = require('../app/src/BudabitAuth');
const Peer = require('../app/src/Peer');

const roomClientSource = fs.readFileSync(path.join(__dirname, '../public/js/RoomClient.js'), 'utf8');

function loadRoomClient(extraGlobals = {}) {
    return vm.runInNewContext(`${roomClientSource}\nRoomClient;`, {
        console: { log() {}, warn() {}, error() {} },
        handleAspectRatio() {},
        ...extraGlobals,
    });
}

describe('BudabitAuth challenge-response, role resolution, and single-use join tickets', () => {
    it('resolves owner, validated section moderator, member, non-member, and skips declined lists', async () => {
        const ownerSk = generateSecretKey();
        const ownerPk = getPublicKey(ownerSk);
        const modSk = generateSecretKey();
        const modPk = getPublicKey(modSk);
        const declinedModSk = generateSecretKey();
        const declinedModPk = getPublicKey(declinedModSk);
        const memberSk = generateSecretKey();
        const memberPk = getPublicKey(memberSk);
        const outsiderSk = generateSecretKey();
        const outsiderPk = getPublicKey(outsiderSk);

        const now = Math.floor(Date.now() / 1000);
        const defEvent = finalizeEvent(
            {
                kind: 32222,
                created_at: now,
                tags: [
                    ['d', ownerPk],
                    ['a', `30000:${modPk}:members`],
                    ['a', `30000:${declinedModPk}:declined-list`],
                ],
                content: '',
            },
            ownerSk,
        );
        const modListEvent = finalizeEvent(
            {
                kind: 30000,
                created_at: now,
                tags: [
                    ['d', 'members'],
                    ['p', memberPk],
                ],
                content: '',
            },
            modSk,
        );
        const declinedListEvent = finalizeEvent(
            {
                kind: 30000,
                created_at: now,
                tags: [
                    ['d', 'declined-list'],
                    ['status', 'declined'],
                    ['p', outsiderPk],
                ],
                content: '',
            },
            declinedModSk,
        );

        const resolver = new BudabitCommunityResolver({
            communityAddress: `32222:${ownerPk}:${ownerPk}`,
            relays: ['wss://mock.local'],
            queryRelay: async (_relay, filters) => {
                if (filters[0].kinds.includes(32222)) return [defEvent];
                if (filters[0].kinds.includes(30000)) return [modListEvent, declinedListEvent];
                return [];
            },
        });

        assert.deepEqual(await resolver.resolveRole(ownerPk), { role: 'moderator', isOwner: true });
        assert.deepEqual(await resolver.resolveRole(modPk), { role: 'moderator', isOwner: false });
        assert.deepEqual(await resolver.resolveRole(memberPk), { role: 'member', isOwner: false });
        assert.deepEqual(await resolver.resolveRole(declinedModPk), { role: 'non-member', isOwner: false });
        assert.deepEqual(await resolver.resolveRole(outsiderPk), { role: 'non-member', isOwner: false });
        assert.deepEqual(await resolver.resolveRole(''), { role: 'unknown', isOwner: false });
    });

    it('issues and burns single-use challenge nonces and single-use join tickets bound to room_id', async () => {
        let clock = 1_800_000_000_000;
        const modSk = generateSecretKey();
        const modPk = getPublicKey(modSk);

        const manager = new BudabitAuthManager({
            now: () => clock,
            resolver: {
                resolveRole: async (pk) =>
                    pk === modPk ? { role: 'moderator', isOwner: false } : { role: 'non-member', isOwner: false },
            },
        });

        const { challenge } = manager.createChallenge('budabit-call-1');
        const signed = finalizeEvent(
            {
                kind: 27235,
                created_at: Math.floor(clock / 1000),
                tags: [
                    ['challenge', challenge],
                    ['room', 'budabit-call-1'],
                    ['u', 'https://calls.budabit.club'],
                ],
                content: '',
            },
            modSk,
        );

        const exchanged = await manager.exchangeSignedEvent({ event: signed, roomId: 'budabit-call-1' });
        assert.equal(exchanged.pubkey, modPk);
        assert.equal(exchanged.role, 'moderator');
        assert.ok(exchanged.joinTicket.length === 64);

        // Replay of the same challenge must fail
        await assert.rejects(
            () => manager.exchangeSignedEvent({ event: signed, roomId: 'budabit-call-1' }),
            /Unknown or expired challenge/,
        );

        // Wrong room cannot redeem ticket (and burns it!)
        const wrongRoom = manager.redeemJoinTicket(exchanged.joinTicket, 'budabit-other');
        assert.equal(wrongRoom, null);

        // Fresh ticket succeeds once and cannot be reused
        const { challenge: c2 } = manager.createChallenge('budabit-call-1');
        const signed2 = finalizeEvent(
            {
                kind: 22242,
                created_at: Math.floor(clock / 1000),
                tags: [
                    ['challenge', c2],
                    ['room', 'budabit-call-1'],
                ],
                content: '',
            },
            modSk,
        );
        const ex2 = await manager.exchangeSignedEvent({ event: signed2, roomId: 'budabit-call-1' });
        const redeemed = manager.redeemJoinTicket(ex2.joinTicket, 'budabit-call-1');
        assert.equal(redeemed.pubkey, modPk);
        assert.equal(redeemed.role, 'moderator');
        assert.equal(manager.redeemJoinTicket(ex2.joinTicket, 'budabit-call-1'), null);

        // Expired ticket fails
        const { challenge: c3 } = manager.createChallenge('budabit-call-1');
        const signed3 = finalizeEvent(
            {
                kind: 27235,
                created_at: Math.floor(clock / 1000),
                tags: [
                    ['challenge', c3],
                    ['room', 'budabit-call-1'],
                ],
                content: '',
            },
            modSk,
        );
        const ex3 = await manager.exchangeSignedEvent({ event: signed3, roomId: 'budabit-call-1' });
        clock += 35_000;
        assert.equal(manager.redeemJoinTicket(ex3.joinTicket, 'budabit-call-1'), null);
    });

    it('renders exact role badges including Membership unknown when no Nostr account is linked', () => {
        const RoomClient = loadRoomClient();
        const client = Object.create(RoomClient.prototype);

        assert.equal(client.getCommunityRoleBadgeInfo({ community_role: 'moderator' }).label, 'Moderator');
        assert.equal(client.getCommunityRoleBadgeInfo({ community_role: 'member' }).label, 'Member');
        assert.equal(client.getCommunityRoleBadgeInfo({ community_role: 'non-member' }).label, 'Not a member');
        assert.equal(client.getCommunityRoleBadgeInfo({ community_role: 'unknown' }).label, 'Membership unknown');
        assert.equal(client.getCommunityRoleBadgeInfo({}).label, 'Membership unknown');
    });

    it('enforces server-side audio producer pausing and pubkey banning on Room/Peer', async () => {
        process.env.HIVETALK_REVISION = '0'.repeat(40);
        process.env.API_KEY_SECRET = 'test-api-secret';
        process.env.JWT_KEY = 'test-jwt-secret';
        const Room = require('../app/src/Room');

        const fakeWorker = {
            appData: {},
            createRouter: async () => ({
                createAudioLevelObserver: async () => new EventEmitter(),
                observer: new EventEmitter(),
                close() {},
            }),
        };
        const room = new Room('budabit-mod-test', fakeWorker, { to: () => ({ emit() {} }) });
        await new Promise((r) => setImmediate(r));

        const guestPeer = new Peer('sock-guest', {
            peer_info: { peer_name: 'Guest', peer_uuid: 'u-g', peer_audio: true, community_role: 'unknown' },
        });
        let guestPaused = false;
        guestPeer.producers.set('p-audio-1', {
            kind: 'audio',
            closed: false,
            paused: false,
            async pause() {
                this.paused = true;
                guestPaused = true;
            },
        });
        const ownerPeer = new Peer('sock-owner', {
            peer_info: {
                peer_name: 'Owner',
                peer_uuid: 'u-o',
                peer_audio: true,
                peer_presenter: true,
                community_role: 'moderator',
                community_owner: true,
            },
        });
        let ownerPaused = false;
        ownerPeer.producers.set('p-audio-owner', {
            kind: 'audio',
            closed: false,
            paused: false,
            async pause() {
                this.paused = true;
                ownerPaused = true;
            },
        });

        room.addPeer(guestPeer);
        room.addPeer(ownerPeer);

        const mutedIds = await room.forceMuteAllExcept('sock-mod');
        assert.deepEqual(mutedIds, ['sock-guest']);
        assert.equal(guestPaused, true);
        assert.equal(guestPeer.peer_audio, false);
        assert.equal(ownerPaused, false);

        const bannedPk = 'a'.repeat(64);
        room.addBannedPubkey(bannedPk);
        assert.equal(room.isBannedPubkey(bannedPk.toUpperCase()), true);
        assert.equal(room.isBannedPubkey('b'.repeat(64)), false);
    });
});
