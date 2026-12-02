'use strict';

const crypto = require('node:crypto');
const WebSocket = require('ws');
const { verifyEvent } = require('nostr-tools/pure');
const { npubEncode } = require('nostr-tools/nip19');

const DEFAULT_COMMUNITY_PUBKEY = '0a8ecba4868c13e1e84cc5cb58c02c1fd0880d9e5a25a5050ee96ad8a166d7c8';
const DEFAULT_COMMUNITY_ID = DEFAULT_COMMUNITY_PUBKEY;
const DEFAULT_COMMUNITY_ADDRESS = `32222:${DEFAULT_COMMUNITY_PUBKEY}:${DEFAULT_COMMUNITY_ID}`;
const DEFAULT_COMMUNITY_RELAY = 'wss://relay.budabit.club';

const COMMUNITY_DEFINITION_KIND = 32222;
const PROFILE_LIST_KIND = 30000;
const ALLOWED_AUTH_KINDS = new Set([27235, 22242]);

const CHALLENGE_TTL_MS = 60_000;
const TICKET_TTL_MS = 30_000;
const MAX_EVENT_SKEW_SECONDS = 120;
const CACHE_TTL_MS = 60_000;
const MAX_PENDING_ENTRIES = 2000;
const HEX_64 = /^[0-9a-f]{64}$/i;

function normalizePubkey(value) {
    if (typeof value !== 'string') return '';
    const clean = value.trim().toLowerCase();
    return HEX_64.test(clean) ? clean : '';
}

function tagValue(event, name) {
    if (!Array.isArray(event?.tags)) return '';
    const match = event.tags.find((t) => Array.isArray(t) && t[0] === name && typeof t[1] === 'string');
    return match ? match[1].trim() : '';
}

function isPreferredEvent(candidate, current) {
    if (!current) return true;
    if (candidate.created_at !== current.created_at) {
        return candidate.created_at > current.created_at;
    }
    return candidate.id < current.id;
}

function isProfileListDeclined(event) {
    if (!Array.isArray(event?.tags)) return false;
    return event.tags.some(
        (t) => Array.isArray(t) && t[0] === 'status' && typeof t[1] === 'string' && t[1].trim().toLowerCase() === 'declined',
    );
}

function parseCommunityAddress(address) {
    const raw = (address || DEFAULT_COMMUNITY_ADDRESS).trim();
    const parts = raw.split(':');
    if (parts.length === 3 && parts[0] === String(COMMUNITY_DEFINITION_KIND)) {
        const ownerPubkey = normalizePubkey(parts[1]);
        const communityId = parts[2].trim();
        if (ownerPubkey && communityId) {
            return { ownerPubkey, communityId, address: `${COMMUNITY_DEFINITION_KIND}:${ownerPubkey}:${communityId}` };
        }
    }
    return {
        ownerPubkey: DEFAULT_COMMUNITY_PUBKEY,
        communityId: DEFAULT_COMMUNITY_ID,
        address: DEFAULT_COMMUNITY_ADDRESS,
    };
}

function defaultQueryRelay(relayUrl, filters, timeoutMs = 4000) {
    return new Promise((resolve) => {
        const events = [];
        let settled = false;
        const subId = 'buda-' + crypto.randomBytes(6).toString('hex');
        let ws;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
                if (ws && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify(['CLOSE', subId]));
                }
                if (ws) ws.close();
            } catch {}
            resolve(events);
        };
        const timer = setTimeout(finish, timeoutMs);
        try {
            ws = new WebSocket(relayUrl);
        } catch {
            return finish();
        }
        ws.on('open', () => {
            try {
                ws.send(JSON.stringify(['REQ', subId, ...filters]));
            } catch {
                finish();
            }
        });
        ws.on('message', (raw) => {
            try {
                const msg = JSON.parse(String(raw));
                if (!Array.isArray(msg)) return;
                if (msg[0] === 'EVENT' && msg[1] === subId && msg[2]) {
                    events.push(msg[2]);
                } else if (msg[0] === 'EOSE' && msg[1] === subId) {
                    finish();
                } else if (msg[0] === 'CLOSED' && msg[1] === subId) {
                    finish();
                }
            } catch {}
        });
        ws.on('error', finish);
        ws.on('close', finish);
    });
}

class BudabitCommunityResolver {
    constructor(options = {}) {
        const parsed = parseCommunityAddress(options.communityAddress || process.env.BUDABIT_COMMUNITY_ADDRESS);
        this.ownerPubkey = parsed.ownerPubkey;
        this.communityId = parsed.communityId;
        this.communityAddress = parsed.address;
        this.relays = Array.isArray(options.relays) && options.relays.length > 0
            ? options.relays
            : (process.env.BUDABIT_COMMUNITY_RELAYS || DEFAULT_COMMUNITY_RELAY)
                  .split(',')
                  .map((r) => r.trim())
                  .filter(Boolean);
        this.cacheTtlMs = options.cacheTtlMs || CACHE_TTL_MS;
        this.queryRelay = options.queryRelay || defaultQueryRelay;
        this.cache = null;
        this.inFlight = null;
    }

    async queryAllRelays(filters) {
        const results = await Promise.allSettled(
            this.relays.map((relay) => this.queryRelay(relay, filters)),
        );
        const byId = new Map();
        for (const res of results) {
            if (res.status !== 'fulfilled' || !Array.isArray(res.value)) continue;
            for (const ev of res.value) {
                if (ev && typeof ev.id === 'string' && !byId.has(ev.id)) {
                    try {
                        if (verifyEvent(ev)) byId.set(ev.id, ev);
                    } catch {}
                }
            }
        }
        return Array.from(byId.values());
    }

    async refreshSnapshot() {
        const defEvents = await this.queryAllRelays([
            {
                kinds: [COMMUNITY_DEFINITION_KIND],
                authors: [this.ownerPubkey],
                '#d': [this.communityId],
                limit: 10,
            },
        ]);

        let latestDef = null;
        for (const ev of defEvents) {
            if (
                ev.kind === COMMUNITY_DEFINITION_KIND &&
                normalizePubkey(ev.pubkey) === this.ownerPubkey &&
                tagValue(ev, 'd') === this.communityId
            ) {
                if (isPreferredEvent(ev, latestDef)) latestDef = ev;
            }
        }

        const moderatorPubkeys = new Set([this.ownerPubkey]);
        const memberPubkeys = new Set([this.ownerPubkey]);

        if (!latestDef) {
            return {
                ownerPubkey: this.ownerPubkey,
                moderatorPubkeys,
                memberPubkeys,
                fetchedAt: Date.now(),
                definitionFound: false,
            };
        }

        // Extract referenced 30000 profile lists (format: ["a", "30000:<author>:<d>"])
        const listRefs = [];
        for (const tag of latestDef.tags || []) {
            if (!Array.isArray(tag) || tag[0] !== 'a' || typeof tag[1] !== 'string') continue;
            const parts = tag[1].split(':');
            if (parts.length >= 3 && parts[0] === String(PROFILE_LIST_KIND)) {
                const author = normalizePubkey(parts[1]);
                const d = parts.slice(2).join(':');
                if (author && d) {
                    listRefs.push({ address: `${PROFILE_LIST_KIND}:${author}:${d}`, author, d });
                }
            }
        }

        if (listRefs.length > 0) {
            const uniqueAuthors = Array.from(new Set(listRefs.map((r) => r.author)));
            const uniqueDs = Array.from(new Set(listRefs.map((r) => r.d)));
            const listEvents = await this.queryAllRelays([
                {
                    kinds: [PROFILE_LIST_KIND],
                    authors: uniqueAuthors,
                    '#d': uniqueDs,
                    limit: Math.max(50, listRefs.length * 4),
                },
            ]);

            const latestByAddress = new Map();
            for (const ev of listEvents) {
                if (ev.kind !== PROFILE_LIST_KIND) continue;
                const author = normalizePubkey(ev.pubkey);
                const d = tagValue(ev, 'd');
                if (!author || !d) continue;
                const addr = `${PROFILE_LIST_KIND}:${author}:${d}`;
                if (isPreferredEvent(ev, latestByAddress.get(addr))) {
                    latestByAddress.set(addr, ev);
                }
            }

            for (const ref of listRefs) {
                const ev = latestByAddress.get(ref.address);
                if (!ev) continue;
                if (isProfileListDeclined(ev)) continue;

                // Validated author of a referenced non-declined 30000 list is a section moderator
                moderatorPubkeys.add(ref.author);
                memberPubkeys.add(ref.author);

                for (const tag of ev.tags || []) {
                    if (Array.isArray(tag) && tag[0] === 'p' && typeof tag[1] === 'string') {
                        const memberPk = normalizePubkey(tag[1]);
                        if (memberPk) memberPubkeys.add(memberPk);
                    }
                }
            }
        }

        return {
            ownerPubkey: this.ownerPubkey,
            moderatorPubkeys,
            memberPubkeys,
            fetchedAt: Date.now(),
            definitionFound: true,
        };
    }

    async getSnapshot(forceRefresh = false) {
        const now = Date.now();
        if (!forceRefresh && this.cache && now - this.cache.fetchedAt < this.cacheTtlMs) {
            return this.cache;
        }
        if (this.inFlight) return this.inFlight;
        this.inFlight = this.refreshSnapshot()
            .then((snap) => {
                if (snap.definitionFound || !this.cache) {
                    this.cache = snap;
                }
                return this.cache;
            })
            .catch(() => {
                return (
                    this.cache || {
                        ownerPubkey: this.ownerPubkey,
                        moderatorPubkeys: new Set([this.ownerPubkey]),
                        memberPubkeys: new Set([this.ownerPubkey]),
                        fetchedAt: now,
                        definitionFound: false,
                    }
                );
            })
            .finally(() => {
                this.inFlight = null;
            });
        return this.inFlight;
    }

    async resolveRole(pubkey, { forceRefresh = false } = {}) {
        const clean = normalizePubkey(pubkey);
        if (!clean) return { role: 'unknown', isOwner: false };
        let snap = await this.getSnapshot(forceRefresh);
        if (!snap.definitionFound && !forceRefresh) {
            snap = await this.getSnapshot(true);
        }
        if (clean === snap.ownerPubkey) {
            return { role: 'moderator', isOwner: true };
        }
        if (snap.moderatorPubkeys.has(clean)) {
            return { role: 'moderator', isOwner: false };
        }
        if (snap.memberPubkeys.has(clean)) {
            return { role: 'member', isOwner: false };
        }
        return { role: 'non-member', isOwner: false };
    }
}

class BudabitAuthManager {
    constructor(options = {}) {
        this.resolver = options.resolver || new BudabitCommunityResolver(options);
        this.challengeTtlMs = options.challengeTtlMs || CHALLENGE_TTL_MS;
        this.ticketTtlMs = options.ticketTtlMs || TICKET_TTL_MS;
        this.now = options.now || (() => Date.now());
        this.challenges = new Map();
        this.tickets = new Map();
    }

    _prune(map) {
        const current = this.now();
        for (const [k, v] of map.entries()) {
            if (v.expiresAt <= current) map.delete(k);
        }
        while (map.size >= MAX_PENDING_ENTRIES) {
            const oldestKey = map.keys().next().value;
            if (oldestKey === undefined) break;
            map.delete(oldestKey);
        }
    }

    createChallenge(roomId) {
        if (typeof roomId !== 'string' || !roomId.trim()) {
            throw new Error('Invalid room_id');
        }
        this._prune(this.challenges);
        const challenge = crypto.randomBytes(32).toString('hex');
        const expiresAt = this.now() + this.challengeTtlMs;
        this.challenges.set(challenge, { roomId: roomId.trim(), expiresAt });
        return { challenge, roomId: roomId.trim(), expiresAt };
    }

    async exchangeSignedEvent({ event, roomId }) {
        if (!event || typeof event !== 'object') {
            throw new Error('Missing signed event');
        }
        const cleanRoomId = typeof roomId === 'string' ? roomId.trim() : '';
        if (!cleanRoomId) {
            throw new Error('Missing room_id');
        }
        if (!ALLOWED_AUTH_KINDS.has(event.kind)) {
            throw new Error('Unsupported auth event kind');
        }
        if (!verifyEvent(event)) {
            throw new Error('Invalid Nostr signature');
        }

        const nowSec = Math.floor(this.now() / 1000);
        if (
            typeof event.created_at !== 'number' ||
            Math.abs(nowSec - event.created_at) > MAX_EVENT_SKEW_SECONDS
        ) {
            throw new Error('Auth event timestamp outside allowed window');
        }

        const challenge = tagValue(event, 'challenge');
        const record = challenge ? this.challenges.get(challenge) : null;
        if (!record) {
            throw new Error('Unknown or expired challenge');
        }
        // Single-use: burn challenge immediately
        this.challenges.delete(challenge);

        if (record.expiresAt <= this.now()) {
            throw new Error('Challenge expired');
        }
        if (record.roomId !== cleanRoomId) {
            throw new Error('Challenge room mismatch');
        }

        const taggedRoom = tagValue(event, 'room');
        if (taggedRoom !== cleanRoomId) {
            throw new Error('Signed room tag mismatch');
        }

        const pubkey = normalizePubkey(event.pubkey);
        if (!pubkey) {
            throw new Error('Invalid event pubkey');
        }

        const { role, isOwner } = await this.resolver.resolveRole(pubkey);
        const npub = npubEncode(pubkey);

        this._prune(this.tickets);
        const joinTicket = crypto.randomBytes(32).toString('hex');
        const expiresAt = this.now() + this.ticketTtlMs;
        this.tickets.set(joinTicket, {
            roomId: cleanRoomId,
            pubkey,
            npub,
            role,
            isOwner,
            expiresAt,
        });

        return { joinTicket, pubkey, npub, role, isOwner, expiresAt };
    }

    redeemJoinTicket(ticket, roomId) {
        if (typeof ticket !== 'string' || !ticket.trim() || typeof roomId !== 'string') {
            return null;
        }
        const cleanTicket = ticket.trim();
        const record = this.tickets.get(cleanTicket);
        if (!record) return null;
        // Single-use: always burn on first redemption attempt
        this.tickets.delete(cleanTicket);
        if (record.expiresAt <= this.now()) return null;
        if (record.roomId !== roomId.trim()) return null;
        return {
            pubkey: record.pubkey,
            npub: record.npub,
            role: record.role,
            isOwner: record.isOwner,
        };
    }
}

module.exports = {
    DEFAULT_COMMUNITY_PUBKEY,
    DEFAULT_COMMUNITY_ID,
    DEFAULT_COMMUNITY_ADDRESS,
    DEFAULT_COMMUNITY_RELAY,
    ALLOWED_AUTH_KINDS,
    BudabitCommunityResolver,
    BudabitAuthManager,
    normalizePubkey,
    parseCommunityAddress,
};
